# SC-T07 synthetic recovery fixture

Run `node tests/integration/recovery/run.mjs` from the repository root. Docker must have the exact PostgreSQL and RustFS digests from `infra/versions.lock.json` cached. The runner never pulls images, accepts no resource names or endpoints, and cleans up only container IDs returned by its own Docker creates. PostgreSQL uses tmpfs; RustFS uses a disposable container-owned volume removed with the container. No developer volumes or global prune are used.

The fixture captures a single OLTP archive containing merchant and mock_payment schemas, an analytics archive with synthetic Dagster and Metabase metadata, the fixture role definition without passwords and archive ACLs, and actual RustFS object bytes. An in-memory manifest identifies schema version, UTC time, Git source commit, image digests and SHA-256 digests. Restore verifies every digest and the manifest checksum before target writes, then restores into fresh independent resources after removing the sources. The test checks matching OLTP references, metadata, role grants and actual denial, object content, corruption refusal, and guarded synthetic reset.

This is a synthetic, in-memory feasibility fixture, not an operational backup or a production restore. See [recovery runbook](../../../docs/runbooks/recovery.md) for limits and integration handoff.
