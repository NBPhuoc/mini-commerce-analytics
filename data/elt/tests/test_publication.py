import os
import re
from datetime import datetime, timedelta, timezone

import psycopg
import pytest
from psycopg.conninfo import conninfo_to_dict

from mec_elt.publication import (
    ControlComparison,
    DataQualityError,
    PublicationBusy,
    ensure_publication_schema,
    publication_lease,
    publish,
)


DSN = os.getenv("MEC_ELT_TEST_DATABASE_URL")
pytestmark = pytest.mark.skipif(not DSN, reason="requires an isolated PostgreSQL database")


@pytest.fixture
def database():
    config = conninfo_to_dict(DSN)
    assert config.get("host") in {"127.0.0.1", "localhost", "::1"}
    assert re.fullmatch(r"mec_publication_test_[0-9a-f]{16}", config.get("dbname", ""))
    with psycopg.connect(DSN, autocommit=True) as conn:
        conn.execute("DROP SCHEMA IF EXISTS published CASCADE")
        conn.execute("DROP SCHEMA IF EXISTS ops CASCADE")
        for schema in ("candidate_test", "candidate_run_1", "candidate_run_2", "candidate_run_3"):
            conn.execute(f"DROP SCHEMA IF EXISTS {schema} CASCADE")
        conn.execute("DROP ROLE IF EXISTS analytics_bi")
        conn.execute("DROP ROLE IF EXISTS analytics_dbt")
        conn.execute("DROP ROLE IF EXISTS analytics_publisher")
        conn.execute("CREATE ROLE analytics_publisher NOLOGIN")
        conn.execute("CREATE ROLE analytics_dbt NOLOGIN")
        conn.execute("CREATE ROLE analytics_bi NOLOGIN")
        conn.execute("CREATE SCHEMA ops AUTHORIZATION analytics_publisher")
        conn.execute("CREATE SCHEMA published AUTHORIZATION analytics_publisher")
        for schema in ("candidate_run_1", "candidate_run_2", "candidate_run_3"):
            conn.execute(f"CREATE SCHEMA {schema} AUTHORIZATION analytics_dbt")
        conn.execute("SET ROLE analytics_dbt")
        for schema, marker in (
            ("candidate_run_1", "first"),
            ("candidate_run_2", "second"),
            ("candidate_run_3", "bad candidate"),
        ):
            conn.execute(f"CREATE TABLE {schema}.orders (marker text NOT NULL)")
            conn.execute(f"INSERT INTO {schema}.orders VALUES (%s)", (marker,))
            conn.execute(f"CREATE TABLE {schema}.summary (marker text NOT NULL)")
            conn.execute(f"INSERT INTO {schema}.summary VALUES (%s)", (marker,))
        conn.execute("RESET ROLE")
        for schema in ("candidate_run_1", "candidate_run_2", "candidate_run_3"):
            conn.execute(f"GRANT USAGE ON SCHEMA {schema} TO analytics_publisher")
            conn.execute(f"GRANT SELECT ON ALL TABLES IN SCHEMA {schema} TO analytics_publisher")
        conn.execute("SET ROLE analytics_publisher")
        ensure_publication_schema(conn)
        yield conn
        conn.execute("RESET ROLE")
        conn.execute("DROP SCHEMA published CASCADE")
        conn.execute("DROP SCHEMA ops CASCADE")
        for schema in ("candidate_run_1", "candidate_run_2", "candidate_run_3"):
            conn.execute(f"DROP SCHEMA {schema} CASCADE")
        conn.execute("DROP ROLE analytics_bi")
        conn.execute("DROP ROLE analytics_dbt")
        conn.execute("DROP ROLE analytics_publisher")


def controls(difference=0):
    return [ControlComparison("orders", 1, 1 - difference, difference, True)]


def publish_run(conn, run_id, cutoff, difference=0, cutoff_at=None):
    return publish(
        conn,
        run_id=run_id,
        cutoff_revision=cutoff,
        cutoff_at=cutoff_at or datetime(2026, 11, 27, tzinfo=timezone.utc),
        candidate_schema=f"candidate_run_{cutoff}",
        manifest={"source": "synthetic", "revision": cutoff},
        views={"orders": "orders", "summary": "summary"},
        comparisons=controls(difference),
    )


def test_atomic_publication_and_failed_quality_preserve_last_good(database):
    first = publish_run(database, "run-1", 1)
    assert first.version == "run-1"
    assert database.execute("SELECT marker FROM published.orders").fetchone() == ("first",)
    with pytest.raises(ValueError, match="candidate relation is missing"):
        publish(
            database,
            run_id="failed-switch",
            cutoff_revision=2,
            cutoff_at=datetime(2026, 11, 27, tzinfo=timezone.utc),
            candidate_schema="candidate_run_2",
            manifest={"source": "synthetic", "revision": 2},
            views={"orders": "orders", "summary": "not_found"},
            comparisons=controls(),
        )
    assert database.execute("SELECT marker FROM published.orders").fetchone() == ("first",)
    assert database.execute("SELECT current_version FROM published.status").fetchone() == ("run-1",)

    second = publish_run(database, "run-2", 2)
    assert second.version == "run-2"
    assert database.execute("SELECT marker FROM published.orders").fetchone() == ("second",)

    with pytest.raises(DataQualityError):
        publish_run(database, "run-3", 3, difference=1)

    assert database.execute("SELECT marker FROM published.orders").fetchone() == ("second",)
    state = database.execute(
        "SELECT current_version, stale, last_error FROM published.status"
    ).fetchone()
    assert state == ("run-2", True, "critical_control_mismatch")


