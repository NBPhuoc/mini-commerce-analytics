"""Dagster jobs for the synthetic runtime check and merchant analytics."""

import json
import os
from heapq import merge
from time import time
from uuid import UUID

import psycopg
from dagster import (
    Config,
    DagsterEventType,
    DefaultScheduleStatus,
    DefaultSensorStatus,
    Definitions,
    Failure,
    OpExecutionContext,
    ScheduleDefinition,
    SensorEvaluationContext,
    job,
    op,
    sensor,
)
from dagster._core.event_api import EventLogCursor

from mec_elt.pipeline import run_pipeline

_FAILURE_BATCH_SIZE = 100
_FAILURE_OVERLAP_IDS = 1000


@op
def synthetic_runtime_check() -> str:
    """Return a deterministic marker for local runtime validation."""
    return "synthetic-dagster-runtime-ready"


@job
def synthetic_runtime_job() -> None:
    synthetic_runtime_check()


class PipelineConfig(Config):
    full_refresh: bool = False


@op
def operational_pipeline(context: OpExecutionContext, config: PipelineConfig) -> str:
    try:
        return run_pipeline(full_refresh=config.full_refresh, dagster_run_id=context.run_id)
    except Exception:
        context.log.error(
            json.dumps(
                {
                    "event": "pipeline_failure",
                    "severity": "error",
                    "job": "operational_pipeline_job",
                    "run_id": context.run_id,
                    "action": "inspect_pipeline_run",
                }
            )
        )
    raise Failure(
        description="Operational pipeline failed; inspect safe pipeline diagnostics."
    ) from None


@job
def operational_pipeline_job() -> None:
    operational_pipeline()


operational_pipeline_schedule = ScheduleDefinition(
    job=operational_pipeline_job,
    cron_schedule="*/15 * * * *",
    execution_timezone="UTC",
    default_status=(
        DefaultScheduleStatus.STOPPED
        if os.environ.get("MEC_DAGSTER_SCHEDULE") == "stopped"
        else DefaultScheduleStatus.RUNNING
    ),
)


@sensor(minimum_interval_seconds=30, default_status=DefaultSensorStatus.RUNNING)
def operational_pipeline_failure_delivery(context: SensorEvaluationContext):
    """Replay retained failures, including bounded out-of-order storage commits.

    A new cursor starts at the oldest retained failure. Each overlap sweep keeps
    its starting high-water mark and floor until all its pages have been read.
    Its successor starts at that mark minus the overlap, so a record becoming
    visible within the window during a sweep is revisited even behind its page
    cursor. Delivery still depends on eventual successful ticks, retained event
    records, and commits becoming visible within the ID window; logging and
    cursor persistence are not atomic, so replay can produce duplicate alerts.
    Events timestamped before cursor initialization are labeled historical
    replay; later events are newly observed, including late commits. Legacy
    cursors acquire this boundary on their next successful tick.
    """
    try:
        state = json.loads(context.cursor) if context.cursor else {}
        high = state.get("high", 0)
        # Legacy cursors did not preserve the sweep's starting high-water mark.
        target = state.get("sweep_target", high)
        floor = state.get("sweep_floor", max(high - _FAILURE_OVERLAP_IDS, 0))
        sweep = state.get("sweep", floor) if "sweep_target" in state else floor
        seen = set(state.get("seen", []))
        replay_boundary = state["replay_boundary"] if "replay_boundary" in state else time()

        def fetch(after):
            cursor = EventLogCursor.from_storage_id(after).to_string() if after else None
            return context.instance.fetch_run_status_changes(
                DagsterEventType.RUN_FAILURE,
                limit=_FAILURE_BATCH_SIZE,
                cursor=cursor,
                ascending=True,
            ).records

        forward = fetch(high)
        overlap = fetch(sweep) if target else []
    except Exception:
        context.log.error(
            json.dumps(
                {
                    "event": "pipeline_failure_delivery_check_failed",
                    "severity": "error",
                    "job": "operational_pipeline_job",
                    "action": "check_dagster_event_storage",
                }
            )
        )
        return

    for record in merge(forward, overlap, key=lambda item: item.storage_id):
        if record.storage_id in seen:
            continue
        seen.add(record.storage_id)
        entry = record.event_log_entry
        event = entry.dagster_event
        if event and event.job_name == "operational_pipeline_job":
            try:
                run_id = str(UUID(entry.run_id))
            except (ValueError, TypeError, AttributeError):
                continue
            context.log.error(
                json.dumps(
                    {
                        "event": "pipeline_failure",
                        "severity": "error",
                        "job": "operational_pipeline_job",
                        "run_id": run_id,
                        "event_timestamp": entry.timestamp,
                        "delivery_context": (
                            "historical_replay"
                            if entry.timestamp < replay_boundary
                            else "new_failure"
                        ),
                        "action": "inspect_pipeline_run",
                    }
                )
            )
    if forward:
        high = forward[-1].storage_id
    if not target or len(overlap) < _FAILURE_BATCH_SIZE or overlap[-1].storage_id >= target:
        floor = max(target - _FAILURE_OVERLAP_IDS, 0)
        sweep = floor
        target = high
    else:
        sweep = overlap[-1].storage_id
    context.update_cursor(
        json.dumps(
            {
                "high": high,
                "sweep": sweep,
                "sweep_floor": floor,
                "sweep_target": target,
                "replay_boundary": replay_boundary,
                "seen": sorted(record_id for record_id in seen if record_id > floor),
            }
        )
    )


@sensor(minimum_interval_seconds=300, default_status=DefaultSensorStatus.RUNNING)
def operational_pipeline_freshness(context: SensorEvaluationContext):
    """Alert when the published source snapshot is stale or cannot be checked."""
    try:
        with psycopg.connect(os.environ["MEC_ANALYTICS_PUBLISHER_DSN"], connect_timeout=5) as conn:
            row = conn.execute(
                """SELECT s.stale, s.current_version, r.manifest->>'dagster_run_id'
                FROM published.status s LEFT JOIN ops.publication_runs r
                ON r.run_id = s.current_version"""
            ).fetchone()
        if row is None:
            raise ValueError("publication status missing")
    except Exception:
        if context.cursor != "check_failed":
            context.log.error(
                json.dumps(
                    {
                        "event": "pipeline_freshness_check_failed",
                        "severity": "error",
                        "job": "operational_pipeline_job",
                        "action": "check_analytics_database",
                    }
                )
            )
        context.update_cursor("check_failed")
        return
    if row[0]:
        reason = "no_publication" if row[1] is None else "publication_stale"
        if context.cursor == reason:
            return
        signal = {
            "event": "pipeline_stale",
            "severity": "error",
            "job": "operational_pipeline_job",
            "reason": reason,
            "action": "inspect_pipeline_and_publication",
        }
        try:
            if row[2] is not None and str(UUID(row[2])) == row[2]:
                signal["run_id"] = row[2]
        except (ValueError, TypeError, AttributeError):
            pass
        context.log.error(json.dumps(signal))
        context.update_cursor(reason)
    else:
        context.update_cursor("current")


definitions = Definitions(
    jobs=[synthetic_runtime_job, operational_pipeline_job],
    schedules=[operational_pipeline_schedule],
    sensors=[operational_pipeline_freshness, operational_pipeline_failure_delivery],
)
