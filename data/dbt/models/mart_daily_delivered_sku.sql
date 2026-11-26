select (o.delivered_at at time zone 'Asia/Ho_Chi_Minh')::date as business_date,
       l.sku_id, l.sku_name, l.category_id, l.category_name,
       sum(l.quantity)::bigint as delivered_quantity,
       sum(l.line_subtotal_vnd)::bigint as delivered_merchandise_vnd
from {{ ref('candidate_order_lines') }} l
join {{ ref('candidate_orders') }} o on o.order_id = l.order_id
where o.delivered_at is not null
group by 1, 2, 3, 4, 5
