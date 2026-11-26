-- M6 #17. Run only in an owner-created, disposable, freshly migrated and bootstrapped database.
-- See scale-seed.md. Existing demo bootstrap rows are preserved.
\set ON_ERROR_STOP on
\if :{?run_id}
\else
  \echo 'run_id is required'
  \quit 3
\endif
\if :{?password_hash}
\else
  \echo 'password_hash is required'
  \quit 3
\endif
\if :{?customer_count}
\else
  \set customer_count 10000
\endif
\if :{?sku_count}
\else
  \set sku_count 10000
\endif
\if :{?order_count}
\else
  \set order_count 100000
\endif

BEGIN;
SET LOCAL TIME ZONE 'UTC';
-- Variables are SQL-quoted by psql; never interpolate them as SQL syntax.
CREATE TEMP TABLE m6_config ON COMMIT DROP AS
SELECT :'run_id'::text AS run_id, :'password_hash'::text AS password_hash,
       :'customer_count'::text AS customers, :'sku_count'::text AS skus,
       :'order_count'::text AS orders, clock_timestamp() - interval '100 days' AS start_at;
DO $$
DECLARE t record; has_rows boolean;
BEGIN
  IF NOT EXISTS (SELECT FROM m6_config WHERE run_id ~ '^[0-9a-f]{24}$'
      AND current_database() = 'm6_fixture_' || run_id) THEN
    RAISE EXCEPTION 'database name must be m6_fixture_ followed by the exact 24-hex run_id';
  END IF;
  IF NOT EXISTS (SELECT FROM m6_config WHERE
      password_hash ~ '^\$argon2id\$v=19\$m=65536,t=3,p=1\$[A-Za-z0-9+/]{22}\$[A-Za-z0-9+/]{43}$'
      AND customers ~ '^[0-9]{1,5}$' AND skus ~ '^[0-9]{1,5}$' AND orders ~ '^[0-9]{1,6}$') THEN
    RAISE EXCEPTION 'invalid run_id, identity hash, or count syntax';
  END IF;
  IF EXISTS (SELECT FROM m6_config WHERE customers::int NOT BETWEEN 30 AND 10000
      OR skus::int NOT BETWEEN 1 AND 10000 OR orders::int NOT BETWEEN 1 AND 100000) THEN
    RAISE EXCEPTION 'counts outside fixture bounds';
  END IF;
  -- Only the exact demo bootstrap graph may exist in business tables.
  IF (SELECT count(*) FROM merchant.accounts) <> 2
     OR NOT EXISTS (SELECT FROM merchant.accounts WHERE email_normalized='m6-operator@example.test'
                    AND status='ACTIVE' AND display_name='Quản trị demo' AND version=1 AND authz_version=1)
     OR NOT EXISTS (SELECT FROM merchant.accounts WHERE id='00000000-0000-4000-8000-000000000002'
                    AND email_normalized='order-expiry@example.test' AND status='DISABLED'
                    AND password_hash='service-identity' AND display_name='Tác vụ hết hạn đơn'
                    AND version=1 AND authz_version=1)
     OR (SELECT count(*) FROM merchant.account_roles) <> 1
     OR NOT EXISTS (SELECT FROM merchant.account_roles r JOIN merchant.accounts a ON a.id=r.account_id
                    WHERE a.email_normalized='m6-operator@example.test' AND r.role_code='ADMIN')
     OR (SELECT count(*) FROM merchant.audit_events) <> 1
     OR NOT EXISTS (SELECT FROM merchant.audit_events e JOIN merchant.accounts a ON a.id=e.entity_id
                    WHERE a.email_normalized='m6-operator@example.test' AND e.actor_id IS NULL
                      AND e.service_id='demo-admin-bootstrap' AND e.action='AdminBootstrapped'
                      AND e.entity_type='account' AND e.outcome='SUCCEEDED'
                      AND e.before_state IS NULL AND e.after_state IS NULL AND e.reason IS NULL)
     OR (SELECT count(*) FROM merchant.store_settings) <> 1
     OR NOT EXISTS (SELECT FROM merchant.store_settings WHERE id AND locality='TP.HCM'
                    AND shipping_fee_vnd=20000 AND free_shipping_threshold_vnd IS NULL AND version=1) THEN
    RAISE EXCEPTION 'merchant demo bootstrap does not match the expected graph';
  END IF;
  FOR t IN SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='merchant' AND c.relkind IN ('r','p')
      AND c.relname NOT IN ('roles','admin_guard','change_revision','scaffold_items','__drizzle_migrations',
                            'accounts','account_roles','audit_events','store_settings')
  LOOP
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM merchant.%I)', t.relname) INTO has_rows;
    IF has_rows THEN
      RAISE EXCEPTION 'merchant business table % is not empty', t.relname;
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT FROM merchant.change_revision WHERE id AND revision=0) THEN
    RAISE EXCEPTION 'change revision is not fresh';
  END IF;
