# M6 #27 · Live pilot diagnostics exercise

On 27 November 2026, source `1de8f01abb389d927b41c78f4f70d762acbd12b6` ran in the dedicated Windows worktree. Node 24.22.3, pnpm 10.27.0, Aspire 13.6.5 and Docker Server 29.8.2 (Linux containers) matched the pins. `aspire ps` reported no running AppHost before launch. Fifteen unrelated containers were running and were not controlled by this exercise.

`aspire restore --apphost infra/apphost/apphost.mts --non-interactive --nologo` and `pnpm build` passed. The operator created a new temporary archive parent outside Git with a protected Windows DACL at creation: current user owner, inheritable full control for that user and SYSTEM only. Two separate random 32-byte lowercase-hex synthetic values were supplied in the launching process environment as `MEC_PILOT_ADMIN_PASSWORD` and `MEC_CUSTOMER_HMAC_KEY`; neither is recorded here. With `MEC_TEST_MEMORY_STORAGE` unset, the command was:

```sh
node scripts/pilot/run.mjs --isolated-pilot --archive-parent <private-absolute-directory> --once
```

The launcher enabled diagnostics and worker purge in its isolated persistent Full graph. It reported Full ready in 81.8 seconds, passed its daily archive and exited 0 after 303.78 seconds including cleanup. The private synthetic archive remains outside Git. Its HMAC key was not retained; this run does not establish future pseudonym continuity.

While this graph was live, the operator identified its OLTP container from the matching worktree's Aspire session and checked its recovery ownership label before executing `psql` as the container-local PostgreSQL administrator. Queries returned only aggregate results, not diagnostic fields or business data:

- `merchant.pilot_diagnostics` existed. PostgreSQL privilege checks showed `merchant_runtime` had column INSERT and purge-function EXECUTE, but not table SELECT. This checks grants, not an independently authenticated runtime connection.
- A join of `pilot_diagnostics.fields->>'eventId'` to `merchant.business_events.id::text`, restricted to worker notification job events, returned 24 correlated rows produced by the real application/worker fixture. The identifiers and payloads were not printed.
- In one transaction, the operator snapshotted existing order, business-event and receipt IDs into temporary tables, inserted two synthetic diagnostics aged 31 and 32 days and one current diagnostic sharing a generated test event ID, then used `SET LOCAL ROLE merchant_runtime` to call `merchant.purge_pilot_diagnostics()`. It returned 2; both old test rows were absent and the current test row remained. `EXCEPT` checks confirmed every snapshotted business ID remained. This is a direct function exercise, not observation of the hourly timer. Concurrent business additions were permitted.

To reproduce the database checks, after identifying and verifying the owned OLTP container, use `docker exec -i <owned-oltp-container> psql -X -v ON_ERROR_STOP=1 -U postgres -d mec -qAt` with SQL on standard input. Check `to_regclass('merchant.pilot_diagnostics')`, `has_column_privilege('merchant_runtime','merchant.pilot_diagnostics','fields','INSERT')`, `has_table_privilege('merchant_runtime','merchant.pilot_diagnostics','SELECT')`, and `has_function_privilege('merchant_runtime','merchant.purge_pilot_diagnostics()','EXECUTE')`. Count correlated signals using the join and restrictions described above. For the purge, use a fresh UUID in valid allowlisted worker fields, compare old and current test rows and preserve the pre-purge business IDs in temporary tables in the same transaction. Do not print rows, secrets or callback bodies.

After the successful run, Aspire reported `[]`, the run's recovery-labelled containers and named RustFS volume were absent, and the worktree recovery lock was absent. All 15 previously running unrelated containers were still running. The launcher reports cleanup of its owned graph and volumes; anonymous volume IDs were not independently inventoried for this successful run.

The first attempt reached Full readiness but the operator's PowerShell wrapper used `ErrorActionPreference=Stop`; a native Dagster supersession warning on stderr terminated the wrapper. The operator verified that attempt's exact Aspire session and recovery labels, stopped its orphaned graph, removed its three inventoried and unused owned volumes, verified no session or labelled container remained, and removed its worktree lock. The second attempt used a wrapper that did not treat stderr warnings as terminating errors. No broad Docker cleanup was used.

This is a bounded synthetic run. It does not prove continuous 30-day retention, timer execution, backlog clearance, restart persistence, archive/WAL/replica deletion, archive confidentiality, or retention and redaction of external logs and OTLP sinks. O-11 and the 30-day operational-retention gate remain open. Seven-day scheduling and cross-launch continuity also remain open.

## Restart and scheduled-purge attempt · 27 November 2026

At `1373044d1f281064300755ec581b1139001b715d`, Docker context
`desktop-linux` had no running containers, and the specified Aspire 13.6.5
CLI reported no sessions. The pinned scanner and PostgreSQL digest references
were present. The process inventory found no other Aspire, Docker CLI or dotnet
process. This snapshot and the coordinator's exclusive-window assumption do
not enforce exclusive daemon access. Four stopped containers were preserved.

A new private directory
`%TEMP%\mec-issue27-diag-f6befe03d166496db5e2f230d9d20a1a`
passed `assertPrivateAccess`. The `--init` launcher did not reach readiness:
cleanup failed with `spawnSync aspire ENOENT`, and reported that it could not
prove graph shutdown. The wrapper prepended the CLI directory to PATH using a
POSIX separator; the Windows child did not resolve `aspire`. The cleanup error
may have masked an earlier error. The launcher retained the worktree recovery
lock and pilot ownership lock. A subsequent read-only snapshot showed no running
containers and `aspire ps` returned `[]`; that snapshot does not establish
the outcome of every earlier operation. The private directory, locks and any
associated resources are preserved, not adopted or removed.

