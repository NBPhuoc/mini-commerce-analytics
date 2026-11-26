-- Any returned row rejects the candidate. Checks apply only to the selected run.
select 'order' as entity, order_id as id from {{ ref('candidate_orders') }}
where run_id is null or placed_at is null or state is null or payment_method is distinct from 'ONLINE_MOCK'
   or total_vnd is null or total_vnd <= 0
   or (state = 'COMPLETED' and delivered_at is null)
   or (delivered_at is not null and state <> 'COMPLETED')
union all
select 'line', line_id from {{ ref('candidate_order_lines') }}
where run_id is null or quantity is null or quantity <= 0 or line_subtotal_vnd is null
   or line_subtotal_vnd < 0 or sku_id is null or sku_name is null or category_id is null or category_name is null
union all
select 'receipt', receipt_id from {{ ref('candidate_receipts') }}
where run_id is null or confirmed_at is null or amount_vnd is null or amount_vnd <= 0
   or disposition is null
union all
select 'refund', refund_id from {{ ref('candidate_refunds') }}
where run_id is null or confirmed_at is null or amount_vnd is null or amount_vnd <= 0
