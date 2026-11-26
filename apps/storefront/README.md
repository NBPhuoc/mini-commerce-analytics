# Storefront

Next.js App Router shell. Run `pnpm --filter @mec/storefront dev` and open port 3000. The root page is a process-level HTTP probe; it does not report Merchant API readiness.

No business API routes or browser proxy exist in this M0 shell. Requests to `/api/v1` are not forwarded. When business routes are introduced, implement a same-origin server-side proxy with an explicit method and path allowlist, use `API_INTERNAL_BASE_URL` only on the server, and deny internal provider, callback, and arbitrary routes. Add boundary tests before exposing it. Merchant API liveness is `GET /health/live` returning `200 {"status":"ok"}`; readiness is separately available at `GET /health/ready`. Neither is currently consumed by this shell.
