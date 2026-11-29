-- Merchant-owned facts only. Provider references are opaque and never cross-schema FKs.
CREATE TABLE merchant.refund_obligations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  receipt_id uuid NOT NULL UNIQUE REFERENCES merchant.receipts(id),
  amount_vnd bigint NOT NULL CHECK (amount_vnd > 0),
  currency text NOT NULL DEFAULT 'VND' CHECK (currency = 'VND'),
  reason_code text NOT NULL CHECK (reason_code IN ('LATE', 'EXCESS', 'MISMATCH', 'PAID_CANCELLATION', 'FAILED_DELIVERY')),
  status text NOT NULL DEFAULT 'REQUIRED' CHECK (status IN ('REQUIRED', 'APPROVED', 'PROCESSING', 'VERIFYING', 'FAILED', 'CONFIRMED')),
  approved_by uuid REFERENCES merchant.accounts(id),
  approved_at timestamptz,
  approval_reason varchar(500),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((approved_by IS NULL AND approved_at IS NULL AND approval_reason IS NULL) OR
         (approved_by IS NOT NULL AND approved_at IS NOT NULL AND approval_reason IS NOT NULL AND length(btrim(approval_reason)) BETWEEN 1 AND 500)),
  CHECK (status = 'REQUIRED' OR approved_by IS NOT NULL)
);
--> statement-breakpoint
CREATE TABLE merchant.refund_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  refund_id uuid NOT NULL REFERENCES merchant.refund_obligations(id),
  attempt_ref uuid NOT NULL UNIQUE,
  idempotency_key uuid NOT NULL UNIQUE,
  provider_ref text UNIQUE CHECK (provider_ref IS NULL OR length(btrim(provider_ref)) > 0),
  status text NOT NULL DEFAULT 'CREATED' CHECK (status IN ('CREATED', 'PENDING', 'VERIFYING', 'SUCCEEDED', 'FAILED')),
  evidence_source text CHECK (evidence_source IN ('WEBHOOK', 'QUERY')),
  evidence_ref text CHECK (evidence_ref IS NULL OR length(btrim(evidence_ref)) > 0),
  evidence_fingerprint text CHECK (evidence_fingerprint IS NULL OR evidence_fingerprint ~ '^[0-9a-f]{64}$'),
  finished_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, refund_id),
  CHECK ((status IN ('CREATED', 'PENDING', 'VERIFYING') AND finished_at IS NULL AND evidence_source IS NULL AND evidence_ref IS NULL AND evidence_fingerprint IS NULL) OR
         (status IN ('SUCCEEDED', 'FAILED') AND finished_at IS NOT NULL AND evidence_source IS NOT NULL AND evidence_ref IS NOT NULL AND evidence_fingerprint IS NOT NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX refund_attempts_unresolved_uidx ON merchant.refund_attempts(refund_id) WHERE status IN ('CREATED','PENDING','VERIFYING','SUCCEEDED');
--> statement-breakpoint
CREATE TABLE merchant.confirmed_refunds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  refund_id uuid NOT NULL UNIQUE REFERENCES merchant.refund_obligations(id),
  attempt_id uuid NOT NULL UNIQUE,
  provider_refund_ref text NOT NULL UNIQUE CHECK (length(btrim(provider_refund_ref)) > 0),
  amount_vnd bigint NOT NULL CHECK (amount_vnd > 0),
  currency text NOT NULL DEFAULT 'VND' CHECK (currency = 'VND'),
  provider_effective_at timestamptz NOT NULL,
  confirmed_at timestamptz NOT NULL,
  FOREIGN KEY (attempt_id, refund_id) REFERENCES merchant.refund_attempts(id, refund_id)
);
--> statement-breakpoint
CREATE FUNCTION merchant.guard_refund_obligation() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE r merchant.receipts%ROWTYPE; state text; settled uuid;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.status = 'CONFIRMED' AND NEW.status <> 'CONFIRMED' THEN RAISE EXCEPTION 'confirmed refund is terminal'; END IF;
    IF NEW.status = 'CONFIRMED' AND NOT EXISTS (SELECT 1 FROM merchant.confirmed_refunds c WHERE c.refund_id=NEW.id) THEN
      RAISE EXCEPTION 'confirmed status requires immutable refund evidence';
    END IF;
    RETURN NEW;
  END IF;
  SELECT * INTO r FROM merchant.receipts WHERE id = NEW.receipt_id;
  IF NOT FOUND OR r.confirmed_at IS NULL OR NEW.amount_vnd <> r.amount_vnd OR NEW.currency <> r.currency THEN
    RAISE EXCEPTION 'refund must equal a verified receipt';
  END IF;
  IF r.disposition IN ('LATE','EXCESS','MISMATCH') THEN
    IF NEW.reason_code <> r.disposition THEN RAISE EXCEPTION 'refund reason does not match receipt'; END IF;
  ELSIF r.disposition = 'SETTLEMENT' THEN
    SELECT o.status, p.settling_receipt_id INTO state, settled FROM merchant.payment_obligations p JOIN merchant.orders o ON o.id=p.order_id WHERE p.id=r.obligation_id;
    IF state <> 'CANCELLED' OR settled IS DISTINCT FROM r.id OR NEW.reason_code NOT IN ('PAID_CANCELLATION','FAILED_DELIVERY') THEN
      RAISE EXCEPTION 'settlement refund requires a cancelled settled order';
    END IF;
  ELSE RAISE EXCEPTION 'receipt not eligible for refund'; END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER refund_obligations_guard BEFORE INSERT OR UPDATE ON merchant.refund_obligations FOR EACH ROW EXECUTE FUNCTION merchant.guard_refund_obligation();
--> statement-breakpoint
CREATE FUNCTION merchant.guard_refund_attempt() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.status IN ('SUCCEEDED','FAILED') AND NEW IS DISTINCT FROM OLD THEN RAISE EXCEPTION 'terminal refund attempt is immutable'; END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER refund_attempts_guard BEFORE UPDATE ON merchant.refund_attempts FOR EACH ROW EXECUTE FUNCTION merchant.guard_refund_attempt();
--> statement-breakpoint
CREATE FUNCTION merchant.guard_confirmed_refund() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM merchant.refund_obligations r JOIN merchant.refund_attempts a ON a.refund_id=r.id
    WHERE r.id=NEW.refund_id AND a.id=NEW.attempt_id AND a.status='SUCCEEDED'
      AND r.amount_vnd=NEW.amount_vnd AND r.currency=NEW.currency AND a.provider_ref=NEW.provider_refund_ref) THEN
    RAISE EXCEPTION 'confirmation must match successful attempt and full receipt';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER confirmed_refunds_guard BEFORE INSERT ON merchant.confirmed_refunds FOR EACH ROW EXECUTE FUNCTION merchant.guard_confirmed_refund();
