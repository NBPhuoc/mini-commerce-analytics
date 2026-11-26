# Mini E-commerce & Analytics Platform

1. Read the [baseline manifest](docs/baseline/manifest.json), your [issue brief](docs/tasks/) and [current status](docs/tasks/status.md). Read the baseline sections named in your issue.
2. Check branch, Git status and toolchain pins. Edit only your issue's paths in its OMP worktree. Coordinate shared files and interface changes with the integration owner.
3. Implement the active milestone and issue scope from the current status. M1–M6 start after M0 approval. CR-001 requires ONLINE_MOCK full prepayment with a strictly positive total. For money, stock, permissions, validation or events, read S08–S12 and ADR-16. The gateway lives in Merchant API with a separate schema, pool and transactions.
4. Verify the diff and run the issue's checks with isolated resources and synthetic data. Keep secrets, raw callbacks and personal data out of Git and logs. Use reviewed CRs for changes to the approved product or stack.
5. Commit with the task ID. Hand off branch, commit, changed paths, baseline, exact results and remaining gaps. The integration owner updates shared locks and handoff status before dispatching dependent issues.

Notion owns product decisions. Git owns executable contracts and evidence. Resolve source conflicts using PRD/specification/S07, then architecture, then scaffolding. Record the conflict before proceeding with affected work.
