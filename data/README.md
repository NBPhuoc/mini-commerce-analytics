# Data workspace

Local G3-06A skeleton: Python 3.12.16 via uv 0.13.10, Polars fixture transform, Dagster/dbt dependencies, and a minimal dbt project. The synthetic fixture contains no merchant data. `mec_elt.transform.summarize_orders` accepts only positive-total `ONLINE_MOCK` examples and returns sorted date aggregates using integer money.

## Commands (from `data/`)

```powershell
uv sync --locked
uv run --locked --package mec-elt --group dev ruff check elt
uv run --locked --package mec-elt --group dev ruff format --check elt
uv run --locked --package mec-elt --group dev pytest elt/tests
uv run --locked --package mec-elt dagster definitions validate -d elt/src -m mec_elt.definitions
uv run --locked --package mec-elt dbt parse --project-dir dbt --profiles-dir dbt/profiles
```

The profile is local-only, names a PostgreSQL target, and is used only for parsing; no database connection or publication is exercised. Dagster definitions are an empty code-location shell. Analytics PostgreSQL roles, source allowlist extraction, run storage, scheduler, Metabase, and protected atomic publication/SP-05 remain separate work. Do not interpret this scaffold as a deployed data pipeline.
