import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { identityError } from '../identity/identity-error.js';

export function checkoutError(code: string, status: number): never {
  throw identityError(status, code, 'Không thể thực hiện yêu cầu.');
}

export interface CheckoutSnapshotInput {
  accountId: string;
  cartVersion: string;
  addressId: string;
  addressVersion: string;
  orderNote: string | null;
}

export interface CheckoutLine {
  skuId: string;
  productId: string;
  categoryId: string;
  skuVersion: string;
  productVersion: string;
  categoryVersion: string;
  skuCode: string;
  productName: string;
  categoryName: string;
  attributes: Record<string, string>;
  quantity: number;
  unitPrice: string;
  lineTotal: string;
}

export interface CheckoutSnapshot extends CheckoutSnapshotInput {
  cartId: string;
  settingsVersion: string;
  address: {
    recipientName: string;
    phone: string;
    locality: string;
    detail: string;
  };
  lines: CheckoutLine[];
  subtotal: string;
  shippingFee: string;
  total: string;
  paymentMethod: 'ONLINE_MOCK';
  fingerprint: string;
}

// Locks are acquired only after discovering IDs; recheck the discovery under the cart lock.
export async function calculateCheckoutSnapshot(
  client: PoolClient,
  input: CheckoutSnapshotInput,
  acceptedQuote?: { id: string; fingerprint: string },
): Promise<CheckoutSnapshot> {
  const auth = await client.query(
    `SELECT a.id FROM merchant.accounts a WHERE a.id=$1 AND a.status='ACTIVE' AND EXISTS (SELECT 1 FROM merchant.account_roles r WHERE r.account_id=a.id AND r.role_code='CUSTOMER') FOR SHARE`,
    [input.accountId],
  );
  if (!auth.rowCount) checkoutError('FORBIDDEN', 403);
  const cartResult = await client.query(
    'SELECT id FROM merchant.carts WHERE account_id=$1',
    [input.accountId],
  );
  if (!cartResult.rowCount) checkoutError('CONFLICT', 409);
  const cartId: string = cartResult.rows[0].id;
  const discovered = await client.query(
    `SELECT l.sku_id, s.product_id, p.category_id FROM merchant.cart_lines l JOIN merchant.skus s ON s.id=l.sku_id JOIN merchant.products p ON p.id=s.product_id WHERE l.cart_id=$1 ORDER BY l.sku_id`,
    [cartId],
  );
  if (!discovered.rowCount) checkoutError('CONFLICT', 409);
  const skuIds: string[] = discovered.rows.map((r) => r.sku_id);
  const productIds = [
    ...new Set<string>(discovered.rows.map((r) => r.product_id)),
  ].sort();
  const categoryIds = [
    ...new Set<string>(discovered.rows.map((r) => r.category_id)),
  ].sort();
  await client.query(
    'SELECT id FROM merchant.categories WHERE id=ANY($1::uuid[]) ORDER BY id FOR SHARE',
    [categoryIds],
  );
  await client.query(
    'SELECT id FROM merchant.products WHERE id=ANY($1::uuid[]) ORDER BY id FOR SHARE',
    [productIds],
  );
  await client.query(
    'SELECT id FROM merchant.skus WHERE id=ANY($1::uuid[]) ORDER BY id FOR SHARE',
    [skuIds],
  );
  const cart = await client.query(
    'SELECT version::text FROM merchant.carts WHERE id=$1 AND account_id=$2 FOR UPDATE',
    [cartId, input.accountId],
  );
  if (!cart.rowCount || cart.rows[0].version !== input.cartVersion)
    checkoutError('CONFLICT', 409);
  const quote = acceptedQuote
    ? await client.query(
        'SELECT fingerprint FROM merchant.checkout_quotes WHERE id=$1 AND account_id=$2',
        [acceptedQuote.id, input.accountId],
      )
    : null;
  if (
    acceptedQuote &&
    (!quote?.rowCount ||
      quote.rows[0].fingerprint !== acceptedQuote.fingerprint)
  )
    checkoutError('QUOTE_CHANGED', 409);
  const unresolved = await client.query(
    'SELECT 1 FROM merchant.cart_merges m JOIN merchant.cart_merge_conflicts c ON c.merge_id=m.id WHERE m.customer_cart_id=$1 AND c.resolution IS NULL LIMIT 1',
    [cartId],
  );
  if (unresolved.rowCount) checkoutError('CONFLICT', 409);
  const settings = await client.query(
    'SELECT locality, shipping_fee_vnd::text, free_shipping_threshold_vnd::text, version::text FROM merchant.store_settings WHERE id=true FOR SHARE',
  );
  if (!settings.rowCount) checkoutError('UNAVAILABLE', 503);
  const address = await client.query(
    'SELECT recipient, phone, locality, detail, active, version::text FROM merchant.addresses WHERE id=$1 AND account_id=$2 FOR SHARE',
    [input.addressId, input.accountId],
  );
  if (!address.rowCount) checkoutError('NOT_FOUND', 404);
  const a = address.rows[0],
    config = settings.rows[0];
  if (!a.active) checkoutError('INVALID_ADDRESS', 400);
  if (a.version !== input.addressVersion) checkoutError('CONFLICT', 409);
  const validText = (s: string, max: number) =>
    typeof s === 'string' &&
    s === s.trim().normalize('NFC') &&
    [...s].length > 0 &&
    [...s].length <= max &&
    !/[\p{Cc}\p{Cf}]/u.test(s);
  if (
    !validText(a.recipient, 120) ||
    !/^\+?\d{8,15}$/.test(a.phone) ||
    !validText(a.locality, 120) ||
    !validText(a.detail, 500)
  )
    checkoutError('INVALID_ADDRESS', 400);
  if (
    a.locality.trim().normalize('NFC').toLocaleLowerCase('vi') !==
    config.locality.trim().normalize('NFC').toLocaleLowerCase('vi')
  )
    checkoutError('INVALID_ADDRESS', 400);
  const current = await client.query(
    `SELECT l.sku_id, l.quantity, l.observed_price_vnd::text, s.product_id, p.category_id, s.version::text AS sku_version, p.version::text AS product_version, c.version::text AS category_version, s.code, s.attributes, s.price_vnd::text, s.status AS sku_status, p.status AS product_status, c.status AS category_status, p.name AS product_name, c.name AS category_name FROM merchant.cart_lines l JOIN merchant.skus s ON s.id=l.sku_id JOIN merchant.products p ON p.id=s.product_id JOIN merchant.categories c ON c.id=p.category_id WHERE l.cart_id=$1 ORDER BY l.sku_id`,
    [cartId],
  );
  if (
    JSON.stringify(
      current.rows.map((r) => [r.sku_id, r.product_id, r.category_id]),
    ) !==
    JSON.stringify(
      discovered.rows.map((r) => [r.sku_id, r.product_id, r.category_id]),
    )
  )
    checkoutError('CONFLICT', 409);
  const balances = await client.query(
    'SELECT sku_id, physical, reserved FROM merchant.inventory_balances WHERE sku_id=ANY($1::uuid[]) ORDER BY sku_id FOR UPDATE',
    [skuIds],
  );
  if (balances.rows.length !== current.rows.length)
    checkoutError('NOT_AVAILABLE', 409);
  let subtotal = 0n;
  const lines: CheckoutLine[] = current.rows.map((r, index) => {
    if (
      r.sku_status !== 'ACTIVE' ||
      r.product_status !== 'ACTIVE' ||
      r.category_status !== 'ACTIVE'
    )
      checkoutError('NOT_AVAILABLE', 409);
    if (r.price_vnd !== r.observed_price_vnd)
      checkoutError('PRICE_CHANGED', 409);
    if (
      balances.rows[index].physical - balances.rows[index].reserved <
      r.quantity
    )
      checkoutError('OUT_OF_STOCK', 409);
    const lineTotal = BigInt(r.price_vnd) * BigInt(r.quantity);
    subtotal += lineTotal;
    return {
      skuId: r.sku_id,
      productId: r.product_id,
      categoryId: r.category_id,
      skuVersion: r.sku_version,
      productVersion: r.product_version,
      categoryVersion: r.category_version,
      skuCode: r.code,
      productName: r.product_name,
      categoryName: r.category_name,
      attributes: r.attributes,
      quantity: r.quantity,
      unitPrice: r.price_vnd,
      lineTotal: lineTotal.toString(),
    };
  });
  const fee =
    config.free_shipping_threshold_vnd !== null &&
    subtotal >= BigInt(config.free_shipping_threshold_vnd)
      ? 0n
      : BigInt(config.shipping_fee_vnd);
  const total = subtotal + fee;
  if (total <= 0n) checkoutError('ZERO_TOTAL_NOT_ALLOWED', 400);
  const snapshot = {
    accountId: input.accountId,
    cartVersion: input.cartVersion,
    addressId: input.addressId,
    addressVersion: input.addressVersion,
    orderNote: input.orderNote,
    cartId,
    settingsVersion: config.version as string,
    address: {
      recipientName: a.recipient as string,
      phone: a.phone as string,
      locality: a.locality as string,
      detail: a.detail as string,
    },
    lines,
    subtotal: subtotal.toString(),
    shippingFee: fee.toString(),
    total: total.toString(),
    paymentMethod: 'ONLINE_MOCK' as const,
  };
  const fingerprint = createHash('sha256')
    .update(JSON.stringify(snapshot))
    .digest('hex');
  if (acceptedQuote) {
    if (fingerprint !== acceptedQuote.fingerprint)
      checkoutError('QUOTE_CHANGED', 409);
    const valid = await client.query(
      'SELECT 1 FROM merchant.checkout_quotes WHERE id=$1 AND expires_at > clock_timestamp()',
      [acceptedQuote.id],
    );
    if (!valid.rowCount) checkoutError('QUOTE_EXPIRED', 409);
  }
  return { ...snapshot, fingerprint };
}
