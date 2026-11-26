# SP-01 true PostgreSQL commit-time deadline and crash recovery

- GitHub parent [#7](https://github.com/NBPhuoc/mini-commerce-analytics/issues/7).
- Write ownership `tests/spikes/oltp/sp01/**` in the assigned OMP worktree only.
- Model `gpt-6.1-terra`, reasoning high.
- Integration and approval by project lead. Evidence belongs inside the scope.

Read A02/A04, SC06 SP-01, S08 and S09. Use pinned Postgres from infra/versions.lock.json and track_commit_timestamp=on. Real transactions for begin before and actual commit after, commit strictly before, exact equality using the observed PG commit timestamp as deadline fixture, shared order lock/expiry, restart after durable inbox commit before classification, unknown timestamp fail closed, duplicate effects prevented. Persist xid and actual commit evidence. Use no real payment endpoints. Non-destructive Docker and redacted measurements.
