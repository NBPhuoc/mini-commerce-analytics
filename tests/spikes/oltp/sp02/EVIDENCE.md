# SP-02 · Journal cutoff and tail-lock probe

Run from the repository root with Node 24 and a running Docker server.

```sh
pnpm install --frozen-lockfile
node tests/spikes/oltp/sp02/journal.mjs
```

The fixture uses the locked PostgreSQL image, a fresh container on a random loopback port and synthetic records. It coordinates both writers on the revision lock and checks `pg_blocking_pids` before releasing the first writer. A rollback leaves revision 0. Real commits then receive revisions 1 and 2 despite identical business timestamps. An old business row receives revisions 3 and 4. A read-only repeatable-read snapshot stops at 4 even after revision 5 commits. Extracted distinct keys joined to visible rows reconcile with a direct source query at 3 rows and sum 4. The fixture checks deduplication and keeps the checkout scope isolated.

Observed local run on PostgreSQL 17.12 and Node 24.22.3 on 26/11/2026. Windows host Intel Core i5-10400, 12 logical CPUs and about 23.9 GiB. PostgreSQL container was capped at 2 CPU and 1 GiB.

| Workload                            | Observed                                                                    |
| ----------------------------------- | --------------------------------------------------------------------------- |
| 40 sequential mutations             | p95 6.47 ms                                                                 |
| 800 mutations, 8 concurrent writers | p95 38.37 ms, 462.2 commits/s                                               |
| 5 ms lock sampler                   | 1,418 cumulative observations of waiting sessions during the concurrent run |

The sampler counts observed sessions. It does not measure accumulated lock duration. This run uses small synthetic rows and one journal entry per transaction with local Docker scheduling. Production extractable entities, tombstones, bulk mutations, recovery through Dagster/dbt and NFR-03 workload remain open. The warehouse handoff uses a PostgreSQL bigint source cutoff and a distinct immutable publication UUID, as exercised with synthetic values by the SP-05 SQL fixture.
