CREATE TABLE "merchant"."business_event_deliveries" (
	"event_id" uuid PRIMARY KEY NOT NULL,
	"status" text DEFAULT 'PENDING' NOT NULL,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_id" uuid,
	"lease_until" timestamp with time zone,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "business_event_deliveries_status_check" CHECK ("merchant"."business_event_deliveries"."status" IN ('PENDING', 'DELIVERED', 'FAILED')),
	CONSTRAINT "business_event_deliveries_lease_check" CHECK (("merchant"."business_event_deliveries"."lease_id" IS NULL AND "merchant"."business_event_deliveries"."lease_until" IS NULL) OR ("merchant"."business_event_deliveries"."status" = 'PENDING' AND "merchant"."business_event_deliveries"."lease_id" IS NOT NULL AND "merchant"."business_event_deliveries"."lease_until" IS NOT NULL)),
	CONSTRAINT "business_event_deliveries_attempt_count_check" CHECK ("merchant"."business_event_deliveries"."attempt_count" >= 0)
);
--> statement-breakpoint
CREATE TABLE "merchant"."business_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"event_type" text NOT NULL,
	"event_version" integer NOT NULL,
	"order_id" uuid NOT NULL,
	"aggregate_version" bigint NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"actor_id" uuid,
	"service_id" text,
	"occurred_at" timestamp with time zone NOT NULL,
	"correlation_id" uuid NOT NULL,
	"causation_id" uuid,
	CONSTRAINT "business_events_type_check" CHECK ("merchant"."business_events"."event_type" ~ '^[A-Z][A-Za-z0-9]{0,79}$'),
	CONSTRAINT "business_events_versions_check" CHECK ("merchant"."business_events"."event_version" > 0 AND "merchant"."business_events"."aggregate_version" > 0),
	CONSTRAINT "business_events_actor_check" CHECK (("merchant"."business_events"."actor_id" IS NOT NULL AND "merchant"."business_events"."service_id" IS NULL) OR ("merchant"."business_events"."actor_id" IS NULL AND "merchant"."business_events"."service_id" IS NOT NULL AND "merchant"."business_events"."service_id" ~ '^[a-z][a-z0-9_-]{0,63}$')),
	CONSTRAINT "business_events_payload_check" CHECK (jsonb_typeof("merchant"."business_events"."payload") = 'object' AND ("merchant"."business_events"."payload" - ARRAY['orderLineId', 'reservationId', 'paymentAttemptId', 'receiptId', 'refundId', 'shipmentId']) = '{}'::jsonb AND NOT jsonb_path_exists("merchant"."business_events"."payload", '$.* ? (@.type() != "string" || !(@ like_regex "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"))'))
);
--> statement-breakpoint
CREATE TABLE "merchant"."notification_attempts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"notification_id" uuid NOT NULL,
	"attempt_number" integer NOT NULL,
	"status" text DEFAULT 'PENDING' NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "notification_attempts_number_check" CHECK ("merchant"."notification_attempts"."attempt_number" > 0),
	CONSTRAINT "notification_attempts_status_check" CHECK (("merchant"."notification_attempts"."status" = 'PENDING' AND "merchant"."notification_attempts"."finished_at" IS NULL) OR ("merchant"."notification_attempts"."status" IN ('SENT', 'FAILED', 'UNKNOWN') AND "merchant"."notification_attempts"."finished_at" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "merchant"."notifications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"event_id" uuid NOT NULL,
	"recipient_id" uuid NOT NULL,
	"channel" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notifications_channel_check" CHECK ("merchant"."notifications"."channel" = 'EMAIL')
);
--> statement-breakpoint
ALTER TABLE "merchant"."business_event_deliveries" ADD CONSTRAINT "business_event_deliveries_event_id_business_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "merchant"."business_events"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "merchant"."business_events" ADD CONSTRAINT "business_events_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "merchant"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "merchant"."business_events" ADD CONSTRAINT "business_events_actor_id_accounts_id_fk" FOREIGN KEY ("actor_id") REFERENCES "merchant"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "merchant"."notification_attempts" ADD CONSTRAINT "notification_attempts_notification_id_notifications_id_fk" FOREIGN KEY ("notification_id") REFERENCES "merchant"."notifications"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "merchant"."notifications" ADD CONSTRAINT "notifications_event_id_business_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "merchant"."business_events"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "merchant"."notifications" ADD CONSTRAINT "notifications_recipient_id_accounts_id_fk" FOREIGN KEY ("recipient_id") REFERENCES "merchant"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "business_event_deliveries_due_idx" ON "merchant"."business_event_deliveries" USING btree ("available_at","event_id") WHERE "merchant"."business_event_deliveries"."status" = 'PENDING';--> statement-breakpoint
CREATE UNIQUE INDEX "business_events_order_version_type_uidx" ON "merchant"."business_events" USING btree ("order_id","aggregate_version","event_type");--> statement-breakpoint
CREATE INDEX "business_events_order_timeline_idx" ON "merchant"."business_events" USING btree ("order_id","aggregate_version","id");--> statement-breakpoint
CREATE UNIQUE INDEX "notification_attempts_number_uidx" ON "merchant"."notification_attempts" USING btree ("notification_id","attempt_number");--> statement-breakpoint
CREATE UNIQUE INDEX "notification_attempts_unresolved_uidx" ON "merchant"."notification_attempts" USING btree ("notification_id") WHERE "merchant"."notification_attempts"."status" IN ('PENDING', 'UNKNOWN', 'SENT');--> statement-breakpoint
CREATE UNIQUE INDEX "notifications_event_recipient_channel_uidx" ON "merchant"."notifications" USING btree ("event_id","recipient_id","channel");
--> statement-breakpoint
GRANT SELECT, INSERT ON merchant.business_events, merchant.business_event_deliveries, merchant.notifications, merchant.notification_attempts TO merchant_runtime;
--> statement-breakpoint
GRANT UPDATE (status, available_at, lease_id, lease_until, attempt_count, updated_at) ON merchant.business_event_deliveries TO merchant_runtime;
--> statement-breakpoint
GRANT UPDATE (status, finished_at) ON merchant.notification_attempts TO merchant_runtime;