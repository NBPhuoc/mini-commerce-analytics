"""Read-only, repeatable-read extraction from merchant safe projections."""

from __future__ import annotations

import hashlib
import hmac
from dataclasses import dataclass
from datetime import datetime
from typing import Any

import polars as pl


@dataclass(frozen=True)
class Projection:
    name: str
    key: str
    version: str | None
    columns: tuple[str, ...]
    sums: tuple[str, ...] = ()


# Every identifier and selected field below is an explicit merchant extractor view.
PROJECTIONS = {
    "customer": Projection(
        "customer_projection", "id", "version", ("id", "registered_at", "status", "version")
    ),
    "category": Projection(
        "category_projection",
        "id",
        "version",
        ("id", "status", "version", "created_at", "updated_at", "category_name"),
    ),
    "product": Projection(
        "product_projection",
        "id",
        "version",
        ("id", "category_id", "status", "version", "created_at", "updated_at", "product_name"),
    ),
    "sku": Projection(
        "sku_projection",
        "id",
        "version",
        (
            "id",
            "product_id",
            "price_vnd",
            "status",
            "version",
            "created_at",
            "updated_at",
            "sku_code",
        ),
    ),
    "inventory_balance": Projection(
        "inventory_balance_projection",
        "sku_id",
        "version",
        (
            "sku_id",
            "physical",
            "reserved",
            "available",
            "version",
            "updated_at",
            "low_stock_threshold",
        ),
        ("physical", "reserved", "available"),
    ),
    "stock_movement": Projection(
        "stock_movement_projection",
        "id",
        "balance_version",
        (
            "id",
            "sku_id",
            "effect_type",
            "effect_ref",
            "delta_physical",
            "delta_reserved",
            "physical_after",
            "reserved_after",
            "balance_version",
            "occurred_at",
        ),
        ("delta_physical", "delta_reserved"),
    ),
    "order": Projection(
        "order_projection",
        "id",
        "version",
        (
            "id",
            "account_id",
            "status",
            "payment_method",
            "subtotal_vnd",
            "shipping_fee_vnd",
            "total_vnd",
            "version",
            "created_at",
            "updated_at",
            "payment_deadline",
            "confirmed_at",
            "completed_at",
            "cancelled_at",
            "expired_at",
        ),
        ("subtotal_vnd", "shipping_fee_vnd", "total_vnd"),
    ),
    "order_line": Projection(
        "order_line_projection",
        "id",
        None,
        (
            "id",
            "order_id",
            "sku_id",
            "product_id",
            "category_id",
            "quantity",
            "unit_price_vnd",
            "line_total_vnd",
            "product_name",
            "category_name",
            "sku_code",
        ),
        ("quantity", "line_total_vnd"),
    ),
    "receipt": Projection(
        "receipt_projection",
        "id",
        None,
        (
            "id",
            "obligation_id",
            "amount_vnd",
            "currency",
            "disposition",
            "confirmed_at",
            "order_id",
        ),
        ("amount_vnd",),
    ),
    "refund": Projection(
        "refund_projection",
        "id",
        None,
        ("id", "receipt_id", "amount_vnd", "currency", "confirmed_at"),
        ("amount_vnd",),
    ),
    "shipment": Projection(
        "shipment_projection",
        "id",
        "version",
        (
            "id",
            "order_id",
            "status",
            "handed_over_at",
            "delivered_at",
            "version",
            "created_at",
            "updated_at",
        ),
    ),
}

# Independent source aggregates, each at its own Vietnam business-day grain.
# The matching candidate queries are deliberately defined separately in pipeline.py.
DAILY_CONTROLS = {
    "placed": """SELECT (created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date,
        count(*), coalesce(sum(total_vnd), 0)
        FROM merchant.order_projection GROUP BY 1""",
    "delivered": """SELECT (completed_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date,
        count(*), coalesce(sum(total_vnd), 0)
        FROM merchant.order_projection WHERE completed_at IS NOT NULL GROUP BY 1""",
    "placed_lines": """SELECT (o.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date,
        count(*), coalesce(sum(l.quantity), 0), coalesce(sum(l.line_total_vnd), 0)
        FROM merchant.order_line_projection l JOIN merchant.order_projection o ON o.id = l.order_id GROUP BY 1""",
    "delivered_lines": """SELECT (o.completed_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date,
        count(*), coalesce(sum(l.quantity), 0), coalesce(sum(l.line_total_vnd), 0)
        FROM merchant.order_line_projection l JOIN merchant.order_projection o ON o.id = l.order_id
        WHERE o.completed_at IS NOT NULL GROUP BY 1""",
    "receipts": """SELECT (confirmed_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date,
        count(*), coalesce(sum(amount_vnd), 0) FROM merchant.receipt_projection GROUP BY 1""",
    "refunds": """SELECT (confirmed_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date,
        count(*), coalesce(sum(amount_vnd), 0) FROM merchant.refund_projection GROUP BY 1""",
    "shipments": """SELECT (created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date,
        count(*) FROM merchant.shipment_projection GROUP BY 1""",
    "delivered_shipments": """SELECT (delivered_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date,
        count(*) FROM merchant.shipment_projection WHERE delivered_at IS NOT NULL GROUP BY 1""",
}
DAILY_METRICS = {
    "placed": ("count", "total_vnd"),
    "delivered": ("count", "total_vnd"),
    "placed_lines": ("count", "quantity", "merchandise_vnd"),
    "delivered_lines": ("count", "quantity", "merchandise_vnd"),
    "receipts": ("count", "amount_vnd"),
    "refunds": ("count", "amount_vnd"),
    "shipments": ("count",),
    "delivered_shipments": ("count",),
}


