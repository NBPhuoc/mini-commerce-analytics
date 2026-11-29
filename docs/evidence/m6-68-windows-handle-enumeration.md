# Synthetic Windows handle-bound directory probe (#68)

This probe is isolated from Aspire and Docker. The PowerShell test reserves a unique OS-temp root with exclusive `CreateDirectoryW`, writes two synthetic marker files, and confines both junction targets to that root. It prints no filesystem paths, filenames, PIDs, or handles. Outstanding handles are closed and fixture paths are removed in `finally`.

The inline C# opens the synthetic starting directory with `CreateFileW` using `FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT`, checks directory attributes, and rejects a final-component reparse point. Descendants are opened by `NtCreateFile` with `OBJECT_ATTRIBUTES.RootDirectory` set to an already-open directory handle, one validated child name, `FILE_OPEN_REPARSE_POINT`, and synchronous I/O access. `NtQueryDirectoryFile` enumerates the held handle. The recorded identity is the volume serial plus the 64-bit file index from `GetFileInformationByHandle`.

Run only on Windows with PowerShell 7:

`pwsh -NoProfile -File tests/e2e/windows-handle-enumeration.test.ps1`

Observed on 29 November 2026 on Microsoft Windows NT 10.0.26300.0 with PowerShell 7.6.9. Exact output: `PASS handle identity, relative enumeration, ancestor-junction control; leaf open refused: Reparse points are not accepted`.

The test opens a synthetic parent and child handle, then creates a leaf junction and an ancestor junction to separate fixture content. A handle-relative open refuses the leaf reparse point, and opening the junction itself fails closed. Opening a normal `session` component through the ancestor junction succeeds and returns the replacement marker. That is an intentional negative control: a final-component no-follow check does not protect path resolution through an ancestor junction. Opening `session` relative to the already-held original parent returns the original identity; enumeration through the held child handle remains on the original marker.

## What this establishes

- `NtQueryDirectoryFile` enumerates a held directory handle without resolving its path again.
- `NtCreateFile` relative to a held parent reaches the intended child independently of a separate junction alias.
- A reparse point at the opened leaf is refused; an earlier junction in an absolute path can redirect ordinary path resolution.
- Volume serial and file index are available for the synthetic handles and remained stable in the test.
- The only writes are fixture setup and teardown; enumeration opens request list/read attributes plus `SYNCHRONIZE`.

## Boundaries and unresolved risks

This is a feasibility test, not a production inventory or ownership guard. The initial root is opened by pathname, so the test does not securely traverse every ancestor from a trusted volume-root handle. The test deliberately demonstrates that opening a child by full path can follow an ancestor junction even when the final object is not a reparse point. Two earlier synthetic attempts to rename the parent while its child directory handle remained open returned `Access denied`; they did not establish behavior under successful path replacement. The final test does not race a rename or mutation against `NtQueryDirectoryFile`. An attempted `CreateSymbolicLinkW` fixture returned `A required privilege is not held by the client`; the final test uses junctions and makes no symlink claim.

Enumeration is not an atomic snapshot: concurrent creation, deletion, or rename may affect returned entries. The test does not cover every Windows filesystem, remote filesystems, all reparse tags, hostile concurrent mutation, sessions created after enumeration, socket peer identity, AppHost identity, DCP ownership, or stop/cleanup authorization. File indices may be reused after deletion and are not durable ownership tokens. No production runner integration is permitted from this result. Preserve the existing fail-closed guard, recovery lock, and retained volume.

The prior passive backchannel inventory and foreground-child experiment remain insufficient. This probe adds native handle-relative behavior evidence only; it does not inspect current-user session directories or call Aspire/Docker.
