WITH movements AS (
  SELECT sku_id, sum(delta_physical) AS physical, sum(delta_reserved) AS reserved,
    max(balance_version) AS version, count(*) AS effects,
    count(DISTINCT balance_version) AS versions
  FROM merchant.stock_movements GROUP BY sku_id
), active_reservations AS (
  SELECT l.sku_id, sum(r.quantity) AS reserved
  FROM merchant.reservations r JOIN merchant.order_lines l ON l.id = r.order_line_id
  WHERE r.status = 'ACTIVE' GROUP BY l.sku_id
), stock_errors AS (
  SELECT count(*) AS errors
  FROM merchant.skus s LEFT JOIN merchant.inventory_balances b ON b.sku_id = s.id
  LEFT JOIN movements m ON m.sku_id = s.id
  LEFT JOIN active_reservations a ON a.sku_id = s.id
  WHERE b.sku_id IS NULL OR m.sku_id IS NULL OR b.physical <> m.physical
    OR b.reserved <> m.reserved OR b.reserved <> coalesce(a.reserved, 0)
    OR b.version <> m.version OR m.effects <> m.versions
    OR b.reserved < 0 OR b.physical < b.reserved
), line_totals AS (
  SELECT l.order_id, sum(l.line_total_vnd) AS total, count(*) AS lines,
    count(r.id) AS reservations, count(*) FILTER (WHERE r.quantity <> l.quantity) AS errors,
    count(*) FILTER (WHERE r.status = 'ACTIVE') AS active
  FROM merchant.order_lines l LEFT JOIN merchant.reservations r ON r.order_line_id = l.id
  GROUP BY l.order_id
), order_errors AS (
  SELECT count(*) AS errors
  FROM merchant.orders o LEFT JOIN merchant.payment_obligations p ON p.order_id = o.id
  LEFT JOIN merchant.checkout_quotes q ON q.id = o.quote_id
  LEFT JOIN line_totals l ON l.order_id = o.id
  WHERE p.id IS NULL OR q.id IS NULL OR l.order_id IS NULL OR p.status <> 'UNPAID'
    OR p.settling_receipt_id IS NOT NULL OR p.amount_vnd <> o.total_vnd
    OR q.total_vnd <> o.total_vnd OR l.total <> o.subtotal_vnd
    OR o.payment_method <> 'ONLINE_MOCK' OR o.total_vnd <= 0
    OR l.reservations <> l.lines OR l.errors <> 0
    OR (o.status = 'EXPIRED' AND l.active <> 0)
    OR (o.status = 'AWAITING_PAYMENT' AND l.active <> l.lines)
    OR o.status NOT IN ('EXPIRED', 'AWAITING_PAYMENT')
)
SELECT json_build_object(
  'skus', (SELECT count(*) FROM merchant.skus WHERE status = 'ACTIVE'),
  'customers', (SELECT count(*) FROM merchant.account_roles WHERE role_code = 'CUSTOMER'),
  'orders', (SELECT count(*) FROM merchant.orders),
  'reserved', (SELECT coalesce(sum(reserved), 0) FROM merchant.inventory_balances),
  'collectedVnd', (SELECT coalesce(sum(amount_vnd), 0) FROM merchant.receipts),
  'refundedVnd', (SELECT coalesce(sum(amount_vnd), 0) FROM merchant.confirmed_refunds),
  'reconciliationErrors', (SELECT errors FROM stock_errors) + (SELECT errors FROM order_errors)
);
