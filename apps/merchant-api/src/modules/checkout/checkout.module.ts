import { Body, Controller, Headers, Inject, Module, Post } from '@nestjs/common';
import type { Pool } from 'pg';
import { IdentityModule } from '../identity/identity.module.js';
import { IdentityAccess } from '../identity/identity-access.service.js';
import { MERCHANT_POOL } from '../identity/identity-db.js';
import { calculateCheckoutSnapshot, checkoutError, type CheckoutSnapshotInput } from './checkout-snapshot.js';

function parseInput(value: unknown, accountId: string): CheckoutSnapshotInput {
  if (!value || typeof value !== 'object' || Array.isArray(value)) checkoutError('INVALID_INPUT', 400);
  const body = value as Record<string, unknown>;
  if (Object.keys(body).some((key) => !['cartVersion', 'addressId', 'addressVersion', 'paymentMethod', 'orderNote'].includes(key))) checkoutError('INVALID_INPUT', 400);
  const version = (v: unknown): v is string => typeof v === 'string' && /^[1-9][0-9]{0,18}$/.test(v) && BigInt(v) <= 9223372036854775807n;
  if (!version(body.cartVersion) || !version(body.addressVersion) || typeof body.addressId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(body.addressId) || (body.paymentMethod !== undefined && body.paymentMethod !== 'ONLINE_MOCK')) checkoutError('INVALID_INPUT', 400);
  let orderNote: string | null = null;
  if (body.orderNote !== undefined) {
    if (typeof body.orderNote !== 'string') checkoutError('INVALID_INPUT', 400);
    orderNote = body.orderNote.trim().normalize('NFC');
    if ([...orderNote].length > 500 || /[\p{Cc}\p{Cf}]/u.test(orderNote.replace(/[\n\r\t]/g, ''))) checkoutError('INVALID_INPUT', 400);
  }
  return { accountId, cartVersion: body.cartVersion, addressId: body.addressId.toLowerCase(), addressVersion: body.addressVersion, orderNote };
}

@Controller('api/v1/checkout')
class CheckoutController {
  constructor(private readonly identity: IdentityAccess, @Inject(MERCHANT_POOL) private readonly pool: Pool | null) {}

  @Post('quotes')
  async quote(@Headers('authorization') authorization: string | undefined, @Body() body: unknown) {
    const actor = await this.identity.authenticate(authorization);
    if (!actor.roles.includes('CUSTOMER')) checkoutError('FORBIDDEN', 403);
    const input = parseInput(body, actor.accountId);
    if (!this.pool) checkoutError('UNAVAILABLE', 503);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const snapshot = await calculateCheckoutSnapshot(client, input);
      const inserted = await client.query(`INSERT INTO merchant.checkout_quotes (account_id, cart_id, cart_version, address_id, address_version, settings_version, recipient, phone, locality, address_detail, order_note, lines, subtotal_vnd, shipping_fee_vnd, total_vnd, payment_method, fingerprint, issued_at, expires_at) SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14,$15,$16,$17,t,t+interval '10 minutes' FROM (SELECT clock_timestamp() AS t) clock RETURNING id, issued_at, expires_at`, [snapshot.accountId, snapshot.cartId, snapshot.cartVersion, snapshot.addressId, snapshot.addressVersion, snapshot.settingsVersion, snapshot.address.recipientName, snapshot.address.phone, snapshot.address.locality, snapshot.address.detail, snapshot.orderNote, JSON.stringify(snapshot.lines), snapshot.subtotal, snapshot.shippingFee, snapshot.total, snapshot.paymentMethod, snapshot.fingerprint]);
      await client.query('COMMIT');
      const row = inserted.rows[0];
      return { id: row.id, version: '1', cartVersion: snapshot.cartVersion, addressVersion: snapshot.addressVersion, configVersion: snapshot.settingsVersion, fingerprint: snapshot.fingerprint, lines: snapshot.lines.map(({ skuId, skuCode, productName, quantity, unitPrice, lineTotal }) => ({ skuId, skuCode, productName, quantity, unitPrice, lineTotal })), subtotal: snapshot.subtotal, shippingFee: snapshot.shippingFee, total: snapshot.total, paymentMethod: snapshot.paymentMethod, ...(snapshot.orderNote === null ? {} : { orderNote: snapshot.orderNote }), address: snapshot.address, issuedAt: row.issued_at.toISOString(), expiresAt: row.expires_at.toISOString() };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
}

@Module({ imports: [IdentityModule], controllers: [CheckoutController] })
export class CheckoutModule {}
