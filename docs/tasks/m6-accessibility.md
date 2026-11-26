# M6 · NFR-05 browser accessibility evidence

On 27 November, the Aspire Core fixtures passed with Chromium, PostgreSQL 17.12 and the built Storefront and Admin frontends. The browser paths are based on `9251356` on `integration/v1-demo`. The desktop extension ran with migration `0013` on the disposable fixture.

| S06 and A07 check  | Actual result                                                                                                                                                                                                                                                                  |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 360 px and desktop | M2 checked entry routes at 360 and 1,440 px. M3 exercised the complete Storefront cart and checkout at both widths. Hosted payment ran at 360 px. Admin operations ran at 1,440 px.                                                                                            |
| Keyboard and focus | Chromium confirmed focus and used keyboard activation for cart changes, conflict resolution, quote confirmation, order placement, hosted payment and Admin fulfillment. The desktop SKU fixture used Tab to move from the SKU code to its attributes field.                    |
| Labelled errors    | The Admin SKU field exposed `aria-invalid` and its `aria-describedby` pointed to the visible alert. The corrected value saved using the keyboard.                                                                                                                              |
| Text state         | Chromium observed the guest cart conflict, quote review, recovered order, verified payment, completion in Admin and `Hoàn tất` in Storefront. Desktop Admin fulfilled the same order paid on the mobile Storefront, and the inventory read verified physical 8 and reserved 0. |

## Reproduce

```powershell
pnpm test:m2:demo
pnpm test:m3:core
pnpm test:m4:browser
$env:MEC_TEST_BROWSER_WIDTH = '1440'
pnpm test:m3:core
```

The targeted NFR-05 checks passed. AT-14 also requires the independent timed clean-setup run under NFR-09. [M6 release readiness](../evidence/m6.md)
