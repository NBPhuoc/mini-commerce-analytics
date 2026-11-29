# Project implementation status

## Current V1 integration · 27 November 2026

Start dependent OMP worktrees at the latest local `integration/v1-demo` commit. The branch integrates M1–M6 work from approved M0 `6c5fa21`. Use S06/S12 and the current [acceptance and provider evidence](../evidence/m6.md) to choose a remaining criterion. Older milestone handoffs below record their original scope.

The standard persistent Full run completed checkout, exact BI, fault recovery, controlled backfill, coordinated recovery/rollback, the 30-user/15-minute representative workload with NFR-03 thresholds met, and a connected checkout-to-worker/payment-callback/Dagster trace. All 30 active PG cases have passing targeted executions in the [provider matrix](../evidence/m6-provider-matrix.md); fresh-checkout Core setup passed, while clean-checkout Full remains open. The connected-trace evidence matches the synthetic order's persisted event and journal revision to its API span, worker notification, payment outcome and signed callback, then links Dagster extraction to the same revision. A later actual-dashboard/TLS observation is documented separately and used a mixed Aspire CLI version; it supports that path but is not a pinned, repeatable end-to-end check. Alert delivery and comprehensive live-log redaction remain open, so NFR-06 is not complete. See [trace evidence](../evidence/m6-nfr06-trace-diagnostic.md).

Issue #27's coordinated physical recovery evidence verifies two distinct catalog images through independent restore and rollback ([recovery handoff](m6-27-business-recovery.md)). PR #42 is merged as `12f62d0`. The subsequent synthetic pilot stop/resume run completed normal cleanup and sealing; it verified a category written after backup, limited synthetic-Admin authorization checks, and both public images against archived bytes. This is clean-restart continuity evidence, not recovery of post-backup writes or full business-digest/authorization coverage. The recorded run ended with no Docker container running and no Aspire session; it does not claim an experiment is currently running. See [pilot evidence](m6-27-business-recovery.md#synthetic-pilot-stop-and-resume).

The pilot diagnostics sink covers selected events. O-11's 30-day diagnostic retention/purge across selected and external sinks and archive copies remains open, as do recovery/retention owner signoff and the remaining release gates. The synthetic seven-day retention exercise is not live pilot purge evidence. See [retention evidence](../evidence/m6-retention.md) and the [recovery handoff](m6-27-business-recovery.md).

## M0 approval

