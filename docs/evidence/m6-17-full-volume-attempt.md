# Issue #17: persistent Full cleanup diagnostic

On 28 November 2026, the coordinator allocated a synthetic, exclusive
Docker/Aspire window. The isolation relies on other Docker clients cooperating;
the worktree lock does not enforce daemon-wide exclusivity. At source commit
`2e99636992056cf2baf33cecafdcd9eaaa775cb8`, one invocation ran with persistent
storage enabled:

```text
MEC_TEST_MEMORY_STORAGE=0 pnpm test:m5:full
```

The pinned Node 24.22.3, pnpm 10.27.0, Aspire 13.6.5 and Docker server 29.8.2
were used. The pinned service image references were cached. Before the run,
Aspire had no session, Docker had no running containers, four stopped container
IDs and 85 volume names were recorded, and the worktree recovery lock was
absent. A cached read-only, network-isolated Alpine probe measured 10,614,316
KiB available on the Docker overlay; its container and volume inventories were
unchanged afterward. The named-volume cleanup guard assumes the coordinated
exclusive window; Docker does not expose an immutable volume identity.

The fixture printed 14 PASS records covering cart, quote and order/replay;
signed callback and paid fulfillment; same-cutoff warehouse reconciliation;
Analyst browser and CSV access, revocation and publication; stale publication
and freshness detection; recovery, no-change replay and full backfill; and the
protected Metabase dashboard with exact cash totals. **The overall command exited
1**, because graph cleanup refused an unidentified new Docker container and
retained the worktree lock. The individual messages are not a passing Full
command or a release acceptance result.

Read-only inspection found the nine AppHost container resources and a tenth
`tunnel-proxy` container absent from Aspire `describe` and lacking the fixture's
run label. All ten carried the same DCP creator process identity and start time.
Two newly created anonymous PostgreSQL volumes and the fixture's named RustFS
volume were mounted by their respective labeled graph containers. The sanitized
inspection retained identifiers and mount relationships locally without
credentials; the volume-label token was not recorded independently.

After verifying the single matching AppHost session, container identities and
shared DCP creator, the coordinator stopped that session using `aspire stop` in
the same exclusive window. No container, volume or lock was manually removed.
After the stop, Aspire had no session, Docker had no running containers, and
the four pre-existing stopped container IDs were unchanged. Both anonymous
PostgreSQL volumes were no longer listed. All 85 pre-existing volume names
remained; the one additional named RustFS test volume was detached and retained
alongside the worktree recovery lock. Volume names and metadata do not prove
volume contents or immutable identity. The independently recorded token value
was not available for comparison, so no deletion was attempted.

The `tunnel-proxy` ownership and lifecycle must be handled without accepting
unrelated containers, and the remaining named volume and stale worktree lock
require a separately reviewed recovery procedure. Do not remove the retained
resources by name alone. This diagnostic does not establish NFR-09, AT-14,
production recovery, a load result, or project-owner acceptance.
