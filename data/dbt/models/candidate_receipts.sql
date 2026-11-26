select run_id, receipt_id, order_id, confirmed_at, amount_vnd, disposition
from {{ source('candidate_raw', 'receipts') }}
where run_id = '{{ var('candidate_run_id', '__unset__') | replace("'", "''") }}'
