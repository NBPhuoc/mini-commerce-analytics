CREATE TABLE merchant.pilot_diagnostics (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  source text NOT NULL,
  event text NOT NULL,
  fields jsonb NOT NULL,
  CONSTRAINT pilot_diagnostics_event_check CHECK (
    (source = 'application' AND event IN ('payment.outcome_unknown', 'payment.capture_late', 'payment.webhook_signature_rejected')) OR
    (source = 'worker' AND event IN ('worker.job.started', 'worker.job.completed', 'worker.job.failed')) OR
    (source = 'provider' AND event IN ('provider.webhook.delivery_succeeded', 'provider.webhook.delivery_failed'))
  ),
  CONSTRAINT pilot_diagnostics_fields_check CHECK (
    jsonb_typeof(fields) = 'object'
    AND CASE source
      WHEN 'application' THEN fields - ARRAY['orderId', 'attemptId', 'traceId'] = '{}'::jsonb
      WHEN 'worker' THEN fields - ARRAY['job', 'attempt', 'durationMs', 'statusCode'] = '{}'::jsonb
      WHEN 'provider' THEN fields - ARRAY['attempt', 'durationMs', 'statusCode'] = '{}'::jsonb
      ELSE false END
    AND (NOT fields ? 'orderId' OR (jsonb_typeof(fields->'orderId') = 'string' AND fields->>'orderId' ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'))
    AND (NOT fields ? 'attemptId' OR (jsonb_typeof(fields->'attemptId') = 'string' AND fields->>'attemptId' ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'))
    AND (NOT fields ? 'traceId' OR (jsonb_typeof(fields->'traceId') = 'string' AND fields->>'traceId' ~ '^[0-9a-f]{32}$'))
    AND (NOT fields ? 'job' OR (jsonb_typeof(fields->'job') = 'string' AND fields->>'job' IN ('expiry', 'reconciliation', 'notification', 'webhook_delivery')))
    AND (NOT fields ? 'attempt' OR (jsonb_typeof(fields->'attempt') = 'number' AND fields->>'attempt' ~ '^(0|[1-9][0-9]{0,9})$'))
    AND (NOT fields ? 'durationMs' OR (jsonb_typeof(fields->'durationMs') = 'number' AND fields->>'durationMs' ~ '^(0|[1-9][0-9]{0,15})$'))
    AND (NOT fields ? 'statusCode' OR (jsonb_typeof(fields->'statusCode') = 'number' AND fields->>'statusCode' ~ '^[1-5][0-9]{2}$'))
  )
);
--> statement-breakpoint
CREATE INDEX pilot_diagnostics_retention_idx ON merchant.pilot_diagnostics (occurred_at, id);
--> statement-breakpoint
CREATE FUNCTION merchant.purge_pilot_diagnostics()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE deleted_count integer;
BEGIN
  WITH expired AS (
    SELECT id FROM merchant.pilot_diagnostics
    WHERE occurred_at < now() - interval '30 days'
    ORDER BY occurred_at, id
    LIMIT 1000
    FOR UPDATE SKIP LOCKED
  )
  DELETE FROM merchant.pilot_diagnostics AS diagnostics
  USING expired WHERE diagnostics.id = expired.id;
  GET DIAGNOSTICS deleted_count = ROW_COUNT;
  RETURN deleted_count;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON merchant.pilot_diagnostics FROM PUBLIC, merchant_runtime, merchant_extractor;
--> statement-breakpoint
GRANT INSERT (source, event, fields) ON merchant.pilot_diagnostics TO merchant_runtime;
--> statement-breakpoint
REVOKE ALL ON FUNCTION merchant.purge_pilot_diagnostics() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION merchant.purge_pilot_diagnostics() TO merchant_runtime;
