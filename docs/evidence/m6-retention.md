# M6 #27 · Synthetic archive-retention evidence

This historical isolated exercise covers fixture behavior for the O-11 / ADR-12 / SC05 daily-backup and seven-day purge policy and the retention portion of AX-09; it is not acceptance of the current persistent pilot. It runs without Docker and writes only into a newly created, explicitly marked temporary fixture. The payloads are synthetic; virtual UTC dates advance without changing the host clock. Each daily archive uses the existing checksummed, exclusive `writeArchive` / validated `readArchive` helpers.

The exercise validates every existing entry before creating a daily archive, writes and validates the new archive before pruning, and prunes only archives strictly older than the UTC day six days before the run. A seven-day run including today is retained; the exact seven-day-old boundary is pruned. Unknown names, invalid dates, future archives, corrupt or foreign-marker archives, and symlinks stop the run before pruning. Fixture cleanup is confined to the temporary directory created by the exercise; it does not discover or clean existing backup directories.

Run from the repository root:

```sh
node --test tests/integration/retention/daily-retention.test.mjs
node tests/integration/retention/daily-retention.mjs
```

The integration run completed ten virtual daily runs and retained seven archives (`2026-11-04` through `2026-11-10`). Both tests passed. They cover the exact age boundary, duplicate daily-run rejection, corrupt/foreign/symlink/unowned-entry refusal, and an independent protected file remaining unchanged. Each fixture uses a process-scoped ownership marker and removes its own files without recursive deletion.

