# SP-03/04 embedded gateway proof

- GitHub parent [#7](https://github.com/NBPhuoc/mini-commerce-analytics/issues/7).
- Write ownership `tests/spikes/provider/**` in the assigned OMP worktree only.
- Model `gpt-6.1-terra`, reasoning high.
- Integration and approval by project lead. Evidence belongs inside the scope.

Read A02/A04, ADR-05/06, S08, SC06 SP-03/04. Only isolated test-only fixtures/harness. Use real pinned Postgres/Redis and same API process fixture for logic; merchant and provider pools/roles, commit before adapter, provider-only fault, persisted idempotent recovery, signed raw webhook verified, duplicate/stale/tampered fixtures, scoped internal lookup. Attempt durable outbox process restart + Redis outage/recovery & restore in isolated fixture, reporting actual subsets if time. No external target or provider, no production code and no changes to merchant API sources. Reserve time to run and commit working subset.
