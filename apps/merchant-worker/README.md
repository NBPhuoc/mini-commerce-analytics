# Merchant worker

Build workspace dependencies first, then run `pnpm --filter @mec/merchant-worker build` and `pnpm --filter @mec/merchant-worker start`. Health listens on `HOST` (default `127.0.0.1`) and `PORT` (default `4001`). `MERCHANT_DATABASE_URL` and `REDIS_URL` are runtime connections; missing or unreachable services do not prevent startup. Readiness retains the scaffold check for `merchant.scaffold_items` and a running Redis-backed BullMQ worker. The `merchant-scaffold` queue still accepts only harmless `bootstrap` jobs.

## M4 jobs

The scanner reads up to 25 due rows from `merchant.business_event_deliveries` per poll. With Redis ready, it enqueues the event UUID as both the BullMQ job ID and the only job data in `merchant-business-notifications`. If enqueue is unavailable or unacknowledged, it attempts direct delivery. Both paths must claim the same PostgreSQL row with `FOR UPDATE SKIP LOCKED` before an effect. Redis loss cannot erase the durable source, and duplicate jobs cannot claim a current lease. Failed processing is due again after 30 seconds. `MERCHANT_JOB_POLL_MS` defaults to 15 seconds with a one-second minimum, and leases expire after two minutes.

OrderPlaced stores only a validated W3C version-00 traceparent alongside the
immutable event. The worker reads it from PostgreSQL after the common claim,
whether delivery came from BullMQ or the fallback scanner; queue data remains
the event UUID. Older events without context start a new trace. With
`OTEL_EXPORTER_OTLP_ENDPOINT` configured, the worker exports a consumer span
as `merchant-worker` (or `OTEL_SERVICE_NAME`); it does not propagate baggage
or tracestate. This covers OrderPlaced notification delivery only, not provider
or ELT tracing.

Set `MERCHANT_API_INTERNAL_URL=http://127.0.0.1:<merchant-api-port>` and `MERCHANT_ORDER_JOBS_TOKEN` (minimum 32 characters) to enable the internal command polls. The URL must be HTTP and resolve syntactically to `localhost`, `127.0.0.1`, or `::1`; redirects are rejected. The worker sends authenticated empty JSON POSTs to `/internal/v1/orders/jobs/expiry` and `/internal/v1/payments/jobs/reconcile`, with independent intervals. Use MERCHANT_EXPIRY_POLL_MS (10 seconds) and MERCHANT_RECONCILIATION_POLL_MS (30 seconds), each with a minimum of 1 second. Calls time out after eight seconds. Missing/invalid URL or token disables these polls. The API owns and validates the token; configure the same secret there. Use a private service URL and TLS rather than loopback validation if moving beyond local runtime; that requires a reviewed configuration change.

Notifications use only the merchant database connection and live active-account/order join. The SMTP transport is permitted only when `SMTP_HOST` is `localhost`, `127.0.0.1`, or `::1` and `SMTP_PORT` is valid. Configure these to Mailpit's SMTP endpoint, plus `SMTP_FROM` (default `demo@example.test`) and optionally `STOREFRONT_ORIGIN` for the order link. No SMTP auth, TLS, arbitrary destination host, provider schema URL, or provider credential is read by this worker. `PENDING` attempts are never resent after restart; definitive `FAILED` attempts can be retried with a higher attempt number and the same deterministic `Message-ID`. SMTP loss after message DATA is submitted records `UNKNOWN`, blocks automatic resend, and needs reconciliation/review.

## M1 password-reset delivery

The reset endpoint returns the same generic `202` response for known and
unknown email addresses and never waits for SMTP. The API and worker must share
the same `MEC_RESET_DELIVERY_KEY`, a stable random 32-byte hexadecimal secret
provided to AppHost through the environment. Do not rotate or lose this key
while reset deliveries are pending: encrypted token references cannot be
recovered, so affected requests expire and customers must request a new reset.
The reset-only ledger records `PENDING`, `SENT`, `FAILED`, or `UNKNOWN`; only
definitive pre-acceptance SMTP failures retry with the same Message-ID, while
ambiguous outcomes are not automatically resent. This does not claim
constant-time account lookup or general notification delivery guarantees.

After building, run `pnpm --filter @mec/merchant-worker test` with `TEST_MERCHANT_DATABASE_URL` and `TEST_REDIS_URL` pointing to disposable, empty services. The integration health test creates and drops the `merchant` schema and obliterates the `merchant-scaffold` queue; never use development resources. Tests skip database/Redis cases if either URL is absent.
