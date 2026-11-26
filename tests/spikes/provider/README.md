# SP-03/04 isolated provider feasibility fixture

Run from the repository root after `pnpm install --frozen-lockfile`:

```sh
node --test tests/spikes/provider/provider.test.mjs
```

The test creates uniquely named Docker containers, binds random loopback ports, uses only synthetic data and random ephemeral credentials, and removes its containers in `finally`. It reads PostgreSQL and Redis repository, digest and platform directly from `infra/versions.lock.json`; Docker must be available. PostgreSQL's temporary superuser password is passed via the Docker CLI environment, not its argument list. Merchant, provider and restore roles have distinct random passwords. Docker and child processes have bounded timeouts. Credentials remain visible to local process/container administrators while the fixture runs.

## Execution evidence

- Baseline: CR-001, A02/A04, ADR-05/06/16, S08–S12 and SC06 SP-03/04.
- Node 24.22.3, pnpm 10.27.0, Docker server 29.8.2; `pnpm install --frozen-lockfile` succeeded. pnpm reported ignored build scripts for esbuild and msgpackr-extract.
- Follow-up: `node --test tests/spikes/provider/provider.test.mjs` passed (1 test, 0 failures, 8.9 s) on Node 24.22.3 and Docker server 29.8.2.
- An earlier run failed waiting for Redis after restart: Docker reassigned its random published port. The fixture now resolves the port again on restart; the subsequent run passed.
- `docker ps -a --filter name=sp-provider- --format '{{.Names}}'` returned no containers after the run. The two anonymous PostgreSQL volumes from earlier runs were identified using Docker events and removed; the final fixture uses tmpfs and removes anonymous container volumes. No external targets were used.

The original in-process fixture checks distinct PostgreSQL pools and roles, negative schema permissions, an independently visible merchant commit before the adapter, provider-only failure while the fixture API remains live, lost response after provider persistence, replay with the same attempt reference, an authenticated HTTP lookup, HMAC over exact callback bytes with timestamp rejection, duplicate event deduplication and a stale failure that does not overwrite received success evidence. Callback acceptance records evidence only; it does not settle an obligation.

SP-04 child-process subset: `restart-child.cjs` commits a provider session and outbox row in one transaction and exits before callback. The parent independently observes the pending row and absence of a merchant inbox effect. A fresh invocation of the same child fixture reads that row, sends a signed raw HTTP callback to its own test-only API, and marks the same event delivered. The parent independently observes the stable event/reference, one inbox record and the merchant evidence state; another invocation finds no pending event. This is a clean exit after commit, not a forced crash, and is not a restart of the real Merchant API.

One `pg_dump` captures both schemas in a consistent snapshot before delivery. It is restored into a new database in the same disposable PostgreSQL instance with a separate random restore role/password. Assertions read the restored merchant attempt, provider transaction reference and pending outbox event. This is a sample restore, not a full disaster-recovery exercise or proof of production role/grant restoration (`--no-owner --no-privileges`).

The earlier in-process fixture stops and restarts Redis, then manually sweeps the still-pending database row. This does not test an automated BullMQ dispatcher or Redis queue loss/recovery. A shared process or database outage affects both modules; no physical isolation is claimed. No production service, route or external provider is exercised.

This is not a complete SP-03 proof: the lookup credential is a fixture-wide bearer, not a demonstrated merchant-scoped worker identity; the fixture is not NestJS and does not exercise the real Merchant API. It does not demonstrate idempotency payload conflicts, provider capture and outbox atomicity, validated provider identity/amount/currency, actual payment settlement or the durable deadline protocol. It uses a synthetic stale failure and verifies only that evidence is not downgraded. SP-01's commit timestamp protocol and all business/production acceptance remain separate prerequisites. Do not interpret this spike as permission to ship payment logic or as passing SC06 gates.
