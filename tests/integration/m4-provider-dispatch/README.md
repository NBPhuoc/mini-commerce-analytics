# M4 #15 signed provider outbox dispatcher

Focused tests (run after the Merchant API build):

```sh
pnpm --filter @mec/merchant-api build
node --test tests/integration/m4-provider-dispatch/run.mjs
node tests/integration/m4-provider-dispatch/tracing.mjs
```

The tracing fixture starts and removes its own pinned PostgreSQL container, uses generated credentials, and exercises a real authorized hosted outcome, durable event, signed retry and HTTP receiver using the API tracing middleware. It checks legacy events as well as exact body bytes and span ancestry. It does not exercise merchant settlement or prove provider lookup, ELT or notification tracing.

## Runtime configuration and lifecycle

Set all three values to enable dispatch; if any are absent/invalid, the dispatcher does not start and `dispatchDueOnce()` does no work:

- `MOCK_WEBHOOK_ORIGIN`: fixed Merchant API origin only (no path/query/credentials); HTTPS required except loopback HTTP for local development. Dispatcher appends `/api/v1/integrations/mock/webhooks`.
- `MOCK_WEBHOOK_KEY_ID`: safe key identifier sent as `X-Mock-Key-Id`.
- `MOCK_WEBHOOK_SIGNING_SECRET`: at least 32 characters; environment-managed, never logged or returned.

`MockPaymentGatewayModule` registers `MockPaymentDispatcher`. Nest starts its durable database poller during module initialization and stops it during shutdown.
