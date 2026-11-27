select run_id, receipt_id, count(*) as duplicate_count
from {{ ref('candidate_receipts') }}
group by run_id, receipt_id
having count(*) > 1
