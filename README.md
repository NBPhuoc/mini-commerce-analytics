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

With Docker running, run `aspire restore --apphost infra/apphost/apphost.mts`, then `pnpm build` and `pnpm dev --isolated`. Use the loopback dashboard to open both UIs and inspect the API, worker and infrastructure. Stop with Ctrl+C. The preview creates a fresh local cluster for synthetic data.

The preview covers PostgreSQL, migrations, Redis, Mailpit and four app shells. The [G3-E status](docs/tasks/status.md) records open work on MinIO, the full data profile and release gates. Database script inputs and role boundaries are in the [OLTP README](packages/merchant-db/README.md).
