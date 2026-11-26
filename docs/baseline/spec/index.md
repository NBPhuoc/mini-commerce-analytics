# 📐 04 · Specification — Mini E-commerce & Analytics Platform

[Notion source](https://app.notion.com/p/424eca0ebecb8135bc2bc3d5f1da5f59) · Baseline 1.1 · 2026-11-26

<callout icon="📐" color="blue_bg">
Specification v1.1 — CR-001 Online Payment Only + specification hardening S01–S12. Revised design baseline; owner-directed online-only, delegated clarifications; no implementation/test evidence. <date start="2026-11-26" />.
</callout>

## Nguồn và nguyên tắc

<mention url="https://app.notion.com/p/424eca0ebecb817392e2e158c9e7daec">01 · Vision — Mini E-commerce & Analytics Platform</mention> · <mention url="https://app.notion.com/p/424eca0ebecb81159a05c735e55addc1">02 · PRD — Mini E-commerce & Analytics Platform</mention> · <mention url="https://app.notion.com/p/424eca0ebecb812a9a77d42c36509dbc">03 · Roadmap — Mini E-commerce & Analytics Platform</mention>.

PRD v1.1 FR-01–14/NFR-01–10 P0; S07 O-17–19 supersede O-03/15; remaining O/F decisions retained. Every accepted order total >0 VND, ONLINE\_MOCK prepayment before fulfillment, no COD/manual mark-paid/partial payment/refund. Embedded Mock Payment Gateway; one store/warehouse, Vietnamese, Vietnam business dates, batch 15 min; Drizzle retained. No marketplace/guest checkout/discount/returns after successful delivery/multi-warehouse/real payment/CDC. S01–S08 revised and S09–S12 normative: S09 owns cross-state invariants, S10 field/error dictionary, S11 events/action grants, S12 FR suffix tests/DE edge rules. CR for conflicting semantics.

## Danh mục đặc tả

Các trang con là nguồn chi tiết độc lập; dùng mã SPEC để truy vết khi giao việc cho agent.

| Mã | Phạm vi | PRD | Milestone |
| --- | --- | --- | --- |
| S01 | Identity, Catalog, Cart, Checkout, UX | FR-01–06 | M1–M3 |
| S02 | Order, Inventory, Payment, Shipping | FR-07–10; FR-06 | M2–M4 |
| S03 | Admin, RBAC, Notifications, Audit | FR-01,02,11,12 | M1–M4 |
| S04 | Logical data & interaction contracts | FR-01–14 | M1–M5 |
| S05 | Data engineering & BI | FR-13,14 | M5 |
| S06 | Acceptance, NFR & traceability | FR-01–14, NFR-01–10 | M1–M6 |
| S07 | Accepted decisions & agent handoff | G0–G3 | M0 |
| S08 | Mock payment gateway and provider scenarios | FR-06–10,12–14; NFR-01/02/06/08 | M4–M6 |
| S09 | SPEC-28 cross-state/domain invariants | FR-06–10 | M3–M4 |
| S10 | SPEC-29 validation and errors | FR-01–11 | M1–M4 |
| S11 | SPEC-30 events, notification and action grants | FR-01–12 | M1–M4 |
| S12 | SPEC-31 FR suffix tests, data edge cases, traceability | FR-01–14, NFR-01–10 | M1–M6 |

## Gate G1

- [x] Chấp nhận FR-01–14, NFR-01–10 làm baseline V1 theo S07.
- [x] CR-001: O-17–19 adopted; O-03/15 historical/superseded. No COD, no zero-settlement exception.
- [x] Chốt permission, KPI, validation và demo retention theo S07.
- [x] S08 active PG-01–20/23–32; PG-21/22 and T18 retired; test evidence pending.
- [x] Harden S01–S08 + new S09–S12: state invariants, validation, action permissions/events, traceability at FR suffix level; revised design baseline v1.1.
- [x] G2 alignment: <mention url="https://app.notion.com/p/424eca0ebecb81df9819cf764ead1ee1">05 · Architecture — Mini E-commerce & Analytics Platform</mention> v1.2, A01–A08; runtime proof pending.
- [x] G3-D alignment: <mention url="https://app.notion.com/p/424eca0ebecb8120a431f31f7ba89323">06 · Scaffolding — Mini E-commerce & Analytics Platform</mention> v1.1, SC01–06; G3-E pending.
- [ ] G3-E: bootstrap và thực thi SC-T01–08/SP-01–06; sau đó mới feature implementation. Không coi test/milestone đã chạy hoặc hoàn tất.

## Quản lý thay đổi

Mỗi thay đổi có ID CR, lý do, yêu cầu bị ảnh hưởng, phiên bản mục tiêu, migration/backfill nếu có, test regression và người duyệt. Không tự nâng trạng thái Approved. Architecture quyết định cơ chế transaction, storage, topology, auth implementation, API wire format, deployment và observability; Scaffolding quyết định repo, tooling, commands. Các trang con sẽ được quản lý ở đây, không nhân bản ở Project Hub.

Lịch sử: v1.0 initial approved specification (COD/online and zero auto-settlement); superseded under CR-001 at v1.1 (<date start="2026-11-26" />). O-17 online-only owner-directed; O-18 positive total, O-19 reconciliation and hardening defaults delegated; preserve retired test IDs. No source code/data migration needed yet, no implementation/test. G3-E/M0 open.

<page url="https://app.notion.com/p/424eca0ebecb810db1cfeb1580993b2d">
S01 · Storefront & Functional Specification
</page>

<page url="https://app.notion.com/p/424eca0ebecb816ea5d0e842dd333498">
S02 · Commerce State Machines & Business Rules
</page>

<page url="https://app.notion.com/p/424eca0ebecb81a787b5f82eead0e3e6">
S03 · Admin, Authorization, Audit & Notifications
</page>

<page url="https://app.notion.com/p/424eca0ebecb81838f2ccaf8edb6480e">
S04 · Logical Data & Interaction Contracts
</page>

<page url="https://app.notion.com/p/424eca0ebecb81fe961bd0b35e750c1e">
S05 · Data Engineering & Analytics Specification
</page>

<page url="https://app.notion.com/p/424eca0ebecb81778aa1f659763af5ac">
S06 · Acceptance Tests, NFR & Traceability
</page>

<page url="https://app.notion.com/p/424eca0ebecb81749822f36036737397">
S07 · Decision Register & Specification Governance
</page>

<page url="https://app.notion.com/p/424eca0ebecb81eca009e825e8108e16">
S08 · Mock Payment Gateway Specification
</page>

<page url="https://app.notion.com/p/424eca0ebecb81e9ad9be3152effc79f">
S09 · Domain Invariants & Cross-State Transition Matrix
</page>

<page url="https://app.notion.com/p/424eca0ebecb81fb928de1444b81a371">
S10 · Validation & Business Error Dictionary
</page>

<page url="https://app.notion.com/p/424eca0ebecb81a4812fcfa853f2d4ab">
S11 · Domain Event & Notification Catalog
</page>

<page url="https://app.notion.com/p/424eca0ebecb81959866c679147b4086">
S12 · Detailed Acceptance Scenarios & Traceability
</page>
