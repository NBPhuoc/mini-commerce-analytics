# Read-only source extraction seam (#16)

`mec_elt.extract.extract_snapshot` owns one merchant-source transaction. It sets
`REPEATABLE READ READ ONLY`, captures the visible maximum journal revision and
`transaction_timestamp()` in that snapshot, then reads only the named
`merchant.*_projection` views. The transaction timestamp is a conservative UTC
freshness label, not a change cursor. Stable text-key batches are bounded by
`batch_size`; each projection read and each independent count/sum control runs
in that same transaction. No connection, schema, role setup, Dagster scheduling,
warehouse writer or publisher is created here.

With `since_revision=None`, the result contains a complete as-of-cutoff view
snapshot. With a revision, it contains latest rows changed in `(since_revision,
cutoff]`; an entity key absent from its safe view is emitted as a tombstone
(customer-role removal is the current documented case). Merge window results
into prior complete state by `(entity, source_id)` and `source_version`; do not
publish a window as a full dbt candidate. `controls` always describe the full
source snapshot, not just the window. This seam does not advance a cursor.

## Safe projection mapping

| Entity                 | Source view                    | Identity/version                    | Extracted safe fields                                              |
| ---------------------- | ------------------------------ | ----------------------------------- | ------------------------------------------------------------------ |
| customer               | `customer_projection`          | HMAC-SHA256 of ID / account version | registration time, status                                          |
| order                  | `order_projection`             | order ID / order version            | account ID, state, payment method, VND amounts and lifecycle times |
| order_line             | `order_line_projection`        | line ID / immutable version 1       | order/SKU/product/category IDs, quantity and VND prices            |
| receipt                | `receipt_projection`           | receipt ID / immutable version 1    | obligation ID, amount, currency, disposition, confirmed time       |
| refund                 | `refund_projection`            | refund ID / immutable version 1     | receipt ID, amount, currency, confirmed time                       |
| shipment               | `shipment_projection`          | shipment ID / shipment version      | order ID, state, handover/delivery and lifecycle times             |
| inventory_balance      | `inventory_balance_projection` | SKU ID / balance version            | physical, reserved, available and update time                      |
| stock_movement         | `stock_movement_projection`    | movement ID / balance version       | SKU/effect IDs, stock deltas, resulting quantities and event time  |
| category, product, SKU | corresponding `*_projection`   | projection ID / version             | IDs, status, safe price and timestamps only                        |

The account ID is removed from customer rows and replaced by a stable keyed HMAC
pseudonym. The key must come from the caller's secret store; it is never returned
or logged. SQL identifiers and columns are static allowlists. No base tables,
`mock_payment`, provider evidence, contacts, address, notes, credentials, audit
reasons, actors, image keys, SKU attributes, product/category names or tracking
references are read.

Migration 0011 adds historical `product_name`, `category_name` and `sku_code`
from the immutable line snapshot. It also exposes current catalog labels and
the effective low-stock threshold for the current balance. Migration 0012
adds the merchant order ID to confirmed receipts. The candidate can map those
explicit fields directly without a current-catalog join for history.
Migration 0010 exposes shipment/refund safe projections; M2 inventory lacks a
separate historical snapshot view, so inventory rows in this extract are only
the current balance at this snapshot cutoff, never earlier stock history.

`controls` independently counts every safe view and sums only allowlisted
integer measures (VND, quantities and stock deltas/balances). These figures are
same-cutoff reconciliation inputs, not proof that warehouse reconciliation or
publication passed. A failed read aborts the read-only transaction and returns
no snapshot.
