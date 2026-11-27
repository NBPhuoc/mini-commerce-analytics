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

from mec_elt.extract import DAILY_METRICS, PROJECTIONS, extract_snapshot
from mec_elt.tracing import emit_snapshot_span
from mec_elt.publication import (
    ControlComparison,
    ensure_publication_schema,
    publication_lease,
    publish,
)

VIEWS = {
    name: name
    for name in (
        "mart_daily_orders_cash",
        "mart_daily_delivered_sku",
        "mart_daily_cancellation_cohort",
        "mart_customers_daily",
        "mart_inventory",
    )
}
DBT_PROJECT = Path(__file__).resolve().parents[3] / "dbt"


def _json_default(value):
    if hasattr(value, "isoformat"):
        return value.isoformat()
    return str(value)


def _run_dbt(dsn: str, schema: str, run_id: str) -> None:
    settings = conninfo_to_dict(dsn)
    profile = {
        "mec_analytics": {
            "target": "pipeline",
            "outputs": {
                "pipeline": {
                    "type": "postgres",
                    "host": settings.get("host", "localhost"),
                    "port": int(settings.get("port", 5432)),
                    "user": settings["user"],
                    "password": settings.get("password", ""),
                    "dbname": settings["dbname"],
                    "schema": schema,
                    "threads": 1,
                }
            },
        }
    }
    with tempfile.TemporaryDirectory(prefix="mec-dbt-") as directory:
        root = Path(directory)
        (root / "profiles.yml").write_text(json.dumps(profile), encoding="utf-8")
        subprocess.run(
            [
                "dbt",
                "build",
                "--project-dir",
                str(DBT_PROJECT),
                "--profiles-dir",
                directory,
                "--target-path",
                str(root / "target"),
                "--log-path",
                str(root / "logs"),
                "--vars",
                json.dumps({"candidate_run_id": run_id, "candidate_raw_schema": schema}),
            ],
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )


def _create_raw(
    conn, schema: str, previous: str | None, snapshot, history: str | None = None
) -> None:
    ident = sql.Identifier(schema)
    conn.execute(sql.SQL("CREATE SCHEMA {} ").format(ident))
    conn.execute(
        sql.SQL(
            "CREATE TABLE {}.entities (entity text NOT NULL, source_id text NOT NULL, source_version bigint NOT NULL, source_revision bigint NOT NULL, is_deleted boolean NOT NULL, payload jsonb NOT NULL, PRIMARY KEY (entity, source_id))"
        ).format(ident)
    )
    if previous:
        conn.execute(
            sql.SQL("INSERT INTO {}.entities SELECT * FROM {}.entities").format(
                ident, sql.Identifier(previous)
            )
        )
    with conn.cursor() as cur:
        for entity, frame in snapshot.tables.items():
            for row in frame.to_dicts():
                cur.execute(
                    sql.SQL("""INSERT INTO {}.entities VALUES (%s,%s,%s,%s,%s,%s)
                    ON CONFLICT (entity, source_id) DO UPDATE SET source_version=excluded.source_version,
                    source_revision=excluded.source_revision, is_deleted=excluded.is_deleted, payload=excluded.payload""").format(
                        ident
                    ),
                    (
                        entity,
                        row["source_id"],
                        row["source_version"],
                        row["source_revision"],
                        row["is_deleted"],
                        Jsonb(row, dumps=lambda obj: json.dumps(obj, default=_json_default)),
                    ),
                )
    # A complete candidate is derived from the immutable safe projection rows.
    definitions = {
        "orders": (
            "order",
            "source_id AS order_id, payload->>'account_id' AS customer_id, (payload->>'created_at')::timestamptz AS placed_at, (payload->>'completed_at')::timestamptz AS delivered_at, payload->>'status' AS state, payload->>'payment_method' AS payment_method, (payload->>'total_vnd')::bigint AS total_vnd",
        ),
        "order_lines": (
            "order_line",
            "source_id AS line_id, payload->>'order_id' AS order_id, payload->>'sku_id' AS sku_id, payload->>'product_name' AS sku_name, payload->>'category_id' AS category_id, payload->>'category_name' AS category_name, (payload->>'quantity')::bigint AS quantity, (payload->>'line_total_vnd')::bigint AS line_subtotal_vnd",
        ),
        "receipts": (
            "receipt",
            "source_id AS receipt_id, payload->>'order_id' AS order_id, (payload->>'confirmed_at')::timestamptz AS confirmed_at, (payload->>'amount_vnd')::bigint AS amount_vnd, payload->>'disposition' AS disposition",
        ),
        "refunds": (
            "refund",
            "source_id AS refund_id, payload->>'receipt_id' AS receipt_id, (payload->>'confirmed_at')::timestamptz AS confirmed_at, (payload->>'amount_vnd')::bigint AS amount_vnd",
        ),
        "customers": (
            "customer",
            "source_id AS customer_id, (payload->>'registered_at')::timestamptz AS registered_at, payload->>'status' AS status",
        ),
        "shipments": (
            "shipment",
            "source_id AS shipment_id, payload->>'order_id' AS order_id, payload->>'status' AS state, (payload->>'created_at')::timestamptz AS created_at, (payload->>'delivered_at')::timestamptz AS delivered_at",
        ),
    }
    for table, (entity, columns) in definitions.items():
        conn.execute(
            sql.SQL(
                "CREATE TABLE {}.{} AS SELECT %s::text AS run_id, "
                + columns
                + " FROM {}.entities WHERE entity = %s AND NOT is_deleted"
            ).format(ident, sql.Identifier(table), ident),
            (schema, entity),
        )
    conn.execute(
        sql.SQL("""CREATE TABLE {}.inventory_cutoffs (
        run_id text NOT NULL, cutoff_revision bigint NOT NULL, cutoff_at timestamptz PRIMARY KEY)""").format(
            ident
        )
    )
    conn.execute(
        sql.SQL("""CREATE TABLE {}.inventory_snapshots (
        run_id text NOT NULL, cutoff_revision bigint NOT NULL, cutoff_at timestamptz NOT NULL,
        sku_id text NOT NULL, physical bigint NOT NULL, reserved bigint NOT NULL,
        available bigint NOT NULL, low_stock_threshold bigint NOT NULL,
        PRIMARY KEY (cutoff_at, sku_id))""").format(ident)
    )
    # Older publications predate inventory history; do not invent their balances.
    has_history = (
        history
        and conn.execute("SELECT to_regclass(%s)", (history + ".inventory_cutoffs",)).fetchone()[0]
    )
    if has_history:
        for table, columns in (
            ("inventory_cutoffs", "cutoff_revision, cutoff_at"),
            (
                "inventory_snapshots",
                "cutoff_revision, cutoff_at, sku_id, physical, reserved, available, low_stock_threshold",
            ),
        ):
            conn.execute(
                sql.SQL("INSERT INTO {}.{} SELECT %s, " + columns + " FROM {}.{}").format(
                    ident, sql.Identifier(table), sql.Identifier(history), sql.Identifier(table)
                ),
                (schema,),
            )
    conn.execute(
        sql.SQL("INSERT INTO {}.inventory_cutoffs VALUES (%s, %s, %s)").format(ident),
        (schema, snapshot.cutoff_revision, snapshot.snapshot_at),
    )
    conn.execute(
        sql.SQL("""INSERT INTO {}.inventory_snapshots
        SELECT %s, %s, %s, source_id, (payload->>'physical')::bigint,
        (payload->>'reserved')::bigint, (payload->>'available')::bigint,
        (payload->>'low_stock_threshold')::bigint
        FROM {}.entities WHERE entity='inventory_balance' AND NOT is_deleted""").format(
            ident, ident
        ),
        (schema, snapshot.cutoff_revision, snapshot.snapshot_at),
    )