END $$;

CREATE TEMP TABLE m6_customers ON COMMIT DROP AS
SELECT n, gen_random_uuid() AS id, gen_random_uuid() AS address_id, gen_random_uuid() AS cart_id
FROM m6_config, generate_series(1, customers::int) n;
CREATE UNIQUE INDEX ON m6_customers(n);
CREATE TEMP TABLE m6_catalog ON COMMIT DROP AS SELECT gen_random_uuid() category_id;
CREATE TEMP TABLE m6_products ON COMMIT DROP AS
SELECT n, gen_random_uuid() product_id, 'M6 Synthetic Product ' || n AS product_name
FROM m6_config, generate_series(1, (skus::int + 4) / 5) n;
CREATE UNIQUE INDEX ON m6_products(n);
CREATE TEMP TABLE m6_skus ON COMMIT DROP AS
SELECT n, gen_random_uuid() AS id, gen_random_uuid() AS opening_id
FROM m6_config, generate_series(1, skus::int) n;
CREATE UNIQUE INDEX ON m6_skus(n);
CREATE TEMP TABLE m6_orders ON COMMIT DROP AS
SELECT n, 1 + (n-1) % customers::int AS customer_n, 1 + (n-1) % skus::int AS sku_n,
       (n-1) / skus::int AS sku_sequence,
       gen_random_uuid() AS id, gen_random_uuid() AS quote_id,
       gen_random_uuid() AS line_id, gen_random_uuid() AS reservation_id,
       gen_random_uuid() AS reserve_id, gen_random_uuid() AS release_id,
       gen_random_uuid() AS placed_event, gen_random_uuid() AS expired_event,
       start_at + (n-1) * interval '1 second' AS placed_at
FROM m6_config, generate_series(1, orders::int) n;

INSERT INTO merchant.accounts(id,email_normalized,password_hash,display_name,created_at,updated_at)
SELECT c.id, CASE WHEN c.n <= 30 THEN 'm6-customer-' || lpad(c.n::text,2,'0') || '@example.test'
                  ELSE 'm6-' || cfg.run_id || '-customer-' || c.n || '@example.test' END,
       cfg.password_hash, 'Synthetic Customer', cfg.start_at - interval '1 day', cfg.start_at - interval '1 day'
FROM m6_customers c CROSS JOIN m6_config cfg;
INSERT INTO merchant.account_roles(account_id,role_code,granted_at)
SELECT c.id,'CUSTOMER',cfg.start_at - interval '1 day' FROM m6_customers c CROSS JOIN m6_config cfg;
INSERT INTO merchant.addresses(id,account_id,recipient,phone,locality,detail,is_default,created_at,updated_at)
SELECT c.address_id,c.id,'Synthetic Customer','0900000000','TP.HCM','Synthetic address',true,
       cfg.start_at - interval '1 day',cfg.start_at - interval '1 day'
FROM m6_customers c CROSS JOIN m6_config cfg;
INSERT INTO merchant.carts(id,account_id,version,created_at,updated_at)
SELECT c.cart_id,c.id,1 + count(o.n),cfg.start_at - interval '1 day',
       coalesce(max(o.placed_at),cfg.start_at - interval '1 day')
