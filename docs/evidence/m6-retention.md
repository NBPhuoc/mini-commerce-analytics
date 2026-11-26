# M6 #27 · Synthetic archive-retention evidence

This isolated exercise covers the O-11 / ADR-12 / SC05 daily-backup and seven-day purge behavior and the retention portion of AX-09. It runs without Docker and writes only into a newly created, explicitly marked temporary fixture. The payloads are synthetic; virtual UTC dates advance without changing the host clock. Each daily archive uses the existing checksummed, exclusive `writeArchive` / validated `readArchive` helpers.

The exercise validates every existing entry before creating a daily archive, writes and validates the new archive before pruning, and prunes only archives strictly older than the UTC day six days before the run. A seven-day run including today is retained; the exact seven-day-old boundary is pruned. Unknown names, invalid dates, future archives, corrupt or foreign-marker archives, and symlinks stop the run before pruning. Fixture cleanup is confined to the temporary directory created by the exercise; it does not discover or clean existing backup directories.

Run from the repository root:

```sh
node --test tests/integration/retention/daily-retention.test.mjs
node tests/integration/retention/daily-retention.mjs
```

Expected demonstration: ten virtual daily runs, seven retained archives (`2026-11-04` through `2026-11-10`). The test checks the exact age boundary, duplicate daily-run rejection, corrupt/foreign/symlink/unowned-entry refusal, and an independent protected file remaining unchanged.

**Not verified:** pilot scheduling, coordinated production writers, actual database/object backup or restore, real target mutation, or 30-day diagnostic retention. This synthetic retention proof does not pass NFR-04, all of AX-09, or release acceptance. Production policy deployment and remaining AX-09 migration/privacy evidence remain open.
