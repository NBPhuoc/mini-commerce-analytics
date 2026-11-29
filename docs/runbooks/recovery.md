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
`merchant.pilot_diagnostics` on both initialization and resume. Writers use the
existing merchant runtime connection and store only allowlisted fields. Audit,
receipt, event and ledger identities are not purge targets.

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

After each bounded run the worker reports either `Pilot diagnostics purge
completed; retention backlog remains` or `Pilot diagnostics purge completed;
no expired rows observed`. The latter is only a non-locking database snapshot:
concurrent transactions or newly expired rows can change the result. A skipped
overlapping tick emits `Pilot diagnostics purge still running; tick skipped`,
and an error, including a failed backlog check, emits `Pilot diagnostics purge
failed`. These messages omit database details and depend on worker warning
output being collected and monitored. Alert on failure, backlog, skipped ticks
and missing completion heartbeats; alert delivery is not established here.
Investigate failures and persistent backlog, including database availability,
locks and ingest rate.

The worker exposes `GET /health/diagnostics` for an independent operator
monitor. It returns 200 only after a purge finishes with no expired rows
observed, until two hours after that completion, and while the worker process has
no recorded selected-diagnostic drops or unconfirmed inserts. Disabled purge,
startup, failure, backlog, overlapping ticks, stale completion, shutdown or a
recorded worker-process loss returns 503. Unreachable or timed-out probes must
also alert. Keep this worker endpoint on a trusted operator network, and
configure an independent monitor and notification route; this repository does
not provide or verify alert delivery. Do not use it as business readiness or
restart the worker automatically on a retention alert.

The loss count is in-memory and resets on process restart. This endpoint does
not observe API-process losses; the API still reports those through its
rate-limited stderr warning. A later successful purge cannot clear a worker loss
count, but a 200 remains a recent worker snapshot, not proof of durable loss
monitoring, continuous retention or complete capture.

After the exclusive window, run `pnpm build` then `pnpm test:pilot:diagnostics`
in a separate worktree with an exclusively controlled disposable Docker daemon.
The fixture creates and removes its own pinned PostgreSQL container; its
database does not exist after the fixture exits.

A separate, independently owned disposable database and migration setup for a
live synthetic worker/probe exercise remains to be provided and verified. Do
not point that exercise at the fixture's removed database or at the real pilot.
Once such a setup exists, run a separate synthetic worker with purge enabled
and an independent HTTP monitor. Verify startup, successful purge, locked
expired-row backlog, revoked function execution or database outage, recovery,
worker stop and unreachable probe; confirm 503 or unreachable alerts without
logging credentials. Compare synthetic business and provider rows before and
after. The database fixture alone does not perform this worker/probe exercise.

Missed ticks are not replayed. A worker restart initiates a new bounded run
against the available database, then resumes the hourly schedule. A stopped
worker, disabled purge, repeated failures or sustained backlog can leave rows
older than 30 days indefinitely: there is no hard maximum retention age.

Run `pnpm test:pilot:diagnostics` after building to exercise the isolated
PostgreSQL sink and purge. New OLTP archives exclude diagnostic table rows while
retaining its schema and all business records. Previously created archives,
PostgreSQL WAL and other physical backups may still contain diagnostics.
Archive encryption, access, deletion and actual pilot scheduling require
independent verification.

The retained pilot volumes support clean launcher stop and resume. A
[synthetic persistent Full exercise](../evidence/m6-pilot-diagnostics-live.md)
observed one current diagnostic row surviving a clean resume, alongside
correlated worker signals and direct purge. An aged row disappeared after a
65-minute wait, but no specific scheduled purge invocation was captured; this
does not establish crash recovery or general persistence. Archive restores do
not recover excluded diagnostic rows.

O-11 remains open: API stderr, inventory alerts, worker, Dagster, Aspire,
container and OS logs, and OTLP destinations need independent redaction,
access controls and retention. The database purge does not control these sinks,
PostgreSQL WAL, backups, replicas, or physical storage reclamation.

## Isolated pilot dataset

