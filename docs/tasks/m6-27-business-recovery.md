# M6 #27 · Business recovery harness handoff

Baseline: CR-001, S06 NFR-04 and S12 AT-13; ADR-16. This is a candidate harness, not executed acceptance or owner signoff. The starting branch lacks the final M4/M5 integration and the runtime was not attempted: Docker's 24 GB allocation was reported exhausted. Do not pull images, retry Full, or perform broad cleanup until the lead establishes sufficient storage and approves the isolated environment.

After composition, on a dedicated worktree with no active AppHost, pinned tools/images and sufficient Docker space, install/build as in `docs/runbooks/recovery.md`, then run from the worktree root:

```sh
node tests/integration/aspire-recovery/run.mjs --business-recovery
```

The existing `pnpm test:recovery:full --isolated-fixture` caller remains available. The new mode imports `m5-live`, which imports the M4 commerce journey and its M3 setup; it requires their integrated API, UI proxies, provider dispatcher, worker, Dagster operational pipeline and published models. The Dagster container ID comes from the verified owned Full graph. It creates a positive-total synthetic checkout, verified payment and completed delivery, publishes operational data and checks M5's same-cutoff totals. It compares digests of operational order/line/reservation, payment, inventory and published daily cash/status rows after restore and after a second independent restore. Existing database role denials, service metadata and private marker-object checks also run. Only fixture-owned sessions, containers and volumes are reset. The temporary archive is deleted on exit.

The printed incident starts immediately before resetting the source; verified readiness ends after the first restored graph passes its checks. The RPO figure is a conservative interval from before the captured comparison to simulated incident, not an observed production backup schedule or a proven consistent multi-database point. Databases are dumped separately and application writers are not quiesced. The reported RTO excludes the second restore and cleanup. Save sanitized output and record commit, actual environment and runbook when executed; no numbers are claimed here.

Gaps for #27: [synthetic daily/seven-day retention proof](../evidence/m6-retention.md) exists, but pilot scheduling, coordinated production writers, actual backup/restore retention, pending provider evidence/delivery replay, exact post-restore API authorization, and pipeline resume/rebuild from the cutoff are not exercised. Only the explicitly seeded RustFS marker is archived, not the commerce product image. The second fresh restore demonstrates restore-based rollback, not migration rollback or recovery of post-backup writes. Full product media, real pilot RPO/RTO, complete AX-08/09 and owner release signoff remain open. Do not mark NFR-04 or AT-13 passed based on this fixture alone.

## Verified diagnostic runs

The [M6 record](../evidence/m6.md#measured-business-recovery) records the successful initial and refund-inclusive restores and independent rollback, with the commits, storage profile and timings. The business fixture generates one customer HMAC key in memory and reuses it across its three graphs. The archive remains free of credentials and the original and restored roles retain their scoped ownership.

The latest diagnostic run also tested a new Dagster publication after restoring the archive. The report digests stayed equal and the publication digest advanced. Its incident-to-readiness clock includes checking this resumed run.

The AX-08 run at `09d5546` used the same recovery fixture with a scoped loopback relay. It captured a pending provider payment, restored the verified archive, lost one acknowledgement and repeated the same signed event. The merchant recorded one ingress and one settlement. The fixture made the exact persisted pending row due after observing 503 so the dispatcher could retry within the diagnostic window. Dagster published 60,000 VND collected, 20,000 VND refunded and 40,000 VND net twice with identical business totals. A fresh rollback graph matched the pre-replay pending snapshot with its checksummed archive. [Timed M6 result](../evidence/m6.md#measured-business-recovery)

The physical diagnostic at `184d755` verified D: storage for both PostgreSQL instances and a default local Docker volume for RustFS in each of its three independently started graphs. The restored pending payment settled once and Dagster republished exact cash. Verified RTO was 228.501 seconds and the fixture RPO upper bound was 3.493 seconds. Independent rollback matched the captured snapshot. The product image was outside this run. [Physical recovery record](../evidence/m6.md#persistent-storage-diagnostics)

The follow-up at `a310097` archived the actual synthetic checkout PNG and proved identical bytes through Storefront in restore and rollback, with direct anonymous RustFS reads denied. It restored and replayed the pending payment on disk and verified exact BI at RTO 201.094 seconds and fixture RPO upper bound 3.803 seconds. The pilot daily schedule and coordination of live writers remain open. [Physical media recovery](../evidence/m6.md#persistent-storage-diagnostics)
