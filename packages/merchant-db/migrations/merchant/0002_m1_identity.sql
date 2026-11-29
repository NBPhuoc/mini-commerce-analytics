CREATE TABLE "merchant"."account_roles" (
	"account_id" uuid NOT NULL,
	"role_code" text NOT NULL,
	"granted_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "account_roles_account_id_role_code_pk" PRIMARY KEY("account_id","role_code")
);
--> statement-breakpoint
CREATE TABLE "merchant"."accounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"email_normalized" varchar(254) NOT NULL,
	"password_hash" text NOT NULL,
	"display_name" varchar(120) NOT NULL,
	"status" text DEFAULT 'ACTIVE' NOT NULL,
	"authz_version" bigint DEFAULT 1 NOT NULL,
	"version" bigint DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "accounts_email_normalized_check" CHECK ("merchant"."accounts"."email_normalized" = lower(btrim("merchant"."accounts"."email_normalized")) AND length("merchant"."accounts"."email_normalized") > 0),
	CONSTRAINT "accounts_status_check" CHECK ("merchant"."accounts"."status" IN ('ACTIVE', 'LOCKED', 'DISABLED')),
	CONSTRAINT "accounts_versions_check" CHECK ("merchant"."accounts"."authz_version" > 0 AND "merchant"."accounts"."version" > 0)
);
--> statement-breakpoint
CREATE TABLE "merchant"."addresses" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" uuid NOT NULL,
	"recipient" varchar(120) NOT NULL,
	"phone" varchar(16) NOT NULL,
	"locality" varchar(120) NOT NULL,
	"detail" varchar(500) NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"version" bigint DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "addresses_version_check" CHECK ("merchant"."addresses"."version" > 0)
);
--> statement-breakpoint
CREATE TABLE "merchant"."admin_guard" (
	"id" boolean PRIMARY KEY DEFAULT true NOT NULL,
	CONSTRAINT "admin_guard_singleton_check" CHECK ("merchant"."admin_guard"."id")
);
--> statement-breakpoint
CREATE TABLE "merchant"."audit_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"actor_id" uuid,
	"service_id" text,
	"action" text NOT NULL,
	"entity_type" text NOT NULL,
	"entity_id" uuid NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"before_state" text,
	"after_state" text,
	"reason" varchar(500),
	"outcome" text NOT NULL,
	"correlation_id" uuid NOT NULL,
	CONSTRAINT "audit_events_actor_check" CHECK (("merchant"."audit_events"."actor_id" IS NOT NULL) <> ("merchant"."audit_events"."service_id" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "merchant"."refresh_tokens" (
	"digest" text PRIMARY KEY NOT NULL,
	"session_id" uuid NOT NULL,
	"issued_at" timestamp with time zone DEFAULT now() NOT NULL,
	"consumed_at" timestamp with time zone,
	CONSTRAINT "refresh_tokens_digest_check" CHECK ("merchant"."refresh_tokens"."digest" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "merchant"."reset_tokens" (
	"digest" text PRIMARY KEY NOT NULL,
	"account_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	CONSTRAINT "reset_tokens_digest_check" CHECK ("merchant"."reset_tokens"."digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "reset_tokens_expiry_check" CHECK ("merchant"."reset_tokens"."expires_at" > "merchant"."reset_tokens"."created_at" AND "merchant"."reset_tokens"."expires_at" <= "merchant"."reset_tokens"."created_at" + interval '30 minutes')
);
--> statement-breakpoint
CREATE TABLE "merchant"."roles" (
	"code" text PRIMARY KEY NOT NULL,
	CONSTRAINT "roles_code_check" CHECK ("merchant"."roles"."code" IN ('CUSTOMER', 'OPERATOR', 'ADMIN', 'ANALYST', 'DATA_OPERATOR'))
);
--> statement-breakpoint
CREATE TABLE "merchant"."sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" uuid NOT NULL,
	"family_id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"version" bigint DEFAULT 1 NOT NULL,
	CONSTRAINT "sessions_expiry_check" CHECK ("merchant"."sessions"."expires_at" > "merchant"."sessions"."created_at" AND "merchant"."sessions"."expires_at" <= "merchant"."sessions"."created_at" + interval '7 days'),
	CONSTRAINT "sessions_version_check" CHECK ("merchant"."sessions"."version" > 0)
);
--> statement-breakpoint
ALTER TABLE "merchant"."account_roles" ADD CONSTRAINT "account_roles_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "merchant"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "merchant"."account_roles" ADD CONSTRAINT "account_roles_role_code_roles_code_fk" FOREIGN KEY ("role_code") REFERENCES "merchant"."roles"("code") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "merchant"."addresses" ADD CONSTRAINT "addresses_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "merchant"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "merchant"."refresh_tokens" ADD CONSTRAINT "refresh_tokens_session_id_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "merchant"."sessions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "merchant"."reset_tokens" ADD CONSTRAINT "reset_tokens_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "merchant"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "merchant"."sessions" ADD CONSTRAINT "sessions_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "merchant"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "account_roles_role_idx" ON "merchant"."account_roles" USING btree ("role_code","account_id");--> statement-breakpoint
CREATE UNIQUE INDEX "accounts_email_normalized_uidx" ON "merchant"."accounts" USING btree ("email_normalized");--> statement-breakpoint
CREATE INDEX "addresses_account_idx" ON "merchant"."addresses" USING btree ("account_id");--> statement-breakpoint
CREATE UNIQUE INDEX "addresses_active_default_uidx" ON "merchant"."addresses" USING btree ("account_id") WHERE "merchant"."addresses"."is_default" AND "merchant"."addresses"."active";--> statement-breakpoint
CREATE INDEX "audit_events_entity_idx" ON "merchant"."audit_events" USING btree ("entity_type","entity_id","occurred_at");--> statement-breakpoint
CREATE UNIQUE INDEX "refresh_tokens_current_session_uidx" ON "merchant"."refresh_tokens" USING btree ("session_id") WHERE "merchant"."refresh_tokens"."consumed_at" IS NULL;--> statement-breakpoint
CREATE INDEX "reset_tokens_account_idx" ON "merchant"."reset_tokens" USING btree ("account_id");--> statement-breakpoint
CREATE INDEX "reset_tokens_expiry_idx" ON "merchant"."reset_tokens" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "sessions_family_uidx" ON "merchant"."sessions" USING btree ("family_id");--> statement-breakpoint
CREATE INDEX "sessions_account_revoked_idx" ON "merchant"."sessions" USING btree ("account_id","revoked_at");
--> statement-breakpoint
INSERT INTO merchant.roles (code) VALUES ('CUSTOMER'), ('OPERATOR'), ('ADMIN'), ('ANALYST'), ('DATA_OPERATOR');
--> statement-breakpoint
INSERT INTO merchant.admin_guard (id) VALUES (true);
--> statement-breakpoint
GRANT SELECT ON merchant.roles TO merchant_runtime;
--> statement-breakpoint
GRANT SELECT, UPDATE (id) ON merchant.admin_guard TO merchant_runtime;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON merchant.accounts, merchant.sessions, merchant.refresh_tokens, merchant.reset_tokens, merchant.addresses TO merchant_runtime;
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON merchant.account_roles TO merchant_runtime;
--> statement-breakpoint
GRANT SELECT, INSERT ON merchant.audit_events TO merchant_runtime;