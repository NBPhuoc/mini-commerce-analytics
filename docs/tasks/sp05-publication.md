# SP-05 warehouse publication SQL proof

- GitHub parent [#9](https://github.com/NBPhuoc/mini-commerce-analytics/issues/9).
- Write ownership `tests/spikes/analytics/sp05/**` in the assigned OMP worktree only.
- Model `gpt-6.1-terra`, reasoning high.
- Integration and approval by project lead. Evidence belongs inside the scope.

Read A05/A06, ADR-08/15, SC06 SP-05. Use pinned real PostgreSQL. Prove two synthetic publication versions, failed DQ candidate keeps current version, atomic switch, concurrent independently pinned reads/export, isolated read role denies raw/PII and OLTP. If convenient use installed toolchain to verify Metabase only inside isolated Docker; report honest SQL/app role subset, actual Metabase/UI and revocation remain open unless explicitly tested. Do not change data/ or infra; agree publication contract numeric source cutoff/opaque immutable version (SP02 only proves source journal).
