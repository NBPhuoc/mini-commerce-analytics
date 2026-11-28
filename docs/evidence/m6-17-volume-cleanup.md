# Issue #17: Core regression for volume cleanup guard

On 28 November 2026, one isolated synthetic Aspire Core browser run was
performed at source commit `65364169b4830f29fe6f77056a4f9169e94965cc` in a
separate worktree. The coordinator provided an exclusive Docker/Aspire window;
exclusivity depends on other clients cooperating and is not enforced by the
worktree lock.

The machine used Node 24.22.3, pnpm 10.27.0, Aspire 13.6.5 and Docker server
29.8.2. A frozen offline install, `pnpm build` and the pinned Aspire SDK restore
completed before the run. An initial build was interrupted before restore when
the default Aspire executable reported version 17.0.0; the completed build and
restore used the dedicated pinned 13.6.5 executable.

Before the test, Aspire reported zero sessions and Docker reported zero running
containers. Four stopped container IDs and 85 volume names were recorded. The
worktree recovery lock was absent; no Aspire, dotnet or Docker CLI process was
observed. The test ran once:

```text
pnpm test:m1:browser
```

It exited 0. Six assertions reported PASS: expired session, refresh denial and
sign-in retry; 360 px registration, profile and address edits; proxy scope and
role denial; default address deletion; Mailpit reset and sign-in; and desktop
Admin account lock, session revocation and redacted audit.

Afterward, Aspire again reported zero sessions and Docker zero running
containers. The full set of four container IDs and the full set of 85 volume
names matched the preflight snapshots; the worktree recovery lock was absent.
A name/ID comparison does not inspect the contents or prove volume identity if
another client replaces a volume with the same name. No pre-existing resources
were intentionally removed.

This demonstrates one Core memory-backed regression run only. It is not a
Full or persistent-volume test, a clean-setup timing, or owner acceptance. The
new guard's named and anonymous residual-volume behavior is covered by mocks;
actual pinned-image volume behavior remains unverified. Preserve the lock and
resources if a later cleanup cannot establish ownership or reports uncertainty.
