# Merchant-scoped analytics access fixture

Run from the repository root with Node 24, Docker, and the locked workspace dependencies:

```sh
pnpm install --offline --frozen-lockfile
node tests/spikes/analytics/merchant-access/run.mjs
```

The fixture starts only the PostgreSQL image pinned in `infra/versions.lock.json`, on an ephemeral loopback port with a disposable tmpfs data directory. It uses synthetic sessions, grants, two merchant publication IDs, and aggregate-only rows. The script removes only its uniquely named container and closes its HTTP server and database pool. It does not pull images or clean up unrelated Docker resources.

The HTTP fixture checks database-backed merchant permissions on every request, in the same repeatable-read, read-only transaction that resolves the publication and reads its rows. It verifies aggregate and CSV access with one valid session, then revokes both grants in PostgreSQL and verifies that this same session immediately loses both endpoints. It also checks wrong-merchant denial, another merchant's guessed publication ID, and CSV output limited to aggregate columns. An independent operator session has its own operator session/permission tables and route; it retains operator access after merchant revocation and does not inherit merchant access.

## Boundary

This is disposable G3-E feasibility evidence, not a production route, migration, session implementation, permission model, or complete analytics aggregate. Permissions and session records are deliberately minimal synthetic tables. The fixture proves request-time database authorization and publication pinning for its small aggregate/export surface only.

M1 owns the real Merchant API sessions, authorization policy, audit, and endpoints. M5 owns the production analytics dataset, KPI definitions, publication lifecycle, BI integration, export semantics, and privacy review. SP-05's publication and Metabase fixtures remain unchanged; trusted operator/analyst access there is separate from merchant authorization. This fixture does not claim source-to-warehouse reconciliation, production-grade session security, concurrent publication behavior, or full SP-05 completion.
