"""Dagster jobs for the synthetic runtime check and merchant analytics."""

import os

from dagster import Config, DefaultScheduleStatus, Definitions, ScheduleDefinition, job, op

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
def operational_pipeline(config: PipelineConfig) -> str:
    return run_pipeline(full_refresh=config.full_refresh)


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


definitions = Definitions(
    jobs=[synthetic_runtime_job, operational_pipeline_job],
    schedules=[operational_pipeline_schedule],
)
