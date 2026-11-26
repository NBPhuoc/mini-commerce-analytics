"""Operational merchant snapshot to immutable dbt candidate publication."""
from __future__ import annotations

import json
import os
import subprocess
import tempfile
from pathlib import Path
from uuid import uuid4

import psycopg
from psycopg import sql
from psycopg.conninfo import conninfo_to_dict
from psycopg.types.json import Jsonb

from mec_elt.extract import PROJECTIONS, extract_snapshot
from mec_elt.publication import ControlComparison, ensure_publication_schema, publication_lease, publish

VIEWS = {name: name for name in (
    "mart_daily_orders_cash", "mart_daily_delivered_sku", "mart_daily_cancellation_cohort"
)}
DBT_PROJECT = Path(__file__).resolve().parents[3] / "dbt"


def _json_default(value):
    if hasattr(value, "isoformat"):
        return value.isoformat()
    return str(value)


def _run_dbt(dsn: str, schema: str, run_id: str) -> None:
    settings = conninfo_to_dict(dsn)
    profile = {"mec_analytics": {"target": "pipeline", "outputs": {"pipeline": {
        "type": "postgres", "host": settings.get("host", "localhost"),
        "port": int(settings.get("port", 5432)), "user": settings["user"],
        "password": settings.get("password", ""), "dbname": settings["dbname"],
        "schema": schema, "threads": 1,
    }}}}
    with tempfile.TemporaryDirectory(prefix="mec-dbt-") as directory:
        root = Path(directory)
        (root / "profiles.yml").write_text(json.dumps(profile), encoding="utf-8")
        subprocess.run([
            "dbt", "build", "--project-dir", str(DBT_PROJECT), "--profiles-dir", directory,
            "--target-path", str(root / "target"), "--log-path", str(root / "logs"),
            "--vars", json.dumps({"candidate_run_id": run_id, "candidate_raw_schema": schema}),
        ], check=True)


def _create_raw(conn, schema: str, previous: str | None, snapshot) -> None:
    ident = sql.Identifier(schema)
    conn.execute(sql.SQL("CREATE SCHEMA {} ").format(ident))
    conn.execute(sql.SQL("CREATE TABLE {}.entities (entity text NOT NULL, source_id text NOT NULL, source_version bigint NOT NULL, source_revision bigint NOT NULL, is_deleted boolean NOT NULL, payload jsonb NOT NULL, PRIMARY KEY (entity, source_id))").format(ident))
    if previous:
        conn.execute(sql.SQL("INSERT INTO {}.entities SELECT * FROM {}.entities").format(ident, sql.Identifier(previous)))
    with conn.cursor() as cur:
        for entity, frame in snapshot.tables.items():
            for row in frame.to_dicts():
                cur.execute(sql.SQL("""INSERT INTO {}.entities VALUES (%s,%s,%s,%s,%s,%s)
                    ON CONFLICT (entity, source_id) DO UPDATE SET source_version=excluded.source_version,
                    source_revision=excluded.source_revision, is_deleted=excluded.is_deleted, payload=excluded.payload""").format(ident), (entity, row["source_id"], row["source_version"], row["source_revision"], row["is_deleted"], Jsonb(row, dumps=lambda obj: json.dumps(obj, default=_json_default))))
    # A complete candidate is derived from the immutable safe projection rows.
    definitions = {
        "orders": ("order", "source_id AS order_id, (payload->>'created_at')::timestamptz AS placed_at, (payload->>'completed_at')::timestamptz AS delivered_at, payload->>'status' AS state, payload->>'payment_method' AS payment_method, (payload->>'total_vnd')::bigint AS total_vnd"),
        "order_lines": ("order_line", "source_id AS line_id, payload->>'order_id' AS order_id, payload->>'sku_id' AS sku_id, payload->>'product_name' AS sku_name, payload->>'category_id' AS category_id, payload->>'category_name' AS category_name, (payload->>'quantity')::bigint AS quantity, (payload->>'line_total_vnd')::bigint AS line_subtotal_vnd"),
        "receipts": ("receipt", "source_id AS receipt_id, payload->>'order_id' AS order_id, (payload->>'confirmed_at')::timestamptz AS confirmed_at, (payload->>'amount_vnd')::bigint AS amount_vnd, payload->>'disposition' AS disposition"),
        "refunds": ("refund", "source_id AS refund_id, payload->>'receipt_id' AS receipt_id, (payload->>'confirmed_at')::timestamptz AS confirmed_at, (payload->>'amount_vnd')::bigint AS amount_vnd"),
    }
    for table, (entity, columns) in definitions.items():
        conn.execute(sql.SQL("CREATE TABLE {}.{} AS SELECT %s::text AS run_id, " + columns + " FROM {}.entities WHERE entity = %s AND NOT is_deleted").format(ident, sql.Identifier(table), ident), (schema, entity))


