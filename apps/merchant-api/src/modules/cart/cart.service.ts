import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { HttpException, Inject, Injectable } from '@nestjs/common';
import type { Pool, PoolClient } from 'pg';
import { MERCHANT_POOL } from '../identity/identity-db.js';
import { IdentityAccess } from '../identity/identity-access.service.js';

type Owner = { accountId: string } | { token: string };
type Cart = { id: string; ownership: 'GUEST' | 'CUSTOMER'; version: string; lines: unknown[]; unresolvedMerge: boolean; updatedAt: string };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const VERSION = /^(0|[1-9][0-9]*)$/u;
const tokenDigest = (token: string) => createHash('sha256').update(token).digest('hex');

function fail(code: string, status: number, currentCart?: Cart): never {
  throw new HttpException({ code, message: 'Không thể thực hiện yêu cầu.', fieldErrors: [], correlationId: randomUUID(), retryable: status >= 500, ...(currentCart ? { currentCart } : {}) }, status);
}

@Injectable()
export class CartService {
  constructor(@Inject(MERCHANT_POOL) private readonly pool: Pool | null, private readonly identity: IdentityAccess) {}

  async owner(authorization: string | undefined, token: string | undefined): Promise<Owner> {
    if (authorization !== undefined) {
      const actor = await this.identity.authenticate(authorization);
      if (!actor.roles.includes('CUSTOMER')) fail('FORBIDDEN', 403);
      return { accountId: actor.accountId };
    }
    if (token !== undefined && (!/^[A-Za-z0-9_-]{43}$/u.test(token) || Buffer.from(token, 'base64url').length !== 32)) fail('NOT_FOUND', 404);
    return { token: token ?? randomBytes(32).toString('base64url') };
  }

