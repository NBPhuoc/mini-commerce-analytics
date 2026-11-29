-- S10 canonical form is checked before the JSONB uniqueness constraint.
CREATE FUNCTION merchant.canonical_sku_attributes(value jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog AS $$
  SELECT CASE WHEN jsonb_typeof(value) <> 'object' THEN false ELSE
    (SELECT count(*) <= 10 AND coalesce(bool_and(
      length(key) BETWEEN 1 AND 64 AND key = lower(btrim(normalize(key, NFC)))
      AND jsonb_typeof(val) = 'string'
      AND length(val #>> '{}') BETWEEN 1 AND 64
      AND (val #>> '{}') = lower(btrim(normalize(val #>> '{}', NFC)))
      AND key !~ '[[:cntrl:]]' AND (val #>> '{}') !~ '[[:cntrl:]]'
    ), true) FROM jsonb_each(value) AS e(key, val)) END;
$$;
--> statement-breakpoint
CREATE TABLE merchant.categories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name varchar(120) NOT NULL,
  status text NOT NULL DEFAULT 'ACTIVE', version bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT categories_name_check CHECK (length(btrim(name)) > 0),
  CONSTRAINT categories_status_check CHECK (status IN ('ACTIVE', 'INACTIVE')),
  CONSTRAINT categories_version_check CHECK (version > 0)
);
--> statement-breakpoint
CREATE TABLE merchant.products (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), category_id uuid NOT NULL REFERENCES merchant.categories(id),
  name varchar(200) NOT NULL, description varchar(5000) NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'DRAFT', version bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT products_name_check CHECK (length(btrim(name)) > 0),
  CONSTRAINT products_status_check CHECK (status IN ('DRAFT', 'ACTIVE', 'INACTIVE', 'ARCHIVED')),
  CONSTRAINT products_version_check CHECK (version > 0)
);
--> statement-breakpoint
CREATE INDEX products_catalog_idx ON merchant.products (status, category_id, created_at, id);
--> statement-breakpoint
CREATE TABLE merchant.skus (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), product_id uuid NOT NULL REFERENCES merchant.products(id),
  code varchar(64) NOT NULL, attributes jsonb NOT NULL, price_vnd bigint NOT NULL,
  status text NOT NULL DEFAULT 'ACTIVE', low_stock_threshold integer,
  version bigint NOT NULL DEFAULT 1, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT skus_code_check CHECK (code ~ '^[A-Z0-9_-]{1,64}$'),
  CONSTRAINT skus_attributes_check CHECK (merchant.canonical_sku_attributes(attributes)),
  CONSTRAINT skus_price_check CHECK (price_vnd BETWEEN 0 AND 1000000000),
  CONSTRAINT skus_status_check CHECK (status IN ('ACTIVE', 'INACTIVE', 'ARCHIVED')),
  CONSTRAINT skus_threshold_check CHECK (low_stock_threshold IS NULL OR low_stock_threshold >= 0),
  CONSTRAINT skus_version_check CHECK (version > 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX skus_code_uidx ON merchant.skus(code);
--> statement-breakpoint
CREATE UNIQUE INDEX skus_product_attributes_uidx ON merchant.skus(product_id, attributes);
--> statement-breakpoint
CREATE TABLE merchant.product_images (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), product_id uuid NOT NULL REFERENCES merchant.products(id),
  object_key text NOT NULL, position integer NOT NULL, content_type text NOT NULL, size_bytes integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT product_images_key_check CHECK (length(btrim(object_key)) > 0),
  CONSTRAINT product_images_position_check CHECK (position BETWEEN 0 AND 7),
  CONSTRAINT product_images_content_type_check CHECK (content_type IN ('image/jpeg', 'image/png', 'image/webp')),
  CONSTRAINT product_images_size_check CHECK (size_bytes BETWEEN 1 AND 5242880)
);
--> statement-breakpoint
CREATE UNIQUE INDEX product_images_product_position_uidx ON merchant.product_images(product_id, position);
--> statement-breakpoint
CREATE UNIQUE INDEX product_images_object_key_uidx ON merchant.product_images(object_key);
--> statement-breakpoint
CREATE TABLE merchant.inventory_balances (
  sku_id uuid PRIMARY KEY REFERENCES merchant.skus(id), physical integer NOT NULL DEFAULT 0,
  reserved integer NOT NULL DEFAULT 0, version bigint NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT inventory_balances_quantities_check CHECK (physical >= reserved AND reserved >= 0),
  CONSTRAINT inventory_balances_version_check CHECK (version > 0)
);
--> statement-breakpoint
CREATE TABLE merchant.stock_movements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), sku_id uuid NOT NULL REFERENCES merchant.skus(id),
  effect_type text NOT NULL, effect_ref uuid NOT NULL, delta_physical integer NOT NULL, delta_reserved integer NOT NULL,
  physical_after integer NOT NULL, reserved_after integer NOT NULL, balance_version bigint NOT NULL,
  actor_id uuid NOT NULL, reason varchar(500) NOT NULL, correlation_id uuid NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT stock_movements_effect_type_check CHECK (effect_type ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  CONSTRAINT stock_movements_reason_check CHECK (length(btrim(reason)) > 0),
  CONSTRAINT stock_movements_after_check CHECK (physical_after >= reserved_after AND reserved_after >= 0 AND balance_version > 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX stock_movements_effect_uidx ON merchant.stock_movements(effect_type, effect_ref, sku_id);
--> statement-breakpoint
CREATE INDEX stock_movements_sku_time_idx ON merchant.stock_movements(sku_id, occurred_at, id);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON merchant.categories, merchant.products, merchant.skus, merchant.inventory_balances TO merchant_runtime;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON merchant.product_images TO merchant_runtime;
--> statement-breakpoint
GRANT SELECT, INSERT ON merchant.stock_movements TO merchant_runtime;
--> statement-breakpoint
CREATE VIEW merchant.category_projection AS SELECT id, status, version, created_at, updated_at FROM merchant.categories;
--> statement-breakpoint
CREATE VIEW merchant.product_projection AS SELECT id, category_id, status, version, created_at, updated_at FROM merchant.products;
--> statement-breakpoint
CREATE VIEW merchant.sku_projection AS SELECT id, product_id, price_vnd, status, version, created_at, updated_at FROM merchant.skus;
--> statement-breakpoint
CREATE VIEW merchant.inventory_balance_projection AS SELECT sku_id, physical, reserved, physical - reserved AS available, version, updated_at FROM merchant.inventory_balances;
--> statement-breakpoint
CREATE VIEW merchant.stock_movement_projection AS SELECT id, sku_id, effect_type, effect_ref, delta_physical, delta_reserved, physical_after, reserved_after, balance_version, occurred_at FROM merchant.stock_movements;
--> statement-breakpoint
GRANT SELECT ON merchant.category_projection, merchant.product_projection, merchant.sku_projection, merchant.inventory_balance_projection, merchant.stock_movement_projection TO merchant_extractor;
--> statement-breakpoint
ALTER TABLE merchant.change_journal DROP CONSTRAINT change_journal_entity_check;
--> statement-breakpoint
ALTER TABLE merchant.change_journal ADD CONSTRAINT change_journal_entity_check CHECK (
  entity IN ('customer', 'category', 'product', 'sku', 'inventory_balance', 'stock_movement')
  AND op = 'upsert' AND entity_key = (entity_key::uuid)::text
);
--> statement-breakpoint
ALTER TABLE merchant.change_revision ADD COLUMN last_transaction text;
--> statement-breakpoint
CREATE FUNCTION merchant.record_changes(entries jsonb) RETURNS bigint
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
       OR e->>'entity' NOT IN ('customer', 'category', 'product', 'sku', 'inventory_balance', 'stock_movement')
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
--> statement-breakpoint
REVOKE ALL ON FUNCTION merchant.record_changes(jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION merchant.record_changes(jsonb) TO merchant_runtime;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION merchant.record_change(entity text, entity_key text, version bigint, op text)
RETURNS bigint LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT merchant.record_changes(jsonb_build_array(jsonb_build_object('entity', entity, 'entity_key', entity_key, 'version', version, 'op', op)));
$$;