def _daily_controls(cursor: Any, batch_size: int) -> dict[str, dict[str, dict[str, int]]]:
    controls = {}
    for name, query in DAILY_CONTROLS.items():
        cursor.execute(query)
        rows = []
        while batch := cursor.fetchmany(batch_size):
            rows.extend(batch)
        controls[name] = {
            str(day): dict(zip(DAILY_METRICS[name], map(int, values), strict=True))
            for day, *values in rows
        }
    return controls


@dataclass(frozen=True)
class ExtractedSnapshot:
    cutoff_revision: int
    snapshot_at: datetime
    since_revision: int | None
    tables: dict[str, pl.DataFrame]
    controls: dict[str, dict[str, int]]
    daily_controls: dict[str, dict[str, dict[str, int]]]


def _description_names(cursor: Any) -> list[str]:
    return [getattr(column, "name", column[0]) for column in cursor.description]


def _rows(cursor: Any, batch_size: int) -> list[dict[str, Any]]:
    names = _description_names(cursor)
    result = []
    while batch := cursor.fetchmany(batch_size):
        result.extend(dict(zip(names, row, strict=True)) for row in batch)
    return result


def _version(projection: Projection, row: dict[str, Any]) -> int:
    if row.get("is_deleted"):
        return int(row["journal_version"])
    return int(row[projection.version]) if projection.version else 1


def _customer_key(key: str, secret: bytes) -> str:
    return hmac.new(secret, key.encode("utf-8"), hashlib.sha256).hexdigest()


def _frame(projection: Projection, records: list[dict[str, Any]], secret: bytes) -> pl.DataFrame:
    normalized = []
    for record in records:
        source_key = str(record[projection.key])
        fields = {
            column: record.get(column) for column in projection.columns if column != projection.key
        }
        if "account_id" in fields and fields["account_id"] is not None:
            fields["account_id"] = _customer_key(str(fields["account_id"]), secret)
        normalized.append(
            {
                **fields,
                "source_id": _customer_key(source_key, secret)
                if projection.name == "customer_projection"
                else source_key,
                "source_version": _version(projection, record),
                "is_deleted": bool(record.get("is_deleted", False)),
                "source_revision": int(record.get("source_revision", 0)),
            }
        )
    if not normalized:
        return pl.DataFrame(
            schema={
                **{column: pl.Null for column in projection.columns if column != projection.key},
                "source_id": pl.String,
                "source_version": pl.Int64,
                "is_deleted": pl.Boolean,
                "source_revision": pl.Int64,
            }
        )
    return pl.DataFrame(normalized, infer_schema_length=None).sort("source_id")


def _select(projection: Projection, columns: tuple[str, ...], condition: str) -> str:
    selected = ", ".join(columns)
    return f"SELECT {selected} FROM merchant.{projection.name} WHERE {condition}"


def _snapshot_rows(cursor: Any, projection: Projection, batch_size: int) -> list[dict[str, Any]]:
    key = projection.key
    after = ""
    result: list[dict[str, Any]] = []
    while True:
        cursor.execute(
            f"{_select(projection, projection.columns, f'{key}::text > %s')} "
            f"ORDER BY {key}::text LIMIT %s",
            (after, batch_size),
        )
        batch = _rows(cursor, batch_size)
        if not batch:
            return result
        result.extend(batch)
        after = str(batch[-1][key])


