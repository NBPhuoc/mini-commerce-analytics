ALTER TABLE merchant.business_events ADD COLUMN traceparent text;
--> statement-breakpoint
ALTER TABLE merchant.business_events ADD CONSTRAINT business_events_traceparent_check CHECK (
  traceparent IS NULL OR (
    traceparent ~ '^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$'
    AND substring(traceparent from 4 for 32) <> repeat('0', 32)
    AND substring(traceparent from 37 for 16) <> repeat('0', 16)
  )
);
