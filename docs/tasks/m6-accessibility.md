# M6 · NFR-05 browser accessibility handoff

Scope: targeted evidence additions to the existing M3 Storefront, M4 hosted-payment, and M2 Admin browser journeys. This is a checklist, not a pass record; no browser/runtime was launched in this worktree.

## Checklist against S06 and S12

- [ ] S06 NFR-05: Storefront cart and checkout at 360×800; hosted mock payment at 360×800; Admin journey at 1440×900.
- [ ] Keyboard: exercise cart add, merge resolution, quote confirmation and order placement; Admin category/SKU submission; hosted login and payment with Playwright keyboard input.
- [ ] Accessible names: resolve controls by role/name or label. For invalid Admin SKU attributes, verify the visible alert is referenced by the field's `aria-describedby`.
- [ ] Visible text states: observe the merge conflict, checkout review and order status, validation error, and merchant-confirmed payment return.
- [ ] Record actual results, fixture/version, commit and artifact after live execution. Do not mark NFR-05 or AT-14 passed from static checks alone.

S12 SPEC-31 requires expected-versus-actual run evidence; its AT-14 release trace calls for 360px + desktop accessibility and clean setup. This slice adds mobile Storefront and desktop Admin coverage, but does not provide desktop Storefront cart/checkout evidence, a full accessibility audit, or NFR-09 clean-setup timing. Other AT-14 coverage remains open.

## Live verification when the lead benchmark lane is clear

From this worktree with the documented isolated synthetic Aspire fixture and pinned Chromium available:

```sh
pnpm test:m3:core
pnpm test:m4:browser
pnpm test:m2:demo
```

These commands launch the integrated live/browser runs; none was run for this handoff. Static syntax/lint checks are separate and do not establish visible browser behavior.
