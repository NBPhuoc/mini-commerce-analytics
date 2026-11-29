CREATE TABLE "merchant"."change_journal" (
	"revision" bigint NOT NULL,
	"entity" text NOT NULL,
	"entity_key" text NOT NULL,
	"version" bigint NOT NULL,
	"op" text NOT NULL,
	CONSTRAINT "change_journal_revision_entity_entity_key_pk" PRIMARY KEY("revision","entity","entity_key"),
	CONSTRAINT "change_journal_revision_check" CHECK ("merchant"."change_journal"."revision" > 0),
	CONSTRAINT "change_journal_version_check" CHECK ("merchant"."change_journal"."version" > 0),
	CONSTRAINT "change_journal_entity_check" CHECK ("merchant"."change_journal"."entity" = 'customer' AND "merchant"."change_journal"."op" = 'upsert' AND "merchant"."change_journal"."entity_key" = ("merchant"."change_journal"."entity_key"::uuid)::text)
);
--> statement-breakpoint
CREATE TABLE "merchant"."change_revision" (
	"id" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"revision" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "change_revision_singleton_check" CHECK ("merchant"."change_revision"."id"),
	CONSTRAINT "change_revision_nonnegative_check" CHECK ("merchant"."change_revision"."revision" >= 0)
);
--> statement-breakpoint
CREATE TABLE "merchant"."operation_keys" (
	"actor_id" uuid NOT NULL,
	"action" text NOT NULL,
	"key" uuid NOT NULL,
	"fingerprint" text NOT NULL,
	"outcome" text NOT NULL,
	"result_ref" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "operation_keys_actor_id_action_key_pk" PRIMARY KEY("actor_id","action","key"),
	CONSTRAINT "operation_keys_action_check" CHECK (length(btrim("merchant"."operation_keys"."action")) > 0),
	CONSTRAINT "operation_keys_fingerprint_check" CHECK ("merchant"."operation_keys"."fingerprint" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "operation_keys_result_check" CHECK (length(btrim("merchant"."operation_keys"."outcome")) > 0)
);
--> statement-breakpoint
INSERT INTO merchant.change_revision (id, revision) VALUES (true, 0);
--> statement-breakpoint
CREATE FUNCTION merchant.record_change(entity text, entity_key text, version bigint, op text)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  next_revision bigint;
BEGIN
  IF entity IS DISTINCT FROM 'customer' OR op IS DISTINCT FROM 'upsert'
     OR entity_key IS NULL OR version IS NULL OR version <= 0 THEN
    RAISE EXCEPTION 'invalid change';
  END IF;
  IF entity_key <> (entity_key::uuid)::text THEN
    RAISE EXCEPTION 'invalid change key';
  END IF;
  UPDATE merchant.change_revision SET revision = revision + 1
    WHERE id = true RETURNING revision INTO next_revision;
  IF next_revision IS NULL THEN
    RAISE EXCEPTION 'change revision allocator unavailable';
  END IF;
  INSERT INTO merchant.change_journal (revision, entity, entity_key, version, op)
    VALUES (next_revision, entity, entity_key, version, op);
  RETURN next_revision;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION merchant.record_change(text, text, bigint, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION merchant.record_change(text, text, bigint, text) TO merchant_runtime;
--> statement-breakpoint
GRANT SELECT, INSERT ON merchant.operation_keys TO merchant_runtime;
--> statement-breakpoint
CREATE VIEW merchant.customer_projection AS
  SELECT a.id, a.created_at AS registered_at, a.status, a.version
  FROM merchant.accounts AS a
  WHERE EXISTS (
    SELECT 1 FROM merchant.account_roles AS r
    WHERE r.account_id = a.id AND r.role_code = 'CUSTOMER'
  );
--> statement-breakpoint
CREATE VIEW merchant.change_journal_projection AS
  SELECT revision, entity, entity_key, version, op FROM merchant.change_journal;
--> statement-breakpoint
GRANT SELECT ON merchant.customer_projection, merchant.change_journal_projection TO merchant_extractor;
--> statement-breakpoint
-- Existing 0002 customers enter the initial source stream atomically.
DO $$
DECLARE
  initial_revision bigint;
BEGIN
  IF EXISTS (SELECT 1 FROM merchant.customer_projection) THEN
    UPDATE merchant.change_revision SET revision = revision + 1
      WHERE id = true RETURNING revision INTO initial_revision;
    IF initial_revision IS NULL THEN
      RAISE EXCEPTION 'change revision allocator unavailable';
    END IF;
    INSERT INTO merchant.change_journal (revision, entity, entity_key, version, op)
      SELECT initial_revision, 'customer', id::text, version, 'upsert'
      FROM merchant.customer_projection;
  END IF;
END;
$$;
