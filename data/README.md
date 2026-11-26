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

The profile is local-only, names a PostgreSQL target, and is used only for parsing; no database connection or publication is exercised. Dagster exposes a synthetic runtime job through the full local profile. The source allowlist, business assets, scheduler and production BI acceptance are tracked separately. Do not interpret this scaffold as a deployed data pipeline.

## Dependency security review · 2026-11-26

The locked Python audit identified the advisories below. Pins move to the first fixed versions reported by `uv audit`, except the Dagster/dbt packages, which move together to mutually compatible releases; all selected packages support Python 3.12 per their official PyPI metadata.

| Advisory                                                                            | Locked component   | Fixed version / pin                                                                     |
| ----------------------------------------------------------------------------------- | ------------------ | --------------------------------------------------------------------------------------- |
| PYSEC-2026-2432                                                                     | Dagster 1.11.16    | Dagster 1.13.31; aligned webserver 1.13.31 and `dagster-dbt`/`dagster-postgres` 0.29.31 |
| PYSEC-2026-2440                                                                     | dbt-common 1.27.1  | dbt-common 1.37.5; dbt-core 1.12.7 and dbt-postgres 1.11.0                              |
| PYSEC-2026-2445, PYSEC-2026-327                                                     | deepdiff 7.0.1     | 8.6.2                                                                                   |
| GHSA-vj8h-fx38-h3vc, GHSA-r77w-qph3-7vf8                                            | graphql-core 3.2.6 | 3.2.12                                                                                  |
| PYSEC-2026-1845                                                                     | pytest 8.4.2       | 9.0.3                                                                                   |
| PYSEC-2026-3697, PYSEC-2026-3696, PYSEC-2026-3699, PYSEC-2026-3698, PYSEC-2026-3923 | sqlparse 0.5.5     | 0.6.0                                                                                   |

`dbt-core` 1.9.4 and 1.10.0 cap sqlparse below 0.6; Dagster's 0.29.1 integration caps dbt-core below 1.12. The selected Dagster 1.13.31 / dagster-dbt 0.29.31 family admits dbt-core 1.12.7, whose dependency metadata admits sqlparse 0.6.0 and dbt-common 1.37.5. The selected dbt-core and adapter retain the dbt 1.x major line. Official compatibility metadata: [Dagster 1.13.31](https://pypi.org/project/dagster/1.13.31/), [dagster-dbt 0.29.31](https://pypi.org/project/dagster-dbt/0.29.31/), [dbt-core 1.12.7](https://pypi.org/project/dbt-core/1.12.7/), [dbt-postgres 1.11.0](https://pypi.org/project/dbt-postgres/1.11.0/), [dbt-common 1.37.5](https://pypi.org/project/dbt-common/1.37.5/).

The data runtime remains on Python 3.12.16, uv 0.13.10, and the existing synthetic job. The full local profile builds the locked Dagster image from these pins. Audit findings are advisory matches, not evidence of exploitability in the synthetic scaffold.

## Dagster container

`pnpm dev:full --isolated` at the repository root builds the locked Linux image in [Dockerfile](Dockerfile). Aspire starts code, daemon and web from it. The runtime uses a PostgreSQL metadata database and exposes the `synthetic_runtime_job` smoke target. See the [full profile](../infra/full/README.md) for startup and role details.