The pilot requires an exclusively controlled Docker daemon and operator: Docker
does not prevent another authorized Docker client from mounting or replacing a
volume. Do not run this beside another AppHost or Docker operator. Use a
dedicated worktree, synthetic data, and an existing empty canonical directory
outside every Git repository. On Linux it must be owned by the current user
with mode `0700`. On Windows the directory ACL must be protected from
inheritance and grant access only to the current user and SYSTEM, with the
current user's allow entry inheritable by files and directories. The launcher
checks ACLs without changing them. On Windows, file contents are flushed, but
directory-entry durability after sudden power loss has not been established.
Automatic pruning is disabled: daily archives and attempt records accumulate
indefinitely, and completed temporary hard links are retained. Each temporary
hard link refers to the same file as its daily archive, not a second archive
copy; nevertheless, retained daily archives can exhaust disk space and prevent
future backups. Monitor and alert on free space and arrange separately reviewed
backup and retention procedures before space runs low. Do not manually remove
links or archives as a substitute for an approved procedure. O-11 and
seven-day retention acceptance remain open. Neither retained links nor a
successful restart proves survival of sudden power loss.

The [Windows file flush API](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-flushfilebuffers)
documents flushing file buffers, and an administrative volume flush for open
files; it does not establish durability of this scheduler's hard-link
publication and directory updates. A
[directory handle](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-createfilew)
or a [hard link](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-createhardlinkw)
alone is not a demonstrated namespace durability barrier. Do not enable pruning
until a supported barrier or alternative publication protocol is established
and verified for the actual filesystem and failure model.

```sh
node scripts/pilot/run.mjs --isolated-pilot --pilot-directory /absolute/private/pilot --init
```

The command creates private credentials, a random owner and archive inventory.
After a successful normal stop, the launcher stops the graph, seals the owned
volumes, and records private clean-stop evidence. To resume the same dataset:

```sh
node scripts/pilot/run.mjs --isolated-pilot --pilot-directory /absolute/private/pilot --resume
```

When started as a Node `fork` child, its parent may send the exact IPC string
`mec-pilot-stop` to request the same clean shutdown as SIGINT or SIGTERM.
Other IPC messages are ignored. This grants stop authority to the IPC parent;
it does not authenticate a compromised parent or privileged local process.
No network listener is created. A parent disconnect is not a clean-stop request.

Startup uses synchronous subprocesses. A stop request received while one is
running is queued until that call returns; it does not interrupt the subprocess
or prevent work already started within the current startup stage. The launcher
processes queued requests at stage boundaries before proceeding. A timeout,
forced termination, crash or uncertain graph shutdown is not a clean stop:
preserve the pilot directory, locks and volumes for inspection.

If resume is cancelled before any writable service starts, the launcher can
restore the consumed clean evidence only after safe cleanup. Once writable
startup is attempted, or if shutdown, detachment or seal integrity is
uncertain, interruption does not restore the old evidence. Preserve the
directory and volumes for inspection rather than retrying initialization.

Resume consumes that evidence before startup and compares the final retained
volume state against the seal offline before any writable services start.
Missing evidence or a final state that differs from the seal or cannot be
verified is refused; preserve the directory, credentials and volumes. This
comparison does not detect intermediate modifications that are restored to the
sealed state before verification, and it is not an audit trail. An interrupted
initialization is not resumable. Stale ownership or worktree locks are never
stolen; inspect the session and containers before manually removing a confirmed
stale lock.

If guard creation reports an uncertain outcome, Docker may still create the
named guard after the immediate inspection finds nothing. Preserve both locks,
the pilot directory and every volume; do not retry or remove a container based
only on its name. An operator must establish that the original daemon request
has settled and verify ownership, mounts and graph shutdown before any
separately reviewed cleanup. A failed graph stop likewise retains the guard.

An uncertain ownership or readiness marker write also retains both locks and
any existing guard. The named container may appear after the client times out.
Preserve all volumes and the pilot directory; do not retry, release locks, or
remove a container based only on its name. Establish that the original daemon
request has settled and verify its ownership labels, mounts, termination and
detachment before any separately reviewed recovery. Remove stale locks only
after all pilot processes have exited and these checks are complete; removing
them does not resolve marker uncertainty or make `--init` or `--resume` safe.