DAILY_QUERIES = {
    "placed": "SELECT (placed_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, count(*), coalesce(sum(total_vnd),0) FROM {s}.candidate_orders GROUP BY 1",
    "delivered": "SELECT (delivered_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, count(*), coalesce(sum(total_vnd),0) FROM {s}.candidate_orders WHERE delivered_at IS NOT NULL GROUP BY 1",
    "placed_lines": "SELECT (o.placed_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, count(*), coalesce(sum(l.quantity),0), coalesce(sum(l.line_subtotal_vnd),0) FROM {s}.candidate_order_lines l JOIN {s}.candidate_orders o USING (order_id) GROUP BY 1",
    "delivered_lines": "SELECT (o.delivered_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, count(*), coalesce(sum(l.quantity),0), coalesce(sum(l.line_subtotal_vnd),0) FROM {s}.candidate_order_lines l JOIN {s}.candidate_orders o USING (order_id) WHERE o.delivered_at IS NOT NULL GROUP BY 1",
    "receipts": "SELECT (confirmed_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, count(*), coalesce(sum(amount_vnd),0) FROM {s}.candidate_receipts GROUP BY 1",
    "refunds": "SELECT (confirmed_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, count(*), coalesce(sum(amount_vnd),0) FROM {s}.candidate_refunds GROUP BY 1",
    "shipments": "SELECT (created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, count(*) FROM {s}.candidate_shipments GROUP BY 1",
    "delivered_shipments": "SELECT (delivered_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, count(*) FROM {s}.candidate_shipments WHERE delivered_at IS NOT NULL GROUP BY 1",
}


def _daily_comparisons(conn, schema: str, controls: dict) -> list[ControlComparison]:
    comparisons = []
    for name, query in DAILY_QUERIES.items():
        rows = conn.execute(sql.SQL(query).format(s=sql.Identifier(schema))).fetchall()
        candidate = {
            str(day): dict(zip(DAILY_METRICS[name], map(int, values), strict=True))
            for day, *values in rows
        }
        source = controls[name]
        for day in sorted(source.keys() | candidate.keys()):
            for metric in DAILY_METRICS[name]:
                expected = source.get(day, {}).get(metric, 0)
                actual = candidate.get(day, {}).get(metric, 0)
                comparisons.append(
                    ControlComparison(
                        f"day.{name}.{day}.{metric}", expected, actual, expected - actual
                    )
                )
    return comparisons


