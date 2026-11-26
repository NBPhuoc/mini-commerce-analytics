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
- Exit-provider follow-up: `pnpm install --frozen-lockfile --offline` succeeded using the cached package store (build scripts ignored); `node --test tests/spikes/provider/provider.test.mjs` passed 2 tests, 0 failures, 4.04 s on Windows, Node 24.22.3 and Docker server 29.8.2. The initial test command failed before fixture startup because `pg` was not installed in this worktree; the offline install resolved it.
- `docker ps -a --filter name=sp-provider- --format '{{.Names}}'` returned no containers after the run. The two anonymous PostgreSQL volumes from earlier runs were identified using Docker events and removed; the final fixture uses tmpfs and removes anonymous container volumes. No external targets were used.
- Queue follow-up: `pnpm install --frozen-lockfile --offline` succeeded with cached packages (build scripts ignored). `node --test tests/spikes/provider/provider.test.mjs` passed 2 tests, 0 failures, 6.59 s on Node 24.22.3 and Docker 29.8.2. PostgreSQL and Redis used the pinned images and tmpfs in uniquely named disposable containers.

The original in-process fixture checks distinct PostgreSQL pools and roles, negative schema permissions, an independently visible merchant commit before the adapter, provider-only failure while the fixture API remains live, lost response after provider persistence, replay with the same attempt reference, an authenticated HTTP lookup, HMAC over exact callback bytes with timestamp rejection, duplicate event deduplication and a stale failure that does not overwrite received success evidence. Callback acceptance records evidence only; it does not settle an obligation.

SP-04 child-process subset: `restart-child.mjs` runs a test-only HTTP API with separate provider and merchant pools. A fixture control commits a provider session and outbox row in one transaction. An automatic periodic database sweep schedules a real BullMQ job whose ID is the event ID. With the worker disabled, the harness observes the waiting job, kills the API process, explicitly removes that job from disposable Redis, and verifies the durable outbox remains pending and the merchant inbox empty. After restarting the same API executable with the worker enabled, the automatic sweep recreates the job without an HTTP sweep trigger; the worker signs and sends the callback to that API. Resetting the delivery flag simulates a lost acknowledgement after inbox commit, and automatic replay uses the same event/job ID and returns duplicate with one inbox effect. The child shuts down its timer, worker, queue and pools; the parent closes its queue and removes its own containers. No mock process writes a paid state.

The child API's internal lookup maps distinct synthetic worker bearer credentials to merchant identities and filters by both identity and attempt reference. The harness checks an allowed lookup, missing and invalid credentials, and identical 404 responses for a foreign and a nonexistent attempt. This is a fixture authorization model, not the real worker identity, credential rotation or Nest guards.

One `pg_dump` captures both schemas in a consistent snapshot before delivery. It is restored into a new database in the same disposable PostgreSQL instance with a separate random restore role/password. Assertions read the restored merchant attempt, provider transaction reference and pending outbox event. This is a sample restore, not a full disaster-recovery exercise or proof of production role/grant restoration (`--no-owner --no-privileges`).

The earlier in-process fixture separately stops and restarts Redis, then manually delivers its pending row. The BullMQ proof above removes a waiting job explicitly; it does not claim to exercise BullMQ reconnection through a Redis outage, concurrent relay leases, production backoff or a real Merchant API/worker. A shared process or database outage affects both modules; no physical isolation is claimed. No production service, route or external provider is exercised.

This is not a complete SP-03 proof: the fixture is not NestJS and does not exercise the real Merchant API or worker. It does not demonstrate idempotency payload conflicts, provider capture and outbox atomicity, validated provider identity/amount/currency, actual payment settlement or the durable deadline protocol. It uses a synthetic stale failure and verifies only that evidence is not downgraded. SP-01's commit timestamp protocol and all business/production acceptance remain separate prerequisites. Do not interpret this spike as permission to ship payment logic or as passing SC06 gates.
