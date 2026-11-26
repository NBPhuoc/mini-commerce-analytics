# Mini E-commerce & Analytics Platform

A local engineering demo for online-only commerce and batch analytics. The current milestone is [G3-E scaffolding](docs/tasks/status.md). The [CR-001 baseline](docs/baseline/index.md) records requirements and acceptance criteria.

## Install and verify

Use the Node version in `.node-version` and the pnpm version in `package.json`. The [toolchain pins](infra/versions.lock.json) include Aspire and uv. The [data workspace](data/README.md) documents Python installation and checks.

```sh
pnpm install --frozen-lockfile
pnpm run doctor
pnpm verify
node tests/integration/merchant-db/run.mjs
```

The integration command starts disposable PostgreSQL and Redis containers on loopback. Run it after `pnpm verify` builds the API and worker.

## Start the local preview

With Docker running, restore the Aspire SDK and build the workspace.

```sh
aspire restore --apphost infra/apphost/apphost.mts
pnpm build
pnpm dev --isolated
```

The core profile starts the four app shells, PostgreSQL, Redis, Mailpit and RustFS. Use the authenticated loopback dashboard for health and local endpoints. Stop with Ctrl+C. The RustFS volume is scoped to this checkout and is reused across restarts. The SQL databases are fresh development clusters. Use `MEC_S3_VOLUME=mec-rustfs-<fixture-name>` to select a distinct RustFS volume for a disposable run.

Run `pnpm dev:full --isolated` for core plus a separate analytics PostgreSQL, Dagster and Metabase. See the [analytics graph](infra/full/README.md) for first-time BI setup and the [SP-06 evidence](docs/evidence/sp06.md) for run commands and acceptance gates.
