CREATE TABLE "merchant"."checkout_quotes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" uuid NOT NULL,
	"cart_id" uuid NOT NULL,
	"cart_version" bigint NOT NULL,
	"address_id" uuid NOT NULL,
	"address_version" bigint NOT NULL,
	"settings_version" bigint NOT NULL,
	"recipient" varchar(120) NOT NULL,
	"phone" varchar(16) NOT NULL,
	"locality" varchar(120) NOT NULL,
	"address_detail" varchar(500) NOT NULL,
	"order_note" varchar(500),
	"lines" jsonb NOT NULL,
	"subtotal_vnd" bigint NOT NULL,
	"shipping_fee_vnd" bigint NOT NULL,
	"total_vnd" bigint NOT NULL,
	"payment_method" text DEFAULT 'ONLINE_MOCK' NOT NULL,
	"fingerprint" text NOT NULL,
	"issued_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "checkout_quotes_versions_check" CHECK ("merchant"."checkout_quotes"."cart_version" > 0 AND "merchant"."checkout_quotes"."address_version" > 0 AND "merchant"."checkout_quotes"."settings_version" > 0),
	CONSTRAINT "checkout_quotes_lines_check" CHECK (jsonb_typeof("merchant"."checkout_quotes"."lines") = 'array' AND jsonb_array_length("merchant"."checkout_quotes"."lines") BETWEEN 1 AND 50),
	CONSTRAINT "checkout_quotes_money_check" CHECK ("merchant"."checkout_quotes"."subtotal_vnd" >= 0 AND "merchant"."checkout_quotes"."shipping_fee_vnd" BETWEEN 0 AND 1000000000 AND "merchant"."checkout_quotes"."total_vnd" = "merchant"."checkout_quotes"."subtotal_vnd" + "merchant"."checkout_quotes"."shipping_fee_vnd" AND "merchant"."checkout_quotes"."total_vnd" > 0),
	CONSTRAINT "checkout_quotes_method_check" CHECK ("merchant"."checkout_quotes"."payment_method" = 'ONLINE_MOCK'),
	CONSTRAINT "checkout_quotes_fingerprint_check" CHECK ("merchant"."checkout_quotes"."fingerprint" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "checkout_quotes_expiry_check" CHECK ("merchant"."checkout_quotes"."expires_at" = "merchant"."checkout_quotes"."issued_at" + interval '10 minutes')
);
--> statement-breakpoint
CREATE TABLE "merchant"."order_lines" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"order_id" uuid NOT NULL,
	"sku_id" uuid NOT NULL,
	"product_id" uuid NOT NULL,
	"category_id" uuid NOT NULL,
	"product_name" varchar(200) NOT NULL,
	"category_name" varchar(120) NOT NULL,
	"sku_code" varchar(64) NOT NULL,
	"attributes" jsonb NOT NULL,
	"quantity" integer NOT NULL,
	"unit_price_vnd" bigint NOT NULL,
	"line_total_vnd" bigint NOT NULL,
	CONSTRAINT "order_lines_quantity_check" CHECK ("merchant"."order_lines"."quantity" BETWEEN 1 AND 99),
	CONSTRAINT "order_lines_money_check" CHECK ("merchant"."order_lines"."unit_price_vnd" BETWEEN 0 AND 1000000000 AND "merchant"."order_lines"."line_total_vnd" = "merchant"."order_lines"."unit_price_vnd" * "merchant"."order_lines"."quantity"),
	CONSTRAINT "order_lines_attributes_check" CHECK (merchant.canonical_sku_attributes("merchant"."order_lines"."attributes"))
);
--> statement-breakpoint
CREATE TABLE "merchant"."orders" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"code" text NOT NULL,
	"account_id" uuid NOT NULL,
	"quote_id" uuid NOT NULL,
	"recipient" varchar(120) NOT NULL,
	"phone" varchar(16) NOT NULL,
	"locality" varchar(120) NOT NULL,
	"address_detail" varchar(500) NOT NULL,
	"order_note" varchar(500),
	"subtotal_vnd" bigint NOT NULL,
	"shipping_fee_vnd" bigint NOT NULL,
	"total_vnd" bigint NOT NULL,
	"payment_method" text DEFAULT 'ONLINE_MOCK' NOT NULL,
	"status" text DEFAULT 'AWAITING_PAYMENT' NOT NULL,
	"version" bigint DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"payment_deadline" timestamp with time zone NOT NULL,
	"confirmed_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"cancelled_at" timestamp with time zone,
	"expired_at" timestamp with time zone,
	CONSTRAINT "orders_code_check" CHECK (length(btrim("merchant"."orders"."code")) > 0),
	CONSTRAINT "orders_money_check" CHECK ("merchant"."orders"."subtotal_vnd" >= 0 AND "merchant"."orders"."shipping_fee_vnd" BETWEEN 0 AND 1000000000 AND "merchant"."orders"."total_vnd" = "merchant"."orders"."subtotal_vnd" + "merchant"."orders"."shipping_fee_vnd" AND "merchant"."orders"."total_vnd" > 0),
	CONSTRAINT "orders_method_check" CHECK ("merchant"."orders"."payment_method" = 'ONLINE_MOCK'),
	CONSTRAINT "orders_status_check" CHECK ("merchant"."orders"."status" IN ('AWAITING_PAYMENT', 'AWAITING_CONFIRMATION', 'CONFIRMED', 'PROCESSING', 'IN_FULFILLMENT', 'DELIVERY_EXCEPTION', 'COMPLETED', 'CANCELLED', 'EXPIRED')),
	CONSTRAINT "orders_version_check" CHECK ("merchant"."orders"."version" > 0),
	CONSTRAINT "orders_deadline_check" CHECK ("merchant"."orders"."payment_deadline" = "merchant"."orders"."created_at" + interval '15 minutes')
);
--> statement-breakpoint
CREATE TABLE "merchant"."payment_obligations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"order_id" uuid NOT NULL,
	"amount_vnd" bigint NOT NULL,
	"currency" text DEFAULT 'VND' NOT NULL,
	"status" text DEFAULT 'UNPAID' NOT NULL,
	"settling_receipt_id" uuid,
	"version" bigint DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payment_obligations_amount_check" CHECK ("merchant"."payment_obligations"."amount_vnd" > 0 AND "merchant"."payment_obligations"."currency" = 'VND'),
	CONSTRAINT "payment_obligations_status_check" CHECK (("merchant"."payment_obligations"."status" = 'UNPAID' AND "merchant"."payment_obligations"."settling_receipt_id" IS NULL) OR ("merchant"."payment_obligations"."status" = 'SETTLED' AND "merchant"."payment_obligations"."settling_receipt_id" IS NOT NULL)),
	CONSTRAINT "payment_obligations_version_check" CHECK ("merchant"."payment_obligations"."version" > 0)
);
--> statement-breakpoint
CREATE TABLE "merchant"."reservations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"order_line_id" uuid NOT NULL,
	"quantity" integer NOT NULL,
	"status" text DEFAULT 'ACTIVE' NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"version" bigint DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "reservations_quantity_check" CHECK ("merchant"."reservations"."quantity" BETWEEN 1 AND 99),
	CONSTRAINT "reservations_status_check" CHECK ("merchant"."reservations"."status" IN ('ACTIVE', 'RELEASED', 'CONSUMED')),
	CONSTRAINT "reservations_version_check" CHECK ("merchant"."reservations"."version" > 0)
);
--> statement-breakpoint
CREATE TABLE "merchant"."store_settings" (
	"id" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"locality" varchar(120) NOT NULL,
	"shipping_fee_vnd" bigint NOT NULL,
	"free_shipping_threshold_vnd" bigint,
	"version" bigint DEFAULT 1 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "store_settings_singleton_check" CHECK ("merchant"."store_settings"."id"),
	CONSTRAINT "store_settings_locality_check" CHECK (length(btrim("merchant"."store_settings"."locality")) > 0),
	CONSTRAINT "store_settings_fee_check" CHECK ("merchant"."store_settings"."shipping_fee_vnd" BETWEEN 0 AND 1000000000),
	CONSTRAINT "store_settings_threshold_check" CHECK ("merchant"."store_settings"."free_shipping_threshold_vnd" IS NULL OR "merchant"."store_settings"."free_shipping_threshold_vnd" >= 0),
	CONSTRAINT "store_settings_version_check" CHECK ("merchant"."store_settings"."version" > 0)
);
--> statement-breakpoint
ALTER TABLE "merchant"."change_journal" DROP CONSTRAINT "change_journal_entity_check";--> statement-breakpoint
ALTER TABLE "merchant"."checkout_quotes" ADD CONSTRAINT "checkout_quotes_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "merchant"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "merchant"."checkout_quotes" ADD CONSTRAINT "checkout_quotes_cart_id_carts_id_fk" FOREIGN KEY ("cart_id") REFERENCES "merchant"."carts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "merchant"."checkout_quotes" ADD CONSTRAINT "checkout_quotes_address_id_addresses_id_fk" FOREIGN KEY ("address_id") REFERENCES "merchant"."addresses"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "merchant"."order_lines" ADD CONSTRAINT "order_lines_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "merchant"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "merchant"."order_lines" ADD CONSTRAINT "order_lines_sku_id_skus_id_fk" FOREIGN KEY ("sku_id") REFERENCES "merchant"."skus"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "merchant"."order_lines" ADD CONSTRAINT "order_lines_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "merchant"."products"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "merchant"."order_lines" ADD CONSTRAINT "order_lines_category_id_categories_id_fk" FOREIGN KEY ("category_id") REFERENCES "merchant"."categories"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "merchant"."orders" ADD CONSTRAINT "orders_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "merchant"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "merchant"."orders" ADD CONSTRAINT "orders_quote_id_checkout_quotes_id_fk" FOREIGN KEY ("quote_id") REFERENCES "merchant"."checkout_quotes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "merchant"."payment_obligations" ADD CONSTRAINT "payment_obligations_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "merchant"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "merchant"."reservations" ADD CONSTRAINT "reservations_order_line_id_order_lines_id_fk" FOREIGN KEY ("order_line_id") REFERENCES "merchant"."order_lines"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "checkout_quotes_account_idx" ON "merchant"."checkout_quotes" USING btree ("account_id","issued_at");--> statement-breakpoint
CREATE UNIQUE INDEX "order_lines_order_sku_uidx" ON "merchant"."order_lines" USING btree ("order_id","sku_id");--> statement-breakpoint
CREATE UNIQUE INDEX "orders_code_uidx" ON "merchant"."orders" USING btree ("code");--> statement-breakpoint
CREATE UNIQUE INDEX "orders_quote_uidx" ON "merchant"."orders" USING btree ("quote_id");--> statement-breakpoint
CREATE INDEX "orders_account_created_idx" ON "merchant"."orders" USING btree ("account_id","created_at","id");--> statement-breakpoint
CREATE INDEX "orders_status_created_idx" ON "merchant"."orders" USING btree ("status","created_at","id");--> statement-breakpoint
CREATE INDEX "orders_deadline_idx" ON "merchant"."orders" USING btree ("payment_deadline") WHERE "merchant"."orders"."status" = 'AWAITING_PAYMENT';--> statement-breakpoint
CREATE UNIQUE INDEX "payment_obligations_order_uidx" ON "merchant"."payment_obligations" USING btree ("order_id");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_obligations_receipt_uidx" ON "merchant"."payment_obligations" USING btree ("settling_receipt_id");--> statement-breakpoint
CREATE UNIQUE INDEX "reservations_line_uidx" ON "merchant"."reservations" USING btree ("order_line_id");--> statement-breakpoint
CREATE INDEX "reservations_expiry_idx" ON "merchant"."reservations" USING btree ("expires_at") WHERE "merchant"."reservations"."status" = 'ACTIVE';--> statement-breakpoint
ALTER TABLE "merchant"."change_journal" ADD CONSTRAINT "change_journal_entity_check" CHECK ("merchant"."change_journal"."entity" IN ('customer', 'category', 'product', 'sku', 'inventory_balance', 'stock_movement', 'order', 'order_line') AND "merchant"."change_journal"."op" = 'upsert' AND "merchant"."change_journal"."entity_key" = ("merchant"."change_journal"."entity_key"::uuid)::text);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON merchant.store_settings TO merchant_runtime;
--> statement-breakpoint
GRANT SELECT, INSERT ON merchant.checkout_quotes, merchant.order_lines TO merchant_runtime;
--> statement-breakpoint
GRANT SELECT, INSERT ON merchant.orders, merchant.payment_obligations, merchant.reservations TO merchant_runtime;
--> statement-breakpoint
GRANT UPDATE (status, version, updated_at, confirmed_at, completed_at, cancelled_at, expired_at) ON merchant.orders TO merchant_runtime;
--> statement-breakpoint
GRANT UPDATE (status, settling_receipt_id, version, updated_at) ON merchant.payment_obligations TO merchant_runtime;
--> statement-breakpoint
GRANT UPDATE (status, version, updated_at) ON merchant.reservations TO merchant_runtime;
--> statement-breakpoint
CREATE VIEW merchant.order_projection AS
  SELECT id, account_id, status, payment_method, subtotal_vnd, shipping_fee_vnd, total_vnd,
         version, created_at, updated_at, payment_deadline, confirmed_at, completed_at, cancelled_at, expired_at
  FROM merchant.orders;
--> statement-breakpoint
CREATE VIEW merchant.order_line_projection AS
  SELECT id, order_id, sku_id, product_id, category_id, quantity, unit_price_vnd, line_total_vnd
  FROM merchant.order_lines;
--> statement-breakpoint
GRANT SELECT ON merchant.order_projection, merchant.order_line_projection TO merchant_extractor;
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
       OR e->>'entity' NOT IN ('customer', 'category', 'product', 'sku', 'inventory_balance', 'stock_movement', 'order', 'order_line')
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