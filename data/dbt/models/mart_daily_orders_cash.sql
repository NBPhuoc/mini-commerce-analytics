with line_totals as (
    select order_id, sum(line_subtotal_vnd)::bigint as merchandise_vnd
    from {{ ref('candidate_order_lines') }} group by order_id
), placed as (
    select (o.placed_at at time zone 'Asia/Ho_Chi_Minh')::date as business_date,
           count(*)::bigint as placed_orders,
           sum(coalesce(l.merchandise_vnd, 0))::bigint as ordered_merchandise_vnd
    from {{ ref('candidate_orders') }} o left join line_totals l using (order_id)
    group by 1
), delivered as (
    select (o.delivered_at at time zone 'Asia/Ho_Chi_Minh')::date as business_date,
           count(*)::bigint as delivered_orders,
           count(*) filter (where o.state = 'COMPLETED')::bigint as completed_orders,
           sum(coalesce(l.merchandise_vnd, 0))::bigint as delivered_merchandise_vnd
    from {{ ref('candidate_orders') }} o left join line_totals l using (order_id)
    where o.delivered_at is not null group by 1
), collected as (
    select (confirmed_at at time zone 'Asia/Ho_Chi_Minh')::date as business_date,
           sum(amount_vnd)::bigint as collected_vnd
    from {{ ref('candidate_receipts') }} group by 1
), refunded as (
    select (confirmed_at at time zone 'Asia/Ho_Chi_Minh')::date as business_date,
           sum(amount_vnd)::bigint as refunded_vnd
    from {{ ref('candidate_refunds') }} group by 1
), dates as (
    select business_date from placed union select business_date from delivered
    union select business_date from collected union select business_date from refunded
), totals as (
    select d.business_date, coalesce(p.placed_orders, 0)::bigint as placed_orders,
           coalesce(p.ordered_merchandise_vnd, 0)::bigint as ordered_merchandise_vnd,
           coalesce(x.delivered_orders, 0)::bigint as delivered_orders,
           coalesce(x.completed_orders, 0)::bigint as completed_orders,
           coalesce(x.delivered_merchandise_vnd, 0)::bigint as delivered_merchandise_vnd,
           coalesce(c.collected_vnd, 0)::bigint as collected_vnd,
           coalesce(r.refunded_vnd, 0)::bigint as refunded_vnd
    from dates d left join placed p using (business_date)
    left join delivered x using (business_date)
    left join collected c using (business_date) left join refunded r using (business_date)
)
select *, (collected_vnd::numeric - refunded_vnd::numeric)::bigint as net_cash_vnd,
       delivered_merchandise_vnd::numeric / nullif(delivered_orders, 0) as aov_vnd
from totals
