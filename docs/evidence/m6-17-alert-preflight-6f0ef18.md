# Issue #17 Full alert preflight at `6f0ef18`

Baseline CR-001. On 28 November 2026, the coordinator supplied an exclusive
Docker/Aspire window. The reviewed source was `6f0ef184b9b743b8e095063d678d80905e1cf0f7`;
`docs/evidence/m6-17-alert-delivery.md` already had uncommitted changes and
was left untouched. The coordinator reported successful contracts and merchant
API builds and 14 proxy/diagnostic tests. Their output was not independently
re-run for this preflight; the two build artifact directories were present.

Node 24.22.3, pnpm 10.27.0, Docker server 29.8.2 and Aspire 13.6.5 matched
the pins. Aspire reported no sessions, Docker reported no running containers,
the alert worktree lock was absent, and the process snapshot showed no Aspire,
Docker CLI or dotnet process. Four stopped containers, ten pilot-named volumes
and no recovery-named RustFS volumes were listed; their contents were not
inspected.

The required read-only, no-network, no-pull Docker capacity probe failed:
`postgres:17.12-alpine` was not available locally. Available Docker backing
storage was therefore not established. The Full fixture was **not launched**;
no alert stage, delivery, redaction or fixture cleanup result was produced.
No second probe, retry, image pull, manual cleanup, Gitleaks scan or push was
performed. Existing stopped containers, volumes and locks were not adopted or
removed. NFR-06 remains open.
