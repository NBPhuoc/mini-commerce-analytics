# G3-07 / SC-T04 browser shell smoke

Runs the built Next storefront and Vite admin preview on ephemeral loopback ports, and the real Nest API in-process on loopback without a database. A local HTTP sentinel is configured as the frontend API upstream and must receive no requests. Chromium checks both Vietnamese shells at 360×800 and 1440×900, page errors, horizontal overflow, off-origin browser requests, and JSON requests to representative internal paths. The real API liveness must return 200 and readiness must return 503 when no database is configured.

From the repository root, with Node 24.22.3 and pnpm 10.27.0:

```sh
pnpm install --frozen-lockfile
npm install --prefix tests/e2e --ignore-scripts --no-package-lock --no-audit --no-fund
pnpm --filter @mec/config build
pnpm --filter @mec/merchant-api build
pnpm --filter @mec/storefront build
pnpm --filter @mec/admin build
npx --prefix tests/e2e playwright-core install chromium
npm --prefix tests/e2e run smoke
```

The standalone package pins `playwright-core` 1.64.1 (no npm dependencies); it pins Chromium revision 1248, version 156.0.8078.4. The test asserts the launched browser version. The install command reuses the Playwright cache when present. Windows uses `%LOCALAPPDATA%\ms-playwright`; Linux uses `~/.cache/ms-playwright`. On Linux, browser OS packages may additionally require the Playwright `install-deps chromium` command. Host processes and browser contexts are disposable; no Docker resources or AppHost are used. Ephemeral-port selection for Next/Vite has a small release/rebind race; a collision fails the run.

This tests representative internal paths with `Accept: application/json`, not a complete security assessment. Vite preview may return its SPA shell for HTML navigation to unknown paths; a JSON 404 is not proof of an HTTP 404 for every navigation. No merchant proxy exists in these shells, so future allowlist, internal-service authorization, proxy routing and business journeys remain unverified. The sentinel detects only forwarding to the configured upstream, and browser observation covers the exercised paths, not arbitrary server egress. Readiness with a migrated database and contract lint/generation are separate SC-T04 checks; full accessibility, permission, error, and M6 journey acceptance remain open.

## Observed result

On Windows 11 x64 (10.0.26300), Node 24.22.3 and pnpm 10.27.0, `pnpm install --frozen-lockfile` and the four build commands above succeeded. Vite emitted Ant Design `use client` directive warnings. `npm install --prefix tests/e2e --ignore-scripts --no-package-lock --no-audit --no-fund` succeeded; existing Chromium revision 1248 was reused without an install. `npm --prefix tests/e2e run smoke` passed: actual Chromium 156.0.8078.4, both viewport sizes for both shells, all four internal JSON paths returned 404, no external browser requests or sentinel requests, API live 200 and no-database ready 503. This is partial SC-T04 evidence, not a gate approval.