def _comparisons(conn, schema: str, controls: dict) -> list[ControlComparison]:
    comparisons = []
    for entity, expected in controls.items():
        sums = PROJECTIONS[entity].sums
        expressions = [sql.SQL("count(*)")]
        expressions.extend(sql.SQL("coalesce(sum((payload->>{})::numeric),0)").format(sql.Literal(field)) for field in sums)
        query = sql.SQL("SELECT {} FROM {}.entities WHERE entity = %s AND NOT is_deleted").format(sql.SQL(", ").join(expressions), sql.Identifier(schema))
        actual = conn.execute(query, (entity,)).fetchone()
        for key, value in zip(("row_count", *(f"{field}_sum" for field in sums)), actual, strict=True):
            source = expected[key]
            candidate = int(value)
            comparisons.append(ControlComparison(f"{entity}.{key}", source, candidate, source - candidate))
    # Compare source controls to dbt's selected models, not only the staging rows.
    for entity, model, measures in (
        ("order", "candidate_orders", {"total_vnd": "total_vnd"}),
        ("order_line", "candidate_order_lines", {"quantity": "quantity", "line_total_vnd": "line_subtotal_vnd"}),
        ("receipt", "candidate_receipts", {"amount_vnd": "amount_vnd"}),
        ("refund", "candidate_refunds", {"amount_vnd": "amount_vnd"}),
    ):
        expressions = [sql.SQL("count(*)")] + [sql.SQL("coalesce(sum({}),0)").format(sql.Identifier(col)) for col in measures.values()]
        actual = conn.execute(sql.SQL("SELECT {} FROM {}.{}").format(sql.SQL(", ").join(expressions), sql.Identifier(schema), sql.Identifier(model))).fetchone()
        for key, value in zip(("row_count", *(f"{field}_sum" for field in measures)), actual, strict=True):
            source = controls[entity][key]
            candidate = int(value)
            comparisons.append(ControlComparison(f"dbt.{entity}.{key}", source, candidate, source - candidate))
    return comparisons


def run_pipeline(*, full_refresh: bool = False) -> str:
    """Extract one source snapshot and publish only reconciled complete candidates."""
    source_dsn = os.environ["MEC_MERCHANT_EXTRACT_DSN"]
    dbt_dsn = os.environ["MEC_ANALYTICS_DBT_DSN"]
    publisher_dsn = os.environ["MEC_ANALYTICS_PUBLISHER_DSN"]
    secret = os.environ["MEC_CUSTOMER_HMAC_KEY"].encode()
    run_id = "run_" + uuid4().hex
    schema = "candidate_" + run_id
    with psycopg.connect(publisher_dsn, autocommit=True) as publisher:
        with publication_lease(publisher, blocking=False):
            ensure_publication_schema(publisher)
            try:
                current = publisher.execute("SELECT r.candidate_schema, r.cutoff_revision FROM ops.publication_runs r JOIN ops.publication_state s ON s.current_version=r.run_id WHERE s.singleton").fetchone()
                previous = None if full_refresh or not current else current[0]
                since = current[1] if previous else None
                with psycopg.connect(source_dsn) as source:
                    snapshot = extract_snapshot(source, customer_hmac_key=secret, since_revision=since)
                with psycopg.connect(dbt_dsn, autocommit=True) as db:
                    with db.transaction():
                        _create_raw(db, schema, previous, snapshot)
                    _run_dbt(dbt_dsn, schema, schema)
                    # Marts must not depend on mutable dbt views after publication.
                    with db.transaction():
                        for name in VIEWS:
                            db.execute(sql.SQL("CREATE TABLE {}.{} AS SELECT * FROM {}.{}").format(sql.Identifier(schema), sql.Identifier(name + "_materialized"), sql.Identifier(schema), sql.Identifier(name)))
                        comparisons = _comparisons(db, schema, snapshot.controls)
                        db.execute(sql.SQL("GRANT USAGE ON SCHEMA {} TO analytics_publisher").format(sql.Identifier(schema)))
                        db.execute(sql.SQL("GRANT SELECT ON ALL TABLES IN SCHEMA {} TO analytics_publisher").format(sql.Identifier(schema)))
                result = publish(publisher, run_id=run_id, cutoff_revision=snapshot.cutoff_revision,
                    cutoff_at=snapshot.snapshot_at, candidate_schema=schema,
                    manifest={"since_revision": since, "mode": "full" if previous is None else "incremental", "source_controls": snapshot.controls, "history": "only retained source snapshots; inventory before first successful run unavailable"},
                    views={name: name + "_materialized" for name in VIEWS}, comparisons=comparisons)
                return result.version
            except Exception:
                publisher.execute("UPDATE ops.publication_state SET stale=true, last_error='pipeline_failed' WHERE singleton")
                raise
