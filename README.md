# Mini E-commerce & Analytics Platform

A local engineering demo for online-only commerce and batch analytics. See the [current implementation status](docs/tasks/status.md) for milestone and acceptance evidence. The [CR-001 baseline](docs/baseline/index.md) records requirements and acceptance criteria.

## Install and verify

Use the Node version in `.node-version` and the pnpm version in `package.json`. The [toolchain pins](infra/versions.lock.json) include Aspire and uv. The [data workspace](data/README.md) documents Python installation and checks.

```sh
pnpm install --frozen-lockfile
pnpm run doctor
pnpm verify
node tests/integration/merchant-db/run.mjs
```

The integration command starts disposable PostgreSQL and Redis containers on loopback. Run it after `pnpm verify` builds the API and worker.

Local tooling and CI do not scan for secrets. `.gitignore` excludes `.env` files except `.env.example` at any depth; it does not protect already tracked files, force-added files, credentials in other paths, or Git history. Keep examples free of secrets and review changes before committing.

This removal was requested in [#10](https://github.com/NBPhuoc/mini-commerce-analytics/issues/10). It leaves the secret-scan requirement in immutable [SC05](docs/baseline/scaffolding/sc05.md) and the secret/PII scan evidence in [A07](docs/baseline/architecture/a07.md) unmet until the owner resolves the baseline discrepancy; it does not change the baseline.

## Start the local preview

With the pinned prerequisites available, bootstrap the workspace, build the apps, then start Aspire. Bootstrap installs frozen dependencies and restores the Aspire SDK. AppHost requires a stable `MEC_RESET_DELIVERY_KEY`: generate 32 random bytes as hexadecimal once (for example, `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`), then provision the value through your local secret manager or environment injection outside Git. Keep the same value across AppHost and worker restarts; never store it in this repository. Losing or changing it strands pending reset emails, so affected customers must request a new reset link.

```sh
pnpm bootstrap
pnpm build
pnpm dev --isolated
```

The core profile starts the storefront, admin, merchant API and worker with PostgreSQL, Redis, Mailpit and RustFS. Use the authenticated loopback dashboard for health and local endpoints. The development graph provisions the synthetic `admin@example.test` with the local `demo-admin-password` secret parameter. For isolated automated checks, inject a generated 32-byte hexadecimal `MEC_DEMO_ADMIN_PASSWORD` into the Aspire process. Keep the password in the local environment and use the frontend endpoints shown in Aspire so their browser origins match.

Stop with Ctrl+C or `pnpm dev:stop` from the same checkout. The RustFS volume is scoped to this checkout and is reused across restarts. The SQL databases are fresh development clusters. Use `MEC_S3_VOLUME=mec-rustfs-<fixture-name>` to select a distinct RustFS volume for a disposable run.

Run `pnpm dev:full --isolated` for core plus a separate analytics PostgreSQL, Dagster and Metabase. Use `pnpm smoke` and `pnpm smoke:full` for disposable profile validation with restart. See the [analytics graph](infra/full/README.md) for first-time BI setup and the [SP-06 evidence](docs/evidence/sp06.md) for run commands and acceptance gates.

## V1 demo and acceptance

The [V1 readiness record](docs/evidence/m6.md) has the runnable sequence and the evidence for checkout, payment exceptions, published analytics, and recovery. Use `pnpm test:m4:browser` for 360px hosted checkout and desktop fulfillment, `pnpm test:m4:returns` for desktop failure, retry, split inspection and refund, and `pnpm test:m4:exceptions` for signed exception receipts. `pnpm test:m5:full` checks the commerce-to-analytics graph and `pnpm test:m6:pg26` reconciles excess capture and refund across repeated publication. `pnpm test:m4:expiry` uses the full 15-minute business deadline.

For a live walkthrough, open the Storefront, Admin, Dagster and Metabase endpoints from Aspire Full. As Admin, publish a category, product and SKU, adjust stock, then place and pay for a synthetic Customer order. Confirm, prepare, pack, hand over and deliver it in Admin. The Dagster job `operational_pipeline_job` publishes a reconciled cutoff to Admin → Phân tích kinh doanh and protected Metabase. Admin and Analyst can view and export the published aggregate data. The [Full graph setup](infra/full/README.md) covers the local Metabase operator and data source.
