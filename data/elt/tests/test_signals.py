import json
import shutil
import subprocess
from contextlib import redirect_stderr
from io import StringIO
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
from uuid import UUID

import pytest
from dagster import DagsterInstance, build_sensor_context
from dagster._core.definitions.instigation_logger import InstigationLogger
from dagster._core.event_api import EventLogCursor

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
            signal = json.loads(error.call_args.args[0])
            assert signal == {
                "event": "pipeline_failure",
                "severity": "error",
                "job": "operational_pipeline_job",
                "run_id": result.run_id,
                "event_timestamp": signal["event_timestamp"],
                "delivery_context": "historical_replay",
                "action": "inspect_pipeline_run",
            }
            assert isinstance(signal["event_timestamp"], float)
            error.assert_called_once()
            cursor = context.cursor
        with build_sensor_context(instance=instance, cursor=cursor) as context:
            with patch.object(context.log, "error") as error:
                pipeline_definitions.operational_pipeline_failure_delivery(context)
            error.assert_not_called()


def test_failure_delivery_after_empty_tick_reuses_cursor(monkeypatch, tmp_path):
    def fail_pipeline(**kwargs):
        raise RuntimeError("synthetic private marker")

    monkeypatch.setattr(pipeline_definitions, "run_pipeline", fail_pipeline)
    overrides = {
        "event_log_storage": {
            "module": "dagster._core.storage.event_log",
            "class": "SqliteEventLogStorage",
            "config": {"base_dir": str(tmp_path / "events")},
        }
    }
    with DagsterInstance.local_temp(tempdir=str(tmp_path), overrides=overrides) as instance:
        with build_sensor_context(instance=instance) as context:
            with patch.object(context.log, "error") as error:
                pipeline_definitions.operational_pipeline_failure_delivery(context)
            error.assert_not_called()
            cursor = context.cursor

        result = pipeline_definitions.operational_pipeline_job.execute_in_process(
            instance=instance, raise_on_error=False
        )
        assert not result.success
        with build_sensor_context(instance=instance, cursor=cursor) as context:
            with patch.object(context.log, "error") as error:
                pipeline_definitions.operational_pipeline_failure_delivery(context)
            error.assert_called_once()
            signal = json.loads(error.call_args.args[0])
            assert signal["event"] == "pipeline_failure"
            assert signal["run_id"] == result.run_id
            assert signal["delivery_context"] == "new_failure"
            assert "synthetic private marker" not in error.call_args.args[0]
            cursor = context.cursor

        with build_sensor_context(instance=instance, cursor=cursor) as context:
            with patch.object(context.log, "error") as error:
                pipeline_definitions.operational_pipeline_failure_delivery(context)
            error.assert_not_called()


@pytest.mark.skipif(shutil.which("node") is None, reason="Node is required for fixture inspection")
def test_named_sensor_console_line_matches_fixture_inspector():
    run_id = "12345678-1234-1234-1234-123456789abc"
    stream = StringIO()
    with redirect_stderr(stream):
        logger = InstigationLogger(
            repository_name="synthetic_repository",
            instigator_name="operational_pipeline_failure_delivery",
        )
        logger.error(json.dumps({"event": "pipeline_failure", "run_id": run_id}))
        logger.error(json.dumps({"event": "pipeline_failure_delivery_check_failed"}))
    lines = stream.getvalue().splitlines()
    assert len(lines) == 2
    root = Path(__file__).resolve().parents[3]
    script = """
import assert from 'node:assert/strict';
import { inspectLogs } from './tests/integration/m6-alerts/signals.mjs';
let input = '';
for await (const chunk of process.stdin) input += chunk;
const { lines, runId } = JSON.parse(input);
const raw = JSON.stringify(lines.map(content => ({ content })));
const secrets = ['synthetic-secret'];
assert(inspectLogs(raw, { event: 'pipeline_failure', run_id: runId }, secrets));
assert(!inspectLogs(raw, { event: 'pipeline_failure', run_id: 'other' }, secrets));
assert(inspectLogs(raw, { event: 'pipeline_failure_delivery_check_failed' }, secrets));
"""
    subprocess.run(
        ["node", "--input-type=module", "-e", script],
        cwd=root,
        input=json.dumps({"lines": lines, "runId": run_id}),
        text=True,
        check=True,
    )


