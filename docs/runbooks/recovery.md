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

## Isolated pilot dataset

The pilot requires an exclusively controlled Docker daemon and operator: Docker
does not prevent another authorized Docker client from mounting or replacing a
volume. Do not run this beside another AppHost or Docker operator. Use a
dedicated worktree, synthetic data, and an existing empty canonical directory
outside every Git repository, owned by the current user with mode `0700`.
Windows is rejected because Node cannot verify the directory's Windows ACL;
use a private POSIX environment instead.

```sh
node scripts/pilot/run.mjs --isolated-pilot --pilot-directory /absolute/private/pilot --init
node scripts/pilot/run.mjs --isolated-pilot --pilot-directory /absolute/private/pilot --resume
```

The first command creates private credentials, a random owner and archive
inventory. Stop it normally before running the second. Resume uses the same
owned PostgreSQL and RustFS volumes and customer HMAC key; it does not restore
the last archive or repeat fresh-only seeding. Preserve the private directory:
losing its credentials prevents safe resumption. An interrupted initialization
is not resumable. Stale ownership or worktree locks are never stolen; inspect
the session and containers before manually removing them.
Retained archive validation currently requires the image pins in each archive
to match the checkout's current pins. Do not change pins during a retention
window; a pin change blocks new scheduled backups until the inventory is
handled under a separately reviewed migration.

To destroy only the stopped pilot's three volumes, inspect the owner in the
private `.pilot-config.json`, then use the exact owner as confirmation:

```sh
node scripts/pilot/run.mjs --isolated-pilot --pilot-directory /absolute/private/pilot --destroy --confirm-owner OWNER
```

This preserves the private directory and archives. Destruction can stop after
partially removing volumes; inspect the owned resources before any manual
recovery. Do not use Docker volume pruning as a substitute. Live restart,
post-backup writes, authorization, and seven-day retention still require
independent verification.
