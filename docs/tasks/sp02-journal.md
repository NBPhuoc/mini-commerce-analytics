# SP-02 PostgreSQL journal cutoff and contention

- GitHub parent [#7](https://github.com/NBPhuoc/mini-commerce-analytics/issues/7).
- Write ownership `tests/spikes/oltp/sp02/**` in the assigned OMP worktree only.
- Model `gpt-6-luna`, reasoning high.
- Integration and approval by project lead. Evidence belongs inside the scope.

Read A05, ADR-07 and SC06 SP-02. Use pinned Postgres. Test serialized tail through commit; rollback doesn't consume revision, competing writes including late update, identical business timestamps; repeatable-read high-water cutoff including independent reconciliation and replay; benchmark an honest synthetic load with lock wait and observed p95, CPU/memory and limits. Coordinate with SP05 solely via contract that published warehouse batches have numeric source cutoff/opaque immutable version, no shared files.