FROM m6_customers c CROSS JOIN m6_config cfg LEFT JOIN m6_orders o ON o.customer_n=c.n
GROUP BY c.cart_id,c.id,cfg.start_at;
-- Preserve the bootstrap settings and its 20,000 VND fee.
INSERT INTO merchant.categories(id,name,status,created_at,updated_at)
SELECT category_id,'M6 Synthetic','ACTIVE',start_at - interval '1 day',start_at - interval '1 day'
FROM m6_catalog CROSS JOIN m6_config;
INSERT INTO merchant.products(id,category_id,name,status,created_at,updated_at)
SELECT p.product_id,cat.category_id,p.product_name,'ACTIVE',cfg.start_at - interval '1 day',cfg.start_at - interval '1 day'
FROM m6_products p CROSS JOIN m6_catalog cat CROSS JOIN m6_config cfg;
INSERT INTO merchant.skus(id,product_id,code,attributes,price_vnd,status,created_at,updated_at)
SELECT s.id,p.product_id,'M6-' || upper(cfg.run_id) || '-' || s.n,
       jsonb_build_object('variant',s.n::text),100000,'ACTIVE',cfg.start_at - interval '1 day',cfg.start_at - interval '1 day'
FROM m6_skus s JOIN m6_products p ON p.n=1+(s.n-1)/5 CROSS JOIN m6_config cfg;
INSERT INTO merchant.inventory_balances(sku_id,physical,reserved,version,updated_at)
SELECT s.id,100000,0,2 * count(o.n) + 2,
       coalesce(max(o.placed_at) + interval '15 minutes',cfg.start_at - interval '1 day')
FROM m6_skus s CROSS JOIN m6_config cfg LEFT JOIN m6_orders o ON o.sku_n=s.n
GROUP BY s.id,cfg.start_at;

-- The line object and fingerprint use the exact property order of JSON.stringify
-- in checkout-snapshot.ts. Values here are restricted ASCII or UUIDs.
CREATE TEMP TABLE m6_snapshots ON COMMIT DROP AS
SELECT o.*, c.id AS account_id,c.address_id,c.cart_id,s.id AS sku_id,p.product_id,p.product_name,cat.category_id,
       'M6-' || upper(cfg.run_id) || '-' || s.n AS sku_code,
       1 + (o.n-1) / cfg.customers::int AS cart_version,
       format('[{"skuId":"%s","productId":"%s","categoryId":"%s","skuVersion":"1","productVersion":"1","categoryVersion":"1","skuCode":"%s","productName":"%s","categoryName":"M6 Synthetic","attributes":{"variant":"%s"},"quantity":1,"unitPrice":"100000","lineTotal":"100000"}]',s.id,p.product_id,cat.category_id,'M6-' || upper(cfg.run_id) || '-' || s.n,p.product_name,s.n) AS lines_text
FROM m6_orders o JOIN m6_customers c ON c.n=o.customer_n JOIN m6_skus s ON s.n=o.sku_n
JOIN m6_products p ON p.n=1+(s.n-1)/5 CROSS JOIN m6_catalog cat CROSS JOIN m6_config cfg;
INSERT INTO merchant.checkout_quotes(id,account_id,cart_id,cart_version,address_id,address_version,settings_version,
 recipient,phone,locality,address_detail,lines,subtotal_vnd,shipping_fee_vnd,total_vnd,fingerprint,issued_at,expires_at)
SELECT quote_id,account_id,cart_id,cart_version,address_id,1,1,'Synthetic Customer','0900000000','TP.HCM','Synthetic address',
 lines_text::jsonb,100000,20000,120000,
 encode(sha256(convert_to(format('{"accountId":"%s","cartVersion":"%s","addressId":"%s","addressVersion":"1","orderNote":null,"cartId":"%s","settingsVersion":"1","address":{"recipientName":"Synthetic Customer","phone":"0900000000","locality":"TP.HCM","detail":"Synthetic address"},"lines":%s,"subtotal":"100000","shippingFee":"20000","total":"120000","paymentMethod":"ONLINE_MOCK"}',account_id,cart_version,address_id,cart_id,lines_text),'UTF8')),'hex'),
 placed_at - interval '1 minute',placed_at + interval '9 minutes'
