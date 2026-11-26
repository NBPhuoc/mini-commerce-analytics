# SP-05: isolated PostgreSQL publication proof

CR-001; sources: A05/A06, A08 ADR-08/15, SC04/SC06. This is a disposable SQL feasibility spike, not a warehouse migration or production implementation.

Run from the repository root with Node 24, Docker and the locked workspace dependencies:

```sh
pnpm install --frozen-lockfile
node tests/spikes/analytics/sp05/run.mjs
```

## Observed run

On Node 24.22.3, pnpm 10.27.0 and Docker Server 29.8.2, `pnpm install --frozen-lockfile` exited 0 (pnpm reported ignored optional build scripts). `node tests/spikes/analytics/sp05/run.mjs` exited 0: BI raw/ops denial and separate OLTP authentication denial, failed DQ retention, immutable published rows, atomic pointer/view switch, blocked concurrent current reader, pinned reads and CSV exports all passed. PostgreSQL was pinned to `postgres@sha256:f9cf3e1f0066f0eb0c48707d864f0ac5941e9ff454a072077d97a4d278d07d73` (17.12-alpine). Cutoffs were 100 and 102; the rejected candidate was 101. Both randomly named containers were reported cleaned along with their anonymous volumes.

The harness creates two randomly named pinned PostgreSQL containers with random passwords and loopback-only ephemeral ports. It closes clients and removes only its own containers and anonymous volumes in `finally`. All records are synthetic. An interrupted process may require manual removal of containers named `sp05-warehouse-*` or `sp05-oltp-*` after identifying those belonging to that run.

## Contract and scope

The proposed handoff contract is a numeric source journal cutoff (`bigint`) plus a distinct opaque immutable publication ID (`uuid`); these are not interchangeable. The synthetic numbers are not evidence of extraction, source snapshots, or SP-02 journal correctness. The integration owner must coordinate the contract with SP-02 and the data workspace; this spike does not claim their agreement.

Two published versions have independent item and total views. A rejected candidate fails count/sum checks without advancing the pointer. A stale candidate cannot regress the published cutoff. The publisher updates the pointer, cutoff, and both current view definitions in one PostgreSQL transaction. A reader of a current view blocks while the uncommitted DDL holds its lock; a separate version-pinned reader and a `COPY` CSV export can continue reading the retained version. After commit independently pinned connections and exports can read each successful version. This is not a guarantee that independently issued unpinned statements across a commit see the same version: clients must capture and explicitly filter by version. This proof uses fixed synthetic expected totals rather than independently extracted source reconciliation.

The BI role can select only the publication schema. It is denied raw and operations schemas; the published views do not expose the synthetic email. A separate synthetic OLTP PostgreSQL instance has no BI login. Published data and metadata are guarded from row-level mutation by triggers; database owners/superusers can bypass or alter such controls and are trusted here. Candidate creation and publishing run as the database owner, not a production publisher role. No cleanup/retention policy, lease, incremental extraction, dbt, Dagster or real datasets are implemented.

## Remaining SC06 SP-05 criteria

This is **not a full SP-05 pass**. Actual Metabase connectivity and role configuration, protected UI and no public share, separate scoped trusted local operator accounts, merchant API authorization and immediate revocation are not tested. App dashboard/card caching and coherent user-facing exports are not tested. Actual production warehouse roles, separate Metabase metadata, publisher isolation, failure/staleness status, and source reconciliation remain to be integrated and verified. No application/API access or merchant permissions are represented by the SQL role. The proof does not approve M0 or a baseline change.
