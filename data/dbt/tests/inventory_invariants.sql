select sku_id
from {{ source('candidate_raw', 'inventory_snapshots') }}
where run_id = '{{ var('candidate_run_id', '__unset__') | replace("'", "''") }}'
  and (sku_id is null or cutoff_at is null or cutoff_revision is null
       or physical is null or reserved is null or available is null or low_stock_threshold is null
       or physical < 0 or reserved < 0 or available <> physical - reserved
       or available < 0 or low_stock_threshold < 0)
