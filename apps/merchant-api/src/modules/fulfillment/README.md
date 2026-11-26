# M4 normal paid fulfillment

`FulfillmentModule` exports `FulfillmentService` and owns the five normal admin order action routes. The integration owner must import the module into the API root and update the public contract and proxy; those files are outside this worktree's scope. The current M3 OpenAPI contract only lists cancellation.

Each action accepts a UUID `Idempotency-Key` and `expectedVersion` as a positive decimal order version. Optional `reason` is accepted for all five actions; `trackingRef` is accepted only for handover. Operator and Admin grants are checked under account/session locks. A settled obligation with a settlement receipt is required for every transition. The order lock serializes handover against cancellation. First handover consumes all active reservations; delivery records order completion and shipment delivery with the same PostgreSQL instant captured after locking.

`FulfillmentService.dispatch` is the transaction and operation-identity seam for subsequent exception and paid-cancellation commands; those commands are not implemented. Event payloads and journal entries contain no tracking or reason. Reasons supplied to audit and shipment events must not contain personal data or secrets.

Run `pnpm --filter @mec/merchant-api build` followed by `node tests/integration/m4-fulfillment/run.mjs` with Docker available. The test starts an isolated PostgreSQL container and constructs synthetic payment ingress, materialized commit evidence and a settlement receipt; it does not test provider authentication or settlement service integration.
