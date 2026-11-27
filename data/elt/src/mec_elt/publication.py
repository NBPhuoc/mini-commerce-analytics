"""PostgreSQL seam for atomic, versioned analytics publication.

The caller owns extraction, candidate construction, and independent controls. This
module only validates their publication contract and changes the serving pointer.
"""

from __future__ import annotations

from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime
import hashlib
import json
import re
from typing import Any, Iterator, Mapping, Sequence

import psycopg
from psycopg import sql


# A fixed two-key session advisory lock shared by every publisher in this database.
_LEASE_KEYS = (1296388932, 5_160_016)
_SCHEMA = re.compile(r"candidate_[a-z][a-z0-9_]{0,47}\Z")
_IDENTIFIER = re.compile(r"[a-z][a-z0-9_]{0,62}\Z")
_RUN_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}\Z")


class PublicationBusy(RuntimeError):
    """Another process currently holds the analytics publication lease."""


class DataQualityError(ValueError):
    """A critical same-cutoff control did not reconcile exactly."""


@dataclass(frozen=True)
class ControlComparison:
    """Independently computed source/candidate totals for one control grain."""

    name: str
    source_value: int
    candidate_value: int
    difference: int
    critical: bool = True

    def __post_init__(self) -> None:
        if not self.name or not isinstance(self.name, str):
            raise ValueError("control name must be nonempty text")
        values = (self.source_value, self.candidate_value, self.difference)
        if any(not isinstance(value, int) or isinstance(value, bool) for value in values):
            raise ValueError("control values must be exact integers")
        if self.difference != self.source_value - self.candidate_value:
            raise ValueError("control difference must equal source minus candidate")
        if not isinstance(self.critical, bool):
            raise ValueError("critical must be boolean")


@dataclass(frozen=True)
class PublicationResult:
    version: str
    cutoff_revision: int
    replayed: bool = False


