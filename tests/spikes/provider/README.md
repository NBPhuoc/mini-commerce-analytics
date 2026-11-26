# SP-03/04 isolated provider feasibility fixture

Run from the repository root after `pnpm install --frozen-lockfile`:

```sh
node --test tests/spikes/provider/provider.test.cjs
```

The test creates uniquely named Docker containers, binds random loopback ports, uses only synthetic data and random ephemeral credentials, and removes its containers in `finally`. It uses the PostgreSQL and Redis image digests in `infra/versions.lock.json`; Docker must be available. It does not require or target an external service. The HTTP API, adapter, webhook receiver and outbox inspection are test-only code in one Node process, not the Merchant API application.

## Execution evidence

- Baseline: CR-001, A02/A04, ADR-05/06/16, S08–S12 and SC06 SP-03/04.
- Node 24.22.3, pnpm 10.27.0, Docker server 29.8.2; `pnpm install --frozen-lockfile` succeeded. pnpm reported ignored build scripts for esbuild and msgpackr-extract.
- `node --test tests/spikes/provider/provider.test.cjs`: 1 passed, 0 failed, approximately 5.5 s. The assertions cover the fixture subset described below.
- An earlier run failed waiting for Redis after restart: Docker reassigned its random published port. The fixture now resolves the port again on restart; the subsequent run passed.
- `docker ps -a --filter name=sp-provider- --format '{{.Names}}'` returned no containers after the run. The two anonymous PostgreSQL volumes from earlier runs were identified using Docker events and removed; the final fixture uses tmpfs and removes anonymous container volumes. No external targets were used.

The fixture checks distinct PostgreSQL pools and roles, negative schema permissions, an independently visible merchant commit before the adapter, provider-only failure while the fixture API remains live, lost response after provider persistence, replay with the same attempt reference, an authenticated HTTP lookup, HMAC over exact callback bytes with timestamp rejection, duplicate event deduplication and a stale failure that does not overwrite received success evidence. Callback acceptance records evidence only; it does not settle an obligation.

SP-04 is partial: the HTTP server is recreated in the same process after a provider outbox insert; Redis is stopped and restarted and the still-pending database row is manually swept with the same event ID. This does not test a process restart, an automated dispatcher or Redis/BullMQ queue loss/recovery. Backup and isolated restore of both schemas are not implemented. A shared process or database outage affects both fixture modules; no physical isolation is claimed.

This is not a complete SP-03 proof: the lookup credential is a fixture-wide bearer, not a demonstrated merchant-scoped worker identity; the fixture is not NestJS and does not exercise the real Merchant API. It does not demonstrate idempotency payload conflicts, provider capture and outbox atomicity, validated provider identity/amount/currency, actual payment settlement or the durable deadline protocol. It uses a synthetic stale failure and verifies only that evidence is not downgraded. SP-01's commit timestamp protocol and all business/production acceptance remain separate prerequisites. Do not interpret this spike as permission to ship payment logic or as passing SC06 gates.
