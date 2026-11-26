# SP-05: isolated PostgreSQL publication proof

CR-001; sources: A05/A06, A08 ADR-08/15, SC04/SC06. This is a disposable SQL feasibility spike, not a warehouse migration or production implementation.

Run from the repository root with Node 24, Docker and the locked workspace dependencies:

```sh
pnpm install --frozen-lockfile --offline
node tests/spikes/analytics/sp05/run.mjs
```

## Observed run

The current run prints its assertions and the locked PostgreSQL digest. It uses tmpfs for each disposable database. Source and analytics are separate PostgreSQL instances; source extractor, source writer, analytics publisher and BI are separate roles. The publisher owns the fixture's analytics schemas, not production privileges.

The harness creates two randomly named pinned PostgreSQL containers with random passwords and loopback-only ephemeral ports. It closes clients and removes only its own containers and anonymous volumes in `finally`. All records are synthetic. An interrupted process may require manual removal of containers named `sp05-warehouse-*` or `sp05-oltp-*` after identifying those belonging to that run.

## Contract and scope

The handoff is a source journal cutoff (`bigint`) and distinct immutable publication ID (`uuid`). A read-only repeatable-read source transaction captures the visible maximum revision, then independently computes a count, integer sum and ordered MD5 of canonical JSON item/amount pairs and extracts rows. The analytics database computes those three values again from candidate rows before the atomic switch. MD5 is a fixture consistency checksum, not a cryptographic authenticity guarantee or a mathematical proof of equality.

At cutoff 9007199254741093 the fixture publishes two source rows totaling 30. It changes them at revision 9007199254741095, opens a snapshot, and commits another source update at revision 9007199254741096 before both the independent source manifest and extraction. Both still see revision 9007199254741095 and rows totaling 70; the old publication remains visible throughout. A deliberately corrupted candidate swaps the amounts, preserving count and sum but failing the hash; it cannot advance the pointer. A correct candidate from that same snapshot passes and switches both views and pointer atomically. The stale candidate cannot regress the cutoff. Independent BI connections and `COPY` CSV exports explicitly pin versions; unpinned statements across a switch are not guaranteed to share a version.

The extractor can only select the fixture merchant tables and is denied writes and private schema access. It cannot log into analytics; BI cannot log into the source and is denied analytics raw and operations. Published views omit the synthetic email. Published rows and metadata are guarded from mutation by triggers; trusted schema owners/superusers can bypass or alter those controls. The source writer and publisher have only fixture-specific privileges, not a production role design. Setup uses superusers only for initial provisioning. The journal uses explicit synthetic revisions, not a demonstrated serialized revision allocator or incremental extraction; SP-02 owns that proof. No production ELT, retention, lease, dbt, Dagster or real datasets are implemented.

## Remaining SC06 SP-05 criteria

This is **not a full SP-05 pass**. Actual Metabase connectivity and role configuration, protected UI and no public share, separate scoped trusted local operator accounts, merchant API authorization and immediate revocation are not tested here. App dashboard/card caching and coherent user-facing exports are not tested. Production warehouse roles, separate Metabase metadata, failure/staleness status, production source reconciliation and the SP-02 integration remain to be verified. No application/API access or merchant permissions are represented by the SQL role. The proof does not approve M0 or a baseline change.
