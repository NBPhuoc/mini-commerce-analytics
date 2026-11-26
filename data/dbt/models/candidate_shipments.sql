select run_id, shipment_id, order_id, state, created_at, delivered_at
from {{ source('candidate_raw', 'shipments') }}
where run_id = '{{ var('candidate_run_id', '__unset__') | replace("'", "''") }}'