--> statement-breakpoint
CREATE TABLE merchant.shipments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL UNIQUE REFERENCES merchant.orders(id),
  status text NOT NULL DEFAULT 'NOT_PREPARED' CHECK (status IN ('NOT_PREPARED','PREPARING','PACKED','HANDED_OVER','FAILED','RETURN_RECEIVED','DELIVERED')),
  tracking_ref varchar(120),
  handed_over_at timestamptz,
  delivered_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (tracking_ref IS NULL OR length(btrim(tracking_ref)) BETWEEN 1 AND 120),
  CHECK ((status IN ('NOT_PREPARED','PREPARING','PACKED') AND handed_over_at IS NULL AND delivered_at IS NULL) OR
         (status IN ('HANDED_OVER','FAILED','RETURN_RECEIVED') AND handed_over_at IS NOT NULL AND delivered_at IS NULL) OR
         (status='DELIVERED' AND handed_over_at IS NOT NULL AND delivered_at IS NOT NULL AND delivered_at >= handed_over_at))
);
--> statement-breakpoint
CREATE FUNCTION merchant.guard_shipment_timestamps() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF (OLD.handed_over_at IS NOT NULL AND NEW.handed_over_at IS DISTINCT FROM OLD.handed_over_at) OR
     (OLD.delivered_at IS NOT NULL AND NEW.delivered_at IS DISTINCT FROM OLD.delivered_at) OR
     (OLD.status = 'DELIVERED' AND NEW.status <> 'DELIVERED') THEN RAISE EXCEPTION 'shipment terminal fact is immutable'; END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER shipments_timestamp_guard BEFORE UPDATE ON merchant.shipments FOR EACH ROW EXECUTE FUNCTION merchant.guard_shipment_timestamps();
