# M6 #27 · Synthetic archive-retention evidence

This isolated exercise covers the O-11 / ADR-12 / SC05 daily-backup and seven-day purge behavior and the retention portion of AX-09. It runs without Docker and writes only into a newly created, explicitly marked temporary fixture. The payloads are synthetic; virtual UTC dates advance without changing the host clock. Each daily archive uses the existing checksummed, exclusive `writeArchive` / validated `readArchive` helpers.

The exercise validates every existing entry before creating a daily archive, writes and validates the new archive before pruning, and prunes only archives strictly older than the UTC day six days before the run. A seven-day run including today is retained; the exact seven-day-old boundary is pruned. Unknown names, invalid dates, future archives, corrupt or foreign-marker archives, and symlinks stop the run before pruning. Fixture cleanup is confined to the temporary directory created by the exercise; it does not discover or clean existing backup directories.

Run from the repository root:

```sh
node --test tests/integration/retention/daily-retention.test.mjs
node tests/integration/retention/daily-retention.mjs
```

The integration run completed ten virtual daily runs and retained seven archives (`2026-11-04` through `2026-11-10`). Both tests passed. They cover the exact age boundary, duplicate daily-run rejection, corrupt/foreign/symlink/unowned-entry refusal, and an independent protected file remaining unchanged. Each fixture uses a process-scoped ownership marker and removes its own files without recursive deletion.

The virtual exercise did not establish pilot scheduling, coordinated writers or 30-day diagnostic retention. The [separate recovery run](m6.md#measured-business-recovery) covers actual database and object archives, migration upgrade/restore and protected roles.

## Isolated persistent pilot

On 27 November 2026, source `34a8708c873fbcdbcdd886b0cba7ff9db67cc65f`
ran `node scripts/pilot/run.mjs --isolated-pilot --archive-parent
<new-absolute-temp-directory> --once` in a dedicated Windows worktree. Node
24.22.3, pnpm 10.27.0, Aspire 13.6.5 and Docker 29.8.2 were used with offline
pnpm dependencies and the locked images. The Full recovery profile used
disk-backed Docker volumes, not the memory-storage profile. The process-only
Admin secret was generated randomly and not recorded. No OS task was created.
Full readiness took 115.7 seconds; the run completed in 380.67 seconds,
including seeding, capture and cleanup.

The live fixture completed prepaid checkout, delivery and same-cutoff BI
checks, then uploaded a second product image. Coordinated capture wrote
`daily-2026-11-27.archive`, with manifest timestamp
`2026-11-27T10:35:24.594Z`. The archive reader validated the manifest and
individual checksums for OLTP, analytics, Dagster, Metabase, private marker and
both product images. A separate, newly started Full graph restored that exact
archive. Its PostgreSQL role and marker checks covered both OLTP schemas and
the analytics database; the restored Dagster run was successful, the Metabase
collection was present, and the two catalog entries matched the archived
inventory and bytes via private RustFS and the public Storefront. This
independent graph reached readiness in 67.2 seconds. The graph and its owned
resources were cleaned up; the archive remains outside Git.

The independent verification uses the archive helpers and is available as
`scripts/pilot/verify-restore.mjs`; see the [runbook](../runbooks/recovery.md).
An earlier verification attempt restored the data but its public-image helper
import required a live fixture environment; the independent verifier instead
queries the restored catalog and reads the image route without seeding data.
The focused archive and scheduler tests passed 15, with one Windows symlink
case skipped for missing privileges. The virtual scheduler test covers same-day
restart and the seven-day boundary; it does not prove seven calendar days of
live backups.

The original independent restore left the merchant API and worker running while
restoring and used a newly generated customer HMAC key. It demonstrates the
reported marker, metadata and image observations only, not coordinated target
restore or analytics pseudonym continuity. Changing or losing the source key
requires a full analytics rebuild; that rebuild was not performed. The updated
verifier requires the operator to provide the same protected source key and
quiesces target writers, but those changes have not yet had a Full pilot run.

This is not a timed incident drill: no incident onset, verified business
readiness, measured pilot RPO/RTO, pending provider replay, post-restore BI
reconciliation, Metabase login or owner sign-off was established here. The
launcher creates a new directory and fresh graph on every process start, so
supervisor restart does not retain a continuous pilot dataset or inventory.
Seven-day operation across real restarts, 30-day diagnostic purge and NFR-04 /
AX-08 acceptance remain open.
