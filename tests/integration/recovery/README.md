# SC-T07 · isolated recovery

`pnpm test:recovery` runs backup, restore and reset as independent CLI invocations. It reads a durable checksummed archive after the backup process has removed its sources. The fixture verifies two fresh restores, corruption rejection, role and reference checks and reset safety. The test removes only its generated archive files and container IDs.

See the [G3 recovery drill](../../../docs/runbooks/recovery.md) for command arguments, recovery steps and the scope of this evidence.
