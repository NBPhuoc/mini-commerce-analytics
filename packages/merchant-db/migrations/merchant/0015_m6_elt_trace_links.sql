-- Telemetry only: call in the extraction snapshot with (previous cutoff, cutoff].
-- Results are capped at 100, ordered by journal revision and order key. NULL
-- traceparents remain in storage but are excluded from the sample.
-- On an existing installation, an administrator may create a restricted
-- merchant_tracing login and explicitly run:
-- GRANT USAGE ON SCHEMA merchant TO merchant_tracing;
-- GRANT EXECUTE ON FUNCTION merchant.elt_order_trace_links(bigint, bigint, integer) TO merchant_tracing;
CREATE FUNCTION merchant.elt_order_trace_links(after_revision bigint, through_revision bigint, sample_size integer)
RETURNS TABLE (revision bigint, traceparent text)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog
AS $$
BEGIN
  IF after_revision IS NULL OR through_revision IS NULL OR sample_size IS NULL
     OR after_revision < 0 OR through_revision < after_revision
     OR sample_size < 1 OR sample_size > 100 THEN
    RAISE EXCEPTION 'invalid telemetry revision window or sample size' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
    SELECT j.revision, e.traceparent
    FROM merchant.change_journal AS j
    JOIN merchant.business_events AS e
      ON e.order_id::text = j.entity_key AND e.aggregate_version = j.version
      AND e.event_type = 'OrderPlaced'
    WHERE j.entity = 'order' AND j.revision > after_revision AND j.revision <= through_revision
      AND e.traceparent IS NOT NULL
    ORDER BY j.revision, j.entity_key, e.id
    LIMIT sample_size;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION merchant.elt_order_trace_links(bigint, bigint, integer) FROM PUBLIC;
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'merchant_tracing') THEN
    GRANT EXECUTE ON FUNCTION merchant.elt_order_trace_links(bigint, bigint, integer) TO merchant_tracing;
  END IF;
END;
$$;
