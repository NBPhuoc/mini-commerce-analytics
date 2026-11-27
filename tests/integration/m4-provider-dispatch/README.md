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

`MockPaymentDispatcher` is a Nest lifecycle provider: its `onModuleInit()` starts the durable DB poller and `onApplicationShutdown()` stops it. Register it in `MockPaymentGatewayModule`'s `providers` for runtime startup. The assigned ownership scope permits only new `*dispatch*`/`*signature*` source files and this test directory, so that existing module registration is intentionally left to integration; without provider registration the dispatcher does not run.
