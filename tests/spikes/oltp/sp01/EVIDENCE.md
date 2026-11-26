# SP-01 deadline feasibility spike

Scope: synthetic isolated PostgreSQL fixture, not a production payment implementation.
Baseline CR-001 (2026-11-26): A02 `83f5a1071d5045e7075d1b7064b474053121502b560a5b41fd5a443b55e1b6b4`, A04 `c14caca34bd1b53eef2b949906e6fdc633939f8c27f827e88f7ec40760b7bad3`, S08 `cddec9363e92e9faacbaad85d239867f7f17ab36f78c6376605cd85510d3b0c3`, S09 `f0d098e061d0dc04b9ed7f2a9097005c7d55d52db82b77106d3051795e8af0cb`, SC06 `744fc41c7e055cf4a9b46211456bbf776b158914e1ab9bc137e70b1707d93820`; O-01, ADR-06 and ADR-16.

Run from repository root with Docker available and Node 24:

```sh
pnpm install --frozen-lockfile
node tests/spikes/oltp/sp01/run.mjs
```

The script uses the locked image digest, a randomly named dedicated container, random loopback port and random synthetic password. Its `finally` removes that container and its anonymous volumes; it does not operate on other Docker resources. The inbox persists the full transaction ID; commit timestamps are retrieved and compared inside PostgreSQL to avoid JavaScript's millisecond truncation. Equality is created from the actual observed commit timestamp. The unknown-timestamp fixture substitutes an unavailable lookup xid without modifying the original acceptance xid; it is not a vacuum-pruning test. Child process exit immediately after commit simulates loss before classification; the parent performs recovery. The competing expiry transaction is asserted to be blocked on the intake transaction's order lock.

Observed run on Node 24.22.3 / pnpm 10.27.0 / Docker 29.8.2 / PostgreSQL 17.12: frozen install succeeded; the spike exited 0 with `track_commit_timestamp=on` and `synchronous_commit=on`. `before`, `expiry-waits`, and `restart` settled once; `cross` and `equal` each produced one refund and one release; `unknown` produced manual disposition, no settlement, and one release. The lock-blocking, actual timestamp equality, duplicate inbox and repeated processing assertions passed. Runtime: 7.01 seconds. The dedicated container and anonymous volumes were removed.

## Limitations and release gate

This is a minimal model: no actual provider, signature verification, amounts, stock ledger, notifications, or production routes. It does not prove full T50/PG-13 or real provider behavior. The child exits abruptly and the already-running parent recovers; this is not a restart of the production API or a database crash/restart. The lookup failure is injected, not induced by vacuum or xid wraparound; timestamp retention, full xid epoch handling, and operational recovery latency remain unproven. All fixture records are deleted with the container after assertions; only assertion output and this evidence are retained. SC06 SP-01 should remain pending integration review, especially real service restart and actual vacuum-pruned timestamp behavior. Failure to materialize timestamps must never fall back to provider time or transaction start, and may require manual reconciliation; stock expiry does not extend the deadline. No performance/NFR claim is made.
