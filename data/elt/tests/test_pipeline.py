from datetime import date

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
    rows = [[], [], [], [], [(date(2026, 11, 26), 1, 200), (date(2026, 11, 27), 1, 100)], [], [], []]
    comparisons = _daily_comparisons(CandidateConnection(rows), "candidate_run_test", controls)
    assert {item.name: item.difference for item in comparisons if item.difference} == {
        "day.receipts.2026-11-26.amount_vnd": -100,
        "day.receipts.2026-11-27.amount_vnd": 100,
    }
