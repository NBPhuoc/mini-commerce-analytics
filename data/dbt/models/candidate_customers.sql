select run_id, customer_id, registered_at, status
from {{ source('candidate_raw', 'customers') }}
where run_id = '{{ var('candidate_run_id', '__unset__') | replace("'", "''") }}'
