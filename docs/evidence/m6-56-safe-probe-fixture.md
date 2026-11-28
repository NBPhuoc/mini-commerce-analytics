# Issue #56 · Isolated diagnostics fixture

On 28 November 2026, the fixture ran once at source commit
`5143c71b21705910bca3667e43875a4447b32bac` on branch
`issue/56-safe-probe-fixture`, under a coordinator-granted exclusive Docker and
Aspire window. Node 24.22.3, pnpm 10.27.0, Docker server 29.8.2 and the
separately installed Aspire CLI 13.6.5 matched the toolchain pins.

Before the run, Docker context `desktop-linux` had zero running containers and
Aspire `ps --format Json --non-interactive` returned `[]`. Four stopped
containers and 85 volumes were present. The exact locked PostgreSQL
`17.12-alpine` tag and digest resolved locally for linux/amd64. Cached
`alpine:3.19` ran with `--pull never --network none --read-only`; `df -Pk /`
reported 10,615,028 KiB available. The snapshot and coordinated window do not
independently enforce exclusive access to the daemon.

`pnpm test:pilot:diagnostics` exited 0. Its output was not retained. This was
one synthetic PostgreSQL fixture execution, not a live worker health-probe or
30-day retention verification.

Postflight on the same Docker context found zero running containers, the same
four stopped container IDs and names, 85 volumes, and no containers bearing
`com.mec.diagnostics-run`. Aspire again returned `[]`. Volume identities were
not compared; equal counts alone do not establish identity. The separate
issue-27 worktree recovery lock remained present and zero bytes. No manual
cleanup, retry, WSL, Gitleaks scan, or push was performed.
