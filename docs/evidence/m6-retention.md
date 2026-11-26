# M6 #27 · Synthetic archive-retention evidence

This isolated exercise covers the O-11 / ADR-12 / SC05 daily-backup and seven-day purge behavior and the retention portion of AX-09. It runs without Docker and writes only into a newly created, explicitly marked temporary fixture. The payloads are synthetic; virtual UTC dates advance without changing the host clock. Each daily archive uses the existing checksummed, exclusive `writeArchive` / validated `readArchive` helpers.

The exercise validates every existing entry before creating a daily archive, writes and validates the new archive before pruning, and prunes only archives strictly older than the UTC day six days before the run. A seven-day run including today is retained; the exact seven-day-old boundary is pruned. Unknown names, invalid dates, future archives, corrupt or foreign-marker archives, and symlinks stop the run before pruning. Fixture cleanup is confined to the temporary directory created by the exercise; it does not discover or clean existing backup directories.

Run from the repository root:

```sh
node --test tests/integration/retention/daily-retention.test.mjs
node tests/integration/retention/daily-retention.mjs
```

The integration run completed ten virtual daily runs and retained seven archives (`2026-11-04` through `2026-11-10`). Both tests passed. They cover the exact age boundary, duplicate daily-run rejection, corrupt/foreign/symlink/unowned-entry refusal, and an independent protected file remaining unchanged. Each fixture uses a process-scoped ownership marker and removes its own files without recursive deletion.

The pilot scheduler, coordinated writers and 30-day diagnostic retention remain open. The [separate recovery run](m6.md#measured-business-recovery) covers the actual database and object archives, migration upgrade/restore and protected roles.
