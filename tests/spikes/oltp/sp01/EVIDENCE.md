# SP-01 deadline feasibility spike

Scope: synthetic isolated PostgreSQL fixture, not a production payment implementation.
Baseline CR-001 (2026-11-26): A02 `83f5a1071d5045e7075d1b7064b474053121502b560a5b41fd5a443b55e1b6b4`, A04 `c14caca34bd1b53eef2b949906e6fdc633939f8c27f827e88f7ec40760b7bad3`, S08 `cddec9363e92e9faacbaad85d239867f7f17ab36f78c6376605cd85510d3b0c3`, S09 `f0d098e061d0dc04b9ed7f2a9097005c7d55d52db82b77106d3051795e8af0cb`, SC06 `744fc41c7e055cf4a9b46211456bbf776b158914e1ab9bc137e70b1707d93820`; O-01, ADR-06 and ADR-16.

Run from repository root with Docker available and Node 24:

```sh
pnpm install --frozen-lockfile --offline
node tests/spikes/oltp/sp01/run.mjs
```

The script uses the locked image digest, a randomly named dedicated container, an anonymous database volume, random loopback port and random synthetic password. Its `finally` removes that container and its anonymous volumes; it does not operate on other Docker resources. The inbox persists the full transaction ID; commit timestamps are retrieved and compared inside PostgreSQL to avoid JavaScript's millisecond truncation. Equality is created from the actual observed commit timestamp. Child process exit immediately after commit simulates loss before classification; the parent performs recovery. The competing expiry transaction is asserted to be blocked by the intake order lock.

For history loss, two real committed intake XIDs are first observed through `pg_xact_commit_timestamp`. One timestamp is durably materialized without classification; the other remains unmaterialized. Their deadlines are each one microsecond after their actual commit timestamp. The fixture disables commit timestamp tracking with `ALTER SYSTEM`, restarts PostgreSQL, re-enables it and restarts again. It asserts that both original XIDs now have unavailable metadata, then twice recovers each order: the persisted timestamp settles strictly before the deadline once; the unmaterialized timestamp yields manual disposition, no settlement, and one expiry release. This is administrative history loss, not evidence of natural VACUUM pruning or XID wraparound.

Observed on Node 24.22.3 / pnpm 10.27.0 / Docker 29.8.2 / PostgreSQL 17.12: `pnpm install --frozen-lockfile --offline` succeeded; `node tests/spikes/oltp/sp01/run.mjs` passed in 6.60 seconds with tracking and synchronous commit on. `before`, `expiry-waits`, `restart`, and `retained` settled once; `cross` and `equal` each refunded and released once; `lost` was manual with one release and no settlement. The script removed its dedicated container and anonymous volume. An earlier tmpfs attempt failed to reconnect after container restart; the successful run uses the disposable anonymous volume.

## Limitations and release gate

This is a minimal model: no actual provider, signature verification, amounts, stock ledger, notifications, or production routes. It does not prove full T50/PG-13 or real provider behavior. The child exits abruptly and the already-running parent recovers; database restarts are clean administrative restarts, not a production API restart or database crash. Natural vacuum pruning, XID wraparound, full xid epoch handling, and operational recovery latency remain unproven. All fixture records are deleted with the container after assertions. SC06 SP-01 remains pending integration review, especially real service restart and actual vacuum-pruned timestamp behavior. Failure to materialize before history loss requires manual reconciliation; stock expiry does not extend the deadline. No performance/NFR claim is made.
