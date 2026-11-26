# Admin

React, Vite and Ant Design shell. Run `pnpm --filter @mec/admin dev` and open port 3001, or serve the built `dist` directory with an HTTP server. The root page is a process-level HTTP probe; it does not report Merchant API readiness.

No business API routes or browser proxy exist in this M0 shell. Requests to `/api/v1` must not be forwarded by the deployment server. When business routes are introduced, provide a same-origin server-side proxy with an explicit method and path allowlist, use `API_INTERNAL_BASE_URL` only on that server, and deny internal provider, callback, and arbitrary routes. Add boundary tests before exposing it. Merchant API liveness is `GET /health/live` returning `200 {"status":"ok"}`; readiness is separately available at `GET /health/ready`. Neither is currently consumed by this shell.