No diagnostic-row insertion, clean stop, seal, resume, startup or hourly purge
observation, or business-record comparison was completed in this attempt.
Inspect the retained state under the runbook's ownership and shutdown procedure
before a separately authorized recovery; do not reuse the interrupted
initialization. O-11, continuous 30-day observation, external sink retention
and the other limitations above remain open.

## Retention monitoring follow-up

The worker reports purge execution completion separately from a snapshot of
remaining expired rows, including rows skipped due to locks. Failure and
overlapping skipped ticks are also reported. Operators must collect and monitor
these warnings, including missing completion heartbeats; alert delivery is not
established. Payment process warnings retain validated correlation identifiers
even when the selected database sink is disabled or drops records. The stderr
sink's retention is unbounded and unverified. Live scheduled purge, full
30-day retention, and redaction and retention of external sinks remain open.

## Detached pilot restart attempt · 27 November 2026

Source `4e0c5e0c540a13455f4aeb0bd92282a4f16ec2eb` was checked out
detached in `D:\dev\mini-commerce-analytics-worktrees\issue-27-diagnostics-execution`;
the issue branch remained authoritative. `pnpm install --frozen-lockfile`,
`aspire restore --apphost infra/apphost/apphost.mts --non-interactive --nologo`,
and `pnpm build` passed. Node was 24.22.3, pnpm 10.27.0, Aspire CLI
13.6.5 and Docker client/server 29.8.2. The Windows PATH used `;` to prepend
the pinned Aspire directory. The pinned scanner and PostgreSQL digest-only
images were present. No Gitleaks scan ran.

Before launch, Docker had no running containers and Aspire reported `[]`.
The other identified issue #17 review process explicitly excluded Docker; the
snapshot and coordinated-window assumption cannot enforce exclusivity against
other Docker clients. A fresh
`%TEMP%\mec-issue27-diag-cfea0bbb1ba0498180395988f66a37d7` directory was
created with a protected current-user/SYSTEM ACL and passed
`assertPrivateAccess`. No earlier pilot directory or lock was intentionally
modified.

- `--init` reached readiness, then received the normal IPC stop request and
  exited 0 after launcher cleanup and sealing. Aspire subsequently reported `[]`
  and no Docker container was running.
- A `--resume` reached readiness on the retained pilot. An owned-container
  check required the recovery owner label and exact OLTP volume mount. A query
  found 42 worker notification diagnostic rows joined to business events.
  The operator inserted one synthetic 31-day-old diagnostic and one current
  diagnostic, recorded a digest of order, business-event and receipt IDs, then
  requested normal IPC stop. The launcher exited 0 after cleanup and sealing.
- The next `--resume` failed before startup with `Foreign entry in pilot
  directory`: the operator had mistakenly written the digest file into the
  pilot root, which the launcher correctly rejects. This is an operator error,
  not evidence of a purge implementation failure. The attempt stopped; the
  directory, volumes, execution checkout and any locks are preserved. No
  foreign entry was removed and no further resume was attempted.

The second resume's startup purge, current-row survival, business digest
comparison and hourly purge were not observed. The 42 correlated rows were
observed after the first clean restart, but their pre-stop identities were not
recorded, so this does not prove that particular diagnostic rows survived that
restart. The aged timestamps were synthetic; no actual 30-day observation,
external-sink retention or O-11 acceptance is claimed.

## Continuation after foreign-entry refusal · 27 November 2026

The prior operator script in the detached execution worktree wrote
`operator-business-digest.txt` with exclusive creation directly into the
pilot root. The file was the sole unexpected root entry, 32 bytes, a regular
non-link file with one link; its creation time matched the prior exercise.
The root was a non-link directory. The operator moved that file intact to
`%TEMP%\mec-issue27-business-digest-8bb6ae09c6694e28b5d981dad3f05d21.txt`;
its bytes were compared across the move. No other pilot entry or stale lock
was removed.

Before resume, the private ACL passed `assertPrivateAccess`; the clean record
and archive owner matched the pilot configuration, three owner-labelled
volumes were present, and the pilot and execution-worktree recovery locks were
absent. No matching owned container, running Docker container, Aspire session,
or pilot/Aspire/Docker CLI process was observed. The pinned scanner and
PostgreSQL images were available. Windows PATH resolved Aspire to the separate
13.6.5 installation; the detached checkout remained at `4e0c5e0`. These
point-in-time observations do not enforce exclusive daemon access. The
launcher verifies the retained volume seal offline before writable startup.

The resumed pilot reached readiness. The old synthetic row was absent, the
previously inserted current row remained, and the digest of order,
business-event and receipt IDs matched the preserved pre-stop digest. This
checks ID sets, not full business record contents. The operator inserted a
new 31-day-aged synthetic diagnostic, waited 65 minutes without changing the
system clock, and found that row absent while the current row and business ID
digest remained unchanged. The worker process had the same PID and creation
time at two intermediate snapshots; continuous process identity and a
specific purge heartbeat were not independently captured. The result is
consistent with the configured hourly purge, not independent proof of which
invocation deleted that row.

The external operator script was
`%TEMP%\mec-issue27-resume-8bb6ae09.mjs`. It sent the normal IPC stop after
the checks; the launcher exited 0 with `checksPassed=true` after 3,982.39
seconds total. Afterwards the clean record again matched the pilot owner,
three owner-labelled volumes remained, no owned container or running Docker
container was listed, Aspire returned `[]`, and the execution-worktree
recovery lock was absent. The private pilot, digest and detached checkout
remain for inspection. No Gitleaks scan or push was performed.

The aged dates were synthetic: this was not a 30-day observation and does not
establish retention or redaction of stdout, external collectors, backups or
other sinks. O-11, continuous retention and release acceptance remain open.