def ensure_publication_schema(conn: psycopg.Connection[Any]) -> None:
    """Create publisher-owned metadata objects; execute as analytics_publisher."""
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS ops.publication_runs (
            run_id text PRIMARY KEY,
            cutoff_revision bigint NOT NULL CHECK (cutoff_revision >= 0),
            cutoff_at timestamptz NOT NULL,
            candidate_schema text NOT NULL,
            manifest jsonb NOT NULL,
            fingerprint text NOT NULL,
            comparisons jsonb NOT NULL,
            views jsonb NOT NULL,
            status text NOT NULL CHECK (status IN ('published', 'rejected')),
            published_at timestamptz NOT NULL DEFAULT clock_timestamp()
        )
        """
    )
    conn.execute(
        """
        CREATE UNIQUE INDEX IF NOT EXISTS publication_runs_published_snapshot
        ON ops.publication_runs (cutoff_revision, cutoff_at) WHERE status = 'published'
        """
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS ops.publication_events (
            event_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            run_id text NOT NULL,
            event text NOT NULL CHECK (event IN ('published', 'rejected', 'failed', 'rollback')),
            detail text,
            occurred_at timestamptz NOT NULL DEFAULT clock_timestamp()
        )
        """
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS ops.publication_state (
            singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
            current_version text REFERENCES ops.publication_runs(run_id),
            current_cutoff_revision bigint,
            last_success_at timestamptz,
            stale boolean NOT NULL DEFAULT true,
            last_error text
        )
        """
    )
    conn.execute(
        """
        INSERT INTO ops.publication_state (singleton) VALUES (true)
        ON CONFLICT (singleton) DO NOTHING
        """
    )
    conn.execute(
        """
        CREATE OR REPLACE VIEW published.status AS
        SELECT s.current_version, s.current_cutoff_revision AS cutoff_revision,
               s.last_success_at,
               s.stale OR COALESCE(r.cutoff_at < statement_timestamp() - interval '30 minutes', false) AS stale,
               s.last_error, r.cutoff_at AS source_cutoff_at
        FROM ops.publication_state s
        LEFT JOIN ops.publication_runs r ON r.run_id = s.current_version
        WHERE s.singleton
        """
    )


@contextmanager
def publication_lease(conn: psycopg.Connection[Any], *, blocking: bool = True) -> Iterator[None]:
    """Hold the cross-process session lock through extraction/build/publication work."""
    acquired = conn.execute("SELECT pg_try_advisory_lock(%s, %s)", _LEASE_KEYS).fetchone()[0]
    if not acquired:
        if not blocking:
            raise PublicationBusy("an analytics publication run is already active")
        conn.execute("SELECT pg_advisory_lock(%s, %s)", _LEASE_KEYS)
    try:
        yield
    finally:
        conn.execute("SELECT pg_advisory_unlock(%s, %s)", _LEASE_KEYS)


def _json(value: Any) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def _validate_inputs(
    run_id: str,
    cutoff_revision: int,
    candidate_schema: str,
    views: Mapping[str, str],
    comparisons: Sequence[ControlComparison],
) -> None:
    if not isinstance(run_id, str) or not _RUN_ID.fullmatch(run_id):
        raise ValueError("run_id must be a safe nonempty identifier")
    if (
        not isinstance(cutoff_revision, int)
        or isinstance(cutoff_revision, bool)
        or cutoff_revision < 0
    ):
        raise ValueError("cutoff_revision must be a nonnegative integer")
    if not isinstance(candidate_schema, str) or not _SCHEMA.fullmatch(candidate_schema):
        raise ValueError("candidate schema must use candidate_<lowercase_name>")
    if not views:
        raise ValueError("at least one published view is required")
    for stable_name, candidate_name in views.items():
        if (
            not isinstance(stable_name, str)
            or not _IDENTIFIER.fullmatch(stable_name)
            or stable_name == "status"
        ):
            raise ValueError("published view names must be safe identifiers other than status")
        if not isinstance(candidate_name, str) or not _IDENTIFIER.fullmatch(candidate_name):
            raise ValueError("candidate relation names must be lowercase SQL identifiers")
    if not comparisons:
        raise ValueError("at least one independent source/candidate control is required")
    if len({control.name for control in comparisons}) != len(comparisons):
        raise ValueError("control names must be unique")


def publish(
    conn: psycopg.Connection[Any],
    *,
    run_id: str,
    cutoff_revision: int,
    cutoff_at: datetime | str,
    candidate_schema: str,
    manifest: Mapping[str, Any],
    views: Mapping[str, str],
    comparisons: Sequence[ControlComparison],
) -> PublicationResult:
    """Atomically switch stable views and the pointer after critical controls pass.

    The caller must hold ``publication_lease`` across candidate preparation and
    call this only after the source snapshot and candidate are complete.
    """
    _validate_inputs(run_id, cutoff_revision, candidate_schema, views, comparisons)
    if not isinstance(manifest, Mapping):
        raise ValueError("manifest must be a JSON object")
    if isinstance(cutoff_at, str):
        try:
            parsed_cutoff = datetime.fromisoformat(cutoff_at.replace("Z", "+00:00"))
        except ValueError as error:
            raise ValueError("cutoff_at must be an ISO-8601 timestamp") from error
    elif isinstance(cutoff_at, datetime):
        parsed_cutoff = cutoff_at
    else:
        raise ValueError("cutoff_at must be a datetime or ISO-8601 timestamp")
    if parsed_cutoff.tzinfo is None or parsed_cutoff.utcoffset() is None:
        raise ValueError("cutoff_at must include a timezone")

    manifest_json = _json(manifest)
    views_json = _json(dict(sorted(views.items())))
    comparisons_json = _json([comparison.__dict__ for comparison in comparisons])
    fingerprint = hashlib.sha256(
        _json(
            {
                "cutoff_revision": cutoff_revision,
                "cutoff_at": parsed_cutoff.isoformat(),
                "candidate_schema": candidate_schema,
                "manifest": manifest,
                "views": dict(sorted(views.items())),
                "comparisons": [comparison.__dict__ for comparison in comparisons],
            }
        ).encode("utf-8")
    ).hexdigest()

    try:
        with conn.transaction():
            ensure_publication_schema(conn)
            old = conn.execute(
                """
                SELECT run_id, fingerprint FROM ops.publication_runs
                WHERE cutoff_revision = %s AND cutoff_at = %s AND status = 'published'
                """,
                (cutoff_revision, parsed_cutoff),
            ).fetchone()
            if old:
                if old[1] == fingerprint:
                    return PublicationResult(old[0], cutoff_revision, replayed=True)
                raise ValueError("same cutoff snapshot already has a different manifest")
            live = conn.execute(
                """
                SELECT r.cutoff_revision, r.cutoff_at FROM ops.publication_runs r
                JOIN published.status s ON s.current_version = r.run_id
                """
            ).fetchone()
            if live and (cutoff_revision, parsed_cutoff) < (live[0], live[1]):
                raise ValueError("historical snapshot cannot replace the current publication")
            previous_attempt = conn.execute(
                "SELECT fingerprint, status FROM ops.publication_runs WHERE run_id = %s",
                (run_id,),
            ).fetchone()
            if previous_attempt:
                if previous_attempt[0] == fingerprint and previous_attempt[1] == "rejected":
                    raise DataQualityError(
                        "critical same-cutoff control mismatch; prior publication retained"
                    )
                raise ValueError("run_id already exists with different publication inputs")
            reused_candidate = conn.execute(
                """
                SELECT 1 FROM ops.publication_runs
                WHERE candidate_schema = %s AND status = 'published'
                """,
                (candidate_schema,),
            ).fetchone()
            if reused_candidate:
                raise ValueError("candidate schema is already retained by a publication")

            critical_mismatch = any(c.critical and c.difference != 0 for c in comparisons)
            if critical_mismatch:
                conn.execute(
                    """
                    INSERT INTO ops.publication_runs
                        (run_id, cutoff_revision, cutoff_at, candidate_schema, manifest,
                         fingerprint, comparisons, views, status)
                    VALUES (%s, %s, %s, %s, %s::jsonb, %s, %s::jsonb, %s::jsonb, 'rejected')
                    """,
                    (
                        run_id,
                        cutoff_revision,
                        parsed_cutoff,
                        candidate_schema,
                        manifest_json,
                        fingerprint,
                        comparisons_json,
                        views_json,
                    ),
                )
                conn.execute(
                    """
                    INSERT INTO ops.publication_events (run_id, event, detail)
                    VALUES (%s, 'rejected', 'critical_control_mismatch')
                    """,
                    (run_id,),
                )
                conn.execute(
                    "UPDATE ops.publication_state SET stale = true, last_error = 'critical_control_mismatch' WHERE singleton"
                )
                rejected = True
            else:
                rejected = False

            if rejected:
                result = None
            else:
                active = conn.execute(
                    """
                    SELECT views FROM ops.publication_runs
                    WHERE run_id = (SELECT current_version FROM ops.publication_state WHERE singleton)
                    """
                ).fetchone()
                if active and set(active[0]) != set(views):
                    raise ValueError("published view set must remain stable across versions")
                for stable_name, candidate_name in views.items():
                    relation = conn.execute(
                        """
                        SELECT c.relkind FROM pg_class c
                        JOIN pg_namespace n ON n.oid = c.relnamespace
                        WHERE n.nspname = %s AND c.relname = %s AND c.relkind IN ('r', 'p', 'v', 'm')
                        """,
                        (candidate_schema, candidate_name),
                    ).fetchone()
                    if relation is None:
                        raise ValueError(
                            f"candidate relation is missing: {candidate_schema}.{candidate_name}"
                        )
                    conn.execute(
                        sql.SQL("CREATE OR REPLACE VIEW {}.{} AS SELECT * FROM {}.{}").format(
                            sql.Identifier("published"),
                            sql.Identifier(stable_name),
                            sql.Identifier(candidate_schema),
                            sql.Identifier(candidate_name),
                        )
                    )
                conn.execute(
                    """
                    INSERT INTO ops.publication_runs
                        (run_id, cutoff_revision, cutoff_at, candidate_schema, manifest,
                         fingerprint, comparisons, views, status)
                    VALUES (%s, %s, %s, %s, %s::jsonb, %s, %s::jsonb, %s::jsonb, 'published')
                    """,
                    (
                        run_id,
                        cutoff_revision,
                        parsed_cutoff,
                        candidate_schema,
                        manifest_json,
                        fingerprint,
                        comparisons_json,
                        views_json,
                    ),
                )
                conn.execute(
                    "INSERT INTO ops.publication_events (run_id, event) VALUES (%s, 'published')",
                    (run_id,),
                )
                conn.execute(
                    """
                    UPDATE ops.publication_state SET current_version = %s,
                        current_cutoff_revision = %s, last_success_at = clock_timestamp(),
                        stale = false, last_error = NULL WHERE singleton
                    """,
                    (run_id, cutoff_revision),
                )
                result = PublicationResult(run_id, cutoff_revision)
        if rejected:
            raise DataQualityError(
                "critical same-cutoff control mismatch; prior publication retained"
            )
        assert result is not None
        return result
    except DataQualityError:
        raise
    except Exception:
        # Keep the last-good pointer and expose operational staleness after rollback.
        with conn.transaction():
            ensure_publication_schema(conn)
            conn.execute(
                "UPDATE ops.publication_state SET stale = true, last_error = 'publication_failed' WHERE singleton"
            )
            conn.execute(
                "INSERT INTO ops.publication_events (run_id, event, detail) VALUES (%s, 'failed', 'publication_failed')",
                (run_id,),
            )
        raise
