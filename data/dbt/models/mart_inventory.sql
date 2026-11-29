-- Boundaries are global cutoff boundaries, not the next observation of a SKU:
-- a removed SKU must not appear after the next successful snapshot.
with snapshots as (
    select * from {{ source('candidate_raw', 'inventory_snapshots') }}
    where run_id = '{{ var('candidate_run_id', '__unset__') | replace("'", "''") }}'
), cutoffs as (
    select cutoff_at, lead(cutoff_at) over (order by cutoff_at) as valid_until,
           max(cutoff_at) over () as latest_cutoff_at
    from {{ source('candidate_raw', 'inventory_cutoffs') }}
    where run_id = '{{ var('candidate_run_id', '__unset__') | replace("'", "''") }}'
)
select (s.cutoff_at at time zone 'Asia/Ho_Chi_Minh')::date as business_date,
       s.cutoff_revision, s.cutoff_at, c.valid_until, s.sku_id,
       s.physical, s.reserved, s.available, s.low_stock_threshold,
       s.available <= s.low_stock_threshold as is_low_stock,
       extract(epoch from (c.latest_cutoff_at - s.cutoff_at))::bigint as age_seconds_at_publication
from snapshots s join cutoffs c using (cutoff_at)