def test_exact_same_cutoff_replay_is_idempotent(database):
    first = publish_run(database, "run-1", 1)
    replay = publish_run(database, "run-1", 1)
    assert replay.version == first.version
    assert replay.replayed
    retried = publish_run(database, "run-retry", 1)
    assert retried.version == first.version
    assert retried.replayed
    assert database.execute("SELECT count(*) FROM ops.publication_runs").fetchone() == (1,)
    assert database.execute("SELECT count(*) FROM ops.publication_events").fetchone() == (1,)


def test_replay_mismatch_and_candidate_identifier_rejected(database):
    publish_run(database, "run-1", 1)
    with pytest.raises(ValueError, match="different manifest"):
        publish(
            database,
            run_id="run-1",
            cutoff_revision=1,
            cutoff_at="2026-11-27T00:00:00Z",
            candidate_schema="candidate_run_1",
            manifest={"source": "changed"},
            views={"orders": "orders"},
            comparisons=controls(),
        )
    with pytest.raises(ValueError):
        publish(
            database,
            run_id="run-evil",
            cutoff_revision=2,
            cutoff_at="2026-11-27T00:00:00Z",
            candidate_schema='candidate_test"; DROP SCHEMA ops;--',
            manifest={},
            views={"orders": "orders"},
            comparisons=controls(),
        )
    assert database.execute("SELECT to_regnamespace('ops') IS NOT NULL").fetchone() == (True,)


def test_same_revision_new_snapshot_advances_freshness(database):
    publish_run(database, "run-1", 1)
    later = publish(
        database,
        run_id="new-snapshot",
        cutoff_revision=1,
        cutoff_at="2026-11-27T00:15:00Z",
        candidate_schema="candidate_run_2",
        manifest={"source": "synthetic", "revision": 1},
        views={"orders": "orders", "summary": "summary"},
        comparisons=controls(),
    )
    assert later.version == "new-snapshot"
    assert database.execute("SELECT current_version FROM published.status").fetchone() == (
        "new-snapshot",
    )


def test_advisory_lease_allows_only_one_active_publisher(database):
    with publication_lease(database):
        with psycopg.connect(DSN, autocommit=True) as other:
            with pytest.raises(PublicationBusy):
                with publication_lease(other, blocking=False):
                    pytest.fail("a concurrent publisher acquired the lease")
    with psycopg.connect(DSN, autocommit=True) as other:
        with publication_lease(other, blocking=False):
            assert other.execute("SELECT 1").fetchone() == (1,)


def test_ordinary_publish_and_backfill_cannot_overlap(database):
    with psycopg.connect(DSN, autocommit=True) as backfill:
        with publication_lease(database):
            with pytest.raises(PublicationBusy):
                with publication_lease(backfill, blocking=False):
                    pytest.fail("backfill acquired the active ordinary-publication lease")
        with publication_lease(backfill):
            with pytest.raises(PublicationBusy):
                with publication_lease(database, blocking=False):
                    pytest.fail("ordinary publication acquired the active backfill lease")


def test_bi_role_can_read_published_views_but_not_candidate_or_metadata(database):
    publish_run(database, "run-1", 1)
    database.execute("GRANT USAGE ON SCHEMA published TO analytics_bi")
    database.execute("GRANT SELECT ON ALL TABLES IN SCHEMA published TO analytics_bi")
    database.execute("SET ROLE analytics_bi")
    assert database.execute("SELECT marker FROM published.orders").fetchone() == ("first",)
    with pytest.raises(psycopg.errors.InsufficientPrivilege):
        database.execute("SELECT * FROM ops.publication_runs")
    with pytest.raises(psycopg.errors.InsufficientPrivilege):
        database.execute("SELECT * FROM candidate_run_1.orders")
    database.execute("RESET ROLE")


def test_source_cutoff_ages_without_new_pipeline_runs(database):
    old = datetime.now(timezone.utc) - timedelta(minutes=31)
    published = publish_run(database, "old-cutoff", 1, cutoff_at=old)
    assert published.version == "old-cutoff"
    assert database.execute(
        "SELECT stale, source_cutoff_at FROM published.status",
    ).fetchone() == (True, old)

    recent = datetime.now(timezone.utc)
    publish_run(database, "recent-cutoff", 2, cutoff_at=recent)
    assert database.execute(
        "SELECT stale, source_cutoff_at FROM published.status",
    ).fetchone() == (False, recent)
