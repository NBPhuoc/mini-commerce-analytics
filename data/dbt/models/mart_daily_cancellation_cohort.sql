select (placed_at at time zone 'Asia/Ho_Chi_Minh')::date as business_date,
       count(*)::bigint as placed_orders,
       count(*) filter (where state in ('CANCELLED', 'EXPIRED'))::bigint as cancelled_orders,
       count(*) filter (where state in ('CANCELLED', 'EXPIRED'))::numeric
           / nullif(count(*), 0) as cancellation_rate
from {{ ref('candidate_orders') }}
group by 1
