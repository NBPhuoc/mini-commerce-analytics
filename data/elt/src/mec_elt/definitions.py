"""Dagster jobs for the synthetic runtime check and merchant analytics."""

import json
import os
from uuid import UUID

import psycopg
from dagster import (
    Config, DefaultScheduleStatus, DefaultSensorStatus, Definitions, Failure,
    OpExecutionContext, ScheduleDefinition, SensorEvaluationContext, job, op, sensor,
)

from mec_elt.pipeline import run_pipeline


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
        return run_pipeline(full_refresh=config.full_refresh, run_id=context.run_id)
    except Exception:
        context.log.error(json.dumps({
            "event": "pipeline_failure",
            "severity": "error",
            "job": "operational_pipeline_job",
            "run_id": context.run_id,
            "action": "inspect_pipeline_run",
        }))
    raise Failure(description="Operational pipeline failed; inspect safe pipeline diagnostics.") from None


@job
def operational_pipeline_job() -> None:
    operational_pipeline()


operational_pipeline_schedule = ScheduleDefinition(
    job=operational_pipeline_job, cron_schedule="*/15 * * * *",
    execution_timezone="UTC",
    default_status=(DefaultScheduleStatus.STOPPED
                    if os.environ.get("MEC_DAGSTER_SCHEDULE") == "stopped"
                    else DefaultScheduleStatus.RUNNING),
)


@sensor(minimum_interval_seconds=300, default_status=DefaultSensorStatus.RUNNING)
def operational_pipeline_freshness(context: SensorEvaluationContext):
    """Alert when the published source snapshot is stale or cannot be checked."""
    try:
        with psycopg.connect(os.environ["MEC_ANALYTICS_PUBLISHER_DSN"]) as conn:
            row = conn.execute(
                "SELECT stale, current_version FROM published.status"
            ).fetchone()
        if row is None:
            raise ValueError("publication status missing")
    except Exception:
        if context.cursor != "check_failed":
            context.log.error(json.dumps({
                "event": "pipeline_freshness_check_failed",
                "severity": "error",
                "job": "operational_pipeline_job",
                "action": "check_analytics_database",
            }))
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
            if row[1] is not None and str(UUID(row[1])) == row[1]:
                signal["run_id"] = row[1]
        except (ValueError, TypeError, AttributeError):
            pass
        context.log.error(json.dumps(signal))
        context.update_cursor(reason)
    else:
        context.update_cursor("current")


definitions = Definitions(
    jobs=[synthetic_runtime_job, operational_pipeline_job],
    schedules=[operational_pipeline_schedule],
    sensors=[operational_pipeline_freshness],
)