FROM m6_snapshots;
INSERT INTO merchant.orders(id,code,account_id,quote_id,recipient,phone,locality,address_detail,subtotal_vnd,shipping_fee_vnd,total_vnd,status,version,created_at,updated_at,payment_deadline,expired_at)
SELECT s.id,'M6-' || cfg.run_id || '-' || s.n,s.account_id,s.quote_id,'Synthetic Customer','0900000000','TP.HCM','Synthetic address',100000,20000,120000,'EXPIRED',2,s.placed_at,s.placed_at + interval '15 minutes',s.placed_at + interval '15 minutes',s.placed_at + interval '15 minutes'
FROM m6_snapshots s CROSS JOIN m6_config cfg;
INSERT INTO merchant.order_lines(id,order_id,sku_id,product_id,category_id,product_name,category_name,sku_code,attributes,quantity,unit_price_vnd,line_total_vnd)
SELECT line_id,id,sku_id,product_id,category_id,product_name,'M6 Synthetic',sku_code,
       jsonb_build_object('variant',sku_n::text),1,100000,100000 FROM m6_snapshots;
INSERT INTO merchant.payment_obligations(order_id,amount_vnd,created_at,updated_at)
SELECT id,120000,placed_at,placed_at FROM m6_snapshots;
INSERT INTO merchant.reservations(id,order_line_id,quantity,status,expires_at,version,created_at,updated_at)
SELECT reservation_id,line_id,1,'RELEASED',placed_at + interval '15 minutes',2,placed_at,placed_at + interval '15 minutes' FROM m6_snapshots;
-- Each SKU's holds are sequential, including in smaller profiles.
-- Independent sequences are spaced 1 second apart in the global history, so
-- compute the actual number of overlapping holds and corresponding versions.
CREATE TEMP TABLE m6_effects ON COMMIT DROP AS
SELECT s.*, e.kind, e.at_time, e.movement_id,
       row_number() OVER (PARTITION BY s.sku_id ORDER BY e.at_time, e.kind, s.n) AS seq,
       sum(CASE WHEN e.kind='RESERVE' THEN 1 ELSE -1 END)
         OVER (PARTITION BY s.sku_id ORDER BY e.at_time, e.kind, s.n) AS reserved_after
FROM m6_snapshots s CROSS JOIN LATERAL (VALUES
 ('RESERVE',s.placed_at,s.reserve_id),('RELEASE',s.placed_at + interval '15 minutes',s.release_id)
) e(kind,at_time,movement_id);
INSERT INTO merchant.stock_movements(id,sku_id,effect_type,effect_ref,delta_physical,delta_reserved,physical_after,reserved_after,balance_version,actor_id,reason,correlation_id,occurred_at)
SELECT s.opening_id,s.id,'ADJUST',s.opening_id,100000,0,100000,0,2,c.id,'synthetic opening stock',s.opening_id,cfg.start_at - interval '1 day'
FROM m6_skus s CROSS JOIN m6_config cfg JOIN m6_customers c ON c.n=1
UNION ALL
SELECT movement_id,sku_id,kind,reservation_id,0,CASE WHEN kind='RESERVE' THEN 1 ELSE -1 END,
       100000,reserved_after::int,seq+2,account_id,'synthetic order ' || lower(kind),id,at_time FROM m6_effects;
INSERT INTO merchant.audit_events(actor_id,service_id,action,entity_type,entity_id,occurred_at,outcome,correlation_id)
SELECT account_id,NULL,'order.place','order',id,placed_at,'SUCCESS',id FROM m6_snapshots
UNION ALL
SELECT NULL,'expiry-worker','order.expire','order',id,placed_at + interval '15 minutes','SUCCESS',id FROM m6_snapshots;
INSERT INTO merchant.business_events(id,event_type,event_version,order_id,aggregate_version,actor_id,service_id,occurred_at,correlation_id)
SELECT placed_event,'OrderPlaced',1,id,1,account_id,NULL,placed_at,id FROM m6_snapshots
UNION ALL
SELECT expired_event,'OrderExpired',1,id,2,NULL,'expiry-worker',placed_at + interval '15 minutes',id FROM m6_snapshots;
-- Historical events are not enqueued for delivery: no synthetic email flood.
INSERT INTO merchant.business_event_deliveries(event_id,status,available_at,updated_at)
SELECT id,'DELIVERED',occurred_at,occurred_at FROM merchant.business_events;

