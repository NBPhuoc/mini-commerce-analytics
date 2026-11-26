"""Minimal synthetic Dagster code location; no business pipeline is defined."""

from dagster import Definitions, job, op


@op
def synthetic_runtime_check() -> str:
    """Return a deterministic marker for local runtime validation."""
    return "synthetic-dagster-runtime-ready"


@job
def synthetic_runtime_job() -> None:
    synthetic_runtime_check()


definitions = Definitions(jobs=[synthetic_runtime_job])
