select 'order_total_nonpositive' as failure_reason, order_id as id
from {{ ref('candidate_orders') }}
where total_vnd is null or total_vnd <= 0
union all
select 'receipt_amount_nonpositive', receipt_id
from {{ ref('candidate_receipts') }}
where amount_vnd is null or amount_vnd <= 0
union all
select 'refund_amount_nonpositive', refund_id
from {{ ref('candidate_refunds') }}
where amount_vnd is null or amount_vnd <= 0
