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

## Isolated pilot archive and independent restore

This is a synthetic fixture, not a production backup service. Use a dedicated
worktree, the pinned tools, Docker Linux containers, sufficient disk space and
no active AppHost in that worktree. Install with `pnpm install --offline
--frozen-lockfile`, restore the AppHost and build as above. Create a new private
absolute archive-parent directory outside the repository. Generate separate
32-byte random lowercase-hex values as `MEC_PILOT_ADMIN_PASSWORD` and
`MEC_CUSTOMER_HMAC_KEY`. Protect the customer key outside the archive and
provide the identical key to both commands; never print or commit either value.
If the source key is lost or changed, pseudonym continuity is lost and a full
analytics rebuild is required; this verifier does not perform that rebuild.

The launcher refuses an unverified or non-private archive parent before it
creates a child. On Linux, the parent must be owned by the effective user with
no group or other permissions (`0700` is suitable). On Windows, disable ACL
inheritance on the parent and grant access only to the current user and SYSTEM;
the owner must be the current user. The current user needs an allow entry that
inherits to both files and directories without the no-propagate flag. The check
examines inherited and inherit-only allow entries as well as explicit entries,
and refuses unsupported ACL entries. Provision and inspect the directory yourself; the launcher never
changes its ACL. Linux and Windows are supported; other platforms fail closed.
Restore also checks the archive's immediate directory and file without changing
their permissions. Ensure the complete path and its ancestors are controlled by
the operator, and keep permissions unchanged throughout the run: checks are
point-in-time and cannot prevent privileged access or concurrent ACL/path
replacement. Checksums do not authenticate an archive.
Then run:

```sh
node scripts/pilot/run.mjs --isolated-pilot --archive-parent <absolute-new-directory> --once
node scripts/pilot/verify-restore.mjs --isolated-fixture --archive <absolute-daily-archive>
```

The first command creates an owned child directory, seeds a synthetic Full
graph, captures all catalog image objects with the database and metadata dumps
after quiescing its writers, verifies the archive, resumes and cleans up its
own graph. The second validates checksums before starting a fresh owned graph,
stops and drains its API, worker, Dagster and Metabase during database and
object restore, then resumes them before checks. It verifies role/marker
isolation and service metadata, checks every image in private storage, and
expects public bytes only for eligible active catalog entries. The operator must
ensure the supplied key is the source key; the archive does not authenticate it.
It does not verify a business snapshot, pending callback replay, analytics
reconciliation or a Metabase login. Keep the archive restricted; checksums
detect corruption, not malicious substitution.

Without `--once`, the process supervises a UTC daily schedule and reports
failures to stderr; monitor it and alert on failure. Each invocation creates a
new child and a fresh synthetic graph. Restart does **not** resume the prior
graph or archive directory, so this launcher does not establish continuous
seven-day retention across process restarts. It is not an OS scheduled task.
Inspect an owned `.pilot-lock` and partial archive before any manual recovery;
never remove locks or resources belonging to another run. A supervisor exit
cleans up its fixture; preserve the archive separately. See
[pilot evidence](../evidence/m6-retention.md#isolated-persistent-pilot) for the
executed scope and remaining acceptance gaps.
