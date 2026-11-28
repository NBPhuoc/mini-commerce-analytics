CREATE TABLE "merchant"."reset_deliveries" (
	"id" uuid PRIMARY KEY NOT NULL,
	"reset_digest" text NOT NULL,
	"account_id" uuid NOT NULL,
	"ciphertext" text,
	"nonce" text,
	"auth_tag" text,
	"key_id" text,
	"expires_at" timestamp with time zone NOT NULL,
	"status" text DEFAULT 'PENDING' NOT NULL,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_id" uuid,
	"lease_until" timestamp with time zone,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "reset_deliveries_status_check" CHECK ("merchant"."reset_deliveries"."status" IN ('PENDING', 'SENT', 'FAILED', 'UNKNOWN')),
	CONSTRAINT "reset_deliveries_secret_check" CHECK (("merchant"."reset_deliveries"."ciphertext" IS NULL AND "merchant"."reset_deliveries"."nonce" IS NULL AND "merchant"."reset_deliveries"."auth_tag" IS NULL AND "merchant"."reset_deliveries"."key_id" IS NULL) OR ("merchant"."reset_deliveries"."ciphertext" IS NOT NULL AND "merchant"."reset_deliveries"."ciphertext" <> '' AND "merchant"."reset_deliveries"."nonce" IS NOT NULL AND "merchant"."reset_deliveries"."nonce" ~ '^[0-9a-f]{24}$' AND "merchant"."reset_deliveries"."auth_tag" IS NOT NULL AND "merchant"."reset_deliveries"."auth_tag" ~ '^[0-9a-f]{32}$' AND "merchant"."reset_deliveries"."key_id" IS NOT NULL AND "merchant"."reset_deliveries"."key_id" = 'local-v1')),
	CONSTRAINT "reset_deliveries_terminal_secret_check" CHECK ("merchant"."reset_deliveries"."status" NOT IN ('SENT', 'UNKNOWN') OR "merchant"."reset_deliveries"."ciphertext" IS NULL),
	CONSTRAINT "reset_deliveries_lease_check" CHECK (("merchant"."reset_deliveries"."lease_id" IS NULL AND "merchant"."reset_deliveries"."lease_until" IS NULL) OR ("merchant"."reset_deliveries"."status" = 'PENDING' AND "merchant"."reset_deliveries"."lease_id" IS NOT NULL AND "merchant"."reset_deliveries"."lease_until" IS NOT NULL)),
	CONSTRAINT "reset_deliveries_attempt_count_check" CHECK ("merchant"."reset_deliveries"."attempt_count" >= 0),
	CONSTRAINT "reset_deliveries_expiry_check" CHECK ("merchant"."reset_deliveries"."expires_at" > "merchant"."reset_deliveries"."created_at" AND "merchant"."reset_deliveries"."expires_at" <= "merchant"."reset_deliveries"."created_at" + interval '30 minutes')
);
--> statement-breakpoint
CREATE TABLE "merchant"."reset_delivery_attempts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"delivery_id" uuid NOT NULL,
	"attempt_number" integer NOT NULL,
	"status" text DEFAULT 'PENDING' NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "reset_delivery_attempts_status_check" CHECK (("merchant"."reset_delivery_attempts"."status" = 'PENDING' AND "merchant"."reset_delivery_attempts"."finished_at" IS NULL) OR ("merchant"."reset_delivery_attempts"."status" IN ('SENT', 'FAILED', 'UNKNOWN') AND "merchant"."reset_delivery_attempts"."finished_at" IS NOT NULL)),
	CONSTRAINT "reset_delivery_attempts_number_check" CHECK ("merchant"."reset_delivery_attempts"."attempt_number" > 0)
);
--> statement-breakpoint
ALTER TABLE "merchant"."reset_deliveries" ADD CONSTRAINT "reset_deliveries_reset_digest_reset_tokens_digest_fk" FOREIGN KEY ("reset_digest") REFERENCES "merchant"."reset_tokens"("digest") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "merchant"."reset_deliveries" ADD CONSTRAINT "reset_deliveries_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "merchant"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "merchant"."reset_delivery_attempts" ADD CONSTRAINT "reset_delivery_attempts_delivery_id_reset_deliveries_id_fk" FOREIGN KEY ("delivery_id") REFERENCES "merchant"."reset_deliveries"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "reset_deliveries_digest_uidx" ON "merchant"."reset_deliveries" USING btree ("reset_digest");--> statement-breakpoint
CREATE INDEX "reset_deliveries_due_idx" ON "merchant"."reset_deliveries" USING btree ("available_at","id") WHERE "merchant"."reset_deliveries"."status" IN ('PENDING', 'FAILED');--> statement-breakpoint
CREATE UNIQUE INDEX "reset_delivery_attempts_number_uidx" ON "merchant"."reset_delivery_attempts" USING btree ("delivery_id","attempt_number");--> statement-breakpoint
CREATE UNIQUE INDEX "reset_delivery_attempts_unresolved_uidx" ON "merchant"."reset_delivery_attempts" USING btree ("delivery_id") WHERE "merchant"."reset_delivery_attempts"."status" IN ('PENDING', 'UNKNOWN', 'SENT');--> statement-breakpoint
GRANT SELECT, INSERT ON merchant.reset_deliveries, merchant.reset_delivery_attempts TO merchant_runtime;
GRANT UPDATE (status, available_at, lease_id, lease_until, attempt_count, updated_at, ciphertext, nonce, auth_tag, key_id) ON merchant.reset_deliveries TO merchant_runtime;
GRANT UPDATE (status, finished_at) ON merchant.reset_delivery_attempts TO merchant_runtime;