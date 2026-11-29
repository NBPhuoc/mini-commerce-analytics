CREATE TABLE "merchant"."payment_attempts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"obligation_id" uuid NOT NULL,
	"attempt_ref" uuid NOT NULL,
	"idempotency_key" uuid NOT NULL,
	"provider_transaction_ref" text,
	"status" text DEFAULT 'CREATED' NOT NULL,
	"version" bigint DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payment_attempts_status_check" CHECK ("merchant"."payment_attempts"."status" IN ('CREATED', 'PENDING', 'VERIFYING', 'SUCCEEDED', 'CAPTURE_MISMATCH', 'FAILED', 'CANCELLED', 'EXPIRED')),
	CONSTRAINT "payment_attempts_version_check" CHECK ("merchant"."payment_attempts"."version" > 0),
	CONSTRAINT "payment_attempts_provider_tx_check" CHECK ("merchant"."payment_attempts"."provider_transaction_ref" IS NULL OR length(btrim("merchant"."payment_attempts"."provider_transaction_ref")) > 0)
);
--> statement-breakpoint
CREATE TABLE "merchant"."payment_evidence_quarantine" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"source" text NOT NULL,
	"provider_event_ref" text,
	"provider_receipt_ref" text,
	"fingerprint" text NOT NULL,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payment_quarantine_source_check" CHECK ("merchant"."payment_evidence_quarantine"."source" IN ('WEBHOOK', 'QUERY')),
	CONSTRAINT "payment_quarantine_fingerprint_check" CHECK ("merchant"."payment_evidence_quarantine"."fingerprint" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "payment_quarantine_reason_check" CHECK ("merchant"."payment_evidence_quarantine"."reason" IN ('INVALID_IDENTITY', 'INVALID_CURRENCY', 'EVENT_CONFLICT', 'RECEIPT_CONFLICT', 'COMMIT_TIMESTAMP_UNAVAILABLE'))
);
--> statement-breakpoint
CREATE TABLE "merchant"."payment_ingress" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"obligation_id" uuid NOT NULL,
	"attempt_id" uuid NOT NULL,
	"source" text NOT NULL,
	"provider_event_ref" text,
	"provider_receipt_ref" text NOT NULL,
	"amount_vnd" bigint NOT NULL,
	"currency" text NOT NULL,
	"provider_effective_at" timestamp with time zone NOT NULL,
	"fingerprint" text NOT NULL,
	"acceptance_xid" text DEFAULT pg_current_xact_id()::text NOT NULL,
	"inserted_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "payment_ingress_source_check" CHECK (("merchant"."payment_ingress"."source" = 'WEBHOOK' AND "merchant"."payment_ingress"."provider_event_ref" IS NOT NULL AND length(btrim("merchant"."payment_ingress"."provider_event_ref")) > 0) OR ("merchant"."payment_ingress"."source" = 'QUERY' AND "merchant"."payment_ingress"."provider_event_ref" IS NULL)),
	CONSTRAINT "payment_ingress_receipt_check" CHECK (length(btrim("merchant"."payment_ingress"."provider_receipt_ref")) > 0 AND "merchant"."payment_ingress"."amount_vnd" > 0 AND "merchant"."payment_ingress"."currency" = 'VND'),
	CONSTRAINT "payment_ingress_fingerprint_check" CHECK ("merchant"."payment_ingress"."fingerprint" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "merchant"."payment_ingress_commits" (
	"ingress_id" uuid PRIMARY KEY NOT NULL,
	"committed_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "merchant"."receipts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"obligation_id" uuid NOT NULL,
	"ingress_id" uuid NOT NULL,
	"provider_receipt_ref" text NOT NULL,
	"amount_vnd" bigint NOT NULL,
	"currency" text DEFAULT 'VND' NOT NULL,
	"disposition" text NOT NULL,
	"provider_effective_at" timestamp with time zone NOT NULL,
	"confirmed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "receipts_amount_check" CHECK ("merchant"."receipts"."amount_vnd" > 0 AND "merchant"."receipts"."currency" = 'VND' AND length(btrim("merchant"."receipts"."provider_receipt_ref")) > 0),
	CONSTRAINT "receipts_disposition_check" CHECK (("merchant"."receipts"."disposition" IN ('SETTLEMENT', 'LATE', 'EXCESS', 'MISMATCH') AND "merchant"."receipts"."confirmed_at" IS NOT NULL) OR ("merchant"."receipts"."disposition" = 'MANUAL' AND "merchant"."receipts"."confirmed_at" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "merchant"."change_journal" DROP CONSTRAINT "change_journal_entity_check";--> statement-breakpoint
ALTER TABLE "merchant"."payment_attempts" ADD CONSTRAINT "payment_attempts_obligation_id_payment_obligations_id_fk" FOREIGN KEY ("obligation_id") REFERENCES "merchant"."payment_obligations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "merchant"."payment_ingress_commits" ADD CONSTRAINT "payment_ingress_commits_ingress_id_payment_ingress_id_fk" FOREIGN KEY ("ingress_id") REFERENCES "merchant"."payment_ingress"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "payment_attempts_ref_uidx" ON "merchant"."payment_attempts" USING btree ("attempt_ref");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_attempts_key_uidx" ON "merchant"."payment_attempts" USING btree ("idempotency_key");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_attempts_provider_tx_uidx" ON "merchant"."payment_attempts" USING btree ("provider_transaction_ref");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_attempts_id_obligation_uidx" ON "merchant"."payment_attempts" USING btree ("id","obligation_id");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_attempts_active_uidx" ON "merchant"."payment_attempts" USING btree ("obligation_id") WHERE "merchant"."payment_attempts"."status" IN ('CREATED', 'PENDING', 'VERIFYING');--> statement-breakpoint
CREATE UNIQUE INDEX "payment_quarantine_identity_uidx" ON "merchant"."payment_evidence_quarantine" USING btree ("source","fingerprint","reason");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_ingress_event_uidx" ON "merchant"."payment_ingress" USING btree ("provider_event_ref");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_ingress_id_obligation_uidx" ON "merchant"."payment_ingress" USING btree ("id","obligation_id");--> statement-breakpoint
CREATE UNIQUE INDEX "receipts_provider_ref_uidx" ON "merchant"."receipts" USING btree ("provider_receipt_ref");--> statement-breakpoint
CREATE UNIQUE INDEX "receipts_ingress_uidx" ON "merchant"."receipts" USING btree ("ingress_id");--> statement-breakpoint
CREATE UNIQUE INDEX "receipts_id_obligation_uidx" ON "merchant"."receipts" USING btree ("id","obligation_id");--> statement-breakpoint
CREATE UNIQUE INDEX "receipts_settlement_uidx" ON "merchant"."receipts" USING btree ("obligation_id") WHERE "merchant"."receipts"."disposition" = 'SETTLEMENT';--> statement-breakpoint
ALTER TABLE "merchant"."change_journal" ADD CONSTRAINT "change_journal_entity_check" CHECK ("merchant"."change_journal"."entity" IN ('customer', 'category', 'product', 'sku', 'inventory_balance', 'stock_movement', 'order', 'order_line', 'receipt') AND "merchant"."change_journal"."op" = 'upsert' AND "merchant"."change_journal"."entity_key" = ("merchant"."change_journal"."entity_key"::uuid)::text);
--> statement-breakpoint
ALTER TABLE merchant.payment_ingress ADD CONSTRAINT payment_ingress_attempt_obligation_fk
  FOREIGN KEY (attempt_id, obligation_id) REFERENCES merchant.payment_attempts(id, obligation_id);
--> statement-breakpoint
ALTER TABLE merchant.receipts ADD CONSTRAINT receipts_ingress_obligation_fk
  FOREIGN KEY (ingress_id, obligation_id) REFERENCES merchant.payment_ingress(id, obligation_id);
--> statement-breakpoint
ALTER TABLE merchant.payment_obligations ADD CONSTRAINT payment_obligations_settling_receipt_fk
  FOREIGN KEY (settling_receipt_id, id) REFERENCES merchant.receipts(id, obligation_id);
--> statement-breakpoint
CREATE FUNCTION merchant.guard_payment_ingress() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF current_setting('track_commit_timestamp') <> 'on' OR current_setting('synchronous_commit') <> 'on' THEN
    RAISE EXCEPTION 'payment ingress requires commit timestamp tracking and synchronous commit';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER payment_ingress_settings_guard BEFORE INSERT ON merchant.payment_ingress
FOR EACH ROW EXECUTE FUNCTION merchant.guard_payment_ingress();
--> statement-breakpoint
CREATE FUNCTION merchant.materialize_payment_ingress(p_id uuid) RETURNS timestamptz
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE x text; committed timestamptz;
BEGIN
  SELECT committed_at INTO committed FROM merchant.payment_ingress_commits WHERE ingress_id = p_id;
  IF FOUND THEN RETURN committed; END IF;
  SELECT acceptance_xid INTO x FROM merchant.payment_ingress WHERE id = p_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'payment ingress not found'; END IF;
  -- pg_xact_commit_timestamp takes xid, not xid8. Never truncate an epoch.
  IF current_setting('track_commit_timestamp') <> 'on' OR x::numeric >= 4294967296 THEN RETURN NULL; END IF;
  committed := pg_xact_commit_timestamp(x::xid);
  IF committed IS NULL THEN RETURN NULL; END IF;
  INSERT INTO merchant.payment_ingress_commits(ingress_id, committed_at)
    VALUES (p_id, committed) ON CONFLICT (ingress_id) DO NOTHING;
  SELECT committed_at INTO committed FROM merchant.payment_ingress_commits WHERE ingress_id = p_id;
  RETURN committed;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION merchant.materialize_payment_ingress(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION merchant.materialize_payment_ingress(uuid) TO merchant_runtime;
--> statement-breakpoint
CREATE FUNCTION merchant.guard_receipt() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE evidence merchant.payment_ingress%ROWTYPE; committed timestamptz;
        expected bigint; deadline timestamptz; order_state text;
BEGIN
  SELECT * INTO evidence FROM merchant.payment_ingress WHERE id = NEW.ingress_id;
  IF NOT FOUND OR NEW.obligation_id <> evidence.obligation_id OR
     NEW.provider_receipt_ref <> evidence.provider_receipt_ref OR NEW.amount_vnd <> evidence.amount_vnd OR
     NEW.currency <> evidence.currency OR NEW.provider_effective_at <> evidence.provider_effective_at THEN
    RAISE EXCEPTION 'receipt does not match verified ingress';
  END IF;
  SELECT committed_at INTO committed FROM merchant.payment_ingress_commits WHERE ingress_id = NEW.ingress_id;
  IF NEW.disposition = 'MANUAL' THEN
    IF committed IS NOT NULL THEN RAISE EXCEPTION 'manual receipt has materialized timestamp'; END IF;
  ELSIF committed IS NULL OR NEW.confirmed_at IS DISTINCT FROM committed THEN
    RAISE EXCEPTION 'receipt requires materialized ingress commit timestamp';
  END IF;
  IF NEW.disposition = 'SETTLEMENT' THEN
    SELECT p.amount_vnd, o.payment_deadline, o.status INTO expected, deadline, order_state
      FROM merchant.payment_obligations p JOIN merchant.orders o ON o.id = p.order_id
      WHERE p.id = NEW.obligation_id AND p.status = 'UNPAID';
    IF NOT FOUND OR expected <> NEW.amount_vnd OR order_state <> 'AWAITING_PAYMENT' OR committed >= deadline THEN
      RAISE EXCEPTION 'receipt is not eligible to settle';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER receipts_guard BEFORE INSERT ON merchant.receipts
FOR EACH ROW EXECUTE FUNCTION merchant.guard_receipt();
--> statement-breakpoint
CREATE FUNCTION merchant.guard_settling_receipt() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF OLD.status = 'SETTLED' AND (NEW.status IS DISTINCT FROM OLD.status OR NEW.settling_receipt_id IS DISTINCT FROM OLD.settling_receipt_id) THEN
    RAISE EXCEPTION 'settled obligation is immutable';
  END IF;
  IF NEW.status = 'SETTLED' AND NOT EXISTS (
    SELECT 1 FROM merchant.receipts r WHERE r.id = NEW.settling_receipt_id
      AND r.obligation_id = NEW.id AND r.disposition = 'SETTLEMENT' AND r.amount_vnd = NEW.amount_vnd
  ) THEN RAISE EXCEPTION 'invalid settling receipt'; END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER payment_obligations_settlement_guard BEFORE UPDATE ON merchant.payment_obligations
FOR EACH ROW EXECUTE FUNCTION merchant.guard_settling_receipt();
--> statement-breakpoint
GRANT SELECT, INSERT ON merchant.payment_attempts TO merchant_runtime;
--> statement-breakpoint
GRANT UPDATE (provider_transaction_ref, status, version, updated_at) ON merchant.payment_attempts TO merchant_runtime;
--> statement-breakpoint
GRANT SELECT ON merchant.payment_ingress, merchant.payment_ingress_commits, merchant.payment_evidence_quarantine, merchant.receipts TO merchant_runtime;
--> statement-breakpoint
GRANT INSERT (id, obligation_id, attempt_id, source, provider_event_ref, provider_receipt_ref, amount_vnd, currency, provider_effective_at, fingerprint) ON merchant.payment_ingress TO merchant_runtime;
--> statement-breakpoint
GRANT INSERT ON merchant.payment_evidence_quarantine, merchant.receipts TO merchant_runtime;
--> statement-breakpoint
CREATE VIEW merchant.receipt_projection AS
  SELECT id, obligation_id, amount_vnd, currency, disposition, confirmed_at FROM merchant.receipts;
--> statement-breakpoint
GRANT SELECT ON merchant.receipt_projection TO merchant_extractor;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION merchant.record_changes(entries jsonb) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE next_revision bigint; current_transaction text := pg_current_xact_id()::text;
BEGIN
  IF entries IS NULL OR jsonb_typeof(entries) <> 'array' OR jsonb_array_length(entries) = 0 THEN
    RAISE EXCEPTION 'invalid change batch';
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(entries) e
    WHERE jsonb_typeof(e) <> 'object' OR NOT (e ?& ARRAY['entity', 'entity_key', 'version', 'op'])
       OR (SELECT count(*) FROM jsonb_object_keys(e)) <> 4
       OR jsonb_typeof(e->'entity') <> 'string' OR jsonb_typeof(e->'entity_key') <> 'string'
       OR jsonb_typeof(e->'op') <> 'string' OR jsonb_typeof(e->'version') <> 'number'
       OR e->>'entity' NOT IN ('customer', 'category', 'product', 'sku', 'inventory_balance', 'stock_movement', 'order', 'order_line', 'receipt')
       OR e->>'op' <> 'upsert' OR e->>'entity_key' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       OR e->>'version' !~ '^[1-9][0-9]*$'
  ) THEN RAISE EXCEPTION 'invalid change batch entry'; END IF;
  UPDATE merchant.change_revision SET revision = revision + 1, last_transaction = current_transaction
    WHERE id = true AND last_transaction IS DISTINCT FROM current_transaction RETURNING revision INTO next_revision;
  IF next_revision IS NULL THEN RAISE EXCEPTION 'change allocator unavailable or already used in transaction'; END IF;
  INSERT INTO merchant.change_journal(revision, entity, entity_key, version, op)
    SELECT next_revision, e->>'entity', e->>'entity_key', (e->>'version')::bigint, e->>'op'
    FROM jsonb_array_elements(entries) e;
  RETURN next_revision;
END;
$$;