The read-only volume seal scanner requires the pinned Docker image
`python@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64`
to be present locally; the launcher does not pull it automatically. Provision
and inspect that exact digest-only reference before starting the pilot. A tag
alone or a tag-plus-digest lookup does not establish that this reference is
available. The pinned PostgreSQL image is also required locally for resume and
sealing. Missing images fail closed; preserve the pilot state and volumes.

The older `--archive-parent ... --once` interface is no longer supported. For a
new pilot, create the private empty directory described above and use
`--pilot-directory <absolute-path> --init --once`. Existing archives are not
adopted; preserve them for a separately reviewed migration.

After a process crash or reboot, stop all pilot processes and inspect the owned
session, containers, locks and archive inventory. A consumed or absent clean
record prevents automatic resume; manually removing a stale lock does not
recreate it. Never steal a lock from a live process. Preserve the directory,
credentials and all volumes while investigating; do not rerun initialization
over them. File and directory operations do not establish durability through
sudden power loss, particularly on Windows where this implementation does not
flush directory entries. Storage, filesystem and Docker volume power-loss
recovery remain unverified.

If startup reports a missing volume ownership marker, including a crash between
volume creation and marker creation, stop. Preserve the private directory and
every volume. Do not modify, adopt or delete an unmarked volume based on Docker
labels. Consult a Docker expert for read-only inspection and recover data from a
verified archive to a separate fresh pilot through a separately reviewed
recovery procedure. There is no automatic adoption, and the independent
verifier below is a disposable verification graph, not a pilot recovery tool.
The ownership error points to this runbook.

Volumes created by older pilot launchers lack the root ownership markers
required by this version. They are refused rather than adopted or deleted;
no migration of those retained datasets has been verified.
Retained archive validation currently requires the image pins in each archive
to match the checkout's current pins. Do not change pins during a retention
window; a pin change blocks new scheduled backups until the inventory is
handled under a separately reviewed migration.

Automatic destruction refuses retained pilot volumes because root markers alone
cannot prove their contents are owned. Preserve the volumes and consult a Docker
expert for a separately reviewed recovery or disposal procedure. Do not use
Docker volume pruning as a substitute. Live restart, post-backup writes,
authorization, and seven-day retention still require independent verification.

The independent verifier is available for a trusted daily archive. Supply the
original `customerHmacKey` from the private `.pilot-config.json` as
`MEC_CUSTOMER_HMAC_KEY` in the process environment; never print or commit it.
Use a dedicated worktree with no active AppHost, then run:

```sh
node scripts/pilot/verify-restore.mjs --isolated-fixture --archive <absolute-daily-archive>
```

The verifier checks privacy of the archive and its immediate directory and
validates checksums before starting a fresh isolated graph. It stops and drains
writers during restore, resumes them, and checks PostgreSQL roles and markers,
private objects and catalog image bytes, public-image eligibility, the Dagster
run and Metabase collection metadata. It cleans up its own graph. It does not
prove post-backup writes, business reconciliation, callback replay or Metabase
login. The operator must supply the original key: the verifier authenticates it
against a commitment in the archive before creating the restore graph. Legacy
archives without that commitment are refused for keyed pilot resume and restore;
retain them and capture a new archive from the verified source pilot. Losing or
changing the key loses pseudonym continuity and requires a full analytics
rebuild, which this verifier does not perform.

Keep the archive, its path and ancestors under the operator's control throughout
the run; privacy checks are point-in-time and cannot prevent privileged access
or concurrent replacement. Checksums detect corruption, not malicious
substitution. Without `--once`, the pilot supervises a UTC daily schedule; it
is not an OS scheduled task. Monitor stderr and alert on failures. Inspect
stale locks, temporary files and partial retention before manual recovery.
After an interrupted archive write, a complete journal-matched temporary is
validated and published without overwriting an existing daily archive.
Unreadable, incomplete, foreign, conflicting or key-mismatched files stop
recovery and must be preserved for inspection. Do not remove a stale lock until
confirming that no supervisor still owns it.
