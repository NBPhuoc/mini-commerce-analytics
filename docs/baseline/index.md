# 📚 Mini E-commerce & Analytics Platform — Project Documentation

[Notion source](https://app.notion.com/p/424eca0ebecb8195b0dbd3488f5b0b6d) · Baseline CR-001 · 2026-11-26

<callout icon="🛒" color="blue_bg">
<b>Project Documentation Hub</b>

Nền tảng E-commerce kết hợp Analytics & BI. Current V1 baseline: CR-001 Online Payment Only (<date start="2026-11-26" />). Vision/PRD/Roadmap/Specification v1.1, S01–S12, O-17–19 supersede O-03/15. Architecture v1.2 A01–A08/ADR-01–16; MockPaymentGatewayModule nhúng Merchant API, full prepayment, total>0, no COD. Scaffolding v1.1 SC01–06/SD-01–12; G3-E bootstrap/validation pending; M0 open. No implementation/test evidence. Trang điều hướng, không sao chép nội dung.
</callout>

## 01. Tài liệu dự án

Ba tài liệu nền tảng và ba hub chuyên đề độc lập: Specification S01–S12, Architecture A01–A08, Scaffolding SC01–SC06. Không sao chép nội dung.

## 02. Theo dõi tài liệu

| Tài liệu | Phiên bản | Trạng thái | Vai trò |
| --- | --- | --- | --- |
| Vision | v1.1 | Revised G0 — CR-001 | Mục tiêu/phạm vi |
| PRD | v1.1 | Revised G0 — CR-001 | Online-only FR/NFR/KPI/acceptance |
| Roadmap | v1.1 | Revised G0 | Milestones/gates |
| Specification | v1.1 | Revised G1 (S01–S12) | Business invariants, validation, events, test traceability |
| Architecture | v1.2 | Revised G2 design | A01–A08, ADR-01–16 |
| Scaffolding | v1.1 | Revised G3-D; G3-E pending | Repo/toolchain/CI/agent context |

## 03. Trình tự phát triển

Vision / PRD / Roadmap → Specification → Architecture → Scaffolding → Implementation.

G0/G1/G2/G3-D revised design baseline under CR-001 owner direction/delegated clarifications; no feature implementation. G3-E actual SC-T01–08/SP-01–06, locks, compatibility and smoke before M0 exit. Keep Drizzle, Mailpit and all agreed DE stack. Online-only full prepayment with strictly positive total; no manual collection/mark-paid or zero-total bypass. Active PG-01–20/23–32; T18/PG-21/22 retired; S12 FR suffix planned evidence. G3-01 next: export baseline, initialize repo, pin versions; breaking changes require CR, V1 release owner sign-off.

<page url="https://app.notion.com/p/424eca0ebecb817392e2e158c9e7daec">
01 · Vision — Mini E-commerce & Analytics Platform
</page>

<page url="https://app.notion.com/p/424eca0ebecb81159a05c735e55addc1">
02 · PRD — Mini E-commerce & Analytics Platform
</page>

<page url="https://app.notion.com/p/424eca0ebecb812a9a77d42c36509dbc">
03 · Roadmap — Mini E-commerce & Analytics Platform
</page>

<page url="https://app.notion.com/p/424eca0ebecb8135bc2bc3d5f1da5f59">
04 · Specification — Mini E-commerce & Analytics Platform
</page>

<page url="https://app.notion.com/p/424eca0ebecb81df9819cf764ead1ee1">
05 · Architecture — Mini E-commerce & Analytics Platform
</page>

<page url="https://app.notion.com/p/424eca0ebecb8120a431f31f7ba89323">
06 · Scaffolding — Mini E-commerce & Analytics Platform
</page>
