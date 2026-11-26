# 🛠️ 06 · Scaffolding — Mini E-commerce & Analytics Platform

[Notion source](https://app.notion.com/p/424eca0ebecb8120a431f31f7ba89323) · Baseline 1.1 · 2026-11-26

<callout icon="🛠️" color="blue_bg">
Scaffolding v1.1 — CR-001 revised G3-D design baseline · <date start="2026-11-26" />. G3-E pending, M0 open. No repo, code, lockfiles, image builds/tests yet. SD-01–12 and stack retained; ADR-16 online-only, positive total, mock module inside API; S01–S12 authoritative.
</callout>

## 1. Nguồn chuẩn và mục tiêu

<mention url="https://app.notion.com/p/424eca0ebecb8195b0dbd3488f5b0b6d">Mini E-commerce & Analytics Platform — Project Documentation</mention> · <mention url="https://app.notion.com/p/424eca0ebecb817392e2e158c9e7daec">01 · Vision — Mini E-commerce & Analytics Platform</mention> · <mention url="https://app.notion.com/p/424eca0ebecb81159a05c735e55addc1">02 · PRD — Mini E-commerce & Analytics Platform</mention> · <mention url="https://app.notion.com/p/424eca0ebecb812a9a77d42c36509dbc">03 · Roadmap — Mini E-commerce & Analytics Platform</mention> · <mention url="https://app.notion.com/p/424eca0ebecb8135bc2bc3d5f1da5f59">04 · Specification — Mini E-commerce & Analytics Platform</mention> · <mention url="https://app.notion.com/p/424eca0ebecb81df9819cf764ead1ee1">05 · Architecture — Mini E-commerce & Analytics Platform</mention> · <mention url="https://app.notion.com/p/424eca0ebecb81ed986dc21cbaf9d650">A08 · ADR Register & Scaffolding Handoff</mention>.

Scaffolding là blueprint repo, environment, contracts, migrations, tests, CI/agent context. G3-E foundation/spikes only; M1–M6 after M0. Sources FR-01–14/NFR-01–10, O-01–19 (O-03/15 superseded), F-01–10, S01–S12, ADR-01–16/A01–A08. CR-001 removes COD/zero-total auto-settlement; fixtures, OpenAPI, states and traceability reflect prepayment only.

## 2. Danh mục tài liệu

| ID | Nội dung | Nguồn chính |
| --- | --- | --- |
| SC01 | Monorepo, boundaries, coding conventions | A01, A03, ADR-14 |
| SC02 | Toolchain, dependency pinning, Aspire/local environment | A06, A08, ADR-10 |
| SC03 | API contracts, database, worker, fixtures | A02–A04, S04, S08 |
| SC04 | Data platform scaffolding, warehouse, dbt, Metabase | A05, S05, ADR-07/08/15 |
| SC05 | Test harness, CI, observability, operations | A06/A07, S06, NFR |
| SC06 | Agent context, bootstrap work packages and G3 gates | A08, S07, Roadmap |

Mỗi trang con là nguồn chi tiết độc lập, không sao chép sang Project Hub.

## 3. Quyết định Scaffolding — SD-01–12

| ID | Quyết định đã chốt | Trade-off / kiểm chứng |
| --- | --- | --- |
| SD-01 | pnpm workspace monorepo, uv workspace tại data/; Node LTS 24, Python 3.12; không Bun runtime mặc định | Ưu tiên compatibility, frozen locks; exact pins tại SC02 |
| SD-02 | 4 TS apps: storefront, admin, merchant-api, merchant-worker; packages domain/application/contracts/config và merchant-db; mock module chỉ ở API | Boundary checks, không shared DB access qua browser |
| SD-03 | Aspire TypeScript AppHost tại infra/apphost; dev app host processes + Docker infra; data workload Docker | Một graph local, không thêm Compose stack cạnh tranh; generic containers nếu thiếu integration |
| SD-04 | Root pnpm scripts gọi cross-platform Node tooling; Windows WSL2 + Docker Desktop hoặc Linux; Linux CI | Không Make/Bash bắt buộc; profile core/full/test |
| SD-05 | OpenAPI 3.1 checked-in contract-first; generated types + typed fetch client; runtime validation; contract diff | Một wire source, generated code không sửa tay |
| SD-06 | Drizzle/pg, SQL migration tracked, separate merchant/mock schema roles và transactions; serialized migration runner | Không auto-push, không gateway instance; fresh/upgrade/privilege tests |
| SD-07 | Config fail-fast, secrets generated local, explicit per-resource mapping, no secrets in git/telemetry | Không copy toàn bộ env tới worker/browser |
| SD-08 | Deterministic synthetic fixtures small/golden/load; idempotent seed qua application commands hoặc journal-aware loader | S05 golden authoritative; reset explicit isolated target |
| SD-09 | Dagster/Polars + dbt-postgres, two DB instances, one active publish, Metabase protected | Không direct OLTP BI/PII; staged publication |
| SD-10 | Vitest/Playwright/pytest/dbt/k6; real DB, CI frozen locks, smoke + evidence; GitHub Actions portable scripts | No passing claim before actual runs |
| SD-11 | Root [AGENTS.md](http://AGENTS.md), docs baseline manifest, task contracts, one writer per contract/migration, branch/PR reviews | Tool-neutral; OMP uses same files explicitly if not auto-loaded |
| SD-12 | MinIO Community local source-built image from verified pinned commit; no latest/legacy unmaintained image; verify license and build | Retain stack; if unavailable, block and propose ADR change, never silently substitute |

SD decisions are implementation defaults approved under delegation, not separate owner choices. Exact dependency patch versions/digests and spike outcomes remain execution evidence, not invented design decisions.

## 4. Gate G3

- [x] G3-D: SC01–06 design, decision register, bootstrap plan, acceptance and source traceability.
- [ ] G3-E: initialize Git repository; lock exact runtimes, dependencies, image digests and source commits; record clean setup; validate SDK/toolchain.
- [ ] G3-E: run core/full startup, health, migrations, seeds, contract generation, fixture/test harness, minimum telemetry and CI.
- [ ] G3-E: execute all SC06 spike gates (receipt deadline, journal, provider isolation/recovery, BI access/publication, Aspire, MinIO).
- [ ] G3-E: record actual commands, commit SHA, environment, results and unresolved blockers; approve M0 exit only when mandatory evidence complete.
- [ ] M1–M6 implementation and acceptance — not started.

G3-D is document approved; G3 overall remains open until G3-E succeeds. No business decisions remain blocking scaffolding design. If a compatibility or spike fails, try non-breaking repair with recorded SD/ADR revision; if semantic/stack/contract change needed, stop affected work and raise CR for owner. Do not mark tests passed, relax thresholds or advance M1 based on paper design.

## 5. Handoff

Start with SC06 work package G3-01, then SC01–SC05. A single agent owns bootstrap/integration; divide isolated spike work only after dependency contracts exist. Export Notion baseline into Git before feature coding; pin commit hashes and update traceability per PR. M0 remains open; update Roadmap and Project Hub upon evidence-based G3-E exit.

History: v1.0 initial G3-D; v1.1 (<date start="2026-11-26" />) CR-001 aligned contract, seed, test harness, agent context; no stack changes. Execution pending.

<page url="https://app.notion.com/p/424eca0ebecb815abc4ef071639667f9">
SC01 · Monorepo Structure, Boundaries & Coding Standards
</page>

<page url="https://app.notion.com/p/424eca0ebecb818385f4f5823188de97">
SC02 · Toolchain, Aspire AppHost & Local Environment
</page>

<page url="https://app.notion.com/p/424eca0ebecb814bb206f41fc7c739f9">
SC03 · API Contracts, Database Migrations & Commerce Scaffolding
</page>

<page url="https://app.notion.com/p/424eca0ebecb81108397eec5c889af94">
SC04 · Data Engineering, Warehouse & BI Bootstrap
</page>

<page url="https://app.notion.com/p/424eca0ebecb8144968fe0a24c241735">
SC05 · Test Harness, CI, Observability & Operations
</page>

<page url="https://app.notion.com/p/424eca0ebecb811098b7e1854b46eb0b">
SC06 · Agent Context, Bootstrap Backlog & G3 Exit Gates
</page>
