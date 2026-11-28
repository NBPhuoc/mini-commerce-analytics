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

No live PostgreSQL, Docker, worker purge or permission-revocation result is
claimed until the full fixture is run in a separately coordinated exclusive
window. The local no-Docker tests cover the independent monitor, invalid and
oversized responses, a real Nest worker with purge disabled, and the existing
ownership/lifecycle failure cases. They do not prove 30-day wall-clock
retention, live alert delivery, all log sinks, crash recovery or owner sign-off.
The existing #56 and O-11 acceptance gates remain open.

The monitor and child-lifecycle tests run in `pnpm test`; the real Nest worker
smoke requires compiled workspace packages and runs in CI after `pnpm verify`
or separately:

```sh
pnpm --filter @mec/merchant-worker... build
node --test tests/integration/merchant-db/diagnostics-worker-smoke.test.mjs
```
