# G3-E · exit-review

Exclusive write scope `docs/evidence/g3-exit-audit.md`.

Research assigned issue #11. Audit each SC-T01–08 and SP-01–06 against SC02/SC05/SC06 plus roadmap, repo code and first-party evidence. Verify which traceability checks already work. Write one Markdown evidence matrix at docs/evidence/g3-exit-audit.md with pass/partial/open and reference precise evidence. Identify remaining exact M0/M4/re-estimation and Notion Hub/Roadmap approval requirements without claiming status changes or inventing estimates. Do not mutate Notion or GitHub. Include exact next verification and issue owner. Your report is the starting audit at current origin/main, not the final integrated acceptance.

Read `AGENTS.md`, the relevant issue brief in `docs/tasks`, `docs/tasks/status.md`, `docs/evidence`, and the baseline before writing. Keep M1–M6 implementation outside your scope. Use separate synthetic resources, ephemeral loopback ports and finite waits. Use the cached toolchain in `%LOCALAPPDATA%/mec-g3-tools` where available. Docker Desktop has a 24 GiB disk cap and unrelated data, so never prune or delete globally. Format only files in your scope, commit only your scope and report files, exact tests, remaining gates and commit. The lead owns shared files, GitHub and merges. Do not push, merge or delegate further.

# G3-E · exit-browser

Exclusive write scope `tests/e2e/**`.

Implement and run #10 SC-T04 browser smoke for actual built Vietnamese storefront/admin shells at 360px and desktop. Verify health and deny internal paths/no unexpected browser forwarding. No invented business routes or product proxy and no frontend changes. Pin Playwright package/browser explicitly using a standalone package inside tests/e2e only or a reproducible on-demand exact version, verify actual Chromium, document commands/OS. Reuse existing Playwright browser/cache if feasible. No AppHost full, isolated loopback host processes are fine, report any exact limitation.

Read `AGENTS.md`, the relevant issue brief in `docs/tasks`, `docs/tasks/status.md`, `docs/evidence`, and the baseline before writing. Keep M1–M6 implementation outside your scope. Use separate synthetic resources, ephemeral loopback ports and finite waits. Use the cached toolchain in `%LOCALAPPDATA%/mec-g3-tools` where available. Docker Desktop has a 24 GiB disk cap and unrelated data, so never prune or delete globally. Format only files in your scope, commit only your scope and report files, exact tests, remaining gates and commit. The lead owns shared files, GitHub and merges. Do not push, merge or delegate further.

# G3-E · exit-recovery

Exclusive write scope `tests/integration/recovery/**`.

Implement and run #10 SC-T07 minimal sample backup/restore and reset safety evidence. Use existing pinned images, real PostgreSQL, randomized disposable source/target and synthetic data; protect existing/user DBs and volumes. Cover repeatable isolated restore and refuse unsafe reset target before destructive actions, verify only fixture-owned resources cleaned. Reuse relevant existing integration patterns, avoid designing a production reset or backup system. Do not touch existing tests or root scripts; document runnable commands, results and remaining full-environment gaps within your scope.

Read `AGENTS.md`, the relevant issue brief in `docs/tasks`, `docs/tasks/status.md`, `docs/evidence`, and the baseline before writing. Keep M1–M6 implementation outside your scope. Use separate synthetic resources, ephemeral loopback ports and finite waits. Use the cached toolchain in `%LOCALAPPDATA%/mec-g3-tools` where available. Docker Desktop has a 24 GiB disk cap and unrelated data, so never prune or delete globally. Format only files in your scope, commit only your scope and report files, exact tests, remaining gates and commit. The lead owns shared files, GitHub and merges. Do not push, merge or delegate further.

# G3-E · exit-provider

Exclusive write scope `tests/spikes/provider/**`.

Advance #7 SP-03/04 with actual isolated fixture process, not merchant product code. Read current fixture and evidence; prioritize worker-authenticated scoped lookup and abrupt same-API process loss after durable mock outbox, followed by restart and queue/sweep/replay assertions as feasible. Ensure no direct paid write from mock. Use pinned existing PG/Redis images and disposable resources, exact evidence. Report what still needs actual Nest business integration and do not call it a business test.

Read `AGENTS.md`, the relevant issue brief in `docs/tasks`, `docs/tasks/status.md`, `docs/evidence`, and the baseline before writing. Keep M1–M6 implementation outside your scope. Use separate synthetic resources, ephemeral loopback ports and finite waits. Use the cached toolchain in `%LOCALAPPDATA%/mec-g3-tools` where available. Docker Desktop has a 24 GiB disk cap and unrelated data, so never prune or delete globally. Format only files in your scope, commit only your scope and report files, exact tests, remaining gates and commit. The lead owns shared files, GitHub and merges. Do not push, merge or delegate further.

# G3-E · exit-bi

Exclusive write scope `tests/spikes/analytics/metabase/**`.

Advance #9 SP-05 with scoped local operator group and merchant access revocation evidence against real pinned protected Metabase where feasible, read baseline and current fixture. A DB or Metabase operator permission test must be clearly separated from absent M1 merchant production authorization. Keep no public sharing, prove denied after revocation and evidence service check. Reuse cached images and isolated resources only; avoid touching root/data/AppHost/workflows. If genuine unsupported behavior, produce a minimal verified repro within scoped test plus precise gate.

Read `AGENTS.md`, the relevant issue brief in `docs/tasks`, `docs/tasks/status.md`, `docs/evidence`, and the baseline before writing. Keep M1–M6 implementation outside your scope. Use separate synthetic resources, ephemeral loopback ports and finite waits. Use the cached toolchain in `%LOCALAPPDATA%/mec-g3-tools` where available. Docker Desktop has a 24 GiB disk cap and unrelated data, so never prune or delete globally. Format only files in your scope, commit only your scope and report files, exact tests, remaining gates and commit. The lead owns shared files, GitHub and merges. Do not push, merge or delegate further.

## Data security

Issue #10. Exclusive write scope `data/**`. Upgrade the locked Dagster and dbt families or their transitive dependencies only as needed to meet verified upstream advisories. Preserve the Python and full-profile contracts. Record locked audit, Ruff, pytest, Dagster validation and dbt parse output. The lead owns the final AppHost rebuild and CI.
