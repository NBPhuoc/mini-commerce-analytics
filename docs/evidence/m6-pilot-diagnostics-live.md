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

The worker reports bounded purge completion, failure, a possible backlog after
100 full batches and overlapping skipped ticks through its warning stream.
These messages do not themselves deliver alerts; operators must collect and
monitor them, including missing completion heartbeats. A short batch can still
leave locked expired rows. Payment process warnings contain only event names;
validated correlation identifiers remain in the selected best-effort database
sink when enabled. The sink can drop records and is disabled outside the pilot.
These changes do not establish live scheduled purge, alert delivery, full
30-day retention, or redaction and retention of other sinks.
