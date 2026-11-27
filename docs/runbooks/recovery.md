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

Every isolated pilot invocation requires an absolute `--diagnostics-db` path in
a private directory outside the worktree. On the first invocation also pass
`--init-diagnostics` to exclusively create the SQLite store and its pilot
binding. On restart, use the same path without `--init-diagnostics`; a missing,
foreign or differently bound store is rejected rather than replaced. The store
is bound to the canonical worktree, so use a separate store for each pilot.
Do not point it at business databases or delete a store as part of a restart.
The supervisor prints its path and starts retention before starting producers.

API payment signals, worker jobs and mock-provider webhook deliveries write only
allowlisted metadata; raw callbacks, credentials, error text and customer details
are not stored there. The supervisor purges records strictly older than 30 days
immediately and hourly, independently of backup success. Purge failures are
reported to stderr and retried; monitor the supervisor. The `--once` mode purges
once and is not a retention schedule. Keep the supervisor running while its
diagnostic data exists. The store is separate from backups and business audit,
receipt, event and ledger history; its purge does not delete those records.

Recording is best-effort. Each process queues up to 1,024 events and writes on a
worker thread; SQLite lock waits do not block the API or worker event loop. A
drop emits `Pilot diagnostics event dropped` at most once per process, without
event data or paths. Monitor stderr and storage health. Normal process exit
waits for pending writes; a crash or forced termination can lose them. This
store is not a durable business-event journal.

On Windows, PowerShell must be available. The diagnostics parent must be owned
by the current account and have a protected ACL granting access only to that
account, LocalSystem and Builtin Administrators; database, owner marker and
journal files must meet the same ownership and access requirements. Provision
the archive parent with inheritable ACLs for those principals before starting
the pilot. On POSIX the parent must be owned by the current user and not
group- or world-writable; the store and sidecars must be private.

This schedule does not manage Aspire, container runtime, telemetry collector,
or operating-system log retention. Configure and monitor those external sinks
separately, with the same redaction and 30-day policy, before pilot release.

Full O-11 coverage is not established by this store. Payment signals also go to
API stderr, inventory invariant signals go to API stderr, and Dagster stores
pipeline logs separately. Aspire, container and OS logs, Dagster storage, and
OTLP destinations need independently verified redaction, access controls and
30-day retention. The SQLite purge does not inspect or purge those sinks. Keep
business audit, receipt, event and ledger history for the demo dataset lifetime.

Live Aspire Full proof of pilot startup, restart, producers and scheduled purge
remains open. Unit and isolated integration tests do not establish full O-11
compliance or release acceptance.
