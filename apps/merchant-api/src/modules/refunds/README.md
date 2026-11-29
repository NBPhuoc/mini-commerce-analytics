# M4 #15 merchant refunds

`RefundsModule` exports `RefundsService`. The integration owner must import it into the root API and register/export `ProviderRefundService` from `MockPaymentGatewayModule`; the provider uses its separate pool and transactions. Set independent `MOCK_WORKER_REFUND_READ_TOKEN` and `MOCK_WORKER_REFUND_WRITE_TOKEN` and the shared `MOCK_MERCHANT_ID`.

The Admin endpoints require a current active session and ADMIN role, a UUID `Idempotency-Key`, and `{ "expectedVersion": "1", "reason": "..." }`. Versions are refund-obligation versions. Responses to the same key are immutable snapshots, not current status; GET supplies current status. Reasons must not contain secrets or personal data.

A command commits its attempt and operation identity before provider I/O. `recover(attemptId)` is the worker/restart seam: it queries the original reference; only a still-CREATED attempt absent at the provider can issue the original key. An uncertain or pending attempt never creates a new attempt. Recovery scheduling is owned by the integration owner.

For signed callbacks, authenticate the callback, independently query `getRefundEvidence` with the provider read credential, and only then call `acceptVerifiedEvidence(evidence)`; do not pass callback fields directly. The same method accepts authenticated query evidence from recovery. It validates the merchant, order, capture attempt, provider transaction, original receipt, full amount, currency and refund attempt reference under merchant locks. Confirmations are immutable and journaled using the confirmed-refund ID. The payment obligation is never rewritten. Runtime has no UPDATE privilege on immutable receipts, so order and payment-obligation row locks serialize receipt/refund processing before locking the refund and its attempts.

Run `pnpm --filter @mec/merchant-api... build && node tests/integration/m4-refunds/run.mjs` with Docker available. Signed receiver composition, provider registration, root API and recovery scheduling remain integration-owner responsibilities.