--> statement-breakpoint
CREATE TABLE merchant.shipment_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shipment_id uuid NOT NULL REFERENCES merchant.shipments(id),
  effect_ref uuid NOT NULL UNIQUE,
  from_status text NOT NULL CHECK (from_status IN ('NOT_PREPARED','PREPARING','PACKED','HANDED_OVER','FAILED','RETURN_RECEIVED','DELIVERED')),
  to_status text NOT NULL CHECK (to_status IN ('NOT_PREPARED','PREPARING','PACKED','HANDED_OVER','FAILED','RETURN_RECEIVED','DELIVERED')),
  actor_id uuid NOT NULL REFERENCES merchant.accounts(id),
  reason varchar(500),
  occurred_at timestamptz NOT NULL,
  CHECK (reason IS NULL OR length(btrim(reason)) BETWEEN 1 AND 500)
);
--> statement-breakpoint
CREATE TABLE merchant.return_inspections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shipment_id uuid NOT NULL REFERENCES merchant.shipments(id),
  effect_ref uuid NOT NULL UNIQUE,
  actor_id uuid NOT NULL REFERENCES merchant.accounts(id),
  inspected_at timestamptz NOT NULL
);
--> statement-breakpoint
CREATE TABLE merchant.return_inspection_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  inspection_id uuid NOT NULL REFERENCES merchant.return_inspections(id),
  order_line_id uuid NOT NULL REFERENCES merchant.order_lines(id),
  sellable_quantity integer NOT NULL CHECK (sellable_quantity >= 0),
  unsellable_quantity integer NOT NULL CHECK (unsellable_quantity >= 0),
  reason varchar(500) NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 500),
  UNIQUE (inspection_id, order_line_id),
  CHECK (sellable_quantity::bigint + unsellable_quantity::bigint > 0)
);
--> statement-breakpoint
CREATE FUNCTION merchant.guard_inspection_line() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE shipment_order uuid; shipment_state text; line_order uuid; handed_qty integer; already bigint;
BEGIN
  SELECT s.order_id, s.status INTO shipment_order, shipment_state
    FROM merchant.return_inspections i JOIN merchant.shipments s ON s.id=i.shipment_id
    WHERE i.id=NEW.inspection_id FOR UPDATE OF s;
  SELECT l.order_id, r.quantity INTO line_order, handed_qty
    FROM merchant.order_lines l JOIN merchant.reservations r ON r.order_line_id=l.id AND r.status='CONSUMED'
    WHERE l.id=NEW.order_line_id;
  IF shipment_order IS NULL OR shipment_state <> 'FAILED' OR line_order IS DISTINCT FROM shipment_order OR handed_qty IS NULL THEN
    RAISE EXCEPTION 'inspection requires a failed shipment and consumed order line';
  END IF;
  SELECT coalesce(sum(x.sellable_quantity::bigint+x.unsellable_quantity::bigint),0) INTO already
    FROM merchant.return_inspection_lines x JOIN merchant.return_inspections i ON i.id=x.inspection_id
    WHERE i.shipment_id=(SELECT shipment_id FROM merchant.return_inspections WHERE id=NEW.inspection_id)
      AND x.order_line_id=NEW.order_line_id;
  IF already + NEW.sellable_quantity::bigint + NEW.unsellable_quantity::bigint > handed_qty THEN
    RAISE EXCEPTION 'inspection exceeds handed-over quantity';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER inspection_lines_guard BEFORE INSERT ON merchant.return_inspection_lines FOR EACH ROW EXECUTE FUNCTION merchant.guard_inspection_line();
