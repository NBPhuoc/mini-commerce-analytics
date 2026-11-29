CREATE OR REPLACE VIEW merchant.receipt_projection AS
  SELECT r.id, r.obligation_id, r.amount_vnd, r.currency, r.disposition, r.confirmed_at, p.order_id
  FROM merchant.receipts r JOIN merchant.payment_obligations p ON p.id = r.obligation_id
  WHERE r.confirmed_at IS NOT NULL;
