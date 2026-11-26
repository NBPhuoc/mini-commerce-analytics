# SP-05 · Protected Metabase runtime

- GitHub parent [#9](https://github.com/NBPhuoc/mini-commerce-analytics/issues/9).
- Exclusive write scope `tests/spikes/analytics/metabase/**` in the assigned OMP worktree.
- Model `gpt-6-luna`, reasoning high.
- Read A05, A06, ADR-15 and SC06. Pair with the SP-05 publication proof only through a read-only published schema. This spike may use its own SQL fixture.
- Boot a pinned official Metabase image and real isolated PostgreSQL, set up local authentication, and prove the source's published-only role and lack of anonymous/public share exposure. Report app-level merchant revocation as an independent remaining condition unless explicitly exercised.
