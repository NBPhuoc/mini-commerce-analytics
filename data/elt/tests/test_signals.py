import json
from types import SimpleNamespace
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


def test_failure_delivery_reads_real_run_failure_before_first_tick(monkeypatch, tmp_path):
    def fail_pipeline(**kwargs):
        raise RuntimeError("secret-dsn customer@example.test")

    monkeypatch.setattr(pipeline_definitions, "run_pipeline", fail_pipeline)
    overrides = {
        "event_log_storage": {
            "module": "dagster._core.storage.event_log",
            "class": "SqliteEventLogStorage",
            "config": {"base_dir": str(tmp_path / "events")},
        }
    }
    with DagsterInstance.local_temp(tempdir=str(tmp_path), overrides=overrides) as instance:
        result = pipeline_definitions.operational_pipeline_job.execute_in_process(
            instance=instance, raise_on_error=False
        )
        assert not result.success
        with build_sensor_context(instance=instance) as context:
            with patch.object(context.log, "error") as error:
                pipeline_definitions.operational_pipeline_failure_delivery(context)
            assert json.loads(error.call_args.args[0]) == {
                "event": "pipeline_failure",
                "severity": "error",
                "job": "operational_pipeline_job",
                "run_id": result.run_id,
                "action": "inspect_pipeline_run",
            }
            error.assert_called_once()
            cursor = context.cursor
        with build_sensor_context(instance=instance, cursor=cursor) as context:
            with patch.object(context.log, "error") as error:
                pipeline_definitions.operational_pipeline_failure_delivery(context)
            error.assert_not_called()


def test_failure_delivery_overlap_finds_late_committed_event():
    run_id = "12345678-1234-1234-1234-123456789abc"
    record = SimpleNamespace(
        storage_id=99,
        event_log_entry=SimpleNamespace(
            run_id=run_id, dagster_event=SimpleNamespace(job_name="operational_pipeline_job")
        ),
    )
    cursor = json.dumps({"high": 100, "sweep": 0, "seen": [100]})
    with DagsterInstance.ephemeral() as instance:
        with build_sensor_context(instance=instance, cursor=cursor) as context:
            with patch.object(
                instance,
                "fetch_run_status_changes",
                side_effect=[SimpleNamespace(records=[]), SimpleNamespace(records=[record])],
            ) as fetch:
                with patch.object(context.log, "error") as error:
                    pipeline_definitions.operational_pipeline_failure_delivery(context)
            assert json.loads(error.call_args.args[0])["run_id"] == run_id
            assert json.loads(context.cursor)["high"] == 100
            assert fetch.call_count == 2


def test_failure_delivery_advances_past_unrelated_failures():
    records = [
        SimpleNamespace(
            storage_id=number,
            event_log_entry=SimpleNamespace(
                run_id="not-a-uuid",
                dagster_event=SimpleNamespace(job_name="unrelated_job"),
            ),
        )
        for number in range(1, 101)
    ]
    with DagsterInstance.ephemeral() as instance:
        with build_sensor_context(instance=instance) as context:
            with patch.object(
                instance,
                "fetch_run_status_changes",
                return_value=SimpleNamespace(records=records),
            ) as fetch:
                with patch.object(context.log, "error") as error:
                    pipeline_definitions.operational_pipeline_failure_delivery(context)
            error.assert_not_called()
            assert json.loads(context.cursor)["high"] == 100
            assert fetch.call_args.kwargs["limit"] == 100


def test_failure_delivery_storage_outage_is_safe_and_does_not_advance_cursor():
    cursor = json.dumps({"high": 5, "sweep": 0, "seen": []})
    with DagsterInstance.ephemeral() as instance:
        with build_sensor_context(instance=instance, cursor=cursor) as context:
            with patch.object(
                instance,
                "fetch_run_status_changes",
                side_effect=RuntimeError("secret-dsn customer@example.test"),
            ):
                with patch.object(context.log, "error") as error:
                    pipeline_definitions.operational_pipeline_failure_delivery(context)
            assert json.loads(error.call_args.args[0]) == {
                "event": "pipeline_failure_delivery_check_failed",
                "severity": "error",
                "job": "operational_pipeline_job",
                "action": "check_dagster_event_storage",
            }
            assert context.cursor == cursor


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
