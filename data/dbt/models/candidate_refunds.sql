select run_id, refund_id, receipt_id, confirmed_at, amount_vnd
from {{ source('candidate_raw', 'refunds') }}
where run_id = '{{ var('candidate_run_id', '__unset__') | replace("'", "''") }}'