def test_failure_delivery_overlap_finds_late_committed_event():
    run_id = "12345678-1234-1234-1234-123456789abc"
    record = SimpleNamespace(
        storage_id=99,
        event_log_entry=SimpleNamespace(
            run_id=run_id,
            timestamp=1.0,
            dagster_event=SimpleNamespace(job_name="operational_pipeline_job"),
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


def test_failure_delivery_orders_forward_and_late_overlap_records():
    def record(storage_id):
        return SimpleNamespace(
            storage_id=storage_id,
            event_log_entry=SimpleNamespace(
                run_id=str(UUID(int=storage_id)),
                timestamp=1.0,
                dagster_event=SimpleNamespace(job_name="operational_pipeline_job"),
            ),
        )

    cursor = json.dumps(
        {
            "high": 100,
            "sweep": 90,
            "sweep_floor": 90,
            "sweep_target": 100,
            "seen": [],
        }
    )
    with DagsterInstance.ephemeral() as instance:
        with build_sensor_context(instance=instance, cursor=cursor) as context:
            with patch.object(
                instance,
                "fetch_run_status_changes",
                side_effect=[
                    SimpleNamespace(records=[record(110)]),
                    SimpleNamespace(records=[record(99)]),
                ],
            ):
                with patch.object(context.log, "error") as error:
                    pipeline_definitions.operational_pipeline_failure_delivery(context)
            delivered = [json.loads(call.args[0])["run_id"] for call in error.call_args_list]
    assert delivered == [str(UUID(int=99)), str(UUID(int=110))]


def test_failure_delivery_revisits_late_commit_behind_unfinished_sweep(monkeypatch):
    monkeypatch.setattr(pipeline_definitions, "_FAILURE_BATCH_SIZE", 2)
    monkeypatch.setattr(pipeline_definitions, "_FAILURE_OVERLAP_IDS", 12)
    visible = {102, 103, 104, 110, 111, 112, 113, 114, 115, 116}

    def fetch(_event_type, *, limit, cursor, ascending):
        assert ascending
        after = next(
            (
                number
                for number in range(1, 117)
                if EventLogCursor.from_storage_id(number).to_string() == cursor
            ),
            0,
        )
        return SimpleNamespace(
            records=[
                SimpleNamespace(
                    storage_id=number,
                    event_log_entry=SimpleNamespace(
                        run_id=str(UUID(int=number)),
                        timestamp=1.0,
                        dagster_event=SimpleNamespace(job_name="operational_pipeline_job"),
                    ),
                )
                for number in sorted(visible)
                if number > after
            ][:limit]
        )

    cursor = json.dumps(
        {
            "high": 110,
            "sweep": 100,
            "sweep_floor": 100,
            "sweep_target": 110,
            "seen": [],
        }
    )
    delivered = []
    with DagsterInstance.ephemeral() as instance:
        with patch.object(instance, "fetch_run_status_changes", side_effect=fetch):
            for tick in range(8):
                if tick == 1:
                    # This committed after the sweep passed 101 but while it
                    # was still within twelve IDs of the moving high-water mark.
                    visible.add(101)
                with build_sensor_context(instance=instance, cursor=cursor) as context:
                    with patch.object(context.log, "error") as error:
                        pipeline_definitions.operational_pipeline_failure_delivery(context)
                    delivered.extend(
                        json.loads(call.args[0])["run_id"] for call in error.call_args_list
                    )
                    cursor = context.cursor
    assert str(UUID(int=101)) in delivered
    assert len(delivered) == len(set(delivered))


def test_failure_delivery_replays_all_retained_pages_and_deduplicates(monkeypatch):
    monkeypatch.setattr(pipeline_definitions, "_FAILURE_BATCH_SIZE", 2)
    ids = [1, 2, 3, 4, 5]

    def fetch(_event_type, *, limit, cursor, ascending):
        after = next(
            (
                number
                for number in ids
                if EventLogCursor.from_storage_id(number).to_string() == cursor
            ),
            0,
        )
        return SimpleNamespace(
            records=[
                SimpleNamespace(
                    storage_id=number,
                    event_log_entry=SimpleNamespace(
                        run_id=str(UUID(int=number)),
                        timestamp=99.0 if number <= 3 else 101.0,
                        dagster_event=SimpleNamespace(job_name="operational_pipeline_job"),
                    ),
                )
                for number in ids
                if number > after
            ][:limit]
        )

    cursor = None
    signals = []
    with DagsterInstance.ephemeral() as instance:
        with (
            patch.object(pipeline_definitions, "time", return_value=100.0),
            patch.object(instance, "fetch_run_status_changes", side_effect=fetch),
        ):
            for _ in range(8):
                with build_sensor_context(instance=instance, cursor=cursor) as context:
                    with patch.object(context.log, "error") as error:
                        pipeline_definitions.operational_pipeline_failure_delivery(context)
                    signals.extend(json.loads(call.args[0]) for call in error.call_args_list)
                    cursor = context.cursor
    assert [signal["run_id"] for signal in signals] == [str(UUID(int=number)) for number in ids]
    assert [signal["delivery_context"] for signal in signals] == [
        "historical_replay",
        "historical_replay",
        "historical_replay",
        "new_failure",
        "new_failure",
    ]
    assert [signal["event_timestamp"] for signal in signals] == [
        99.0,
        99.0,
        99.0,
        101.0,
        101.0,
    ]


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
