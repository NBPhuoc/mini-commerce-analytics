# SC-T07 disposable PostgreSQL recovery fixture

From the repository root, with Docker Desktop using Linux containers and the repository-pinned PostgreSQL image already cached:

```sh
node tests/integration/recovery/run.mjs
```

The script reads the PostgreSQL digest and platform from `infra/versions.lock.json`; it does not pull images. It creates randomly named source and target containers, binds no ports, and uses only synthetic data and generated credentials. The source dump is restored twice into distinct target databases. A target-only update demonstrates target/source isolation. An unsafe reset request against the reserved `postgres` database is rejected by the fixture guard; the destructive callback remains uncalled and the database remains queryable. This guard is sample evidence, not a production reset implementation.

Both PostgreSQL data directories use container-local tmpfs. Cleanup validates each removal target against the two random fixture container names, removes only names tracked as started by this run with `docker rm -f -v`, and verifies both fixture containers are gone. No named volumes or host dump files are created; no pre-existing container or volume is passed to a removal command. Do not run with an uncached image: obtaining an image is intentionally a separate operator action.

## Recorded result

`node tests/integration/recovery/run.mjs` — PASS (exit 0, 4.33 s).

```text
PASS SC-T07: pinned 17.12-alpine PostgreSQL source + target; two isolated restores; unsafe reset refused before action; 1825 archive bytes
CLEANUP PASS: removed only fixture-owned containers sc-t07-e941bc715a2775d7-source, sc-t07-e941bc715a2775d7-target; no pre-existing container or volume was targeted; PostgreSQL data used tmpfs
```

## Scope and remaining gates

This proves only a small PostgreSQL custom-format dump/restore and fixture-level unsafe-reset refusal. It does not back up both production OLTP schemas together, roles/configuration, analytics, object contents/metadata, Redis-rebuild state, or secrets; nor does it test quiescence, checksums/manifests, retention, recovery-point/recovery-time objectives, app migrations, data reconciliation, or full-app readiness. The synthetic target databases are disposable and isolated from all existing/user databases. SC-T07 full-environment and NFR-04 daily backup/restore evidence remain open.