-- One atomic initial snapshot revision; subsequent runtime changes allocate normally.
-- Fail the transaction rather than hand off an internally inconsistent fixture.
DO $$
BEGIN
  IF (SELECT count(*) FROM merchant.customer_projection) <> (SELECT customers::int FROM m6_config)
     OR (SELECT count(*) FROM merchant.skus WHERE status='ACTIVE') <> (SELECT skus::int FROM m6_config)
     OR (SELECT count(*) FROM merchant.orders WHERE status='EXPIRED') <> (SELECT orders::int FROM m6_config)
     OR (SELECT count(*) FROM merchant.products WHERE status='ACTIVE') <> (SELECT (skus::int+4)/5 FROM m6_config)
     OR EXISTS (
       SELECT 1 FROM merchant.order_lines l
       JOIN merchant.skus s ON s.id=l.sku_id JOIN merchant.products p ON p.id=s.product_id
       JOIN merchant.checkout_quotes q ON q.id=(SELECT quote_id FROM merchant.orders WHERE id=l.order_id)
       WHERE l.product_id <> p.id OR l.category_id <> p.category_id OR l.product_name <> p.name
          OR q.lines->0->>'productId' <> p.id::text OR q.lines->0->>'productName' <> p.name
          OR q.lines->0->>'skuId' <> s.id::text OR q.lines->0->>'categoryId' <> p.category_id::text
     )
     OR EXISTS (
       SELECT 1 FROM merchant.inventory_balances b
       LEFT JOIN (SELECT sku_id, sum(delta_physical) p, sum(delta_reserved) r,
                         max(balance_version) v
                  FROM merchant.stock_movements GROUP BY sku_id) m ON m.sku_id=b.sku_id
       WHERE b.physical <> m.p OR b.reserved <> m.r OR b.version <> m.v
          OR b.physical <= b.reserved
     )
     OR EXISTS (
       SELECT 1 FROM merchant.orders o
       JOIN merchant.checkout_quotes q ON q.id=o.quote_id
       JOIN merchant.order_lines l ON l.order_id=o.id
       JOIN merchant.payment_obligations p ON p.order_id=o.id
       JOIN merchant.reservations r ON r.order_line_id=l.id
       WHERE o.total_vnd <> q.total_vnd OR o.subtotal_vnd <> l.line_total_vnd
          OR p.amount_vnd <> o.total_vnd OR p.status <> 'UNPAID'
          OR r.status <> 'RELEASED' OR r.quantity <> l.quantity
          OR r.expires_at <> o.payment_deadline
     ) THEN
    RAISE EXCEPTION 'M6 fixture invariant failed';
  END IF;
END $$;

SELECT merchant.record_changes(jsonb_agg(jsonb_build_object('entity',entity,'entity_key',id::text,'version',version,'op','upsert')))
FROM (
 SELECT 'customer' entity,id,1::bigint version FROM m6_customers
 UNION ALL SELECT 'category',category_id,1 FROM m6_catalog
 UNION ALL SELECT 'product',product_id,1 FROM m6_products
 UNION ALL SELECT 'sku',id,1 FROM m6_skus
 UNION ALL SELECT 'inventory_balance',b.sku_id,b.version FROM merchant.inventory_balances b
 UNION ALL SELECT 'stock_movement',id,1 FROM merchant.stock_movements
 UNION ALL SELECT 'order',id,2 FROM m6_snapshots
 UNION ALL SELECT 'order_line',line_id,1 FROM m6_snapshots
) changes;
COMMIT;
