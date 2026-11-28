# M6 alert fixture operator wrapper

Run `node tests/integration/m6-alerts/run-safe.mjs` from the dedicated worktree, with `MEC_M6_ALERT_FULL=1` explicitly set only during an authorized, isolated Full window. The fixture owns the graph and lock. The wrapper discards all fixture stdout and stderr; only fixed-schema fixture IPC diagnostics are displayed. A zero exit requires all seven fixture completion markers and confirmed safe cleanup.

Pipeline failure diagnostics distinguish command-output redaction, run-ID parsing,
resource-log inspection, and the missing-alert deadline. Log inspection includes
both redaction and format assertions; no raw output or assertion values are
reported. These stages localize a future failure but do not establish its cause.

Inventory diagnostics distinguish SKU validation, baseline validation, adjustment
response, resource-log inspection, alert deadline and rollback verification.
Log inspection includes CLI, session ownership, JSON format and redaction
assertions. The inventory invariant stage covers fault injection; restoration
errors may retain the preceding stage. A stage does not establish the cause.
No response values, identifiers, logs or assertion details are emitted.

At the inventory alert deadline, a fixed-schema diagnostic checks the final
bounded merchant-api log tail for the inventory event, that event with the
fixture SKU, and that event with the fixture correlation ID. Each check uses
the existing structured matcher and redaction validation. Old unrelated events,
different records, unrecognized envelopes, and rolling tails limit these
observations: `not-observed` is not proof of absence, and partial matches do not
prove the injected request produced an alert. Invalid JSON or secret-bearing logs
fail at inspection before the deadline diagnostic. No identifiers, raw logs or
errors are emitted; the existing exact-match pass criterion is unchanged.

At the pipeline alert deadline the wrapper also reports a fixed-schema snapshot:
the exact injected run's persisted status, failure-delivery sensor state and
latest tick relative to injection, and independently observed correlated alerts
and new delivery-check-failed signals in `dagster-code` and `dagster-daemon`.
The delivery-check signal has no run ID and is not attributable to the injected
run. Both log checks use bounded Aspire tails; `not-observed` is not proof of
absence. `unavailable` includes failed queries, malformed logs and redaction
failures. No run IDs, log records, cursor, exception text or tokens are emitted.
The snapshot is diagnostic only and does not change the existing pass criterion.

Freshness baseline failure stages distinguish the owned database identifier,
sensor query, HTTP response, GraphQL state, sensor count and polling deadline.
At the deadline, four booleans report whether the final cursor is current, tick
is skipped, timestamp is finite and timestamp is at or after publication.
They expose no cursor, timestamp, response or exception contents and do not
change the acceptance predicate. A tick's timestamp is not proof of when the
sensor read the publication. NFR-06 remains open.

Dagster's named instigation logger prefixes sensor JSON with the repository
and sensor name. The matcher recognizes that form for the two operational
sensors as well as nested JSON; an isolated logger test does not prove the
actual Aspire envelope or resource route. A skipped tick after the
pre-dispatch bound can still precede the persisted run failure.

On a catchable SIGINT or SIGTERM, the wrapper requests cancellation over IPC and waits for the fixture to finish cleanup; it never force-kills it. Windows console and process-manager termination behavior varies: a forced termination, closing a console, or an uncatchable termination may prevent the wrapper or fixture from handling cancellation. Do not assume that Windows termination is graceful. If cancellation cannot complete, the wrapper may wait indefinitely; do not start another run or remove its lock without independently inspecting the owned graph and lock state.

`M6_ALERT_CLEANUP unsafe`, a missing cleanup report, a forced termination, or loss of the wrapper is not proof of cleanup. Treat the graph and lock as potentially still owned, inspect them using the established ownership procedure, and preserve unrelated resources. The wrapper never retries automatically. Safe cleanup alone does not mean the fixture passed: inspect its exit status and diagnostics.

Cancellation aborts commerce HTTP requests and stops forward startup and fault injection through parent-issued dispatch permits. The parent denies new permits after cancellation; an action already granted may still dispatch or finish. Startup commands already running may remain uninterruptible until they return. A failed or interrupted dispatched mutation, including a cart GET that can create a cart, a proxy 502, and a timed-out SQL injection, has an uncertain outcome: cleanup retains the lock even if graph teardown succeeds. Automatic restoration is skipped when an uncertain mutation could still be running. Inspect the owned graph, provider, inventory, publication state and lock before any retry; never replay a mutation blindly.
Graph teardown completes before lock removal. If IPC cancellation or a catchable signal arrives while asynchronous lock removal is in progress, the fixture recreates the lock exclusively and reports the run unsafe; it does not claim teardown failed or overwrite another lock. This relies on the fixture's exclusive coordinator ownership. No guarantee is made for forced termination or a signal that cannot be handled before process exit.
