CREATE TABLE "merchant"."cart_lines" (
	"cart_id" uuid NOT NULL,
	"sku_id" uuid NOT NULL,
	"slot" integer NOT NULL,
	"quantity" integer NOT NULL,
	"observed_price_vnd" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cart_lines_cart_id_sku_id_pk" PRIMARY KEY("cart_id","sku_id"),
	CONSTRAINT "cart_lines_slot_check" CHECK ("merchant"."cart_lines"."slot" BETWEEN 1 AND 50),
	CONSTRAINT "cart_lines_quantity_check" CHECK ("merchant"."cart_lines"."quantity" BETWEEN 1 AND 99),
	CONSTRAINT "cart_lines_price_check" CHECK ("merchant"."cart_lines"."observed_price_vnd" BETWEEN 0 AND 1000000000)
);
--> statement-breakpoint
CREATE TABLE "merchant"."cart_merge_conflicts" (
	"merge_id" uuid NOT NULL,
	"sku_id" uuid NOT NULL,
	"guest_quantity" integer NOT NULL,
	"customer_quantity" integer NOT NULL,
	"guest_price_vnd" bigint NOT NULL,
	"customer_price_vnd" bigint,
	"current_price_vnd" bigint NOT NULL,
	"line_limit" boolean DEFAULT false NOT NULL,
	"quantity_limit" boolean DEFAULT false NOT NULL,
	"unavailable" boolean DEFAULT false NOT NULL,
	"price_changed" boolean DEFAULT false NOT NULL,
	"resolution" text,
	"resolved_at" timestamp with time zone,
	CONSTRAINT "cart_merge_conflicts_merge_id_sku_id_pk" PRIMARY KEY("merge_id","sku_id"),
	CONSTRAINT "cart_merge_conflicts_quantities_check" CHECK ("merchant"."cart_merge_conflicts"."guest_quantity" BETWEEN 1 AND 99 AND "merchant"."cart_merge_conflicts"."customer_quantity" BETWEEN 0 AND 99),
	CONSTRAINT "cart_merge_conflicts_prices_check" CHECK ("merchant"."cart_merge_conflicts"."guest_price_vnd" BETWEEN 0 AND 1000000000 AND "merchant"."cart_merge_conflicts"."current_price_vnd" BETWEEN 0 AND 1000000000 AND (("merchant"."cart_merge_conflicts"."customer_quantity" = 0 AND "merchant"."cart_merge_conflicts"."customer_price_vnd" IS NULL) OR ("merchant"."cart_merge_conflicts"."customer_quantity" > 0 AND "merchant"."cart_merge_conflicts"."customer_price_vnd" IS NOT NULL AND "merchant"."cart_merge_conflicts"."customer_price_vnd" BETWEEN 0 AND 1000000000))),
	CONSTRAINT "cart_merge_conflicts_reason_check" CHECK ("merchant"."cart_merge_conflicts"."line_limit" OR "merchant"."cart_merge_conflicts"."quantity_limit" OR "merchant"."cart_merge_conflicts"."unavailable" OR "merchant"."cart_merge_conflicts"."price_changed"),
	CONSTRAINT "cart_merge_conflicts_resolution_check" CHECK (("merchant"."cart_merge_conflicts"."resolution" IS NULL AND "merchant"."cart_merge_conflicts"."resolved_at" IS NULL) OR ("merchant"."cart_merge_conflicts"."resolution" IS NOT NULL AND "merchant"."cart_merge_conflicts"."resolution" IN ('RESOLVED', 'DISCARDED') AND "merchant"."cart_merge_conflicts"."resolved_at" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "merchant"."cart_merges" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"guest_cart_id" uuid NOT NULL,
	"guest_version" bigint NOT NULL,
	"account_id" uuid NOT NULL,
	"customer_cart_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cart_merges_version_check" CHECK ("merchant"."cart_merges"."guest_version" > 0),
	CONSTRAINT "cart_merges_distinct_carts_check" CHECK ("merchant"."cart_merges"."guest_cart_id" <> "merchant"."cart_merges"."customer_cart_id")
);
--> statement-breakpoint
CREATE TABLE "merchant"."carts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" uuid,
	"guest_token_hash" text,
	"expires_at" timestamp with time zone,
	"consumed_at" timestamp with time zone,
	"version" bigint DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "carts_owner_check" CHECK (("merchant"."carts"."account_id" IS NOT NULL AND "merchant"."carts"."guest_token_hash" IS NULL AND "merchant"."carts"."expires_at" IS NULL AND "merchant"."carts"."consumed_at" IS NULL) OR ("merchant"."carts"."account_id" IS NULL AND "merchant"."carts"."guest_token_hash" IS NOT NULL AND "merchant"."carts"."guest_token_hash" ~ '^[0-9a-f]{64}$' AND "merchant"."carts"."expires_at" IS NOT NULL AND "merchant"."carts"."expires_at" > "merchant"."carts"."created_at" AND ("merchant"."carts"."consumed_at" IS NULL OR "merchant"."carts"."consumed_at" >= "merchant"."carts"."created_at"))),
	CONSTRAINT "carts_version_check" CHECK ("merchant"."carts"."version" > 0)
);
--> statement-breakpoint
ALTER TABLE "merchant"."cart_lines" ADD CONSTRAINT "cart_lines_cart_id_carts_id_fk" FOREIGN KEY ("cart_id") REFERENCES "merchant"."carts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "merchant"."cart_lines" ADD CONSTRAINT "cart_lines_sku_id_skus_id_fk" FOREIGN KEY ("sku_id") REFERENCES "merchant"."skus"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "merchant"."cart_merge_conflicts" ADD CONSTRAINT "cart_merge_conflicts_merge_id_cart_merges_id_fk" FOREIGN KEY ("merge_id") REFERENCES "merchant"."cart_merges"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "merchant"."cart_merge_conflicts" ADD CONSTRAINT "cart_merge_conflicts_sku_id_skus_id_fk" FOREIGN KEY ("sku_id") REFERENCES "merchant"."skus"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "merchant"."cart_merges" ADD CONSTRAINT "cart_merges_guest_cart_id_carts_id_fk" FOREIGN KEY ("guest_cart_id") REFERENCES "merchant"."carts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "merchant"."cart_merges" ADD CONSTRAINT "cart_merges_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "merchant"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "merchant"."cart_merges" ADD CONSTRAINT "cart_merges_customer_cart_id_carts_id_fk" FOREIGN KEY ("customer_cart_id") REFERENCES "merchant"."carts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "merchant"."carts" ADD CONSTRAINT "carts_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "merchant"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "cart_lines_cart_slot_uidx" ON "merchant"."cart_lines" USING btree ("cart_id","slot");--> statement-breakpoint
CREATE UNIQUE INDEX "cart_merges_guest_uidx" ON "merchant"."cart_merges" USING btree ("guest_cart_id");--> statement-breakpoint
CREATE INDEX "cart_merges_customer_idx" ON "merchant"."cart_merges" USING btree ("account_id","customer_cart_id");--> statement-breakpoint
CREATE UNIQUE INDEX "carts_account_uidx" ON "merchant"."carts" USING btree ("account_id");--> statement-breakpoint
CREATE UNIQUE INDEX "carts_guest_token_uidx" ON "merchant"."carts" USING btree ("guest_token_hash");
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON merchant.carts, merchant.cart_merges, merchant.cart_merge_conflicts TO merchant_runtime;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON merchant.cart_lines TO merchant_runtime;