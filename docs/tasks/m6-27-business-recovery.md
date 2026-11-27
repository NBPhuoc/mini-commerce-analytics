# M6 #27 · Business recovery harness handoff

Baseline: CR-001, S06 NFR-04 and S12 AT-13; ADR-16. The current tested path is a coordinated synthetic persistent Full recovery that quiesces its source writers, archives two distinct checkout-product images, and verifies both images after restore and independent rollback. See the exact run and timings in [M6 coordinated-source-capture evidence](../evidence/m6.md#coordinated-source-capture). This does not establish pilot schedule or retention, production recovery objectives, or owner signoff.

For a new run, use a dedicated worktree with no active AppHost, pinned tools/images and sufficient Docker space. Follow the current [recovery runbook](../runbooks/recovery.md) to install and build, then run from the worktree root:

```sh
node tests/integration/aspire-recovery/run.mjs --business-recovery
```

The existing `pnpm test:recovery:full --isolated-fixture` caller remains available. The business-recovery mode imports `m5-live`, which imports the M4 commerce journey and its M3 setup; it requires their integrated API, UI proxies, provider dispatcher, worker, Dagster operational pipeline and published models. The Dagster container ID comes from the verified owned Full graph. It creates a positive-total synthetic checkout, verified payment and completed delivery, publishes operational data and checks M5's same-cutoff totals. It compares business digests after restore and an independent rollback, and archives and verifies two distinct catalog images through private RustFS reads and public Storefront routes. Existing role-denial, service-metadata and private marker-object checks also run. Only fixture-owned sessions, containers and volumes are reset. See the [latest M6 run](../evidence/m6.md#coordinated-source-capture) for recorded source and environment details.

The fixture RPO is the conservative interval from the lower-bound recovery point before source capture to the simulated incident; it is not an observed production backup schedule or a proven transactionally consistent multi-database instant. The synthetic source writers are stopped and drained during capture, while the databases are dumped separately. RTO runs from incident to verified readiness of the first restored graph, including its business and pipeline checks, and excludes independent rollback and cleanup. The runner prints timings; it does not automatically capture source commit or environment. Operators must separately capture sanitized command output, `git rev-parse HEAD`, and the Node, pnpm, Aspire CLI and Docker versions. The runner deletes its temporary archive on exit.

Remaining #27 evidence: pilot backup schedule and retention, production-writer coordination, production RPO/RTO, exact post-restore API authorization, recovery of post-backup writes, migration rollback and owner release signoff. The synthetic two-image result does not close these production or release gates. Do not mark NFR-04 or AT-13 fully accepted from this fixture alone.

## Historical verified diagnostic runs

The [M6 record](../evidence/m6.md#measured-business-recovery) contains the dated initial and refund-inclusive restore/rollback runs and their storage profiles and timings. The business fixture generates one customer HMAC key in memory and reuses it across its three graphs. The archive remains free of credentials and the original and restored roles retain their scoped ownership.

The 2026-11-26 memory-backed coordinated diagnostic also tested a new Dagster publication after restore. Report digests stayed equal and the publication digest advanced; its incident-to-readiness clock includes checking the resumed run.

The 2026-11-26 AX-08 run at `09d5546` used the same recovery fixture with a scoped loopback relay. It captured a pending provider payment, restored the verified archive, lost one acknowledgement and repeated the same signed event. The merchant recorded one ingress and one settlement. The fixture made the exact persisted pending row due after observing 503 so the dispatcher could retry within the diagnostic window. Dagster published 60,000 VND collected, 20,000 VND refunded and 40,000 VND net twice with identical business totals. A fresh rollback graph matched the pre-replay pending snapshot with its checksummed archive. [Timed M6 result](../evidence/m6.md#measured-business-recovery)

The 2026-11-26 physical diagnostic at `184d755` verified D: storage for both PostgreSQL instances and a default local Docker volume for RustFS in each of its three independently started graphs. The restored pending payment settled once and Dagster republished exact cash. Verified RTO was 228.501 seconds and the fixture RPO upper bound was 3.493 seconds. Independent rollback matched the captured snapshot. The product image was outside this run. [Physical recovery record](../evidence/m6.md#persistent-storage-diagnostics)

The 2026-11-26 follow-up at `a310097` archived the actual synthetic checkout PNG and proved identical bytes through Storefront in restore and rollback, with direct anonymous RustFS reads denied. It restored and replayed the pending payment on disk and verified exact BI at RTO 201.094 seconds and fixture RPO upper bound 3.803 seconds. [Physical media recovery](../evidence/m6.md#persistent-storage-diagnostics)

The 2026-11-27 coordinated physical run at source commit `5b73cedc83a8ca025fb66fe6c978133e6b7c04e6` passed `pnpm test:recovery:business` after an offline frozen install, pinned Aspire restore and workspace build. It restored two distinct catalog images byte-for-byte through private RustFS access and public Storefront URLs, verified anonymous object reads were denied and checked an independent rollback. Recovery-point lower bound: `2026-11-27T10:11:43.708Z`; incident: `2026-11-27T10:13:08.412Z`; verified readiness: `2026-11-27T10:17:28.599Z`; RTO **260.187 seconds**; fixture RPO upper bound **84.704 seconds**; complete run and cleanup **886.1 seconds**. No pre-existing container was stopped or removed, no recovery-owned container/volume or Aspire session remained, and no global prune ran. The initial attempt stopped before seeding on `dagster-daemon` Exited; cause was not isolated. [Recorded M6 evidence](../evidence/m6.md#coordinated-source-capture)

## Pilot restart verification

The launcher creates a private owner directory, isolated volumes, credentials
and archive inventory. After a successful normal stop and cleanup, it seals the
retained volumes and records private clean-stop evidence. Resume consumes that
evidence and compares the final retained state against the seal offline before
writable startup; it cannot detect an intermediate modification reverted before
verification. Interrupted provisioning, missing or consumed clean evidence,
and unverifiable contents fail closed. Automatic destruction still refuses
retained volumes; preserve the directory and volumes and follow the
[runbook](../runbooks/recovery.md#isolated-pilot-dataset). Windows directory
entry durability after sudden power loss remains unproven. Windows pruning is
disabled, so daily archives and attempt records accumulate indefinitely and
can exhaust disk space; retained temporary hard links share archive data.

The later synthetic pilot restart below verifies a post-backup category write,
limited authorization checks, public images and archive inventory. Full
business-digest and authorization coverage, O-11 and seven-day retention
acceptance remain open, including the currently disabled Windows purge. This
implementation does not close the production or release acceptance gates above.

### Issue #27 · Windows archive-pruning assessment

Pruning remains disabled on Windows in `scripts/pilot/schedule.mjs`: both
temporary hard-link cleanup and aged-entry deletion are gated on
`process.platform !== 'win32'`. This is intentional, not a missing date filter.
`scripts/pilot/durability.mjs::syncDirectory` only checks that the target is a
directory on Windows; it does not flush directory-entry changes. The recovery
runbook therefore prohibits automatic pruning until a supported namespace
durability barrier or alternative publication protocol is established and
verified on the actual filesystem and failure model.

The current inventory gives a useful starting boundary but not permission to
delete:

- `scripts/pilot/schedule.mjs::owned` requires an absolute canonical private
  directory and the exact `.pilot-owner`; `inventory` accepts only daily
  archive, attempt and journaled temporary names, rejects unknown/future and
  symlink entries, validates archive checksums and owner markers, and checks
  temporary hard-link identity against its daily archive. The Windows ACL
  verifier rejects symbolic links and permits only the current user and
  SYSTEM. These checks do not prove junction/reparse behavior against every
  Windows filesystem or a concurrent privileged actor.
- The seven-day policy is UTC day-based: retain today and the preceding six
  dates; only dates strictly before `today - 6 * DAY` are candidates. Current
  Windows code does not prune those candidates. The virtual retention fixture
  and scheduler tests do not establish seven real days of backups or Windows
  power-loss durability.
- The held `.pilot-lock` serializes cooperating scheduler instances. In the
  aged-entry deletion path, the code checks the lock and re-runs a path-based
  regular-file/privacy check before `unlink`, but does not bind that unlink
  atomically to the previously validated file identity. Temporary hard-link
  cleanup in `inventory` does not repeat the lock or identity check immediately
  before its `unlink`. Both operations are disabled on Windows; neither path
  excludes a same-user or privileged replacement race by itself.
- Archive parsing/checksums and marker equality establish structural integrity,
  not successful restore viability. The inventory does not retain a known-good
  restore receipt or prove that another viable recovery archive remains after
  deletion.

Do not enable Windows pruning from a platform switch or the synthetic
seven-day test. A separately reviewed implementation needs all of these gates:
prove publication and deletion namespace durability for the target Windows
filesystem/failure model; select only exact owned archive/attempt names after
full inventory validation with handle-based no-follow checks that reject
junctions/reparse points; establish stable file identity through deletion or
otherwise fail closed on replacement; verify archive freshness and UTC boundary;
and preserve at least one independently restore-verified recovery point (with
restore evidence durable before any older candidate is removed). If any gate
cannot be proved, keep pruning disabled, preserve archives, hard links, locks
and volumes, and alert/monitor free space. This assessment does not authorize
manual deletion and does not close seven-day retention acceptance.

### IPC stop review · 27 November 2026

At merge `1c6d88d`, the uncommitted IPC listener was reviewed but not
validated against a live pilot. The launcher now installs the parent stop
listener before asynchronous startup and checks cancellation between startup
stages. An interrupted initialization is not resumable. Focused lifecycle
tests cover cancellation before graph creation, during startup and seeding,
and lock retention when partial cleanup cannot prove shutdown. They do not
exercise real Docker resources, volume sealing or resume.

On this workstation `node --test scripts/pilot/stop.test.mjs` passed. The
exact pinned Python scanner image was made available locally by digest. A
point-in-time check found no running Docker containers and no matching
Aspire, Docker CLI or pilot Node processes; this does not guarantee exclusive
access later. Aspire was not on the current PATH. Seven-day retention, Windows
power-loss durability and the live restart checks above remain open.

### Exclusive-daemon check · 27 November 2026

At `2026-11-27T22:08:59+07:00`, on branch `issue/27-pilot-resume`
at `5373e3f`, the `desktop-linux` context addressed Docker Desktop's Linux
named pipe. `docker ps` showed no running containers; `docker ps -a` showed
four stopped containers, which were not touched. No `docker.exe` or
`aspire.exe` process was present at the process snapshot. The pinned Python
scanner digest inspected successfully. Node was `v24.22.3`, pnpm `10.27.0`,
and Docker client/server `29.8.2`.

Exclusivity was **not established**. Another live OMP process, PID 33760,
was an `omp run` started by a different shell under the same Codex parent;
its command line contained `docker`, but did not identify this issue or a
worktree. Its task and future daemon use could not be established from the
available project-scoped peer listing. Other OMP server processes were also
present. Empty container and CLI snapshots do not exclude future Docker API
requests by these actors. No command lines, credentials or private data were
recorded. The process may be unrelated; the uncertainty itself blocks the
runbook's exclusive-operator requirement.

No pilot was initialized and no backup, post-backup write, stop, seal or
resume was attempted. Existing volumes and locks were not touched. The live
data, authorization, image and archive checks remain unverified; no acceptance
is claimed. Retry only after the operator establishes an exclusive Docker
window with all other potential daemon users coordinated, then recheck the
prerequisites immediately before the run.

### Normal-stop/resume preflight · CLI pin mismatch

At source `9587436b506e386cecfefe7bab806af620f77248`, the
`desktop-linux` daemon reported no running containers, and Aspire
`ps --format Json --non-interactive --nologo` returned `[]`. The process
snapshot found no Docker CLI, Aspire or dotnet process; the other OMP
processes were the worker daemon and embedding worker. The active OMP was
this task. These are point-in-time observations, not proof that another
Docker client cannot intervene. The coordinator's exclusive window remains
an operational assumption.

The exact digest-only Python scanner reference inspected successfully.
Node was `24.22.3`, pnpm `10.27.0`, and Docker client/server `29.8.2`.
The supplied `C:\Users\phcng\.aspire\bin\aspire.exe --version` reported
`17.0.0`, while `infra/versions.lock.json` pins the Aspire toolchain to
`13.6.5`. The AppHost SDK configuration also specifies `13.6.5`; the
presence of its managed bundle does not establish that the 17.0.0 CLI is
the pinned CLI. The runbook requires the pinned CLI, so this attempt stopped
before creating a pilot directory or starting a graph.

No initialization, backup, post-backup write, normal stop, seal, resume,
authorization, image comparison or archive-inventory verification was
performed. Existing containers, volumes and locks were not removed or changed.
Use a verified Aspire CLI `13.6.5` under a coordinated exclusive operator
window before retrying. Live restart, O-11, seven-day retention, Windows
power-loss durability and release acceptance remain unverified.

### Normal-stop/resume attempt · private directory check failed

At source `3079455f517eee8d4eb1f244bd4299ac55639770`, the supplied
Aspire CLI reported `13.6.5+b33d222049f1ecc3bc7257ec07b622fe550b2580`.
At `2026-11-27T22:22:05+07:00`, Docker context `desktop-linux` had no
running containers and Aspire reported `[]`; four stopped containers were
present. The process snapshot identified this task and the OMP daemon and
embedding worker, with no Docker CLI, Aspire or dotnet process. This is a
point-in-time observation, not enforcement of exclusive Docker access.
Node was `24.22.3`, pnpm `10.27.0`, and Docker client/server `29.8.2`.
The pinned scanner and PostgreSQL digest-only references both inspected
successfully. An initial PostgreSQL tag-plus-digest inspection failed; the
launcher uses the successful digest-only reference instead.

A new temporary directory was created and `icacls` returned success applying
the requested protected ACL. The subsequent Node ACL verification did not
run: the operator's inline JavaScript was incorrectly quoted and exited with
`SyntaxError`. The directory is
`%TEMP%\mec-issue27-pilot-95deae27f20941618ccbb11dcb0401f1`; preserve it.
The ACL has not been independently verified. Per the stop-on-failure
instruction, no pilot launcher was started and no retry was attempted.

Initialization, normal stop, backup, post-backup business write, sealing,
resume, authorization, image and archive-inventory checks remain unexecuted.
No existing container, volume or lock was intentionally changed. This attempt
does not establish live restart, O-11, seven-day retention, power-loss
durability or release acceptance.

### Synthetic pilot stop and resume · 27 November 2026

At `b7f9ac5`, the pinned Aspire CLI reported `13.6.5+b33d222049f1ecc3bc7257ec07b622fe550b2580`.
Docker `desktop-linux` had no running containers, Aspire reported no sessions,
and the process snapshot showed no Docker CLI, Aspire or dotnet process. The
digest-only Python scanner and PostgreSQL images inspected successfully. This
was a point-in-time check under the coordinator's exclusive-operator assumption,
not enforcement against another Docker client.

A fresh `%TEMP%\mec-issue27-pilot-1e456a984770489e9ae46270ca8c5229`
directory received a protected user/SYSTEM ACL and passed the existing
`assertPrivateAccess` check from a temporary Node script. The earlier
`95deae27f20941618ccbb11dcb0401f1` directory and prior resources were not
intentionally modified.

- `--init` completed the synthetic business seed and verified service metadata.
  The IPC parent requested normal stop after the launcher reported its Admin
  URL; the launcher exited 0 after cleanup and sealing.
- `--resume --once` verified the retained seal, started the same pilot and
  reported `PASS pilot archive 2026-11-27`, then exited 0 after normal cleanup
  and sealing. The scheduler validated the archive and its inventory.
- On another resume, the operator verified the keyed archive and its two media
  entries, logged in as the synthetic Admin, checked unauthenticated access was
  denied and a wrong password did not succeed, then created category
  `8356287c-1ee9-4821-af5d-af2d8382295d` after the backup. The category was
  readable through the authenticated Admin API. Both public product images
  matched the archived bytes and returned `nosniff`. Normal IPC stop exited 0.
- A final resume repeated the keyed archive, Admin authentication, denial,
  category and two public-image byte checks on the retained dataset. Normal IPC
  stop exited 0. At 22:37 local time, `.pilot-clean.json` and the daily archive,
  journaled temporary link and attempt record were present; no Docker container
  was running and Aspire reported `[]`. The pilot directory and volumes remain
  retained.

The temporary operator scripts were
`%TEMP%\mec-issue27-acl-probe-7c5175d6.mjs`,
`%TEMP%\mec-issue27-stop-parent-7c5175d6.mjs` and
`%TEMP%\mec-issue27-data-parent-7c5175d6.mjs`; they contain no pilot credentials.
This proves the specified category write survived a clean restart, not recovery
of post-backup writes from the archive. It does not independently restore this
archive, compare full business digests, prove all authorization roles or private
object denial after resume, establish seven-day retention or Windows
power-loss durability, or close production recovery and release gates.
