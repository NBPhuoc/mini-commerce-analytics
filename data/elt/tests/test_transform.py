from datetime import date

import polars as pl

from mec_elt.transform import summarize_orders


def test_synthetic_orders_are_filtered_and_aggregated_deterministically():
    fixture = pl.DataFrame(
        {
            "business_date": [
                date(2026, 1, 2),
                date(2026, 1, 1),
                date(2026, 1, 1),
                date(2026, 1, 1),
            ],
            "payment_method": ["ONLINE_MOCK", "ONLINE_MOCK", "COD", "ONLINE_MOCK"],
            "total": [220_000, 170_000, 990_000, 0],
        }
    )

    result = summarize_orders(fixture)

    assert result.to_dicts() == [
        {"business_date": date(2026, 1, 1), "order_count": 1, "gross_total": 170_000},
        {"business_date": date(2026, 1, 2), "order_count": 1, "gross_total": 220_000},
    ]