The project owner accepted the G3-E evidence on 26 November 2026 and opened M1 implementation. Deployment proxy authentication and the timed recovery and rollback drill have independent acceptance criteria. [Project Hub](https://app.notion.com/p/424eca0ebecb8195b0dbd3488f5b0b6d) · [G3-E evidence](../evidence/g3-exit.md) · [M0 #11](https://github.com/NBPhuoc/mini-commerce-analytics/issues/11) · [Proxy #26](https://github.com/NBPhuoc/mini-commerce-analytics/issues/26) · [Recovery #27](https://github.com/NBPhuoc/mini-commerce-analytics/issues/27)

| GitHub issue                                                               | OMP model and effort  | Handoff commit | Integration                                                       |
| -------------------------------------------------------------------------- | --------------------- | -------------- | ----------------------------------------------------------------- |
| [#2 · G3-02A](https://github.com/NBPhuoc/mini-commerce-analytics/issues/2) | GPT-6.1 Terra, medium | `efaf690`      | Vietnamese shells, with app routes and browser acceptance pending |
| [#3 · G3-02B](https://github.com/NBPhuoc/mini-commerce-analytics/issues/3) | GPT-6.1 Terra, high   | `eb55ce5`      | API/worker, database and Redis probes                             |
| [#5 · G3-04A](https://github.com/NBPhuoc/mini-commerce-analytics/issues/5) | GPT-6 Luna, medium    | `b6037d8`      | OpenAPI health, generated types and live check                    |
| [#6 · G3-04B](https://github.com/NBPhuoc/mini-commerce-analytics/issues/6) | GPT-6.1 Terra, high   | `afda594`      | Scoped migrations, grants and repeatable seed                     |
| [#8 · G3-06A](https://github.com/NBPhuoc/mini-commerce-analytics/issues/8) | GPT-6 Luna, medium    | `23f2082`      | Locked Python workspace, synthetic transformation, dbt parse      |

Review was read-only and ran independently with Terra high for standards and Luna medium for spec. The integration owner corrected findings serially after writers exited. Git diff verified 82 distinct changed paths across the five writer branches, with zero overlap. The root lockfile was regenerated once for the combined workspace. Start dependent work from the integrated commit and update this file after the next handoff.

- [#4 · G3-03](https://github.com/NBPhuoc/mini-commerce-analytics/issues/4) tracks Aspire core/full and the replacement of MinIO CE with RustFS 1.0.7. The project owner accepted [ADR-17](../adr/0017-rustfs-local-object-storage.md) on 26 November 2026.
- [#7 · G3-05](https://github.com/NBPhuoc/mini-commerce-analytics/issues/7) tracks SP-01–04. [#9 · G3-06B](https://github.com/NBPhuoc/mini-commerce-analytics/issues/9) tracks the warehouse, BI publication and SP-05.
- [#10 · G3-07](https://github.com/NBPhuoc/mini-commerce-analytics/issues/10) tracks remaining telemetry, UI E2E, backup/restore, clean setup timing, security and integration proof.
- [#11 · G3-08](https://github.com/NBPhuoc/mini-commerce-analytics/issues/11) tracks G3-E sign-off after SC-T01–08 and SP-01–06. FR, AT, NFR, E, T, PG and AX business coverage remains planned in the [traceability matrix](../traceability.csv).

## G3-E spike follow-up · 26/11/2026

- Issue #4 has exclusive OMP write scopes for [object storage](sp06-storage.md), [the full graph](sp06-full.md), [Dagster](sp06-dagster.md) and [OTLP](sp06-otel.md). The lead integrated AppHost and the pnpm lock serially. [SP-06](../evidence/sp06.md) records results and remaining gates.
- Issue #7 covers [deadline](sp01-deadline.md), [journal](sp02-journal.md) and [provider/outbox](sp03-04-provider.md). Issue #9 covers [warehouse SQL](sp05-publication.md) and the [Metabase runtime](sp05-metabase.md). Each OMP writer received one directory in a separate worktree. The integration owner completed the journal and protected Metabase probes after their OMP sessions reached their time limits.
- The integration status, exact commands and residual checks are in the [spike evidence](../evidence/g3-spikes.md).

## M0 exit review · 26 November 2026

The [exit review](../evidence/g3-exit.md) maps SC-T01–08 and SP-01–06 to issues, OMP handoffs, test evidence and the owner decision.

## M0 blocker follow-up · 26 November 2026

The [blocker handoff scopes](m0-blockers.md), [verified evidence](../evidence/m0-blockers.md) and [exit checklist](../evidence/g3-exit.md#m0-checklist) cover #7, #9 and #10. Start follow-ups from the merged main commit. See #11 for the owner decision.

## Live Aspire recovery follow-up · 26 November 2026

Issue #10 passed the isolated full-profile backup, reset and restore at commit `47a618b`. Four OMP writers stayed within their assigned files, and independent reviewers covered standards and spec. Start follow-ups from main using the [live evidence](../evidence/aspire-full-recovery.md) and [recovery runbook](../runbooks/recovery.md). Issue #11 retains the owner's G3-E sign-off and M0 decision.

## V1 implementation · 26 November 2026

Integration starts at `6c5fa21` on `integration/v1-demo`. The
[Notion Roadmap](https://app.notion.com/p/424eca0ebecb812a9a77d42c36509dbc)
and [M0 approval](https://github.com/NBPhuoc/mini-commerce-analytics/issues/11)
supersede historical status wording in the hashed baseline exports. The exports
remain the pinned requirements and architecture input.

| Milestone   | Entry and acceptance                                                                                                                               | Delivery                                                                                                                                                            |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [M1](m1.md) | M0 approved. Identity, scoped roles, audit and customer access verified through API and the browser.                                               | Integrated and locally verified. See [M1 evidence](../evidence/m1.md).                                                                                              |
| [M2](m2.md) | M1 accepted. Publish and discover a product, manage stock with audited adjustments. FR-03/04/07 and catalog/inventory portions of FR-11.           | Integrated at `cf98b58`. PostgreSQL and Aspire Core API/Chromium journeys passed. See [M2 evidence](../evidence/m2.md).                                             |
| [M3](m3.md) | M2 accepted. Merge cart, calculate checkout, create a replayable order and hold stock under contention. FR-05/06/08, integrated FR-07/11/12.       | Locally verified through Aspire Core, Chromium and PostgreSQL. See [M3 evidence](../evidence/m3.md).                                                                |
| [M4](m4.md) | M3 accepted. Full ONLINE_MOCK prepayment before fulfillment, fulfillment exceptions, ledger, audit, notifications and refund/reconciliation.       | Signed checkout, Chromium return, paid cancellation, delivery exception, refund, fault receipts and Mailpit verified locally. See [M4 evidence](../evidence/m4.md). |
| [M5](m5.md) | Stable M2–M4 source contracts. ELT, cutoff, replay/backfill, freshness and exact BI reconciliation from operational data.                          | Initial source-to-published BI, exact cutoff, CSV and live revocation verified on the isolated Full diagnostic graph. See [M5 evidence](../evidence/m5.md).         |
| [M6](m6.md) | M1–M5 accepted. Run the full demo from a clean checkout, S06/S12 acceptance, load and timed recovery/rollback. Submit evidence for owner sign-off. | Business recovery fixture integrated. See [readiness](../evidence/m6.md) for the remaining timed, clean-build and release gates.                                    |

| M1 issue                                                            | OMP model and effort                             | Branch                                          | Status                                                                                                          |
| ------------------------------------------------------------------- | ------------------------------------------------ | ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| [#28](https://github.com/NBPhuoc/mini-commerce-analytics/issues/28) | GPT-6.1 Terra, high                              | feat/m1-28-persistence and feat/m1-28-journal   | f9d2a2e/2407f40 integrated. Disposable PostgreSQL fresh/upgrade, constraints, grants and journal checks passed. |
| [#29](https://github.com/NBPhuoc/mini-commerce-analytics/issues/29) | GPT-6 Luna, medium                               | feat/m1-29-contracts                            | 8950550 integrated as bb02717. Reviewed protocol in 8ef9525; lint and generated drift check passed.             |
| [#30](https://github.com/NBPhuoc/mini-commerce-analytics/issues/30) | GPT-6.1 Terra high, GPT-6 Luna high retry        | feat/m1-30-identity                             | OMP d7059df; lifecycle integrated and verified with PostgreSQL, Redis and Mailpit.                              |
| [#31](https://github.com/NBPhuoc/mini-commerce-analytics/issues/31) | GPT-6.1 Terra high, GPT-6 Luna high continuation | feat/m1-31-customer-access and feat/m1-31-admin | OMP 79ccb48, af2a763 through a4961dd. Customer and Admin integrated. PostgreSQL and browser checks passed.      |
| [#32](https://github.com/NBPhuoc/mini-commerce-analytics/issues/32) | GPT-6 Luna medium                                | feat/m1-32-browser                              | OMP 1e7c351. Integrated in 952c1c0; live Aspire Chromium checks passed.                                         |

The shared journal and operation keys are integrated. The local browser proxy from OMP commit e39804a was integrated as 5159331; all six isolated HTTP checks passed. The live local proxy evidence is recorded for the #26 follow-up.

Lead checks passed for the current foundation: pnpm verify after schema and contracts, pnpm test:integration with the audited Admin seed and focused identity primitive tests, and the isolated Aspire Core and Full smoke checks including restart, RustFS, OTLP and Mailpit. Full also completed the synthetic Dagster job and denied anonymous Metabase metadata. See the M1 evidence for the business tests and remaining cross-milestone cases.

Issue #30 expiry follow-up added PostgreSQL-backed expired-session and reset-token rejection assertions to the existing identity fixture. CI workspace job [140651469611](https://github.com/NBPhuoc/mini-commerce-analytics/actions/runs/46041909584) passed in run 46041909584 at head `f6e1e00`; the log explicitly records the M1 identity integration passing both rejection cases and the existing flows. This is synthetic integration evidence, not local or browser expiry acceptance. Local Docker execution and browser session-expiry acceptance remain unrun; no Issue #32 browser acceptance is claimed. See [M1 evidence](../evidence/m1.md#issue-30-expiry-coverage-follow-up).

The lead reviews and integrates each local handoff, records its commit, interface,
commands and limitations here or in linked evidence, then starts dependents from
the integrated commit. Use [S06](../baseline/spec/s06.md) and
[S12](../baseline/spec/s12.md) to assign coverage in [traceability.csv](../traceability.csv).
A business result requires the associated scenario on the integrated runtime.
The demo uses synthetic data in Aspire Full, including E01–E06 and their
additional S06 scenarios. Track deployment proxy auth in #26 and the timed
recovery drill in #27. Release requires project owner sign-off.

## M2 OMP wave

| Scope                                           | OMP model and effort | Branch               | State                                                                                                            |
| ----------------------------------------------- | -------------------- | -------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Merchant schema, stock ledger and batch journal | GPT-6.1 Terra, high  | feat/m2-13-schema    | OMP 089d90d integrated with reviewed Drizzle metadata in 6138876. Fresh and M1-upgrade PostgreSQL checks passed. |
| Catalog, media and inventory API contracts      | GPT-6 Luna, medium   | feat/m2-13-contracts | OMP 8ee2dea content integrated in 6138876, then aligned with bab7f7f. OpenAPI lint and generation passed.        |
| Private RustFS media adapter                    | GPT-6 Luna, medium   | feat/m2-13-media     | OMP 772bd4e integrated as fd38501. Five scoped checks passed, including a live RustFS round trip.                |

The application wave starts at bab7f7f. Terra high owns catalog administration and inventory. Luna medium owns public discovery and the browser journeys. Worktrees are feat/m2-13-catalog-admin, feat/m2-13-inventory, feat/m2-13-discovery and feat/m2-13-browser. The lead-owned pnpm test:m2:demo exercises the integrated routes on Aspire Core once composition is available.

The integration branch supplies tested pure policies in @mec/domain for SKU code and attributes, decimal VND and physical/reserved inventory adjustments. Runtime writers will start from the integrated M2 schema and contract. Record their exact interfaces in the task brief before starting dependent work.

| Scope                                   | OMP model and effort                        | Branch                                                             | Handoff                                                                                                                                                                  |
| --------------------------------------- | ------------------------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Category, product, SKU and stock writes | GPT-6.1 Terra high, GPT-6 Luna high for SKU | feat/m2-13-catalog-admin, feat/m2-13-inventory and feat/m2-13-skus | Category and product writers combined with `CatalogCommands`. Inventory integrated in `86c9093`. SKU and cross-module integration in `cf98b58`. PostgreSQL tests passed. |
| Public discovery and browser            | GPT-6 Luna, medium                          | feat/m2-13-discovery and feat/m2-13-browser                        | Discovery service and browser worktree output integrated in `cf98b58`. Lead owns exact proxy routes and the integrated Aspire test.                                      |

## M3 and independent M4–M5 work

Cart persistence `72c8bd0` was integrated as `61aefb7`. Migration 0006 passed the fresh and earlier-upgrade PostgreSQL fixtures and Drizzle metadata validation. Follow the database README for cart ownership, merge snapshots and the writer lock protocol. The cart runtime is active in `feat/m3-14-cart-core` with GPT-6 Luna high. The order, quote, settings and reservation migration is active in `feat/m3-14-order-schema` with GPT-6.1 Terra high. The lead proxy change `9a751be` passed eight real-HTTP checks, including version and guest cookie forwarding, and private provider and mark-paid path denial.

The provider wire contract `b830f19` was integrated as `6d609aa` and passed Redocly lint. See [M4 provider wire](m4-provider-wire.md) for the signed raw callback, hosted capability and separate worker/tester grants. Provider persistence is active in `feat/m4-15-provider-schema` with GPT-6.1 Terra high. Merchant settlement awaits the M3 order and reservation handoff.

The independent dbt warehouse candidate `b4dfb00` was integrated as `54d5b87`. Its PostgreSQL synthetic fixture passed a 23-node dbt build, the baseline and exception arithmetic, run isolation and historical SKU attribution. Invalid duplicate receipts and zero-total data triggered dbt failures as expected. Use the [provisional raw input contract](../../data/dbt/README.md) when mapping stable merchant projections. ETL extraction, exact operational reconciliation, inventory/customer facts, publication and serving remain open.

M3 public OpenAPI `6cee909`, merchant order schema `db2a513` and upgrade tests `96ca057` are integrated. Preserve `/orders/operations/{key}` per A03 and canonical decimal VND up to the permitted basket total. Redocly warns that the static lookup and parameterized cancel route overlap syntactically. Their HTTP methods and UUID positions distinguish them. Address responses now expose the revision used by checkout. Merchant outbox `f8d4dfe` was integrated as `1e450d9` and validated on fresh databases and 0007 upgrades. Read its [writer contract](../../packages/merchant-db/README.md#m3m4-merchant-business-outbox-14) before inserting order events.

Cart and checkout quote are active in the integrated API. The Aspire Core settings and cart/quote scripts pass shipping configuration replay and Admin-only access, owned and guest isolation, stale quantity contention, stock unchanged by quotes, and the zero-price SKU with positive shipping case. The isolated quote fixture additionally passed quote expiration, price/address/settings revalidation and rejection of a zero total. The [M3 evidence](../evidence/m3.md) also records merge, order creation, owned tracking, cancellation and browser checks, including a lost-response recovery.

Order placement is active in `feat/m3-14-order-placement` from `aaeb61b` with GPT-6.1 Terra high. Cart merge is active in `feat/m3-14-cart-merge` with Terra high, and Storefront cart is active in `feat/m3-14-storefront-cart` with GPT-6 Luna medium. The [cart handoff](../../apps/merchant-api/src/modules/cart/README.md) specifies lock order, unresolved conflict discovery and the original cookie. The [checkout handoff](../../apps/merchant-api/src/modules/checkout/README.md) defines the snapshot and revalidation seam.

Provider persistence `9249185` was integrated as `bee0f35`. Its dedicated mock role, append-only event/receipt privileges and full-refund constraints passed PostgreSQL checks. `feat/m4-15-provider-checkout` uses GPT-6 Luna high for normal isolated checkout. Merchant-side settlement evidence schema is active in `feat/m4-15-settlement-schema` with GPT-6.1 Terra high. Provider, merchant and analytics business acceptance remain separate runtime runs.

## M4 normal flow and next handoffs

`914684e` passed the [M4 Aspire Core checkpoint](../evidence/m4.md) for verified signed capture through paid delivery. Provider dispatch, merchant payment attempts, capture/settlement and normal fulfillment are integrated. M4 uses merchant migration 0009 for synchronous ingress and 0010 for refunds, shipments and return inspections. PostgreSQL verifies the original deadline at microsecond precision.

Provider refunds and fulfillment exceptions are active in `feat/m4-15-provider-refunds` and `feat/m4-15-fulfillment-exceptions` with GPT-6.1 Terra high. `feat/m4-15-commerce-ui` uses GPT-6 Luna medium for the payment and fulfillment screens. `feat/m4-15-order-jobs` uses Luna high for expiry polling and the Mailpit outbox worker. The lead owns scoped API authorization, root worker configuration and integration fixtures.

Historical catalog labels and receipt-to-order linkage are available through extractor-safe migrations 0011 and 0012. The extractor and publication seam are integrated. The lead reran their Python suite with the workspace pins on disposable PostgreSQL, with 10 tests passing. `feat/m5-16-dagster-pipeline` uses GPT-6.1 Terra high to map the read-only snapshot into dbt and publish from Dagster. Operational reconciliation and the connected Full graph remain open.

| Scope                                      | OMP model and effort | Branch                      | Handoff                                                                                                                           |
| ------------------------------------------ | -------------------- | --------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| M3 cart persistence                        | GPT-6.1 Terra, high  | feat/m3-14-cart-schema      | Started from `cf98b58`. Cart/line version, guest identity and merge constraints. Checkout persistence follows the cart migration. |
| M3 cart, checkout and order HTTP contracts | GPT-6 Luna, medium   | feat/m3-14-contracts        | Started from `cf98b58`. Read it with S01/S04/S10 for writer and browser integration.                                              |
| M5 dbt candidate models                    | GPT-6.1 Terra, high  | feat/m5-16-warehouse-models | Started from `cf98b58` and `s05-prepaid.json`. Document the raw model input contract for the later writer.                        |

## M4–M6 integration handoffs · 27 November 2026

| OMP scope                                 | Model and effort                        | Integration and available proof                                                                                                                                                                                                                                                                                                               |
| ----------------------------------------- | --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Payment and fulfillment screens           | GPT-6 Luna, medium                      | 1e7039b integrated as 8e17418. Storefront and Admin build passed. Chromium at 360px passed actual hosted form submission, redirect and merchant-authoritative payment.                                                                                                                                                                        |
| Failed shipment and inspected return      | GPT-6.1 Terra, high                     | 5873aeb integrated as 0f693e0. Order return reads and fail/retry/inspect/close commands are on the public contract and browser proxy. The live API path passed failure, retry, mixed return, closure and full refund.                                                                                                                         |
| Merchant worker                           | GPT-6 Luna, high                        | 5f59528 integrated as 504455a. Worker unit suite passed nine tests. Aspire connects 10-second expiry and 30-second reconciliation polls; the live worker delivered OrderPlaced to Mailpit.                                                                                                                                                    |
| Paid cancellation and approval queue      | GPT-6.1 Terra, high                     | fe251b5 and 7e1c9b4 integrated as b22530d and 1c329c2. PostgreSQL 16 isolated fixture passed after integration, including the request-versus-handover race.                                                                                                                                                                                   |
| Merchant full refunds                     | GPT-6.1 Terra, high                     | 868a292 integrated as ee04906. Disposable PostgreSQL 17 accepted approved, idempotent, independently query-confirmed refunds and denied unsafe retry. Signed ingress is composed and awaits an integrated callback run.                                                                                                                       |
| Warehouse controls, snapshots and serving | GPT-6.1 Terra, high; GPT-6 Luna, medium | c273117 integrated as 417ce71 and bbf9dc5 as 7486f57. Candidate controls are independent, per business day. The API uses the isolated analytics_bi connection and published views. The connected Full diagnostic fixture reconciled operational cash and delivered merchandise at one cutoff and verified Analyst access, CSV and revocation. |
| Protected Metabase                        | GPT-6 Luna, medium                      | 1f8ab77 integrated as f87717f. The loopback API contract fixture passed first provision and authorized replay. Real dashboard proof is pending.                                                                                                                                                                                               |
| Provider faults                           | GPT-6.1 Terra, high                     | 3260ae0 integrated as 1d603f6. Real mismatch, late and excess receipts produced exact independent refunds on the isolated fixture.                                                                                                                                                                                                            |
| Browser exception flows                   | GPT-6 Luna, medium                      | 27823ae and 47b3dc4 integrated as 754f144 and 918eb57. The live proxy verified exception commands; browser action coverage remains open.                                                                                                                                                                                                      |
| Business recovery                         | GPT-6.1 Terra, high                     | 63826f1 integrated as 4de9fbd. The isolated V1 diagnostic restored orders, receipts, refunds, stock, warehouse and services, resumed Dagster and matched an independent rollback. The latest recovery measured 132.823 seconds.                                                                                                               |

The Docker Desktop virtual disk reached 24 GB. An isolated test profile runs its PostgreSQL and RustFS data on temporary memory mounts, which supports business acceptance and leaves persistent media and recovery verification to the dedicated recovery profile. The first retry additionally identified and fixed the Dagster Docker build context allowlist for dbt. Repository baseline, coverage mapping, lint and contract generation passed. Redocly reports four syntactic overlaps between the static operation lookup and UUID-scoped endpoints. The browser and API route guards distinguish their literals and methods.

### Lead verification and briefing

V1 uses the [M4 live exception suite](m4-live-exceptions.md), [BI browser handoff](m5-bi-ui.md), [business recovery fixture](m6-27-business-recovery.md) and [load gate brief](m6-load.md). The scoped tester discovery route removes the need for a database credential in the exception suite. Keep its bearer confined to the disposable Aspire test profile.

The BI browser handoffs 10c143c and fba115b were integrated as 11c2538 and 86c434e. The load investigation 8aa4cfa was integrated as 061cd08. Full/load behavior and source-to-report expectations come from S06/S12, with any unresolved case retained in the readiness and traceability records.

Repository verification and the PostgreSQL/Redis/Mailpit regression suite passed. The latter verifies fresh and earlier-upgrade ledgers against both checked-in Drizzle journals, API and worker probes, identity roles, audit, and eight browser-proxy checks. The connected M5 diagnostic run used cached, version-verified Dagster dependencies with current source mounted read-only. The clean Docker image export remains pending on this workstation.

### Integrated acceptance checkpoints

E01–E06 have isolated continuity evidence across PostgreSQL, Aspire Core and the diagnostic Full graph. E04 ran for the actual deadline. E05 verified one sellable restock and E06 verified 40,000 VND in receipts, 20,000 VND in verified refunds and 20,000 VND net. Chromium exercised the hosted checkout at 360px and real Analyst access and CSV at desktop width. The pinned Metabase service replayed dashboard provisioning and queried exact published cash. Read [M4](../evidence/m4.md), [M5](../evidence/m5.md) and the separate [release gates](../evidence/m6.md).

The Full diagnostic config uses the local dependency cache and memory-backed storage. Standard Full image provenance and the persisted recovery environment still need their own runs. The owner decision follows complete release evidence.

The load lane's OMP attempt supplied the client driver. The lead corrected and verified it against a loopback HTTP protocol fixture before integrating it as `1d058e4`. The standard persistent Full run met NFR-03 load thresholds with the required seeded scale, same-graph concurrent ELT and server-side latency measurements. Clean-checkout setup and the remaining release gates are still open. See the [load run contract](m6-load.md).

The final diagnostic run restored and republished exact V1 figures. The scheduled-only graph published within 563.523 seconds. The release still needs clean-checkout setup and the remaining M6 gates; the standard persistent graph and representative-scale NFR-03 evidence are recorded in [M6](../evidence/m6.md).

### M6 load and recovery handoffs

| OMP scope                             | Model and effort    | Integration and available proof                                                                                                                                                                                                                                                                                                           |
| ------------------------------------- | ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Synthetic scale seed                  | GPT-6.1 Terra, high | `884d1bd` and `c44a273` integrated as `9b8b85d` and `d2153a3`. The seed requires the exact isolated database and demo bootstrap. It creates 2,000 synthetic products across 10,000 active SKUs at the required scale, with 10,000 Customers and 100,000 expired prepaid orders. PostgreSQL verification follows through the Full harness. |
| OTLP measurements                     | GPT-6 Luna, high    | `7a7c8f4` integrated as `7129675`. Three standalone tests passed, including authenticated scope, correlation coverage and bounded payloads. `3da50ad` preserves valid trace IDs through the browser proxies, with nine proxy tests passing.                                                                                               |
| Pending provider replay after restore | GPT-6.1 Terra, high | `85d897f` integrated as `5dffed6`. The live Full fixture restored the signed callback, lost one acknowledgement, settled once on retry and published exact cash. An independent restore reproduced the pre-replay snapshot. See [AX-08](../evidence/m6.md#measured-business-recovery).                                                    |

GPT-6 Luna (medium) delivered the keyboard accessibility slice as `3991cc6`, integrated as `31d5eee`. The M2, M3 and M4 Chromium runs passed at 360px and desktop, including actual keyboard fulfillment of the order paid in the 360px browser. See [NFR-05](m6-accessibility.md).

GPT-6 Luna (high) delivered `075e03f` for AX-09, integrated as `d58f0a5`. The PostgreSQL fixture passed both Drizzle upgrades and independent pre-upgrade restore, with retained rows, checked history, schema owners and scoped grants. It also passed after adding migration `0013`. GPT-6 Luna (high) delivered `fad62e8`, integrated as `f75dc03`, and the hardened [synthetic retention exercise](../evidence/m6-retention.md) retained exactly seven virtual archives. Pilot scheduling and diagnostic purge remain open.

GPT-6.1 Terra (high) delivered `113ac64` for observability, integrated as `0fdf762`. Seven signal tests passed with the pinned Python environment after preserving warehouse publication IDs. The [observability runbook](../runbooks/observability.md) tracks live alert and end-to-end correlation checks.

GPT-6 Luna (high) delivered `14a08e3` and `960e6c7` for #26, integrated as `42da128` and `adf8b25`. `pnpm test:m6:proxy` passed the Aspire Core verification of both built browser origins, session and role denials, private route rejection and selected log redaction. [Proxy evidence](../evidence/m6-proxy-auth.md)

GPT-6 Luna (medium) delivered the AT-01–14 and P0 evidence review as `1bfba4d`, integrated as `775bb43`. GPT-6.1 Terra (high) delivered the 30-case active PG review as `f8e25b8`, integrated as `c584e3d`. The [acceptance matrix](../evidence/m6-acceptance-matrix.md) and [provider matrix](../evidence/m6-provider-matrix.md) link exact case gaps to existing fixtures.

The first 30-user, 15-minute run at full data scale passed source invariants, order-creation latency and warehouse reconciliation. OTLP measured read p95 at 1,068.368 ms against the 500 ms budget. Admin order listing contributed 1,202.191 ms p95. GPT-6.1 Terra (high) delivered `5e63369`, integrated as `5768137`. The indexed repeat lowered Admin read p95 to 484.006 ms and combined read p95 to 516.405 ms. GPT-6.1 Terra (high) delivered `4ddb262`, integrated as `354bb50`, to page public catalog candidates before enriching their SKUs and images. See [baseline metrics](../evidence/m6-load-baseline.json) and [indexed metrics](../evidence/m6-load-indexed.json).

`pnpm test:m2:demo` passed the catalog pagination change with exact SKU filtering, role checks and real Storefront/Admin browser paths. The third representative workload runs independently at diagnostic commit `94bc522`. GPT-6 Luna (high) delivered the held-webhook query reconciliation test as `093e355`, integrated as `c11308d` and hardened in `9c4332d`. GPT-6.1 Terra (high) delivered the isolated physical-disk recovery candidate as `1e45f44`, prepared as `d5a4311` on `scratch/m6-host-persistent-run`.

GPT-6.1 Terra (high) delivered `691f436`, integrated as `ef7ab79`, for the AX-02 real PostgreSQL transaction that begins before the payment deadline and commits after it. The recovery, reconciliation and deadline fixtures are staged for execution after the dedicated performance window. GPT-6 Luna (high) delivered the AX-10 SMTP protocol draft as `4e38d4e`. The follow-up uses the migrated schema and an existing checkout fixture so the delivery, audit and ledger assertions share the actual database contract.

The 27 November standard persistent Full workload met NFR-03 thresholds: server read p95 **154.013 ms**, order-creation p95 **203.127 ms**, zero correctness/reconciliation errors, and matching publication. It is recorded in [persistent NFR-03 evidence](../evidence/m6-load-persistent.json); this does not close clean-checkout setup or other M6 gates.

The isolated PostgreSQL deadline fixture passed at `ef7ab79`. It observed the real ingress commit after the unmodified deadline even though the transaction began before it. The same committed identity classified once, stayed unpaid and created one full refund obligation. Together with the recorded live E04 expiry and cancel-then-capture results this verifies PG-13. AX-02 remains open for the expiry race and process restart.

PG-07 passed on diagnostic commit `c024534`. With the signed webhook held at 503 and the hosted redirect unfollowed, the actual worker recorded one query ingress and one settlement. Provider identity and both Customer and Admin histories remained stable on repeat. See [PG-07 evidence](../evidence/m6.md#provider-query-recovery).

GPT-6 Luna (high) delivered the AX-10 scenario and SMTP protocol handoffs as `4e38d4e` and `7d868a3`. The integrated `9c400c6` reused the existing checkout and ran the actual worker under its scoped database role. The lead reproduced and fixed the real duplicate-delivery permission failure by locking the outbox row. The regression passed one persisted `UNKNOWN` attempt, no resend and exact order/ledger/audit preservation. See [AX-10 evidence](../evidence/m6.md#ambiguous-smtp-delivery).

GPT-6.1 Terra (high) delivered AX-02's expiry-order lock race and actual process exit/restart proof as `be11b90`, integrated as `153506c`. The lead adjusted the synthetic SKU to meet the real catalog constraint and reran the migrated PostgreSQL fixture successfully. Expiry produced one release when it won. When a timely ingress committed before the child exited, expiry preserved the hold and a clean process reconciled it exactly once after the deadline. See [AX-02 evidence](../evidence/m6.md#durable-payment-deadline).

`pnpm test:m4:expiry` passed checks from `46b354d` after the real 15-minute deadline. The order stayed unpaid and expired, Admin confirm and handover returned 409, and the ledger showed one release and zero consumption. [PG-12 evidence](../evidence/m6.md#durable-payment-deadline)

The direct Windows RustFS probe reproduced guarded rename failure during pool bootstrap. In the Full diagnostic at `7019a48`, PostgreSQL used verified host binds and RustFS used a local named volume with **0 KiB** available at the first object write. The isolated volume accepted the same marker after graph cleanup. The follow-up uses the same pinned Metabase image with a non-root process to avoid copying its JAR to the Docker writable layer. [Persistent diagnostics](../evidence/m6.md#persistent-storage-diagnostics)

GPT-6.1 Terra (medium) delivered the last T50 cancellation race as `c1e81f7`, integrated as `8082b70`. The real PostgreSQL runner passed the terminal cancellation path with one release and one refund obligation, and preserved the hold when timely ingress had already committed. See [T50](../evidence/m6.md#durable-payment-deadline).

Fresh-checkout install, Aspire restore, repository verification, database integration and Core Chromium smoke at `471a0a9` took **145.495 seconds** across two measured segments. The workstation reused prerequisites and its package cache. Standard Full setup and smoke remain open. [Timed setup](../evidence/m6.md#timed-setup-from-a-fresh-checkout)

GPT-6 Luna (high) delivered the #27 synthetic product-image archive case as `b7b5ce4`, integrated as `471a0a9`. Four archive tests passed. Target and rollback now use their own Storefront URLs to verify the restored image. The next physical drill will exercise it end to end.

The persistent diagnostic at `184d755` verified PostgreSQL D: data binds and RustFS local disk storage in three separate graphs. It restored and replayed the signed payment, reconciled BI, and independently rolled back to the pre-replay snapshot. RTO was **228.501 seconds** with a **3.493-second** fixture RPO upper bound. The release branch incorporates Metabase's non-root startup as `f80c31c`. See [physical recovery](../evidence/m6.md#persistent-storage-diagnostics).

GPT-6 Luna (medium) delivered the PG-03/04/06 case additions as `a7c732d`. The lead preserved the existing PG-29 sequence, then verified the new cases against both actual schemas and the hosted routes at `21b8271`. Decline and hosted cancellation preserved the deadline and hold, and one provider transaction survived simulated lost response and same-key replay. See [attempt evidence](../evidence/m6.md#hosted-attempt-finality).

PG-15 passed in the pinned database and HTTP fixture at `77bef3f`: approved cancellation of a packed prepaid order preserved the paid receipt and recorded one full refund obligation, one release and zero consumption. GPT-6.1 Terra (medium) delivered the PG-31 ledger and audit assertions as `f853f0a`, integrated as `9ef2ece`. The PostgreSQL run passed those checks. Authenticated exception lookup still needs evidence. [PG-15 and PG-31 evidence](../evidence/m6.md#paid-cancellation-and-receipt-conflict)

The first media restore at `b50f5ec` reached the public image route and exposed a dropped `nosniff` header. The fix at `0c5e814` passed the focused regression and all ten proxy tests. Repository verification, real integration and the pinned Gitleaks history scan passed at `1ab2064`. The second media drill at `a310097` includes the fix. [Proxy evidence](../evidence/m6-proxy-auth.md)

GPT-6.1 Terra (high) delivered the PG-20/30 refund safety cases as `23ff7fd`, integrated as `e47d346`. Both pinned PostgreSQL suites passed and the lead added PG-17/19 checks at `74f3b9f`. Invalid values produced zero refund movement. Pending, definitive failure and distinct-key command races each preserved the required single-confirmation result. [Refund evidence](../evidence/m6.md#refund-verification)

The physical run at `a310097` restored exact product media through the protected RustFS object and public Storefront route. The same signed payment settled once after replay, Dagster republished exact cash, and the third graph matched both the pre-replay business snapshot and product image. RTO was **201.094 seconds** and the fixture RPO upper bound **3.803 seconds**. [Physical media recovery](../evidence/m6.md#persistent-storage-diagnostics)

The stock Dagster Dockerfile exported the exact Linux amd64 OCI archive from fresh checkout `471a0a9`. Docker ran out of storage unpacking the dependency layer, so the standard Full run is still open. The archived digest and reproduction evidence are recorded in [M6](../evidence/m6.md#standard-dagster-image-artifact).

GPT-6 Luna (high) delivered PG-01/02 as `49039e5`, integrated as `90960fa` and refined in `af1a965` and `88c9828`. Chromium and PostgreSQL confirmed both hosted-return sequences on diagnostic commit `aa0dd88`, with one receipt and one settlement per order. The fixture advances only the previously rejected callback's due time after observing 503. [Ordering evidence](../evidence/m6.md#webhook-and-return-ordering)

GPT-6.1 Terra (high) delivered PG-18 as `6cb3c14`. Integration at `6005674` and relay hardening at `7e0dca3` passed actual provider post-commit response loss, authenticated recovery and real signed callback redelivery with one confirmed refund and one journal entry. Focused order and attempt fixtures also reconfirmed PG-24 on the same integration commit. [Refund and idempotency evidence](../evidence/m6.md#refund-verification)

PG-27 and PG-28 passed at `bda368c`. Zero total and COD left both schemas free of order, inventory and payment effects, and all five unpaid fulfillment commands preserved the exact snapshot. The verified prepaid path completed normally. [Prepayment boundary evidence](../evidence/m6.md#prepayment-boundaries)

PG-11 and PG-32 passed in the pinned capture runner at `11d7dc9`, together with the earlier signed amount mismatch and expiry/cancellation evidence. Invalid identity, currency and amount paths preserved the required ledger, stock and audit behavior. [Receipt validation](../evidence/m6.md#receipt-validation-and-late-capture)

PG-05 passed on both migrated schemas at `dfd784d`. Pending blocked a new key, decline allowed retry, and provider success stayed verifying with no merchant receipt until authoritative confirmation. [Attempt evidence](../evidence/m6.md#hosted-attempt-finality)

GPT-6 Luna (high) delivered the PG-08 draft `c9351ab`. The lead added genuine concurrent delivery and bounded the owned relay at `b1bc375`. Aspire Full diagnostic `8cc034e` passed two 204 responses, one ingress, receipt and settlement, exact stock and reservation, and one actual worker SENT attempt. [Callback evidence](../evidence/m6.md#webhook-and-return-ordering)

GPT-6.1 Terra (high) delivered the PG-26 runner at `75df732`. The lead reused the Aspire launcher, added ownership checks for both Docker targets and fixed the independent cash query in `17260af` and `b5f4581`. Isolated Full at `72b8b07` passed exact 40,000 collected / 20,000 refunded / 20,000 net VND with two source receipts, one confirmed excess refund and no differences on both Dagster runs. [Same-cutoff evidence](../evidence/m6.md#excess-capture-and-same-cutoff-bi)

At `bcb44ea` the Aspire Full diagnostic reran PG-26 and verified that real redelivery of the original signed failure could not downgrade the now-captured transaction or change the merchant ledger. The lead implemented the PG-10 redacted signature event and browser negative path at `c05156c`. Actual Aspire Core and 360px Chromium passed the fake-return and invalid-signature checks before completing the genuine checkout. [Stale failure and untrusted return](../evidence/m6.md#stale-failures-and-untrusted-return-values)

GPT-6 Luna (medium) delivered PG-25's authorization draft at `009682d`. The lead reused an existing live order, added independent negative provider transaction checks at `b257f87` and compared the authorized baseline in `7c3cbcf`. Both Aspire Core suites passed. [Ownership evidence](../evidence/m6.md#hosted-capability-and-ownership)

GPT-6.1 Terra (high) delivered the PG-23 restart fixture at `5e4b7c1`. The lead reused the recovery SQL and added deadline-bounded ordinary delivery verification at `9dd090b`. At `712d7c9` Aspire Full passed webhook-only 503, unrelated checkout and catalog access, a real shared API resource restart and one settlement from the original event through the unchanged scheduler. [Restart evidence](../evidence/m6.md#shared-api-restart-and-scheduled-redelivery)

PG-31 passed the scoped provider lookup, forbidden role checks and contradictory receipt verification on Aspire Full `ddad345` using fixture `58a674c`. The real dispatcher sent the conflicting signed claim and the verifier quarantined it with one redacted audit. The settled money and stock were unchanged. With the prior PostgreSQL cases, this closes PG-31 and T53 in targeted verification. [Receipt conflict and lookup](../evidence/m6.md#paid-cancellation-and-receipt-conflict)

Pinned PostgreSQL passed quote/order T49 and T55 attempt recovery. The winning order preserves the checked note and server price in `fbd78ee`. The inventory anomaly probe at `7fcfdcb` emitted one correlated, redacted alert without any adjustment, operation key, audit or journal change. Full lifecycle tracing remains open. [Checkout evidence](../evidence/m6.md#prepayment-boundaries) · [Alert evidence](../evidence/m6.md#redacted-runtime-alert)

E05 then passed in the real desktop Admin UI at `c07e65e`. Fail and retry preserved stock, only the sellable inspection returned stock, and Admin closed and approved a single full refund that became confirmed. [Browser exception evidence](../evidence/m6.md#e05-exception-workflow-in-admin)

AX-03 source review after OMP draft `4884cb9` found that `JobsService` reads from the PostgreSQL outbox directly, while BullMQ is only wired to the scaffold health queue. A stopped standalone Redis cannot establish repair of the business queue. A04 and ADR-06 require deterministic BullMQ jobs, a database-authoritative effect claim and repair from the durable scanner. Implement and validate that path before recording AX-03 as passed.

GPT-6.1 Terra (high) delivered coordinated source backup at `0c98485`, integrated as `aa0ff22` with nine archive, gate and quiescence checks. The physical repeat at `041bc8b` stopped at RustFS startup. The isolated Full diagnostic at `e6e1a26` stopped the verified source writers, checked no database clients, captured and resumed the graph, then restored payment, image and exact BI and verified independent rollback. RTO was **154.749 seconds** and the fixture RPO upper bound **63.530 seconds**. [Coordination evidence](../evidence/m6.md#coordinated-source-capture)

At `4621be1`, E05 reran with distinct Operator and Admin sessions. Operator completed fulfillment and inspection, received 403 on direct closure and had no Admin-only controls. Admin closed the same order and approved one verified full refund. [E05 roles](../evidence/m6.md#e05-exception-workflow-in-admin)

T61 and the live freshness alert passed at `359035e` with the checked-in CSV and sensor changes `5b64e7f` and `75c43fb`. Role denial and revocation stayed effective and each CSV matched one exact cutoff as Dagster recovered. [Export evidence](../evidence/m6.md#export-roles-and-cutoff-during-publication)

GPT-6 Luna (high) delivered `570bf8d`. The lead moved the database claim after enqueue, preserving the same atomic claim for BullMQ and fallback, and verified actual Redis restart and a completed job using the same outbox UUID at `f730ea2`. The SMTP result remained UNKNOWN with one single send attempt and exact commerce state. [AX-03 evidence](../evidence/m6.md#redis-outage-and-durable-notifications)

The baseline AX-04 session race and last-Admin guards and AX-07 key rotation and transport evidence are linked from M6. The refund fixtures close the complete T54 case using the prior real database and mounted-provider runs. [Session evidence](../evidence/m6.md#session-rotation-and-last-admin-protection) · [Transport proof](../evidence/m6.md#signature-rotation-and-transport-boundaries)

BullMQ initially accumulated jobs after a long consumer idle period. The fix at `d24a10f` preserves the enqueue budget and removes it from blocking consumption. Focused Redis and Aspire Full diagnostic `cc4c3c2` both passed again with one notification. [Callback regression](../evidence/m6.md#webhook-and-return-ordering)

GPT-6.1 Terra (high) delivered AX-01's retry at `2dfb1f7`. The lead added a real ordered two-SKU deadlock and kept the independent 40001 rollback guard at `3352f76`. PostgreSQL observed both failed attempts and one authoritative order outcome with exact ledger, audit and outbox. The separate paid cancellation runner reconfirmed T51. [Checkout locks](../evidence/m6.md#ordered-sku-locks-and-checkout-rollback) · [Cancellation](../evidence/m6.md#paid-cancellation-and-receipt-conflict)

GPT-6.1 Terra (medium) delivered T58 at `199630c`. The lead integrated the focused PostgreSQL and live Aspire checks at `56352b6`. Wrong-signature, oversized and ninth-position attempts left every allowed image and public byte unchanged. Both price directions kept stable pagination. [Catalog proof](../evidence/m6.md#catalog-image-and-pagination-boundaries)

GPT-6 Luna (high) delivered T47/T48 at `a0baa4d`. At `fc605af` the actual PostgreSQL fixtures passed correct merge replay and durable quantities, and serialized checkout and a stale cart write without losing the explicitly retried quantity. [Cart proof](../evidence/m6.md#cart-merge-and-checkout-contention)

The T46 BI pause fixture exposed a first-publication no-data gap and a hung existing connection. Fixes `7068c10` and `b34778e` passed Aspire Full diagnostic `ee7c10a`. Reports distinguished no initial data from outage and returned current after publishing. Catalog, checkout, payment and fulfillment stayed available during the outage. [BI outage proof](../evidence/m6.md#checkout-while-bi-is-unavailable)

GPT-6.1 Terra (high) delivered T60 at `b8798a4`. The lead isolated catalog archival from the reusable recovery fixture at `d19e24e`. The actual `pnpm test:m5:history` run at `9ca4754` kept original attribution through incremental publish, replay and backfill. The independent pinned S05 fixture also reran all 34 nodes and exact positive historical merchandise and money cases. [T60 evidence](../evidence/m6.md#historical-sku-and-vietnam-business-day-reconciliation)

GPT-6.1 Terra (medium) delivered the T57 role-union fixture at `fefcf7a` and ownership correction at `7bf9c48`. The lead reran the revised fixture on pinned PostgreSQL 17.12 and integrated both at `a36e53b`. Inaccessible order commands return 404 with unchanged state. Previously persisted failure replay and conflicts keep their original behavior. [T57 evidence](../evidence/m6.md#order-ownership-and-role-combination)

GPT-6 Luna (high) delivered T62 candidate checks at `b47849c`, integrated as `0c37b6d`. The lead reran the S05 dbt fixture and eight publication tests on pinned PostgreSQL 17.12. The stock Docker image loaded and the first persistent Full run completed checkout, signed capture, fulfillment, initial BI, and the AX-05 process exit and overlapping-backfill rejection. The separate unreachable-source diagnostic still needed a successful end-to-end repeat. [Candidate and crash evidence](../evidence/m6.md#candidate-validation-and-process-loss)

GPT-6 Luna (high) inspected pilot-retention ownership. The recovery fixture owns fresh resources and only one media object. It cannot adopt a running AppHost or enumerate all pilot assets. Operational diagnostics go to process logging and selected service stores. The seven-day fixture retention test passed again. Daily backup needs a supervisor with an explicit owner and complete media capture. A 30-day purge needs enforcement by the actual logging owner. [Retention evidence](../evidence/m6-retention.md)

GPT-6 Luna (medium) delivered the T59 reset-output probe at `3e5d337`, integrated as `1635dc5`. The lead withheld the captured output from the console and reran the pinned live identity fixture. One Mailpit reset was usable once, revoked old sessions and appeared in no captured output with the checked private data. [T59 reset evidence](../evidence/m6.md#ambiguous-smtp-delivery)

GPT-6 Luna (high) delivered T56 catalog boundary and lifecycle checks at `0e148fb5`, integrated as `405c4db`. Category, product and SKU fixtures passed pinned PostgreSQL 17.12. The three suites cover code points, canonical duplicates, maximum VND, terminal archive and last-active-SKU protection. Standard Full separately confirmed zero SKU price plus a positive fee. [T56 evidence](../evidence/m6.md#catalog-image-and-pagination-boundaries)

Standard persistent AX-08 passed at `84b6f60` with coordinated backup, independent restore and a separate rollback. Protected catalog image, scoped roles, signed pending payment and exact cash survived. RTO was **167.866 seconds** and fixture RPO upper bound **69.744 seconds**. Pilot daily archive and diagnostic retention are separate AX-09 evidence. [Physical recovery proof](../evidence/m6.md#coordinated-source-capture)

`MEC_TEST_MEMORY_STORAGE=0` and `pnpm test:m5:acceptance` exited zero at `7e60714`. The graph proved actual dbt candidate rejection with stale retention, source outage, crashed candidate isolation, freshness alert and recovery, exact protected report/CSV/Metabase reconciliation and duplicate-free replay and backfill. [Persistent T62 evidence](../evidence/m6.md#candidate-validation-and-process-loss)

Issue #17 recorded the standard persistent 30-user/900-second load at run `8d05dd02170e94fa7a24dd32`. The raw evidence reports 10,000 SKUs, 10,000 Customers and 100,000 starting orders, `memoryStorage: false`, 185,777 selected / 185,727 completed operations, 20 HTTP 5xx, 30 deadline cancellations, zero correctness/reconciliation errors, complete recorded telemetry, overlapping Dagster and a matching 118,564-order publication. NFR-03 load thresholds were met; clean-checkout setup and the remaining release gates remain open. See [evidence](../evidence/m6-load-persistent.json) and [readiness](../evidence/m6.md#representative-load-result).

The standard persistent connected-trace fixture passed at `a7f351a` with `MEC_TEST_MEMORY_STORAGE=0` and `pnpm test:m5:acceptance`. It matched the synthetic checkout's persisted `OrderPlaced` revision through the checkout API, worker notification, hosted payment outcome and authenticated signed callback, then matched Dagster extraction to the same checkout span and revision. The scoped test collector did not exercise the Aspire dashboard or prove TLS export, alert delivery or live-log redaction, so NFR-06 remains open for those checks. [Diagnostic evidence](../evidence/m6-nfr06-trace-diagnostic.md#persistent-full-connected-fixture--27-november-2026).

Issue #27's Windows archive-pruning assessment leaves pruning disabled: namespace durability, replacement-race protection and a verified restorable recovery point remain unresolved. Seven-day retention is not accepted. [Assessment](m6-27-business-recovery.md#issue-27--windows-archive-pruning-assessment)

Issue #17's coordinated persistent Full fixture passed all seven checks, including correlated payment, pipeline failure, inventory invariant, stale publication and publisher-outage signals. Dashboard/TLS, retention and other NFR-06 release gates remain open. [Sanitized Full evidence](../evidence/m6-17-alert-full-6b5324e.md)

Issue #56 adds a separate worker health probe for selected diagnostic-purge failure, backlog and stale completion. Independent alert delivery, live worker/database verification, dropped-event detection and complete 30-day source and copy coverage remain open. [Operator guidance](../runbooks/recovery.md)
