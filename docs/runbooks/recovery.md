# G3 recovery drill

Run `pnpm test:recovery` from the repository root to verify the archive, two independent restores, corruption rejection and reset guards. The test uses Node 24, Docker Linux containers, and the pinned PostgreSQL and RustFS digests. It creates its own source and target containers and removes only those container IDs and their anonymous volumes.

For a persistent synthetic archive, create the Git-ignored `backups` directory, then use a new filename.

```sh
pnpm backup --fixture --archive backups/g3-fixture.json
pnpm restore --fixture --archive backups/g3-fixture.json
pnpm db:reset --fixture --env test --target synthetic-recovery-target --confirm synthetic-recovery-target
```

Backup uses an exclusive file create and cleans up its fixture source. Restore validates image pins, manifest checksum and each payload checksum before creating independent targets. A corrupt archive exits nonzero. Retry into a fresh fixture after checking the archive, image pins and Docker health. Inspect the process output for the validation and cleanup result. Keep invalid archives for review if needed and put fresh backups in new files. Reset operates on a synthetic database created by that invocation and requires all four options shown above.

The drill uses one consistent dump of both OLTP schemas, separate warehouse, Dagster and Metabase databases in an analytics PostgreSQL container, password-free role metadata and grants, and bytes retrieved from RustFS. It verifies stable merchant/mock references, warehouse cutoff, role isolation, metadata and object bytes in the fresh target. The manifest records source commit, capture time, cutoff and hashes. The checksum detects accidental damage. Use only archive files produced by this fixture in a trusted local directory.

The databases and metadata in the standalone drill are synthetic.

## Running Aspire full

Use a dedicated Git worktree with Node 24, pnpm 10, the pinned Aspire CLI and local Docker Linux containers. Run these commands from the worktree root.

```sh
pnpm install --frozen-lockfile
aspire restore --apphost infra/apphost/apphost.mts --non-interactive --nologo
pnpm build
pnpm test:recovery:full --isolated-fixture
```

The drill refuses a worktree with an active AppHost. It starts its own full graph with a generated run ID, credentials and RustFS volume. It seeds synthetic rows in both OLTP schemas and the warehouse, writes a private object, runs a real Dagster job and creates a Metabase collection. The exclusive temporary archive holds four PostgreSQL dumps and the RustFS object. The tool checks the archive before confirming reset, removes the source resources it verified, and reads the archive again to restore into an independently started graph.

During restore the target's Dagster processes and Metabase are stopped. After they restart, the drill checks database ownership and permissions, scoped object reads and exact bytes, the Dagster run over GraphQL, and the collection through a new Metabase login. The dump skips Metabase session and login-history rows so the target starts a fresh session. Cleanup removes the temporary archive and only Docker resources owned by the drill. If the drill reports an ownership mismatch, keep the checkout and inspect its Aspire session before retrying. Start a fresh worktree if that checkout is still in use.

The source capture stops the fixture's merchant worker and API, Dagster daemon, web and code containers, and Metabase. It checks the owned Aspire session and container identities, waits for database clients to drain, captures the business snapshot, database dumps and private objects, then checks the stopped resources and database clients again. PostgreSQL and RustFS stay available. It resumes the attempted resources and requires the graph to become ready; a failed capture or resume fails the drill. The relay remains held for the pending signed event.

The coordination applies to the dedicated synthetic graph. Pilot scheduling and retention require separate evidence. Fixture RPO is the conservative interval from before capture to the simulated incident. RTO runs from the incident to verified target readiness. Independent rollback and cleanup follow the measurement.

## Pilot diagnostics

The isolated pilot enables selected payment, provider and worker diagnostics in
`merchant.pilot_diagnostics`. Writers use the existing merchant runtime
connection and store only allowlisted fields. Audit, receipt, event and ledger
identities are not purge targets.

When `MEC_PILOT_DIAGNOSTICS_PURGE=1`, the worker starts a purge on
initialization and schedules another every hour. Each database batch deletes
at most 1,000 rows with `occurred_at` strictly earlier than the database
transaction time minus 30 days, oldest first; locked rows are skipped. A run
stops when a batch deletes fewer than 1,000 rows or after 100 batches, so it
can remove at most 100,000 rows per run. This is a ceiling, not guaranteed
throughput: locks, errors, shutdown, and overlapping scheduled ticks can reduce
it. A tick is skipped while the previous run is still in progress.
With a healthy worker and no backlog or locks, an eligible row normally waits
up to the next hourly tick plus execution time; scheduling and database delays
can extend that interval.

After 100 full batches the worker emits `Pilot diagnostics purge may have a
retention backlog`; this is a warning, not proof that rows remain. It emits
`Pilot diagnostics purge failed` on failure. Both warnings omit raw payloads
and depend on the worker's warning output being collected and monitored; no
alert delivery is established here. A short batch can also leave locked expired
rows behind without a backlog warning. Investigate failures and persistent
backlog, including database availability, locks and ingest rate.

Missed ticks are not replayed. A worker restart initiates a new bounded run
against the available database, then resumes the hourly schedule. A stopped
worker, disabled purge, repeated failures or sustained backlog can leave rows
older than 30 days indefinitely: there is no hard maximum retention age.

The isolated runner accepts `--isolated-pilot --archive-parent <absolute-path>`
and optionally `--once`; it requires `MEC_PILOT_ADMIN_PASSWORD` in the
environment. Run `pnpm test:pilot:diagnostics` after building to exercise the
isolated PostgreSQL sink and purge.

New OLTP archives exclude the diagnostic table's rows, while retaining its
schema and all business records. Previously created archives may still contain
diagnostics; seven-day archive cleanup is scoped to the current pilot directory
and is not established across launcher restarts. PostgreSQL WAL and other
physical backups may also retain copies. Archive encryption, access, deletion
and actual pilot scheduling require independent verification.

The recovery launcher creates a fresh isolated graph and removes its owned
PostgreSQL volumes, including the diagnostic rows, on cleanup. New archives
exclude those rows, so neither a later launcher run nor an archive restore
recovers them. The sink persists across API/worker restarts only while the same
database remains available; this is not evidence of safe normal restart or
restore of pilot diagnostics. Live Aspire Full startup and scheduled purge
remain unverified.

O-11 remains open: API stderr, inventory alerts, worker, Dagster, Aspire,
container and OS logs, and OTLP destinations need independent redaction,
access controls and retention. The database purge does not control these sinks,
PostgreSQL WAL, backups, replicas, or physical storage reclamation.
