from contextlib import contextmanager
from datetime import datetime, timezone

import pytest

from mec_elt.extract import PROJECTIONS, extract_snapshot


class FixtureCursor:
    """Small fixture of the documented safe merchant views, not base tables."""

    def __init__(self):
        self.description = []
        self.rows = []
        self.statements = []
        self.data = {
            "change_journal_projection": [
                (1, "customer", "00000000-0000-0000-0000-000000000001", 2, "upsert"),
                (2, "order", "00000000-0000-0000-0000-000000000002", 3, "upsert"),
                (3, "customer", "00000000-0000-0000-0000-000000000003", 4, "upsert"),
            ],
            "customer_projection": [
                (
                    "00000000-0000-0000-0000-000000000001",
                    datetime(2026, 1, 1, tzinfo=timezone.utc),
                    "ACTIVE",
                    2,
                )
            ],
            "order_projection": [
                (
                    "00000000-0000-0000-0000-000000000002",
                    "00000000-0000-0000-0000-000000000001",
                    "COMPLETED",
                    "ONLINE_MOCK",
                    200000,
                    20000,
                    220000,
                    3,
                    datetime(2026, 1, 1, tzinfo=timezone.utc),
                    datetime(2026, 1, 2, tzinfo=timezone.utc),
                    datetime(2026, 1, 1, tzinfo=timezone.utc),
                    datetime(2026, 1, 1, tzinfo=timezone.utc),
                    datetime(2026, 1, 2, tzinfo=timezone.utc),
                    None,
                    None,
                )
            ],
            "order_line_projection": [],
            "category_projection": [],
            "product_projection": [],
            "sku_projection": [],
            "inventory_balance_projection": [],
            "stock_movement_projection": [],
            "receipt_projection": [],
            "refund_projection": [],
            "shipment_projection": [],
        }
        self.views = {item.name: item for item in PROJECTIONS.values()}

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def execute(self, sql, params=()):
        self.statements.append((sql, params))
        if sql.startswith("SET "):
            return
        if "AT TIME ZONE 'Asia/Ho_Chi_Minh'" in sql:
            self.rows = []
            return
        if "coalesce(max(revision)" in sql:
            self.description = [("max",), ("transaction_timestamp",)]
            self.rows = [(3, datetime(2026, 1, 2, tzinfo=timezone.utc))]
            return
        if "FROM merchant.change_journal_projection" in sql:
            start = params[0]
            cutoff = params[1] if len(params) == 3 else params[3]
            after = None if len(params) == 3 else tuple(params[:3])
            entries = [
                row
                for row in self.data["change_journal_projection"]
                if row[0] <= cutoff and (row[:3] > after if after else row[0] > start)
            ]
            self.description = [(k,) for k in ("revision", "entity", "entity_key", "version", "op")]
            self.rows = entries[: params[-1]]
            return
        view = next(name for name in self.views if f"FROM merchant.{name}" in sql)
        projection = self.views[view]
        if "count(*) AS row_count" in sql:
            names = ["row_count", *(f"{column}_sum" for column in projection.sums)]
            values = [len(self.data[view])]
            for column in projection.sums:
                index = projection.columns.index(column)
                values.append(sum(row[index] for row in self.data[view]))
            self.description = [(name,) for name in names]
            self.rows = [tuple(values)]
            return
        names = sql.split("SELECT ", 1)[1].split(" FROM ", 1)[0].split(", ")
        selected = [tuple(projection.columns).index(name) for name in names]
        rows = self.data[view]
        if " = ANY(%s)" in sql:
            keys = set(params[0])
            rows = [
                row for row in rows if str(row[projection.columns.index(projection.key)]) in keys
            ]
        elif " > %s" in sql:
            rows = [
                row
                for row in rows
                if str(row[projection.columns.index(projection.key)]) > params[0]
            ]
            rows = sorted(rows, key=lambda row: str(row[projection.columns.index(projection.key)]))[
                : params[1]
            ]
        self.description = [(name,) for name in names]
        self.rows = [tuple(row[index] for index in selected) for row in rows]

    def fetchmany(self, size):
        batch, self.rows = self.rows[:size], self.rows[size:]
        return batch

    def fetchone(self):
        return self.rows.pop(0)


class FixtureConnection:
    def __init__(self):
        self.cursor_instance = FixtureCursor()
        self.transaction_count = 0

    @contextmanager
    def transaction(self):
        self.transaction_count += 1
        yield

    def cursor(self):
        return self.cursor_instance


def test_full_snapshot_is_safe_stable_and_reconciled_at_one_cutoff():
    connection = FixtureConnection()
    result = extract_snapshot(connection, customer_hmac_key=b"fixture-key", batch_size=1)

    assert connection.transaction_count == 1
    assert result.cutoff_revision == 3
    assert result.snapshot_at == datetime(2026, 1, 2, tzinfo=timezone.utc)
    assert result.tables["customer"].select("source_id").to_series().to_list() != [
        "00000000-0000-0000-0000-000000000001"
    ]
    order = result.tables["order"].to_dicts()[0]
    assert (order["total_vnd"], order["payment_method"], order["source_version"]) == (
        220000,
        "ONLINE_MOCK",
        3,
    )
    assert order["account_id"] != "00000000-0000-0000-0000-000000000001"
    assert result.controls["order"] == {
        "row_count": 1,
        "subtotal_vnd_sum": 200000,
        "shipping_fee_vnd_sum": 20000,
        "total_vnd_sum": 220000,
    }
    assert not any(
        "FROM merchant.orders" in sql or "mock_payment" in sql
        for sql, _ in connection.cursor_instance.statements
    )
    assert any(
        "REPEATABLE READ READ ONLY" in sql for sql, _ in connection.cursor_instance.statements
    )


def test_incremental_window_emits_absent_customer_as_pseudonymous_tombstone():
    result = extract_snapshot(
        FixtureConnection(), customer_hmac_key=b"fixture-key", since_revision=1, batch_size=1
    )
    customers = result.tables["customer"].to_dicts()

    assert len(customers) == 1
    assert customers[0]["is_deleted"] is True
    assert customers[0]["source_version"] == 4
    assert customers[0]["source_id"] != "00000000-0000-0000-0000-000000000003"
    assert result.tables["order"].to_dicts()[0]["source_revision"] == 2


def test_sku_threshold_change_refreshes_inventory_without_balance_version_change():
    connection = FixtureConnection()
    sku = "00000000-0000-0000-0000-000000000004"
    connection.cursor_instance.data["change_journal_projection"].insert(
        2, (2, "sku", sku, 8, "upsert")
    )
    connection.cursor_instance.data["inventory_balance_projection"] = [
        (sku, 10, 4, 6, 3, datetime(2026, 1, 1, tzinfo=timezone.utc), 7)
    ]
    result = extract_snapshot(
        connection, customer_hmac_key=b"fixture-key", since_revision=1, batch_size=1
    )
    row = result.tables["inventory_balance"].to_dicts()[0]
    assert (row["source_id"], row["source_version"], row["low_stock_threshold"]) == (sku, 3, 7)


def test_rejects_invalid_cutoff_and_batch_size():
    with pytest.raises(ValueError, match="batch_size"):
        extract_snapshot(FixtureConnection(), customer_hmac_key=b"key", batch_size=0)
    with pytest.raises(ValueError, match="newer"):
        extract_snapshot(FixtureConnection(), customer_hmac_key=b"key", since_revision=4)
