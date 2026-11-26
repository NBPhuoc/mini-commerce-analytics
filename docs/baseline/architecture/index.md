# 🏗️ 05 · Architecture — Mini E-commerce & Analytics Platform

[Notion source](https://app.notion.com/p/424eca0ebecb81df9819cf764ead1ee1) · Baseline 1.2 · 2026-11-26

<callout icon="🏗️" color="blue_bg">
Architecture v1.2 — CR-001 revised G2 design baseline · <date start="2026-11-26" />. Full ONLINE\_MOCK prepayment, positive total; no COD/manual collection or delivered-unpaid lifecycle. S01–S12, O-17–19 supersede O-03/15, NFR unchanged. Embedded gateway topology v1.1 retained; ADR-16 records semantic revision. G3-D v1.1 revised; G3-E/M0 pending, no repository/runtime/test evidence.
</callout>

## Nguồn chuẩn

<mention url="https://app.notion.com/p/424eca0ebecb817392e2e158c9e7daec">01 · Vision — Mini E-commerce & Analytics Platform</mention> · <mention url="https://app.notion.com/p/424eca0ebecb81159a05c735e55addc1">02 · PRD — Mini E-commerce & Analytics Platform</mention> · <mention url="https://app.notion.com/p/424eca0ebecb812a9a77d42c36509dbc">03 · Roadmap — Mini E-commerce & Analytics Platform</mention> · <mention url="https://app.notion.com/p/424eca0ebecb8135bc2bc3d5f1da5f59">04 · Specification — Mini E-commerce & Analytics Platform</mention> · <mention url="https://app.notion.com/p/424eca0ebecb81749822f36036737397">S07 · Decision Register & Specification Governance</mention>.<br />PRD/SPEC quyết định hành vi; Architecture quyết định cách thực hiện. ADR không được ghi đè quy tắc nghiệp vụ. CR và chủ dự án phê duyệt thay đổi breaking.

## Architecture at a glance

Modular monolith NestJS (merchant API + worker), PostgreSQL OLTP/Drizzle; Next.js Storefront and React/Vite/Ant Design Admin. ONLINE\_MOCK full prepayment only: embedded MockPaymentGatewayModule, hosted checkout same API, isolated mock\_payment schema/pool/transactions; no gateway app/container/DB instance. Redis/BullMQ retry, MinIO media, Python/Polars → Dagster → PostgreSQL Analytics → dbt Core → Metabase. Aspire TypeScript AppHost + Docker + OTel, Mailpit local. No Kafka/CDC/Kubernetes/real payment/mandatory cloud. Order must have verified exact predeadline receipt before fulfillment; delivery directly COMPLETED.

## Danh mục thiết kế

| ID | Tài liệu | Phạm vi |
| --- | --- | --- |
| A01 | System Context, Containers & Modules | C4, boundaries, dependencies, stack |
| A02 | OLTP Data & Transaction Design | physical model, constraints, concurrency |
| A03 | REST API, Frontend & Integration Contracts | endpoints, wire conventions, error/UX |
| A04 | Payment Gateway & Reliable Background Jobs | hosted gateway, deadline, webhook, retry |
| A05 | Data Platform & BI Architecture | incremental ELT, cutoff, warehouse, publication |
| A06 | Security, Deployment & Operations | IAM, secrets, local topology, telemetry, backup |
| A07 | Test Architecture & Technical Traceability | FR/NFR/AT/E/PG coverage, test gates |
| A08 | ADR Register & Scaffolding Handoff | decisions, trade-offs, versioning, G3 work |

## Gate G2 / G3

- [x] Complete architecture views and decision records A01–A08.
- [x] Revised traceability to S01–S12, FR/NFR, T47–62/PG-27–32; retired T18/PG-21/22.
- [x] Synchronize product, specification, architecture and scaffolding baselines for CR-001.
- [x] G3-D: <mention url="https://app.notion.com/p/424eca0ebecb8120a431f31f7ba89323">06 · Scaffolding — Mini E-commerce & Analytics Platform</mention> v1.1, SC01–06, SD-01–12 retained with contract/fixture/agent-context alignment.
- [ ] G3-E: pin exact compatible versions/digests, bootstrap repo, contracts/migrations/test harness, SC-T01–08 and SP-01–06 evidence; feature implementation only after M0 exit. No test evidence asserted here.

<page url="https://app.notion.com/p/424eca0ebecb81b4acb2c092f94048f8">
A01 · System Context, Containers & Modules
</page>

<page url="https://app.notion.com/p/424eca0ebecb81f4b964e2259c6bfff7">
A02 · OLTP Data & Transaction Design
</page>

<page url="https://app.notion.com/p/424eca0ebecb818193bec52992a511f2">
A03 · REST API, Frontend & Integration Contracts
</page>

<page url="https://app.notion.com/p/424eca0ebecb81f0aaf7d6cf089de74c">
A04 · Mock Payment Gateway & Reliable Background Jobs
</page>

<page url="https://app.notion.com/p/424eca0ebecb81a5b6afd6c241afb4fe">
A05 · Data Platform & BI Architecture
</page>

<page url="https://app.notion.com/p/424eca0ebecb815a93b7da9d6a70d537">
A06 · Security, Deployment & Operations
</page>

<page url="https://app.notion.com/p/424eca0ebecb81b08583c705a085372d">
A07 · Test Architecture & Technical Traceability
</page>

<page url="https://app.notion.com/p/424eca0ebecb81ed986dc21cbaf9d650">
A08 · ADR Register & Scaffolding Handoff
</page>