--> statement-breakpoint
CREATE TABLE merchant.cancellation_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES merchant.orders(id),
  requested_by uuid NOT NULL REFERENCES merchant.accounts(id),
  request_reason varchar(500) NOT NULL CHECK (length(btrim(request_reason)) BETWEEN 1 AND 500),
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','REJECTED','SUPERSEDED')),
  decided_by uuid REFERENCES merchant.accounts(id),
  decision_reason varchar(500),
  decided_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((status='PENDING' AND decided_by IS NULL AND decision_reason IS NULL AND decided_at IS NULL) OR
         (status IN ('APPROVED','REJECTED','SUPERSEDED') AND decided_by IS NOT NULL AND decision_reason IS NOT NULL AND length(btrim(decision_reason)) BETWEEN 1 AND 500 AND decided_at IS NOT NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX cancellation_requests_pending_uidx ON merchant.cancellation_requests(order_id) WHERE status='PENDING';
--> statement-breakpoint
CREATE FUNCTION merchant.guard_cancellation_decision() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF OLD.status <> 'PENDING' AND NEW IS DISTINCT FROM OLD THEN RAISE EXCEPTION 'cancellation decision is immutable'; END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER cancellation_requests_guard BEFORE UPDATE ON merchant.cancellation_requests FOR EACH ROW EXECUTE FUNCTION merchant.guard_cancellation_decision();
--> statement-breakpoint
GRANT SELECT, INSERT ON merchant.refund_obligations, merchant.refund_attempts, merchant.confirmed_refunds, merchant.shipments, merchant.shipment_events, merchant.return_inspections, merchant.return_inspection_lines, merchant.cancellation_requests TO merchant_runtime;
--> statement-breakpoint
GRANT UPDATE (status, approved_by, approved_at, approval_reason, version, updated_at) ON merchant.refund_obligations TO merchant_runtime;
--> statement-breakpoint
GRANT UPDATE (provider_ref, status, evidence_source, evidence_ref, evidence_fingerprint, finished_at, version, updated_at) ON merchant.refund_attempts TO merchant_runtime;
--> statement-breakpoint
GRANT UPDATE (status, tracking_ref, handed_over_at, delivered_at, version, updated_at) ON merchant.shipments TO merchant_runtime;
--> statement-breakpoint
GRANT UPDATE (status, decided_by, decision_reason, decided_at, version, updated_at) ON merchant.cancellation_requests TO merchant_runtime;
--> statement-breakpoint
CREATE VIEW merchant.refund_projection AS SELECT c.id, r.receipt_id, c.amount_vnd, c.currency, c.confirmed_at FROM merchant.confirmed_refunds c JOIN merchant.refund_obligations r ON r.id=c.refund_id;
--> statement-breakpoint
CREATE VIEW merchant.shipment_projection AS SELECT id, order_id, status, handed_over_at, delivered_at, version, created_at, updated_at FROM merchant.shipments;
--> statement-breakpoint
GRANT SELECT ON merchant.refund_projection, merchant.shipment_projection TO merchant_extractor;
--> statement-breakpoint
ALTER TABLE merchant.change_journal DROP CONSTRAINT change_journal_entity_check;
--> statement-breakpoint
ALTER TABLE merchant.change_journal ADD CONSTRAINT change_journal_entity_check CHECK (entity IN ('customer','category','product','sku','inventory_balance','stock_movement','order','order_line','receipt','refund','shipment') AND op='upsert' AND entity_key=(entity_key::uuid)::text);
--> statement-breakpoint
CREATE OR REPLACE FUNCTION merchant.record_changes(entries jsonb) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE next_revision bigint; current_transaction text := pg_current_xact_id()::text;
BEGIN
  IF entries IS NULL OR jsonb_typeof(entries) <> 'array' OR jsonb_array_length(entries) = 0 THEN RAISE EXCEPTION 'invalid change batch'; END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(entries) e
    WHERE jsonb_typeof(e) <> 'object' OR NOT (e ?& ARRAY['entity','entity_key','version','op'])
      OR (SELECT count(*) FROM jsonb_object_keys(e)) <> 4
      OR jsonb_typeof(e->'entity') <> 'string' OR jsonb_typeof(e->'entity_key') <> 'string'
      OR jsonb_typeof(e->'op') <> 'string' OR jsonb_typeof(e->'version') <> 'number'
      OR e->>'entity' NOT IN ('customer','category','product','sku','inventory_balance','stock_movement','order','order_line','receipt','refund','shipment')
      OR e->>'op' <> 'upsert' OR e->>'entity_key' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      OR e->>'version' !~ '^[1-9][0-9]*$') THEN RAISE EXCEPTION 'invalid change batch entry'; END IF;
  UPDATE merchant.change_revision SET revision=revision+1,last_transaction=current_transaction
    WHERE id=true AND last_transaction IS DISTINCT FROM current_transaction RETURNING revision INTO next_revision;
  IF next_revision IS NULL THEN RAISE EXCEPTION 'change allocator unavailable or already used in transaction'; END IF;
  INSERT INTO merchant.change_journal(revision,entity,entity_key,version,op)
    SELECT next_revision,e->>'entity',e->>'entity_key',(e->>'version')::bigint,e->>'op' FROM jsonb_array_elements(entries) e;
  RETURN next_revision;
END $$;
