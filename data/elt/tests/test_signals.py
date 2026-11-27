import json
from unittest.mock import patch

import pytest
from dagster import DagsterInstance, build_sensor_context

from mec_elt import definitions as pipeline_definitions


def test_pipeline_failure_is_safe_and_correlated(monkeypatch):
    seen = {}

    def fail_pipeline(*, full_refresh, dagster_run_id):
        seen["run_id"] = dagster_run_id
        raise RuntimeError("secret https://example.test/private customer@example.test")

    monkeypatch.setattr(pipeline_definitions, "run_pipeline", fail_pipeline)
    with DagsterInstance.ephemeral() as instance:
        result = pipeline_definitions.operational_pipeline_job.execute_in_process(
            instance=instance, raise_on_error=False
        )
        records = instance.all_logs(result.run_id)

    assert not result.success
    assert seen["run_id"] == result.run_id
    messages = [record.user_message for record in records]
    signal = next(
        json.loads(message) for message in messages if '"event": "pipeline_failure"' in message
    )
    assert signal == {
        "event": "pipeline_failure",
        "severity": "error",
        "job": "operational_pipeline_job",
        "run_id": result.run_id,
        "action": "inspect_pipeline_run",
    }
    assert all(
        "customer@example.test" not in message
        and "https://example.test" not in message
        and "secret" not in message
        for message in messages
    )


@pytest.mark.parametrize(
    ("row", "expected"),
    [
        ((False, "run_active", "12345678-1234-1234-1234-123456789abc"), None),
        ((True, "run_previous", "12345678-1234-1234-1234-123456789abc"), "publication_stale"),
        ((True, "run_legacy", None), "publication_stale"),
        ((True, None, None), "no_publication"),
    ],
)
def test_freshness_sensor_reports_stale_and_missing_publication(monkeypatch, row, expected):
    class Connection:
        def __enter__(self):
            return self

        def __exit__(self, *args):
            pass

        def execute(self, query):
            assert "published.status" in query
            return self

        def fetchone(self):
            return row

    monkeypatch.setenv("MEC_ANALYTICS_PUBLISHER_DSN", "not-logged")
    monkeypatch.setattr(
        pipeline_definitions.psycopg, "connect", lambda *args, **kwargs: Connection()
    )
    with build_sensor_context() as context:
        with patch.object(context.log, "error") as error:
            pipeline_definitions.operational_pipeline_freshness(context)
    if expected is None:
        error.assert_not_called()
    else:
        signal = json.loads(error.call_args.args[0])
        assert signal == {
            "event": "pipeline_stale",
            "severity": "error",
            "job": "operational_pipeline_job",
            "reason": expected,
            "action": "inspect_pipeline_and_publication",
            **({"run_id": row[2]} if row[2] else {}),
        }


def test_freshness_sensor_deduplicates_until_recovery(monkeypatch):
    class Connection:
        def __enter__(self):
            return self

        def __exit__(self, *args):
            pass

        def execute(self, query):
            return self

        def fetchone(self):
            return (True, None, None)

    monkeypatch.setenv("MEC_ANALYTICS_PUBLISHER_DSN", "not-logged")
    monkeypatch.setattr(
        pipeline_definitions.psycopg, "connect", lambda *args, **kwargs: Connection()
    )
    with build_sensor_context(cursor="no_publication") as context:
        with patch.object(context.log, "error") as error:
            pipeline_definitions.operational_pipeline_freshness(context)
        error.assert_not_called()
    with build_sensor_context(cursor="current") as context:
        with patch.object(context.log, "error") as error:
            pipeline_definitions.operational_pipeline_freshness(context)
        assert json.loads(error.call_args.args[0])["event"] == "pipeline_stale"


def test_freshness_check_failure_does_not_log_database_error(monkeypatch):
    monkeypatch.setenv("MEC_ANALYTICS_PUBLISHER_DSN", "secret-dsn")

    def fail(*args, **kwargs):
        raise RuntimeError("secret-dsn customer@example.test")

    monkeypatch.setattr(pipeline_definitions.psycopg, "connect", fail)
    with build_sensor_context() as context:
        with patch.object(context.log, "error") as error:
            pipeline_definitions.operational_pipeline_freshness(context)
    assert json.loads(error.call_args.args[0]) == {
        "event": "pipeline_freshness_check_failed",
        "severity": "error",
        "job": "operational_pipeline_job",
        "action": "check_analytics_database",
    }