  async acquire(owner: Owner): Promise<{ cart: Cart; issuedToken?: string }> {
    const client = await this.client();
    let issuedToken: string | undefined;
    try {
      await client.query('BEGIN');
      if ('accountId' in owner) {
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`customer-cart:${owner.accountId}`]);
        await client.query("INSERT INTO merchant.carts(account_id) VALUES ($1) ON CONFLICT (account_id) DO NOTHING", [owner.accountId]);
      } else {
        issuedToken = owner.token;
        const digest = tokenDigest(owner.token);
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`guest-cart:${digest}`]);
        await client.query("INSERT INTO merchant.carts(guest_token_hash, expires_at) VALUES ($1, statement_timestamp() + interval '30 days') ON CONFLICT (guest_token_hash) DO NOTHING", [digest]);
      }
      const cartRow = await this.lockCart(client, owner);
      const cart = await this.project(client, cartRow, 'accountId' in owner ? 'CUSTOMER' : 'GUEST');
      await client.query('COMMIT');
      return { cart, ...(issuedToken ? { issuedToken } : {}) };
    } catch (e) { await client.query('ROLLBACK').catch(() => undefined); throw e; }
    finally { client.release(); }
  }

  async put(owner: Owner, skuId: string, input: unknown): Promise<Cart> {
    if (!UUID.test(skuId) || !input || typeof input !== 'object' || Array.isArray(input)) fail('INVALID_INPUT', 400);
    const body = input as Record<string, unknown>;
    if (Object.keys(body).some(k => !['quantity', 'expectedVersion', 'acknowledgeWarnings'].includes(k)) || !Number.isInteger(body.quantity) || (body.quantity as number) < 1 || (body.quantity as number) > 99 || typeof body.expectedVersion !== 'string' || !VERSION.test(body.expectedVersion) || (body.acknowledgeWarnings !== undefined && typeof body.acknowledgeWarnings !== 'boolean')) fail('INVALID_INPUT', 400);
    return this.mutate(owner, body.expectedVersion as string, async (client, cart) => {
      const sku = await client.query("SELECT s.id, s.code, s.price_vnd, s.status AS sku_status, p.name, p.status AS product_status, c.status AS category_status, COALESCE(i.physical - i.reserved, 0) AS available FROM merchant.skus s JOIN merchant.products p ON p.id=s.product_id JOIN merchant.categories c ON c.id=p.category_id LEFT JOIN merchant.inventory_balances i ON i.sku_id=s.id WHERE s.id=$1 FOR UPDATE OF c,p,s", [skuId]);
      if (!sku.rowCount) fail('NOT_FOUND', 404);
      const row = sku.rows[0]!;
      if (row.sku_status !== 'ACTIVE' || row.product_status !== 'ACTIVE' || row.category_status !== 'ACTIVE') fail('NOT_AVAILABLE', 409);
      if (Number(row.available) < (body.quantity as number)) fail('OUT_OF_STOCK', 409);
      const previous = await client.query('SELECT observed_price_vnd FROM merchant.cart_lines WHERE cart_id=$1 AND sku_id=$2', [cart.id, skuId]);
      const changed = previous.rowCount !== 0 && String(previous.rows[0]!.observed_price_vnd) !== String(row.price_vnd);
      if (changed && body.acknowledgeWarnings !== true) fail('PRICE_CHANGED', 409);
      const count = await client.query('SELECT count(*)::int AS count FROM merchant.cart_lines WHERE cart_id=$1', [cart.id]);
      if (previous.rowCount === 0 && Number(count.rows[0]!.count) >= 50) fail('INVALID_INPUT', 400);
      const slot = previous.rowCount ? null : Number(count.rows[0]!.count) + 1;
      await client.query(`INSERT INTO merchant.cart_lines(cart_id,sku_id,slot,quantity,observed_price_vnd) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (cart_id,sku_id) DO UPDATE SET quantity=EXCLUDED.quantity, observed_price_vnd=EXCLUDED.observed_price_vnd, updated_at=statement_timestamp()`, [cart.id, skuId, slot, body.quantity, row.price_vnd]);
    });
  }

  async delete(owner: Owner, skuId: string, expectedVersion: unknown): Promise<Cart> {
    if (!UUID.test(skuId) || typeof expectedVersion !== 'string' || !VERSION.test(expectedVersion)) fail('INVALID_INPUT', 400);
    return this.mutate(owner, expectedVersion, async (client, cart) => {
      await client.query('DELETE FROM merchant.cart_lines WHERE cart_id=$1 AND sku_id=$2', [cart.id, skuId]);
      const lines = await client.query('SELECT sku_id FROM merchant.cart_lines WHERE cart_id=$1 ORDER BY slot FOR UPDATE', [cart.id]);
      for (let i=0; i<lines.rowCount!; i++) await client.query('UPDATE merchant.cart_lines SET slot=$3 WHERE cart_id=$1 AND sku_id=$2', [cart.id, lines.rows[i]!.sku_id, i+1]);
    });
  }

  async getForCheckout(accountId: string): Promise<Cart> {
    const result = await this.acquire({ accountId });
    return result.cart;
  }

  private async mutate(owner: Owner, version: string, change: (client: PoolClient, cart: { id: string; version: string }) => Promise<void>): Promise<Cart> {
    const client = await this.client();
    try {
      await client.query('BEGIN');
      const cart = await this.lockCart(client, owner);
      if (String(cart.version) !== version) {
        const current = await this.project(client, cart, 'accountId' in owner ? 'CUSTOMER' : 'GUEST');
        fail('CONFLICT', 409, current);
      }
      await change(client, cart);
      const updated = await client.query('UPDATE merchant.carts SET version=version+1, updated_at=statement_timestamp() WHERE id=$1 RETURNING id, version, updated_at', [cart.id]);
      const projection = await this.project(client, updated.rows[0]!, 'accountId' in owner ? 'CUSTOMER' : 'GUEST');
      await client.query('COMMIT');
      return projection;
    } catch (e) { await client.query('ROLLBACK').catch(() => undefined); throw e; }
    finally { client.release(); }
  }

  private async lockCart(client: PoolClient, owner: Owner): Promise<{ id: string; version: string; updated_at: Date }> {
    const result = 'accountId' in owner
      ? await client.query('SELECT id, version, updated_at FROM merchant.carts WHERE account_id=$1 FOR UPDATE', [owner.accountId])
      : await client.query("SELECT id, version, updated_at FROM merchant.carts WHERE guest_token_hash=$1 AND consumed_at IS NULL AND expires_at>statement_timestamp() FOR UPDATE", [tokenDigest(owner.token)]);
    if (!result.rowCount) fail('NOT_FOUND', 404);
    return result.rows[0]!;
  }

  private async project(client: PoolClient, cart: { id: string; version: string; updated_at: Date }, ownership: Cart['ownership']): Promise<Cart> {
    const lineRows = await client.query(`SELECT s.id AS "skuId", s.code AS "skuCode", p.name AS "productName", l.quantity, s.price_vnd::text AS "currentUnitPrice", l.observed_price_vnd::text AS observed, s.status AS ss, p.status AS ps, c.status AS cs, COALESCE(i.physical-i.reserved,0) AS available FROM merchant.cart_lines l JOIN merchant.skus s ON s.id=l.sku_id JOIN merchant.products p ON p.id=s.product_id JOIN merchant.categories c ON c.id=p.category_id LEFT JOIN merchant.inventory_balances i ON i.sku_id=s.id WHERE l.cart_id=$1 ORDER BY l.slot`, [cart.id]);
    const conflicts = await client.query(`SELECT EXISTS(SELECT 1 FROM merchant.cart_merges m JOIN merchant.cart_merge_conflicts f ON f.merge_id=m.id WHERE m.customer_cart_id=$1 AND f.resolution IS NULL) AS unresolved`, [cart.id]);
    const lines = lineRows.rows.map(row => ({ skuId: row.skuId, skuCode: row.skuCode, productName: row.productName, quantity: row.quantity, currentUnitPrice: row.currentUnitPrice, warnings: [...(row.ss !== 'ACTIVE' || row.ps !== 'ACTIVE' || row.cs !== 'ACTIVE' ? ['INACTIVE'] : []), ...(Number(row.available) < Number(row.quantity) ? ['OUT_OF_STOCK'] : []), ...(String(row.observed) !== String(row.currentUnitPrice) ? ['PRICE_CHANGED'] : [])] }));
    return { id: cart.id, ownership, version: String(cart.version), lines, unresolvedMerge: conflicts.rows[0]?.unresolved === true, updatedAt: new Date(cart.updated_at).toISOString() };
  }

  private async client(): Promise<PoolClient> { if (!this.pool) fail('UNAVAILABLE', 503); return this.pool.connect(); }
}