def _window_rows(
    cursor: Any, projection: Projection, start: int, cutoff: int, batch_size: int
) -> list[dict[str, Any]]:
    changed: list[dict[str, Any]] = []
    entity = next(name for name, item in PROJECTIONS.items() if item is projection)
    # The balance projection joins the SKU's threshold, which can change
    # without an inventory balance version change.
    relevant_entities = {entity, "sku"} if entity == "inventory_balance" else {entity}
    journal_cursor: tuple[int, str, str] | None = None
    while True:
        if journal_cursor is None:
            cursor.execute(
                "SELECT revision, entity, entity_key, version, op "
                "FROM merchant.change_journal_projection "
                "WHERE revision > %s AND revision <= %s "
                "ORDER BY revision, entity, entity_key LIMIT %s",
                (start, cutoff, batch_size),
            )
        else:
            cursor.execute(
                "SELECT revision, entity, entity_key, version, op "
                "FROM merchant.change_journal_projection "
                "WHERE (revision, entity, entity_key) > (%s, %s, %s) AND revision <= %s "
                "ORDER BY revision, entity, entity_key LIMIT %s",
                (*journal_cursor, cutoff, batch_size),
            )
        entries = _rows(cursor, batch_size)
        if not entries:
            break
        journal_cursor = (entries[-1]["revision"], entries[-1]["entity"], entries[-1]["entity_key"])
        keys = [entry["entity_key"] for entry in entries if entry["entity"] in relevant_entities]
        if not keys:
            continue
        cursor.execute(
            _select(projection, projection.columns, f"{projection.key}::text = ANY(%s)"), (keys,)
        )
        rows = {str(row[projection.key]): row for row in _rows(cursor, batch_size)}
        for entry in entries:
            if entry["entity"] not in relevant_entities:
                continue
            row = rows.get(entry["entity_key"])
            changed.append(
                {
                    **(row or {projection.key: entry["entity_key"]}),
                    "source_revision": entry["revision"],
                    "journal_version": entry["version"],
                    "is_deleted": row is None,
                }
            )
    # For update streams, keep the latest visible change for each identity.
    latest = {str(row[projection.key]): row for row in changed}
    return list(latest.values())


def _controls(cursor: Any, batch_size: int) -> dict[str, dict[str, int]]:
    controls: dict[str, dict[str, int]] = {}
    for entity, projection in PROJECTIONS.items():
        expressions = ["count(*) AS row_count"]
        expressions.extend(
            f"coalesce(sum({column}), 0) AS {column}_sum" for column in projection.sums
        )
        cursor.execute(f"SELECT {', '.join(expressions)} FROM merchant.{projection.name}")
        row = _rows(cursor, batch_size)[0]
        controls[entity] = {key: int(value) for key, value in row.items()}
    return controls


def extract_snapshot(
    connection: Any,
    *,
    customer_hmac_key: bytes,
    batch_size: int = 1000,
    since_revision: int | None = None,
) -> ExtractedSnapshot:
    """Read one full snapshot or journal window and same-snapshot controls.

    A window contains changed current rows and explicit tombstones; callers must
    merge it with their prior complete state. Publication and cursor advancement
    are deliberately outside this source-only seam.
    """
    if not customer_hmac_key:
        raise ValueError("customer_hmac_key must not be empty")
    if batch_size < 1:
        raise ValueError("batch_size must be positive")
    if since_revision is not None and since_revision < 0:
        raise ValueError("since_revision must be nonnegative")

    with connection.transaction():
        with connection.cursor() as cursor:
            cursor.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
            cursor.execute("SET LOCAL TIME ZONE 'UTC'")
            cursor.execute(
                "SELECT coalesce(max(revision), 0), transaction_timestamp() "
                "FROM merchant.change_journal_projection"
            )
            cutoff_revision, snapshot_at = cursor.fetchone()
            if since_revision is not None and since_revision > cutoff_revision:
                raise ValueError("since_revision is newer than the visible cutoff")
            tables: dict[str, pl.DataFrame] = {}
            for entity, projection in PROJECTIONS.items():
                records = (
                    _snapshot_rows(cursor, projection, batch_size)
                    if since_revision is None
                    else _window_rows(
                        cursor, projection, since_revision, cutoff_revision, batch_size
                    )
                )
                for row in records:
                    row.setdefault("source_revision", cutoff_revision)
                    if row.get("is_deleted") and projection.version:
                        row[projection.version] = row["journal_version"]
                tables[entity] = _frame(projection, records, customer_hmac_key)
            controls = _controls(cursor, batch_size)
            daily_controls = _daily_controls(cursor, batch_size)
    return ExtractedSnapshot(
        cutoff_revision, snapshot_at, since_revision, tables, controls, daily_controls
    )
