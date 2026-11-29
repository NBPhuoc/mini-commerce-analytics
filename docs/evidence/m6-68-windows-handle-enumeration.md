# Synthetic Windows handle-bound directory probe (#68)

This probe is isolated from Aspire and Docker. The PowerShell test exclusively creates one unique OS-temp root, confines every marker and junction target to it, and never lists or writes the pre-existing ancestors used to reach that root. It prints no filesystem paths, filenames, PIDs, or handles. Normal cleanup closes handles and removes only tracked fixture paths; if the bounded mutator does not settle, cleanup is skipped and the fixture is preserved. Cleanup is path-based and assumes no unrelated local process tampers with the unique synthetic root.

The first stage opened a synthetic starting directory with `CreateFileW`, checked directory attributes, and opened children through `NtCreateFile` relative to held directory handles. The second stage obtains a volume GUID path for the fixture drive root, opens that root, and opens each path component separately with `RootDirectory`, `FILE_OPEN_REPARSE_POINT`, and `FILE_DIRECTORY_FILE`. It rejects reparse attributes at every step, compares each component's volume serial to the root, records the 64-bit file-index identity chain, and compares the final identity with a separately held synthetic session handle. `NtQueryDirectoryFile` enumerates only the final synthetic handle.

Run only on Windows with PowerShell 7:

`pwsh -NoProfile -File tests/e2e/windows-handle-enumeration.test.ps1`

The first-stage result, before adding volume-root traversal: `PASS handle identity, relative enumeration, ancestor-junction control; leaf open refused: Reparse points are not accepted`.
Extended volume-root run in this worktree completed with exit code 0. Exact output: `PASS volume-root walk, component identity and reparse rejection, bounded replacement, invalid paths, and owned cleanup`.

The original negative control remains: an absolute path through an ancestor junction reaches the replacement marker, while the held original parent and child handles remain bound to the original object. The extended test walks from the volume GUID root through the fixture's existing ancestors; a first-component junction and a deeper junction both fail closed. It rejects `..` and absolute inputs before opening components. A worker attempts to rename the synthetic session while the returned chain is held without delete sharing; the expected sharing/access denial is checked while handle-based enumeration still sees the original marker. After those handles are released, the test moves the owned directory and places a junction at its former name; the next walk rejects it. Removing that owned junction is also checked to leave its synthetic target marker intact.

## What this establishes

- `NtQueryDirectoryFile` enumerates a held directory handle without resolving its path again.
- `NtCreateFile` relative to a held parent reaches the intended child independently of a separate junction alias.
- A reparse point at the opened leaf is refused; an earlier junction in an absolute path can redirect ordinary path resolution.
- Volume serial and file index are available for the synthetic handles and remained stable in the test.
- The only writes are fixture setup and teardown; enumeration opens request list/read attributes plus `SYNCHRONIZE`.

## Microsoft API references

- [Naming a Volume](https://learn.microsoft.com/en-us/windows/win32/fileio/naming-a-volume) documents the volume GUID path and its trailing slash as the volume root.
- [GetVolumeNameForVolumeMountPointW](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-getvolumenameforvolumemountpointw) supplies the fixture drive's volume GUID path; [CreateFileW](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-createfilew) opens the directory handle.
- [NtCreateFile](https://learn.microsoft.com/en-us/windows/win32/api/winternl/nf-winternl-ntcreatefile) is documented as the user-mode equivalent of `ZwCreateFile`; it specifies `RootDirectory`, `FILE_OPEN_REPARSE_POINT`, directory opens, and share access. [GetFileInformationByHandle](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-getfileinformationbyhandle) supplies the volume serial and file index.
- [NtQueryDirectoryFile](https://learn.microsoft.com/en-us/windows-hardware/drivers/ddi/ntifs/nf-ntifs-ntquerydirectoryfile) warns that concurrent directory changes may appear or not appear; enumeration is not a snapshot.

`NtCreateFile` is documented for user mode, but this probe does not turn its native handle operations into a supported application-level session-inventory contract. It does not establish snapshot semantics, session ownership, or cleanup authorization.

## Boundaries and unresolved risks

This is a feasibility test, not a production inventory or ownership guard. The volume root is derived from the path root of the test-created temp fixture; there is no independently trusted root or identity for an actual Aspire session directory. Components above the fixture are opened only to reach it, with read/list-attributes access, and are never enumerated or changed. The test uses one host volume and does not establish behavior for other filesystems, mounted-folder layouts, network paths, or all reparse tags.

The controlled rename failure is evidence only for the tested sharing mode and ordinary local `MoveFileExW` attempt. It does not prove resistance to every mutation mechanism or make enumeration atomic. The test does not inject an adversarial substitution between each component open and attribute query, or concurrently add/delete session entries; `NtQueryDirectoryFile` results may vary during mutation. Cleanup closes the walk handles and deletes the unique fixture tree by path; it is not hardened against a hostile local process replacing that tree during teardown. The 64-bit file index is not a durable ownership token and may be reused. Socket peer identity, AppHost identity, DCP ownership, stop authorization, cancellation, timeouts outside this bounded worker, and exact session enumeration remain unproved. Do not connect this probe to the Full guard; preserve the existing fail-closed guard, recovery lock, and retained volume.

The prior passive backchannel inventory and foreground-child experiment remain insufficient. This probe adds native handle-relative behavior evidence only; it does not inspect current-user session directories or call Aspire/Docker.
