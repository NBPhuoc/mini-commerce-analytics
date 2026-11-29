import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { HttpException, Inject, Injectable } from '@nestjs/common';
import type { Pool, PoolClient } from 'pg';
import type { Actor } from '../identity/identity-access.service.js';
import { IdentityAccess } from '../identity/identity-access.service.js';
import { MERCHANT_POOL } from '../identity/identity-db.js';
import { unauthorized, unavailable } from '../identity/identity-error.js';

type Owner = Actor | { token?: string };
export type CartRow = { id: string; version: string; updated_at: Date };
type MergeConflict = {
  skuId: string;
  guestQuantity: number;
  customerQuantity: number;
  reason: 'QUANTITY_LIMIT' | 'LINE_LIMIT' | 'UNAVAILABLE' | 'PRICE_CHANGED';
};
export const cartUuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
export const isCartVersion = (version: unknown): version is string =>
  typeof version === 'string' &&
  /^[1-9]\d{0,18}$/u.test(version) &&
  BigInt(version) <= 9223372036854775807n;
export const guestCartDigest = (token: string) =>
  createHash('sha256').update(token).digest('hex');
export const isGuestCartToken = (token: string) =>
  /^[A-Za-z0-9_-]{43}$/u.test(token) &&
  Buffer.from(token, 'base64url').toString('base64url') === token;

export function cartError(
  code: string,
  status: number,
  currentCart?: object,
): never {
  throw new HttpException(
    {
      code,
      message: 'Không thể thực hiện yêu cầu.',
      fieldErrors: [],
      correlationId: randomUUID(),
      retryable: false,
      ...(currentCart ? { currentCart } : {}),
    },
    status,
  );
}

export function guestCartToken(cookie: string | undefined): string | undefined {
  const values =
    cookie
      ?.split(';')
      .map((value) => value.trim())
      .filter((value) => value.startsWith('guestCart=')) ?? [];
  if (values.length > 1) cartError('NOT_FOUND', 404);
  return values[0]?.slice('guestCart='.length);
}

@Injectable()
export class CartService {
  constructor(
    @Inject(MERCHANT_POOL) private readonly pool: Pool | null,
    private readonly identity: IdentityAccess,
  ) {}

  async customer(authorization: string | undefined): Promise<Actor> {
    const actor = await this.identity.authenticate(authorization);
    if (!actor.roles.includes('CUSTOMER')) cartError('FORBIDDEN', 403);
    return actor;
  }

  async owner(
    authorization: string | undefined,
    token: string | undefined,
  ): Promise<Owner> {
    if (authorization !== undefined) return this.customer(authorization);
    if (token !== undefined && !isGuestCartToken(token))
      cartError('NOT_FOUND', 404);
    return { token };
  }

