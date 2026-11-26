select run_id, order_id, customer_id, placed_at, delivered_at, state, payment_method, total_vnd
from {{ source('candidate_raw', 'orders') }}
where run_id = '{{ var('candidate_run_id', '__unset__') | replace("'", "''") }}'
