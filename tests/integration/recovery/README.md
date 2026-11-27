# SC-T07 · isolated recovery

`pnpm test:recovery` runs backup, restore and reset as independent CLI invocations. It reads a durable checksummed archive after the backup process has removed its sources. The fixture verifies two fresh restores, corruption rejection, role and reference checks and reset safety. The test removes only its generated archive files and container IDs.

Reset Docker failures report a fixed operation and substage with an exit status,
timeout, signal termination, or spawn-error classification. PostgreSQL readiness
retries an authenticated SQL query over container loopback TCP, avoiding the
socket-only initialization server, and reports the final classification on timeout.
Command arguments and Docker stderr are not included. These diagnostics do not
establish the cause of a failure.

See the [G3 recovery drill](../../../docs/runbooks/recovery.md) for command arguments, recovery steps and the scope of this evidence.
