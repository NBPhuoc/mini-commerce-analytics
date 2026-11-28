# Issue #56 · Synthetic worker retention monitor fixture

The disposable diagnostics fixture now has a candidate worker/monitor exercise.
It starts the actual worker HTTP module in a child process with an allowlisted
environment on an ephemeral loopback port. A separate short-lived Node process
queries only its retention-health route. The child exits on loss of its IPC
parent and has a separate shutdown deadline; uncertain completion preserves the
fixture container for inspection.
The monitor emits only `healthy`, `unhealthy`, `unreachable` or `unexpected`;
response bodies and connection details are never emitted. It bounds each
response body and rejects non-loopback targets by construction.

The intended PostgreSQL scenario checks a healthy startup purge, an expired row
locked by a separate transaction, purge recovery after releasing that lock,
failure after revoking the disposable runtime role's purge-function privilege,
recovery after restoring that privilege, and an unreachable monitor after
worker shutdown. It compares synthetic merchant business events, receipts and
audit rows as well as mock-provider transactions and events before and after.
The fixture uses its existing random-label and immutable-container-ID ownership
checks, bounds worker/monitor operations, and preserves the container when
shutdown or ownership is uncertain.

## Isolated PostgreSQL and worker exercise

One `pnpm test:pilot:diagnostics` invocation at source commit
`90d6161af52f4fbdef2c5a23f132b05bf4118c08` exited 0 under a coordinated
exclusive Docker window. The Windows workstation used Node 24.22.3, pnpm
10.27.0, Docker Server 29.8.2 and Aspire CLI 13.6.5. The fixture used its own
pinned PostgreSQL container and synthetic credentials and data. Its assertions
passed the worker and monitor sequence described above, including both locked
backlog and revoked-function failure, their recoveries, the stopped-worker
probe, and unchanged selected merchant and mock-provider rows. This explicitly
triggers the purge routine; it does not observe an hourly wall-clock scheduler.

Before and after the run, Aspire reported no sessions and Docker no running
containers. All four pre-existing stopped container IDs and all 86 volume
names matched; no diagnostics-labelled container remained. The existing #65
lock and resources were not touched. Names and IDs are not evidence of volume
contents, and no broad cleanup was run.

The local no-Docker tests cover the independent monitor, invalid and oversized
responses, delayed child bootstrap and shutdown failures, a real Nest worker
with purge disabled, and existing ownership/lifecycle failure cases. Neither
the isolated fixture nor these tests prove 30-day wall-clock retention, a
monitor or alert delivery outside the fixture, all log sinks, crash recovery or
owner sign-off. The existing #56 and O-11 acceptance gates remain open.

The monitor and child-lifecycle tests run in `pnpm test`; the real Nest worker
smoke requires compiled workspace packages and runs in CI after `pnpm verify`
or separately:

```sh
pnpm --filter @mec/merchant-worker... build
node --test tests/integration/merchant-db/diagnostics-worker-smoke.test.mjs
```
