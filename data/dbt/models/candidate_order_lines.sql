select run_id, line_id, order_id, sku_id, sku_name, category_id, category_name,
       quantity, line_subtotal_vnd
from {{ source('candidate_raw', 'order_lines') }}
where run_id = '{{ var('candidate_run_id', '__unset__') | replace("'", "''") }}'
