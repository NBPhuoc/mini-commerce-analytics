select 'receipt_order_missing' as failure_reason, r.receipt_id as id
from {{ ref('candidate_receipts') }} r
where not exists (
    select 1 from {{ ref('candidate_orders') }} o
    where o.run_id = r.run_id and o.order_id = r.order_id
)
union all
select 'refund_receipt_missing', f.refund_id
from {{ ref('candidate_refunds') }} f
where not exists (
    select 1 from {{ ref('candidate_receipts') }} r
    where r.run_id = f.run_id and r.receipt_id = f.receipt_id
)
