"""Deterministic synthetic transformation used to exercise the local workspace."""

import polars as pl


def summarize_orders(orders: pl.DataFrame) -> pl.DataFrame:
    """Summarize eligible fully prepaid orders, excluding zero-total records."""
    return (
        orders.filter(
            (pl.col("payment_method") == "ONLINE_MOCK")
            & (pl.col("total") > 0)
        )
        .group_by("business_date")
        .agg(
            pl.len().alias("order_count"),
            pl.col("total").sum().alias("gross_total"),
        )
        .sort("business_date")
    )
