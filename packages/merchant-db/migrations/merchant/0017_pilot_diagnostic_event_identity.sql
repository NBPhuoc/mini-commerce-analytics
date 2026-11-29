ALTER TABLE merchant.pilot_diagnostics DROP CONSTRAINT pilot_diagnostics_fields_check;
--> statement-breakpoint
ALTER TABLE merchant.pilot_diagnostics ADD CONSTRAINT pilot_diagnostics_fields_check CHECK (
  jsonb_typeof(fields) = 'object'
  AND CASE source
    WHEN 'application' THEN fields - ARRAY['orderId', 'attemptId', 'traceId'] = '{}'::jsonb
    WHEN 'worker' THEN fields - ARRAY['job', 'eventId', 'attempt', 'durationMs', 'statusCode'] = '{}'::jsonb
    WHEN 'provider' THEN fields - ARRAY['eventId', 'attempt', 'durationMs', 'statusCode'] = '{}'::jsonb
    ELSE false END
  AND (NOT fields ? 'orderId' OR (jsonb_typeof(fields->'orderId') = 'string' AND fields->>'orderId' ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'))
  AND (NOT fields ? 'attemptId' OR (jsonb_typeof(fields->'attemptId') = 'string' AND fields->>'attemptId' ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'))
  AND (NOT fields ? 'eventId' OR (jsonb_typeof(fields->'eventId') = 'string' AND fields->>'eventId' ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'))
  AND (NOT fields ? 'traceId' OR (jsonb_typeof(fields->'traceId') = 'string' AND fields->>'traceId' ~ '^[0-9a-f]{32}$'))
  AND (NOT fields ? 'job' OR (jsonb_typeof(fields->'job') = 'string' AND fields->>'job' IN ('expiry', 'reconciliation', 'notification', 'webhook_delivery')))
  AND (NOT fields ? 'attempt' OR (jsonb_typeof(fields->'attempt') = 'number' AND fields->>'attempt' ~ '^(0|[1-9][0-9]{0,9})$'))
  AND (NOT fields ? 'durationMs' OR (jsonb_typeof(fields->'durationMs') = 'number' AND fields->>'durationMs' ~ '^(0|[1-9][0-9]{0,15})$'))
  AND (NOT fields ? 'statusCode' OR (jsonb_typeof(fields->'statusCode') = 'number' AND fields->>'statusCode' ~ '^[1-5][0-9]{2}$'))
);
