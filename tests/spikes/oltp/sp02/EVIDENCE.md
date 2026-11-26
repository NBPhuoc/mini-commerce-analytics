# SP-02 · Journal cutoff and tail-lock probe

Run from the repository root with Node 24 and a running Docker server.

```sh
pnpm install --frozen-lockfile
node tests/spikes/oltp/sp02/journal.mjs
```

The fixture uses the locked PostgreSQL image in a fresh, random-name container on a random loopback port, capped at 2 CPU/1 GiB, with a 512 MiB tmpfs data directory and synthetic rows. It serializes both writers on the revision lock through commit and checks `pg_blocking_pids`; a rollback leaves revision 0. Real commits receive revisions 1 and 2 despite identical business timestamps, then an old business row receives revisions 3 and 4.

One committed bulk transaction at revision 5 changes four keys in `(4, 5]`: inserts two rows, updates the late old row, and deletes `same-time-a` with a journal tombstone. A rolled-back bulk transaction leaves no business row, journal entry or consumed revision. A repeatable-read snapshot consumes four journal rows as four distinct keys, reports three live extracted rows and sum 29, exactly matching independent source count/sum queries. The tombstone has no live source row. Rebuilding the same candidate twice yields identical three-row results. While the snapshot remains open, a concurrent old-row update commits at revision 6 and another row at revision 7; the snapshot retains old value 5 and sees neither later write or journal entry.

Observed local run on PostgreSQL 17.12 and Node 24.22.3 on 26/11/2026. Windows host Intel Core i5-10400, 12 logical CPUs and 23.9 GiB; container limits 2 CPU/1 GiB, tmpfs 512 MiB.

| Workload                            | Observed                                                                    |
| ----------------------------------- | --------------------------------------------------------------------------- |
| 40 sequential mutations             | p95 3.06 ms                                                                 |
| 800 mutations, 8 concurrent writers | p50 4.53 ms, p95 14.98 ms, max 47.67 ms, 1,190.2 commits/s                 |
| 5 ms lock sampler                   | 521 cumulative observations of waiting sessions during the concurrent run |

The sampler counts observed sessions. It does not measure accumulated lock duration. These small synthetic rows, four-key journal batch and local Docker scheduling do not establish production extractable entity scope, Dagster/dbt integration, or NFR-03 workload performance.
