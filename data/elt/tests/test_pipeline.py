from datetime import date
from contextlib import contextmanager
from types import SimpleNamespace

import pytest

from mec_elt import pipeline

from mec_elt.extract import DAILY_METRICS, PROJECTIONS
from mec_elt.pipeline import _comparisons, _daily_comparisons


class Result:
    def __init__(self, values):
        self.values = values

    def fetchone(self):
        return self.values

    def fetchall(self):
        return self.values


class CandidateConnection:
    def __init__(self, rows):
        self.rows = iter(rows)

    def execute(self, query, params=None):
        return Result(next(self.rows))


def test_independent_source_controls_detect_raw_and_dbt_differences():
    controls = {
        entity: {"row_count": 1, **{f"{field}_sum": 10 for field in projection.sums}}
        for entity, projection in PROJECTIONS.items()
    }
    rows = [(1, *([10] * len(projection.sums))) for projection in PROJECTIONS.values()]
    rows[0] = (0,)  # A missing source customer must reject publication.
    rows.extend([(1, 10), (1, 10, 9), (1, 10), (1, 10)])
    comparisons = _comparisons(CandidateConnection(rows), "candidate_run_test", controls)
    differences = {item.name: item.difference for item in comparisons if item.difference}
    assert differences == {"customer.row_count": 1, "dbt.order_line.line_total_vnd_sum": 1}
    assert all(item.critical for item in comparisons)


def test_daily_controls_detect_moved_money_despite_matching_global_totals():
    controls = {name: {} for name in DAILY_METRICS}
    controls["receipts"] = {
        "2026-11-26": {"count": 1, "amount_vnd": 100},
        "2026-11-27": {"count": 1, "amount_vnd": 200},
    }
    rows = [
        [],
        [],
        [],
        [],
        [(date(2026, 11, 26), 1, 200), (date(2026, 11, 27), 1, 100)],
        [],
        [],
        [],
    ]
    comparisons = _daily_comparisons(CandidateConnection(rows), "candidate_run_test", controls)
    assert {item.name: item.difference for item in comparisons if item.difference} == {
        "day.receipts.2026-11-26.amount_vnd": -100,
        "day.receipts.2026-11-27.amount_vnd": 100,
    }


def test_telemetry_runs_only_after_success_and_publisher_exit(monkeypatch):
    events = []
    snapshot = SimpleNamespace(
        since_revision=3, cutoff_revision=8, snapshot_at="cutoff", controls={}, daily_controls={}
    )

    class Connection:
        def __init__(self, name):
            self.name = name

        def __enter__(self):
            events.append(f"enter-{self.name}")
            return self

        def __exit__(self, *args):
            events.append(f"exit-{self.name}")

        def execute(self, *args):
            return Result(None)

        def transaction(self):
            return self

    @contextmanager
    def lease(*args, **kwargs):
        events.append("lease-acquired")
        yield
        events.append("lease-released")

    for name in (
        "MEC_MERCHANT_EXTRACT_DSN",
        "MEC_ANALYTICS_DBT_DSN",
        "MEC_ANALYTICS_PUBLISHER_DSN",
        "MEC_CUSTOMER_HMAC_KEY",
    ):
        monkeypatch.setenv(name, name)
    monkeypatch.setattr(pipeline.psycopg, "connect", lambda dsn, **kwargs: Connection(dsn))
    monkeypatch.setattr(pipeline, "publication_lease", lease)
    monkeypatch.setattr(pipeline, "ensure_publication_schema", lambda conn: None)
    monkeypatch.setattr(pipeline, "extract_snapshot", lambda *args, **kwargs: snapshot)
    monkeypatch.setattr(pipeline, "_create_raw", lambda *args: None)
    monkeypatch.setattr(pipeline, "_run_dbt", lambda *args: None)
    monkeypatch.setattr(pipeline, "_comparisons", lambda *args: [])
    monkeypatch.setattr(pipeline, "_daily_comparisons", lambda *args: [])
    monkeypatch.setattr(pipeline, "VIEWS", {})
    monkeypatch.setattr(
        pipeline, "publish", lambda *args, **kwargs: SimpleNamespace(version="durable")
    )

    def emit(actual_snapshot, run_id):
        assert actual_snapshot is snapshot
        assert run_id == "dagster-id"
        assert events[-2:] == ["lease-released", "exit-MEC_ANALYTICS_PUBLISHER_DSN"]
        events.append("telemetry")

    monkeypatch.setattr(pipeline, "emit_snapshot_span", emit)
    assert pipeline.run_pipeline(dagster_run_id="dagster-id") == "durable"
    assert events[-1] == "telemetry"

    events.clear()

    def fail_publish(*args, **kwargs):
        raise ValueError("publication failed")

    monkeypatch.setattr(pipeline, "publish", fail_publish)
    with pytest.raises(ValueError, match="publication failed"):
        pipeline.run_pipeline(dagster_run_id="dagster-id")
    assert "telemetry" not in events