The virtual exercise did not establish pilot scheduling, coordinated writers or 30-day diagnostic retention. The [separate recovery run](m6.md#measured-business-recovery) covers actual database and object archives, migration upgrade/restore and protected roles.

Current Windows pilot behavior differs from this virtual fixture: automatic
pruning is disabled because directory-entry durability is unproven. Daily
archives and attempt records accumulate indefinitely, risking disk exhaustion
and missed backups. Completed temporary hard links remain, but share the
corresponding archive's data rather than duplicating it. Monitor free space and
follow the [runbook](../runbooks/recovery.md#isolated-pilot-dataset); do not
infer seven-day purge from this fixture. O-11 and seven-day retention acceptance
remain open.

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
quiesces target writers. The subsequent run below exercised those changes.

### Coordinated pilot and independent restore repeat

On 27 November 2026, source commit
`b06e5b45d351b28cdb61ae9a5c2b1db1251430fb` ran in this dedicated worktree.
Node 24.22.3, pnpm 10.27.0, Aspire CLI 13.6.5 and Docker Server 29.8.2 were
used. The default Aspire CLI was 17.0.0; 13.6.5 was installed separately in a
new temporary tool directory and placed first in the process PATH. Aspire
reported no active sessions before the run. Other Docker containers were left
alone. The Full profile used persistent storage, not memory storage.

The operator generated separate random 32-byte hexadecimal Admin and customer
HMAC secrets in the parent process environment. The same HMAC key was supplied
to both commands; neither secret was printed or committed. A new archive parent
outside Git was used, not the prior archive:

```sh
node scripts/pilot/run.mjs --isolated-pilot --archive-parent <new-absolute-temp-directory> --once
node scripts/pilot/verify-restore.mjs --isolated-fixture --archive <new-daily-archive>
```

Both commands passed. Full readiness was 76.5 seconds for the pilot and 73.8
seconds for the independent restore; combined elapsed time including fixture
work and cleanup was 466.42 seconds. The pilot passed prepaid checkout, delivery
and same-cutoff BI before capture. The archive manifest records
`2026-11-27T11:02:02.254Z`, the source commit above and two catalog images.
The restore verified both OLTP schemas, analytics, Dagster run metadata,
Metabase collection metadata, the private marker and both catalog images.
The verifier checks private image bytes and checks public bytes only when an
image is eligible for publication.

Both capture and restore completed the shared quiescence controller: it
verifies owned resources, stops the API, worker, Dagster and Metabase, checks
both PostgreSQL servers for zero other client backends before and after the
operation, then resumes resources and checks readiness. This establishes the
fixture checks, not independent observation of every possible external writer.
Afterward Aspire reported no sessions and Docker listed no recovery-labelled
containers or `mec-rustfs-recovery-` volumes. Unrelated containers continued
independently. The new synthetic archive remains outside Git; the temporary
pinned CLI installation remains. The generated HMAC key existed only in the
finished process and was not retained: this archive cannot establish future
pseudonym continuity without that key or an analytics rebuild.

The first launch attempt stopped before creating an archive or graph because
Windows PowerShell lacked the newer static random-byte API; the repeat used
`RandomNumberGenerator.Create()` instead. The newly created archive parent
initially inherited additional local group access. After the run, its ACL was
restricted to the current account and SYSTEM; `icacls` confirmed that the
archive inherited those permissions. The archive was synthetic, but it was not
restricted to those principals throughout the run. The focused command
`node --test tests/integration/retention/pilot-schedule.test.mjs
tests/integration/aspire-recovery/archive.test.mjs
tests/integration/aspire-recovery/quiescence.test.mjs` passed 19 tests, with
one Windows symlink privilege skip. The fixture emitted a Dagster supersession
warning; it did not prevent the run.

This is not a timed incident drill: no incident onset, verified business
readiness, measured pilot RPO/RTO, pending provider replay, post-restore BI
reconciliation, Metabase login or owner sign-off was established here. The
tested launchers created a new directory and fresh graph on every process
start; those runs did not demonstrate restart continuity.
Seven-day operation across real restarts, O-11 and seven-day retention
acceptance, 30-day diagnostic purge and NFR-04 / AX-08 acceptance remain open.

### Normal-stop/resume preflight blocked

On 27 November 2026, at source `eb2b4ffa83bcc881d6f9bf43aa44ad50f3c08dac`,
the Windows preflight stopped before creating a pilot. `docker ps --format
'{{.ID}} {{.Names}}'` returned no running containers at that instant. A
read-only Windows process inventory found two other OMP processes whose command
lines matched `aspire`, `apphost`, `pilot`, or `recovery`; their activity and
access to the shared daemon were not established. An empty container list does
not establish exclusive control of the daemon or absence of another operator.
The required scanner image inspection also reported the pinned image absent
locally. Node was 24.22.3 and pnpm was 10.27.0.

No pilot directory, credentials, graph, archive or volumes were created for
this attempt; no existing Docker resource was changed or pruned. Initialization,
daily backup, post-backup write, normal stop, resume, authorization, object
bytes and archive-inventory verification were not performed. Establish an
exclusive operator window and provision the runbook's exact scanner digest
before a new attempt. Seven real days, O-11, and sudden power-loss durability
remain unverified.

### Normal-stop/resume retry preflight

On 27 November 2026, at source
`66d73cf4fc3affc62732755d0700c6ea52af05d4`, a retry preflight found the exact
pinned scanner and PostgreSQL images locally. Node 24.22.3, pnpm 10.27.0,
Aspire CLI 13.6.5 and Docker client/server 29.8.2 were observed. Docker
reported no running containers, and `aspire ps --format Json --non-interactive
--nologo` returned `[]`. A process inventory found no matching active
Docker/Aspire/Node pilot or AppHost command. The lead supplied the isolated
operator window on the assumption that no other Docker client intervenes;
these point-in-time checks cannot prove future daemon exclusivity.

The pinned `aspire restore --apphost infra/apphost/apphost.mts
--non-interactive --nologo` and `pnpm build` passed. The retry did not
establish a controlled Windows signal and monitoring procedure capable of
stopping the supervised launcher normally after a post-backup write while
preserving everything on foreign activity. It therefore stopped before
creating a pilot directory or launching a graph. No initialization, backup,
write, seal, resume, authorization or object-byte verification was performed.
No Docker resources were removed or pruned. Live restart, O-11, seven-day
retention and sudden power-loss durability remain unverified.

### Normal-stop/resume retry: scanner lookup failed during preflight

On 27 November 2026, source
`e5d3e53691fca66c829d897f6f6e50cd50775348` ran in the dedicated Windows
worktree. The lead accepted an isolated-operator window on the assumption that
no other Docker client intervenes; point-in-time checks do not guarantee future
exclusivity. `docker ps --format '{{.ID}} {{.Names}}'` showed no running
containers and the Windows process check found no `docker` or `aspire`
processes. Node was 24.22.3, pnpm 10.27.0 and Docker client/server were
29.8.2. Aspire 13.6.5 reported `[]` from `aspire ps --format Json
--non-interactive --nologo`, and `aspire restore --apphost
infra/apphost/apphost.mts --non-interactive --nologo` succeeded.

The initial `docker image inspect` of
`python:3.12.16-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64`
returned the pinned digest. A new empty directory outside Git was created with
inheritance disabled and access restricted to the current account and SYSTEM.
The pinned CLI executable was placed first on the launcher's PATH. The command
`node scripts/pilot/run.mjs --isolated-pilot --pilot-directory <private-directory> --init`
exited 1 at `preflightPilotScanner`: the pinned scanner image was not present.
A subsequent `docker image inspect` returned `No such image`; the Docker
context was `desktop-linux`. The cause of the failed lookup was not established;
this does not establish that the image was deleted. The attempt was aborted
rather than pulling an image or proceeding under an uncertain operator window.

The pilot directory remained empty and the worktree recovery lock was absent.
No pilot credentials, owned volumes, graph or archive were created. A bounded
attempt to read Docker image events timed out without an observation explaining
the change. No resources were removed or pruned. Backup, post-backup business
write, normal stop, seal, resume, authorization and object-byte comparison were
not performed. Live continuity, seven-day retention, O-11 and power-loss
durability remain open.

### Normal-stop/resume retry: RustFS exited during initialization

On 27 November 2026, source `2ab5096191150b49c0172930b52c6f7c5bdfa00f`
ran in the dedicated Windows worktree under the lead's exclusive-operator
assumption. Before launch, Docker context `desktop-linux` and daemon ID
`f9419990-ea89-4fb9-b8e7-5c5d9caa5138` were observed, with no running
containers or `docker.exe`/`aspire.exe` processes and no Aspire sessions.
Node was 24.22.3, pnpm 10.27.0, Aspire CLI 13.6.5 and Docker Server 29.8.2.
The pinned PostgreSQL repository digest inspected successfully. Both the exact
scanner tag-plus-digest reference and the scanner image ID inspected as
`sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64`;
the exact reference was inspected again immediately before launch. These
successful lookups do not explain the earlier intermittent failure.

A new protected private directory outside Git was created, and
`node scripts/pilot/run.mjs --isolated-pilot --pilot-directory
<private-directory> --init --once` was attempted. It passed scanner preflight
and began the persistent Full graph, but exited 1 when `object-storage entered
Exited` during readiness. The reason for the RustFS exit was not established.
The launcher cleaned up its Aspire session; `aspire ps` returned `[]` and
the worktree recovery lock was absent. The private directory retains its
pilot configuration and archives directory, and three owner-labelled pilot
volumes remain. No unrelated resource was removed or globally pruned. Preserve
this interrupted initialization and its volumes; it is not resumable.

The graph never reached fixture seeding or archive capture. No post-backup
write, clean seal, resume, authorization or object-byte comparison was
performed. The `--once` attempt also would not by itself demonstrate a write
after the backup. Live continuity, O-11, seven-day retention and sudden
power-loss durability remain unverified.

### Isolated RustFS startup diagnosis

On 27 November 2026, a separate synthetic local volume used the pilot storage
labels and the actual fresh-marker command, then started the pinned RustFS
1.0.7 image with the Full resource's `/data`, environment and random synthetic
credentials. The first trial exited 1 within ten seconds; its redacted error
was `Server runtime failed: File access denied`, with no OOM kill. The
synthetic failed container and volume were retained for inspection.

Two fresh isolated controls changed only whether the owner marker was written
before container creation. After five seconds, the unmarked container was
running and its volume root was `10001:10001` mode `750`; the marked container
had exited 1 and its volume root was `0:0` mode `755`. Docker populates an
empty volume from the image, but the marker makes the volume nonempty before
RustFS mounts it. The pinned image runs as `rustfs`, so it cannot write that
root-owned directory. This reproduces the reported symptom but the original
failed graph's container logs were unavailable; its exact exit reason remains
unconfirmed.

Fresh storage marker preparation now sets the root owner and mode to match the
pinned RustFS image. The service can replace the marker because it owns the
directory; marker identity alone is not trusted to authenticate retained
contents. Revalidate the numeric owner and mode if the image pin changes. This
does not alter PostgreSQL volumes or retained volumes.

`node --test tests/integration/aspire-recovery/pilot-rustfs.test.mjs
tests/integration/aspire-recovery/runtime.test.mjs` passed 16 tests, including
the real pinned RustFS startup and readiness check on a new marked volume.
The three original interrupted-pilot volumes and private directory remain
preserved and must not be adopted or resumed. No Full graph, backup, resume or
seven-day retention was exercised in this diagnosis.

### Normal-stop/resume preflight after RustFS fix

At source `18bacc41d4acf162009fc95ad090d7fa664f9305`, the Windows
preflight observed Node 24.22.3, pnpm 10.27.0, Aspire CLI 13.6.5 and Docker
client/server 29.8.2. The `desktop-linux` daemon ID was
`f9419990-ea89-4fb9-b8e7-5c5d9caa5138`. The exact pinned scanner reference
inspected as `sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64`.
`docker ps` showed no running containers, the process inventory showed no
`docker.exe` or `aspire.exe`, and `aspire ps --format Json --non-interactive
--nologo` returned `[]`. These checks do not prove future exclusivity.

An exited RustFS diagnostic container remained attached to a prior pilot-named
volume; it was not touched. The operator did not establish a controlled Windows
console signal procedure for stopping the supervised launcher after a
post-backup write without terminating it abruptly. The retry therefore stopped
before creating a new directory or starting a graph. No new volumes, backup,
business write, seal or resume were created, and no resource was removed.
The first failed Full graph's RustFS exit cause remains unconfirmed despite the
separate ownership reproduction. Live continuity, authorization, catalog
bytes, archive inventory, seven-day retention and power-loss durability remain
unverified by this attempt.

### Normal-stop/resume preflight at `daa11fb`

On 27 November 2026, the dedicated issue worktree was clean at
`daa11fb877be36bf0de1d5759c3991715930d2d3`. Node was 24.22.3, pnpm
10.27.0, Docker client/server 29.8.2, and the separately located Aspire CLI
was 13.6.5. Docker context `desktop-linux` reported daemon ID
`f9419990-ea89-4fb9-b8e7-5c5d9caa5138`; `docker ps` listed no running
containers and `aspire ps --format Json --non-interactive --nologo` returned
`[]`. A point-in-time process inventory found no `docker.exe` or
`aspire.exe`. Other OMP processes existed; exclusive control of the shared
daemon for the duration of the drill was not established.

The runbook's exact scanner reference,
`python:3.12.16-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64`,
failed `docker image inspect` with `No such image`. The tag alone inspected
successfully and reported image ID
`sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64`;
that does not establish that the required tag-plus-digest reference is
available. The cause of the failed exact lookup was not established.

The preflight stopped without pulling an image or creating a pilot directory,
credentials, graph, archive or volumes. Existing resources were not removed
or adopted. Initialization, backup, post-backup business write, clean seal,
resume, authorization, image-byte and archive-inventory checks were not run.
Establish an exclusive operator window and provision and inspect the exact
scanner reference before retrying. Live continuity, seven-day retention,
O-11 and Windows sudden-power-loss durability remain unverified.
