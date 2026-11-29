CREATE OR REPLACE VIEW merchant.category_projection AS
  SELECT id, status, version, created_at, updated_at, name AS category_name
  FROM merchant.categories;
--> statement-breakpoint
CREATE OR REPLACE VIEW merchant.product_projection AS
  SELECT id, category_id, status, version, created_at, updated_at, name AS product_name
  FROM merchant.products;
--> statement-breakpoint
CREATE OR REPLACE VIEW merchant.sku_projection AS
  SELECT id, product_id, price_vnd, status, version, created_at, updated_at, code AS sku_code
  FROM merchant.skus;
--> statement-breakpoint
CREATE OR REPLACE VIEW merchant.order_line_projection AS
  SELECT id, order_id, sku_id, product_id, category_id, quantity, unit_price_vnd, line_total_vnd,
         product_name, category_name, sku_code
  FROM merchant.order_lines;
--> statement-breakpoint
CREATE OR REPLACE VIEW merchant.inventory_balance_projection AS
  SELECT i.sku_id, i.physical, i.reserved, i.physical - i.reserved AS available, i.version, i.updated_at,
         COALESCE(s.low_stock_threshold, 5) AS low_stock_threshold
  FROM merchant.inventory_balances i JOIN merchant.skus s ON s.id = i.sku_id;
