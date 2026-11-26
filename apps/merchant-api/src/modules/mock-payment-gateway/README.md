# M4 #15 normal mock provider

`MockPaymentGatewayModule` provides the normal hosted checkout provider and the internal worker session/lookup endpoints. Composition into the root `AppModule` and `AppHost` is a separate handoff; no dispatcher, refunds or abnormal test controls are included.

## Environment

- `MOCK_RUNTIME_DATABASE_URL`: required connection string for the dedicated `mock_runtime` role, granted only `mock_payment` access. Missing configuration fails closed; there is no merchant-pool fallback.
- `MOCK_SESSION_HMAC_SECRET`: required high-entropy secret retained for at least the longest session lifetime. Session bearer is `HMAC-SHA256(secret, "mec-mock-checkout:v1:" + transactionId)`, base64url encoded; only its SHA-256 hex digest is persisted.
- `MOCK_HOSTED_ORIGIN`: required fixed origin for provider-hosted session URLs, e.g. `http://localhost:3000`. Never taken from request data.
- `MOCK_WORKER_SESSION_WRITE_TOKEN`: required bearer credential for `payment.session.write`.
- `MOCK_WORKER_TRANSACTION_READ_TOKEN`: separate required bearer credential for `payment.transaction.read`.
- `MOCK_RETURN_ORIGIN`: optional fixed return link, defaults to `/`. It is never supplied by the browser or create request.

Apply the provider migrations using the established migration runner and `mock_migrator` before enabling the module. The module owns and closes its separate pool. Do not log hosted URLs or session tokens.

## Exact provider API

In-process application contract:

```ts
createSession(input: CreateSessionRequest, idempotencyKey: string): Promise<Session>
getTransaction(transactionId: string, merchantId: string): Promise<Transaction | null>
getTransactionById(transactionId: string): Promise<Transaction | null>
getTransactionByAttempt(attemptRef: string): Promise<Transaction | null>
hostedView(token: string): Promise<HostedCheckoutView | null>
actOnHostedSession(token: string, action: 'PAY' | 'DECLINE' | 'CANCEL'): Promise<TransactionState | null>
```

`CreateSessionRequest` is `{ merchantId, orderRef, attemptRef, amount, currency: 'VND', expiresAt, returnDestination: 'PAYMENT_RESULT' }`; `amount` must be a positive canonical integer VND string representable by PostgreSQL bigint. All references use the internal OpenAPI identifier syntax. Expiry is canonical ISO date-time and must be in the future. The key and attempt reference are both bound to the canonical request; mismatch is `409 IDEMPOTENCY_CONFLICT`. Provider transaction/session creation is atomic and same-key replay derives the same hosted URL. Results expose transaction ID, session URL, state, and decimal-string version. Transaction lookup is merchant-scoped in process.

Internal HTTP routes:

- `POST /internal/v1/mock-payment/checkout-sessions`, bearer plus `payment.session.write` and `Idempotency-Key`.
- `GET /internal/v1/mock-payment/transactions/:transactionId` and `GET /internal/v1/mock-payment/transactions/by-attempt/:attemptRef`, bearer plus `payment.transaction.read`.

Hosted `GET` and `POST /api/v1/mock-payment/checkout/:sessionToken` permit only display and normal `PAY`, `DECLINE`, or `CANCEL`; amount and transaction are never accepted from the client. Both responses are no-store/no-referrer. Successful simulation writes only provider tables: PAY atomically captures the immutable VND receipt and stores exact event JSON bytes plus its pending delivery row. Dispatch is intentionally a later handoff; no merchant record or account cookie is read or written.
