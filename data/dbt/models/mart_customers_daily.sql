with registrations as (
    select (registered_at at time zone 'Asia/Ho_Chi_Minh')::date as business_date,
           count(*)::bigint as new_customers
    from {{ ref('candidate_customers') }} group by 1
), deliveries as (
    select customer_id, delivered_at,
           min(delivered_at) over (partition by customer_id) as first_delivery_at
    from {{ ref('candidate_orders') }}
    where customer_id is not null and delivered_at is not null
), repeats as (
    select (delivered_at at time zone 'Asia/Ho_Chi_Minh')::date as business_date,
           count(distinct customer_id)::bigint as repeat_customers
    from deliveries where delivered_at > first_delivery_at group by 1
), dates as (
    select business_date from registrations union select business_date from repeats
)
select d.business_date, coalesce(r.new_customers, 0)::bigint as new_customers,
       coalesce(p.repeat_customers, 0)::bigint as repeat_customers,
       true as history_complete
from dates d left join registrations r using (business_date)
left join repeats p using (business_date)