  async transact<T>(perform: (client: PoolClient) => Promise<T>): Promise<T> {
    if (!this.pool) throw unavailable();
    const client = await this.pool.connect().catch(() => {
      throw unavailable();
    });
    try {
      await client.query('BEGIN');
      const result = await perform(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      if (error instanceof HttpException) throw error;
      throw unavailable();
    } finally {
      client.release();
    }
  }

  async lockCustomer(client: PoolClient, owner: Actor) {
    const account = await client.query(
      'select status from merchant.accounts where id=$1 for update',
      [owner.accountId],
    );
    if (account.rows[0]?.status !== 'ACTIVE') throw unauthorized();
    const session = await client.query(
      `
      select 1 from merchant.sessions
      where id=$1 and account_id=$2 and revoked_at is null and expires_at > clock_timestamp()`,
      [owner.sessionId, owner.accountId],
    );
    if (!session.rowCount) throw unauthorized();
    const grant = await client.query(
      "select 1 from merchant.account_roles where account_id=$1 and role_code='CUSTOMER'",
      [owner.accountId],
    );
    if (!grant.rowCount) cartError('FORBIDDEN', 403);
  }

  async acquire(owner: Owner) {
    return this.transact(async (client) => {
      if ('accountId' in owner) {
        await this.lockCustomer(client, owner);
        await client.query(
          'insert into merchant.carts(account_id) values ($1) on conflict (account_id) do nothing',
          [owner.accountId],
        );
        const cart = await this.findCart(client, owner);
        if (!cart) throw unavailable();
        return { cart: await this.project(client, cart, 'CUSTOMER') };
      }
      const previous = await this.findCart(client, owner);
      if (previous)
        return { cart: await this.project(client, previous, 'GUEST') };

      const issuedToken = randomBytes(32).toString('base64url');
      const created = await client.query<CartRow>(
        `
        insert into merchant.carts(guest_token_hash,expires_at)
        values ($1,statement_timestamp()+interval '30 days') returning id,version,updated_at`,
        [guestCartDigest(issuedToken)],
      );
      return {
        cart: await this.project(client, created.rows[0]!, 'GUEST'),
        issuedToken,
      };
    });
  }

  async put(owner: Owner, skuId: string, input: unknown) {
    if (
      !cartUuid.test(skuId) ||
      !input ||
      typeof input !== 'object' ||
      Array.isArray(input)
    )
      cartError('INVALID_INPUT', 400);
    const { quantity, expectedVersion, acknowledgeWarnings, ...unknown } =
      input as Record<string, unknown>;
    if (
      Object.keys(unknown).length ||
      typeof quantity !== 'number' ||
      !Number.isInteger(quantity) ||
      quantity < 1 ||
      quantity > 99 ||
      !isCartVersion(expectedVersion) ||
      (acknowledgeWarnings !== undefined &&
        typeof acknowledgeWarnings !== 'boolean')
    )
      cartError('INVALID_INPUT', 400);

    return this.transact(async (client) => {
      if ('accountId' in owner) await this.lockCustomer(client, owner);
      const sku = await this.lockCatalogSku(client, skuId);
      const cart = await this.writableCart(client, owner, expectedVersion);
      if (!sku) cartError('NOT_FOUND', 404);
      if (
        sku.sku_status !== 'ACTIVE' ||
        sku.product_status !== 'ACTIVE' ||
        sku.category_status !== 'ACTIVE'
      )
        cartError('NOT_AVAILABLE', 409);
      if (sku.available < quantity) cartError('OUT_OF_STOCK', 409);

      const result = await client.query<{
        slot: number;
        observed_price_vnd: string;
      }>(
        'select slot,observed_price_vnd from merchant.cart_lines where cart_id=$1 and sku_id=$2',
        [cart.id, skuId],
      );
      const previous = result.rows[0];
      if (
        previous &&
        previous.observed_price_vnd !== sku.price_vnd &&
        acknowledgeWarnings !== true
      )
        cartError('PRICE_CHANGED', 409);
      const slot = previous?.slot ?? (await this.freeSlot(client, cart.id));
      if (slot === undefined) cartError('INVALID_INPUT', 400);
      await client.query(
        `
        insert into merchant.cart_lines(cart_id,sku_id,slot,quantity,observed_price_vnd) values ($1,$2,$3,$4,$5)
        on conflict (cart_id,sku_id) do update set quantity=excluded.quantity,observed_price_vnd=excluded.observed_price_vnd,updated_at=clock_timestamp()`,
        [cart.id, skuId, slot, quantity, sku.price_vnd],
      );
      return this.updateProjection(
        client,
        cart.id,
        'accountId' in owner ? 'CUSTOMER' : 'GUEST',
      );
    });
  }

  async delete(owner: Owner, skuId: string, expectedVersion: unknown) {
    if (!cartUuid.test(skuId) || !isCartVersion(expectedVersion))
      cartError('INVALID_INPUT', 400);
    return this.transact(async (client) => {
      if ('accountId' in owner) await this.lockCustomer(client, owner);
      const cart = await this.writableCart(client, owner, expectedVersion);
      await client.query(
        'delete from merchant.cart_lines where cart_id=$1 and sku_id=$2',
        [cart.id, skuId],
      );
      return this.updateProjection(
        client,
        cart.id,
        'accountId' in owner ? 'CUSTOMER' : 'GUEST',
      );
    });
  }

  private async findCart(
    client: PoolClient,
    owner: Owner,
  ): Promise<CartRow | undefined> {
    if ('accountId' in owner) {
      const result = await client.query<CartRow>(
        'select id,version,updated_at from merchant.carts where account_id=$1 for update',
        [owner.accountId],
      );
      return result.rows[0];
    }
    if (!owner.token) return undefined;
    const result = await client.query<CartRow>(
      `
      select id,version,updated_at from merchant.carts where guest_token_hash=$1 and consumed_at is null
      and expires_at>clock_timestamp() for update`,
      [guestCartDigest(owner.token)],
    );
    return result.rows[0];
  }

  private async writableCart(
    client: PoolClient,
    owner: Owner,
    version: string,
  ) {
    const cart = await this.findCart(client, owner);
    if (!cart) cartError('NOT_FOUND', 404);
    if (cart.version !== version)
      cartError(
        'CONFLICT',
        409,
        await this.project(
          client,
          cart,
          'accountId' in owner ? 'CUSTOMER' : 'GUEST',
        ),
      );
    return cart;
  }

  private async lockCatalogSku(client: PoolClient, skuId: string) {
    const parents = await client.query<{
      product_id: string;
      category_id: string;
    }>(
      `
      select s.product_id,p.category_id from merchant.skus s join merchant.products p on p.id=s.product_id where s.id=$1`,
      [skuId],
    );
    const parent = parents.rows[0];
    if (!parent) return undefined;
    const category = await client.query<{ status: string }>(
      'select status from merchant.categories where id=$1 for share',
      [parent.category_id],
    );
    const product = await client.query<{ category_id: string; status: string }>(
      'select category_id,status from merchant.products where id=$1 for share',
      [parent.product_id],
    );
    if (product.rows[0]?.category_id !== parent.category_id)
      cartError('CONFLICT', 409);
    const sku = await client.query<{ status: string; price_vnd: string }>(
      'select status,price_vnd from merchant.skus where id=$1 for share',
      [skuId],
    );
    const stock = await client.query<{ available: number }>(
      'select physical-reserved as available from merchant.inventory_balances where sku_id=$1',
      [skuId],
    );
    return {
      sku_status: sku.rows[0]?.status,
      price_vnd: sku.rows[0]?.price_vnd,
      category_status: category.rows[0]?.status,
      product_status: product.rows[0].status,
      available: stock.rows[0]?.available ?? 0,
    };
  }

  async freeSlot(client: PoolClient, cartId: string) {
    const result = await client.query<{ slot: number }>(
      `
      select slots.slot from generate_series(1,50) slots(slot)
      where not exists(select 1 from merchant.cart_lines l where l.cart_id=$1 and l.slot=slots.slot)
      order by slots.slot limit 1`,
      [cartId],
    );
    return result.rows[0]?.slot;
  }

  async updateProjection(
    client: PoolClient,
    cartId: string,
    ownership: 'GUEST' | 'CUSTOMER',
  ) {
    const updated = await client.query<CartRow>(
      'update merchant.carts set version=version+1,updated_at=clock_timestamp() where id=$1 returning id,version,updated_at',
      [cartId],
    );
    return this.project(client, updated.rows[0]!, ownership);
  }

  async project(
    client: PoolClient,
    cart: CartRow,
    ownership: 'GUEST' | 'CUSTOMER',
  ) {
    const lineRows = await client.query(
      `
      select s.id as "skuId",s.code as "skuCode",p.name as "productName",l.quantity,
        s.price_vnd::text as "currentUnitPrice",l.observed_price_vnd::text as observed,s.status as ss,p.status as ps,c.status as cs,
        coalesce(i.physical-i.reserved,0) as available from merchant.cart_lines l
      join merchant.skus s on s.id=l.sku_id join merchant.products p on p.id=s.product_id
      join merchant.categories c on c.id=p.category_id left join merchant.inventory_balances i on i.sku_id=s.id
      where l.cart_id=$1 order by l.slot`,
      [cart.id],
    );
    const conflicts = await client.query<MergeConflict & { mergeId: string }>(
      `
      select m.id as "mergeId",f.sku_id as "skuId",f.guest_quantity as "guestQuantity",f.customer_quantity as "customerQuantity",
        case when f.quantity_limit then 'QUANTITY_LIMIT' when f.line_limit then 'LINE_LIMIT'
        when f.unavailable then 'UNAVAILABLE' else 'PRICE_CHANGED' end as reason
      from merchant.cart_merges m join merchant.cart_merge_conflicts f on f.merge_id=m.id
      where m.customer_cart_id=$1 and f.resolution is null order by m.created_at,m.id,f.sku_id`,
      [cart.id],
    );
    const unresolvedMerges = new Map<
      string,
      { mergeId: string; conflicts: MergeConflict[] }
    >();
    for (const { mergeId, ...conflict } of conflicts.rows) {
      const merge = unresolvedMerges.get(mergeId);
      if (merge) merge.conflicts.push(conflict);
      else unresolvedMerges.set(mergeId, { mergeId, conflicts: [conflict] });
    }
    const lines = lineRows.rows.map((row) => ({
      skuId: row.skuId,
      skuCode: row.skuCode,
      productName: row.productName,
      quantity: row.quantity,
      currentUnitPrice: row.currentUnitPrice,
      warnings: [
        ...(row.ss !== 'ACTIVE' || row.ps !== 'ACTIVE' || row.cs !== 'ACTIVE'
          ? ['INACTIVE']
          : []),
        ...(row.available < row.quantity ? ['OUT_OF_STOCK'] : []),
        ...(row.observed !== row.currentUnitPrice ? ['PRICE_CHANGED'] : []),
      ],
    }));
    return {
      id: cart.id,
      ownership,
      version: cart.version,
      lines,
      unresolvedMerge: unresolvedMerges.size > 0,
      unresolvedMerges: [...unresolvedMerges.values()],
      updatedAt: cart.updated_at.toISOString(),
    };
  }
}