def _comparisons(conn, schema: str, controls: dict) -> list[ControlComparison]:
    comparisons = []
    for entity, expected in controls.items():
        sums = PROJECTIONS[entity].sums
        expressions = [sql.SQL("count(*)")]
        expressions.extend(
            sql.SQL("coalesce(sum((payload->>{})::numeric),0)").format(sql.Literal(field))
            for field in sums
        )
        query = sql.SQL("SELECT {} FROM {}.entities WHERE entity = %s AND NOT is_deleted").format(
            sql.SQL(", ").join(expressions), sql.Identifier(schema)
        )
        actual = conn.execute(query, (entity,)).fetchone()
        for key, value in zip(
            ("row_count", *(f"{field}_sum" for field in sums)), actual, strict=True
        ):
            source = expected[key]
            candidate = int(value)
            comparisons.append(
                ControlComparison(f"{entity}.{key}", source, candidate, source - candidate)
            )
    # Compare source controls to dbt's selected models, not only the staging rows.
    for entity, model, measures in (
        ("order", "candidate_orders", {"total_vnd": "total_vnd"}),
        (
            "order_line",
            "candidate_order_lines",
            {"quantity": "quantity", "line_total_vnd": "line_subtotal_vnd"},
        ),
        ("receipt", "candidate_receipts", {"amount_vnd": "amount_vnd"}),
        ("refund", "candidate_refunds", {"amount_vnd": "amount_vnd"}),
    ):
        expressions = [sql.SQL("count(*)")] + [
            sql.SQL("coalesce(sum({}),0)").format(sql.Identifier(col)) for col in measures.values()
        ]
        actual = conn.execute(
            sql.SQL("SELECT {} FROM {}.{}").format(
                sql.SQL(", ").join(expressions), sql.Identifier(schema), sql.Identifier(model)
            )
        ).fetchone()
        for key, value in zip(
            ("row_count", *(f"{field}_sum" for field in measures)), actual, strict=True
        ):
            source = controls[entity][key]
            candidate = int(value)
            comparisons.append(
                ControlComparison(f"dbt.{entity}.{key}", source, candidate, source - candidate)
            )
    return comparisons


def run_pipeline(*, full_refresh: bool = False, dagster_run_id: str | None = None) -> str:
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
                current = publisher.execute(
                    "SELECT r.candidate_schema, r.cutoff_revision FROM ops.publication_runs r JOIN ops.publication_state s ON s.current_version=r.run_id WHERE s.singleton"
                ).fetchone()
                previous = None if full_refresh or not current else current[0]
                since = current[1] if previous else None
                with psycopg.connect(source_dsn) as source:
                    snapshot = extract_snapshot(
                        source, customer_hmac_key=secret, since_revision=since
                    )
                with psycopg.connect(dbt_dsn, autocommit=True) as db:
                    with db.transaction():
                        _create_raw(db, schema, previous, snapshot, current[0] if current else None)
                    _run_dbt(dbt_dsn, schema, schema)
                    # Marts must not depend on mutable dbt views after publication.
                    with db.transaction():
                        for name in VIEWS:
                            db.execute(
                                sql.SQL("CREATE TABLE {}.{} AS SELECT * FROM {}.{}").format(
                                    sql.Identifier(schema),
                                    sql.Identifier(name + "_materialized"),
                                    sql.Identifier(schema),
                                    sql.Identifier(name),
                                )
                            )
                        comparisons = _comparisons(db, schema, snapshot.controls)
                        comparisons.extend(_daily_comparisons(db, schema, snapshot.daily_controls))
                        db.execute(
                            sql.SQL("GRANT USAGE ON SCHEMA {} TO analytics_publisher").format(
                                sql.Identifier(schema)
                            )
                        )
                        db.execute(
                            sql.SQL(
                                "GRANT SELECT ON ALL TABLES IN SCHEMA {} TO analytics_publisher"
                            ).format(sql.Identifier(schema))
                        )
                result = publish(
                    publisher,
                    run_id=run_id,
                    cutoff_revision=snapshot.cutoff_revision,
                    cutoff_at=snapshot.snapshot_at,
                    candidate_schema=schema,
                    manifest={
                        "since_revision": since,
                        "mode": "full" if previous is None else "incremental",
                        "source_controls": snapshot.controls,
                        "daily_controls": snapshot.daily_controls,
                        "history": "only retained successful snapshots; inventory before first successful run unavailable",
                        "dagster_run_id": dagster_run_id,
                    },
                    views={name: name + "_materialized" for name in VIEWS},
                    comparisons=comparisons,
                )
            except Exception:
                publisher.execute(
                    "UPDATE ops.publication_state SET stale=true, last_error='pipeline_failed' WHERE singleton"
                )
                raise
    emit_snapshot_span(snapshot, dagster_run_id)
    return result.version
