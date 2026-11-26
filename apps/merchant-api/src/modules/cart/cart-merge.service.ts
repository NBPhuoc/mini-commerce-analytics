import { createHash, randomUUID } from 'node:crypto';
import { HttpException, Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import type { Actor } from '../identity/identity-access.service.js';
import {
  CartService,
  cartError,
  cartUuid,
  guestCartDigest,
  isCartVersion,
  isGuestCartToken,
  type CartRow,
} from './cart.service.js';

type Decision = {
  skuId: string;
  action: 'KEEP_CUSTOMER' | 'KEEP_GUEST' | 'SET_QUANTITY' | 'DISCARD_GUEST';
  quantity?: number;
};
type Line = { sku_id: string; quantity: number; observed_price_vnd: string };
type Catalog = {
  sku_id: string;
  price_vnd: string;
  available: number;
  active: boolean;
};
const mergeAction = 'cart.merge';
const resolutionAction = 'cart.merge.resolve';
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const hash = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

@Injectable()
export class CartMergeService {
  constructor(private readonly carts: CartService) {}

  private async operation(
    client: PoolClient,
    actor: Actor,
    action: string,
    key: string,
    fingerprint: string,
  ) {
    await client.query('select pg_advisory_xact_lock(hashtextextended($1,0))', [
      `${actor.accountId}:${action}:${key}`,
    ]);
    await this.carts.lockCustomer(client, actor);
    const saved = await client.query<{
      fingerprint: string;
      outcome: string;
      result_body: unknown;
    }>(
      'select fingerprint,outcome,result_body from merchant.operation_keys where actor_id=$1 and action=$2 and key=$3',
      [actor.accountId, action, key],
    );
    if (saved.rows[0] && saved.rows[0].fingerprint !== fingerprint)
      cartError('IDEMPOTENCY_CONFLICT', 409);
    return saved.rows[0];
  }

  private async save(
    client: PoolClient,
    actor: Actor,
    action: string,
    key: string,
    fingerprint: string,
    ref: string,
    result: unknown,
    outcome = 'SUCCESS',
  ) {
    await client.query(
      'insert into merchant.operation_keys(actor_id,action,key,fingerprint,outcome,result_ref,result_body) values ($1,$2,$3,$4,$5,$6,$7::jsonb)',
      [
        actor.accountId,
        action,
        key,
        fingerprint,
        outcome,
        ref,
        JSON.stringify(result),
      ],
    );
  }

  private async business(
    client: PoolClient,
    actor: Actor,
    action: string,
    key: string,
    fingerprint: string,
    perform: () => Promise<unknown>,
  ) {
    await client.query('savepoint cart_business');
    try {
      return { value: await perform() };
    } catch (error) {
      if (
        !(error instanceof HttpException) ||
        ![400, 409].includes(error.getStatus())
      )
        throw error;
      await client.query('rollback to savepoint cart_business');
      const rejection = {
        status: error.getStatus(),
        body: error.getResponse(),
      };
      await this.save(
        client,
        actor,
        action,
        key,
        fingerprint,
        randomUUID(),
        rejection,
        'REJECTED',
      );
      return { error: rejection };
    }
  }

  private replay(saved: { outcome: string; result_body: unknown }) {
    if (saved.outcome === 'SUCCESS') return { value: saved.result_body };
    const error = saved.result_body as { status: number; body: object };
    return { error };
  }

  private unwrap(result: {
    value?: unknown;
    error?: { status: number; body: string | object };
  }) {
    if (result.error)
      throw new HttpException(result.error.body, result.error.status);
    return result.value;
  }

  // Discover parents before locks, then verify the parent mapping after locking all levels.
  private async catalog(
    client: PoolClient,
    ids: string[],
  ): Promise<Map<string, Catalog>> {
    const sorted = [...new Set(ids)].sort();
    if (!sorted.length) return new Map();
    const parents = await client.query<{
      sku_id: string;
      product_id: string;
      category_id: string;
    }>(
      'select s.id as sku_id,s.product_id,p.category_id from merchant.skus s join merchant.products p on p.id=s.product_id where s.id=any($1::uuid[]) order by s.id',
      [sorted],
    );
    if (parents.rowCount !== sorted.length) cartError('CONFLICT', 409);
    const categories = [
      ...new Set(parents.rows.map((x) => x.category_id)),
    ].sort();
    const products = [...new Set(parents.rows.map((x) => x.product_id))].sort();
    await client.query(
      'select id from merchant.categories where id=any($1::uuid[]) order by id for share',
      [categories],
    );
    await client.query(
      'select id from merchant.products where id=any($1::uuid[]) order by id for share',
      [products],
    );
    await client.query(
      'select id from merchant.skus where id=any($1::uuid[]) order by id for share',
      [sorted],
    );
    const current = await client.query<
      Catalog & { product_id: string; category_id: string }
    >(
      `select s.id as sku_id,s.product_id,p.category_id,s.price_vnd,
       (s.status='ACTIVE' and p.status='ACTIVE' and c.status='ACTIVE') as active,
       coalesce(i.physical-i.reserved,0) as available
       from merchant.skus s join merchant.products p on p.id=s.product_id
       join merchant.categories c on c.id=p.category_id left join merchant.inventory_balances i on i.sku_id=s.id
       where s.id=any($1::uuid[]) order by s.id`,
      [sorted],
    );
    if (
      current.rows.length !== parents.rows.length ||
      current.rows.some(
        (x, i) =>
          x.product_id !== parents.rows[i]!.product_id ||
          x.category_id !== parents.rows[i]!.category_id,
      )
    )
      cartError('CONFLICT', 409);
    return new Map(current.rows.map((x) => [x.sku_id, x]));
  }

  async merge(
    actor: Actor,
    token: string | undefined,
    key: string | undefined,
    input: unknown,
  ) {
    if (
      !key ||
      !cartUuid.test(key) ||
      !object(input) ||
      Object.keys(input).sort().join(',') !==
        'customerCartVersion,guestCartVersion' ||
      !isCartVersion(input.guestCartVersion) ||
      !isCartVersion(input.customerCartVersion)
    )
      cartError('INVALID_INPUT', 400);
    if (!token || !isGuestCartToken(token)) cartError('NOT_FOUND', 404);
    const digest = guestCartDigest(token);
    const guestVersion = input.guestCartVersion;
    const customerVersion = input.customerCartVersion;
    const fingerprint = hash([digest, guestVersion, customerVersion]);
    const completed = await this.carts.transact(async (client) => {
      const saved = await this.operation(
        client,
        actor,
        mergeAction,
        key.toLowerCase(),
        fingerprint,
      );
      const proof = await client.query<{
        id: string;
        version: string;
        consumed_at: Date | null;
        valid: boolean;
        merge_id: string | null;
        account_id: string | null;
        guest_version: string | null;
      }>(
        `select c.id,c.version,c.consumed_at,c.expires_at>clock_timestamp() as valid,m.id as merge_id,m.account_id,m.guest_version
         from merchant.carts c left join merchant.cart_merges m on m.guest_cart_id=c.id where c.guest_token_hash=$1`,
        [digest],
      );
      const guest = proof.rows[0];
      if (
        !guest ||
        (guest.consumed_at &&
          (guest.account_id !== actor.accountId ||
            guest.guest_version !== guestVersion)) ||
        (!guest.consumed_at && !guest.valid)
      )
        cartError('NOT_FOUND', 404);
      if (saved) return this.replay(saved);
      if (guest.merge_id) {
        const original = await client.query<{ result_body: unknown }>(
          "select result_body from merchant.operation_keys where actor_id=$1 and action=$2 and result_ref=$3 and outcome='SUCCESS' order by created_at limit 1",
          [actor.accountId, mergeAction, guest.merge_id],
        );
        if (!original.rows[0]) cartError('CONFLICT', 409);
        await this.save(
          client,
          actor,
          mergeAction,
          key.toLowerCase(),
          fingerprint,
          guest.merge_id,
          original.rows[0].result_body,
        );
        return { value: original.rows[0].result_body };
      }
      return this.business(
        client,
        actor,
        mergeAction,
        key.toLowerCase(),
        fingerprint,
        async () => {
          await client.query(
            'insert into merchant.carts(account_id) values ($1) on conflict (account_id) do nothing',
            [actor.accountId],
          );
          const target = await client.query<{ id: string }>(
            'select id from merchant.carts where account_id=$1',
            [actor.accountId],
          );
          const targetId = target.rows[0]!.id;
          const before = await client.query<Line>(
            'select sku_id,quantity,observed_price_vnd from merchant.cart_lines where cart_id=$1 order by sku_id',
            [guest.id],
          );
          const catalog = await this.catalog(
            client,
            before.rows.map((x) => x.sku_id),
          );
          const locked = await client.query<
            CartRow & { consumed_at: Date | null; valid: boolean }
          >(
            'select id,version,updated_at,consumed_at,expires_at>clock_timestamp() as valid from merchant.carts where id=any($1::uuid[]) order by id for update',
            [[guest.id, targetId].sort()],
          );
          const guestCart = locked.rows.find((x) => x.id === guest.id);
          const cart = locked.rows.find((x) => x.id === targetId);
          if (!guestCart || !cart || guestCart.consumed_at || !guestCart.valid)
            cartError('NOT_FOUND', 404);
          if (
            guestCart.version !== guestVersion ||
            cart.version !== customerVersion
          )
            cartError(
              'CONFLICT',
              409,
              await this.carts.project(client, cart, 'CUSTOMER'),
            );
          const lines = await client.query<Line>(
            'select sku_id,quantity,observed_price_vnd from merchant.cart_lines where cart_id=$1 order by sku_id',
            [guest.id],
          );
          if (JSON.stringify(lines.rows) !== JSON.stringify(before.rows))
            cartError('CONFLICT', 409);
          const customerLines = await client.query<Line>(
            'select sku_id,quantity,observed_price_vnd from merchant.cart_lines where cart_id=$1',
            [targetId],
          );
          const existing = new Map(
            customerLines.rows.map((x) => [x.sku_id, x]),
          );
          let count = customerLines.rows.length;
          const mergeId = randomUUID();
          await client.query(
            'insert into merchant.cart_merges(id,guest_cart_id,guest_version,account_id,customer_cart_id) values ($1,$2,$3,$4,$5)',
            [mergeId, guest.id, guestVersion, actor.accountId, targetId],
          );
          for (const line of lines.rows) {
            const old = existing.get(line.sku_id);
            const sku = catalog.get(line.sku_id)!;
            const quantity = line.quantity + (old?.quantity ?? 0);
            const lineLimit = !old && count >= 50;
            const quantityLimit = quantity > 99;
            const unavailable = !sku.active || sku.available < quantity;
            const priceChanged =
              line.observed_price_vnd !== sku.price_vnd ||
              (!!old && old.observed_price_vnd !== sku.price_vnd);
            if (lineLimit || quantityLimit || unavailable || priceChanged) {
              await client.query(
                `insert into merchant.cart_merge_conflicts(merge_id,sku_id,guest_quantity,customer_quantity,guest_price_vnd,customer_price_vnd,current_price_vnd,line_limit,quantity_limit,unavailable,price_changed) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
                [
                  mergeId,
                  line.sku_id,
                  line.quantity,
                  old?.quantity ?? 0,
                  line.observed_price_vnd,
                  old?.observed_price_vnd ?? null,
                  sku.price_vnd,
                  lineLimit,
                  quantityLimit,
                  unavailable,
                  priceChanged,
                ],
              );
            } else if (old) {
              await client.query(
                'update merchant.cart_lines set quantity=$3,updated_at=clock_timestamp() where cart_id=$1 and sku_id=$2',
                [targetId, line.sku_id, quantity],
              );
            } else {
              const slot = await this.carts.freeSlot(client, targetId);
              await client.query(
                'insert into merchant.cart_lines(cart_id,sku_id,slot,quantity,observed_price_vnd) values ($1,$2,$3,$4,$5)',
                [
                  targetId,
                  line.sku_id,
                  slot,
                  line.quantity,
                  line.observed_price_vnd,
                ],
              );
              count++;
            }
          }
          await client.query(
            'update merchant.carts set consumed_at=clock_timestamp(),version=version+1,updated_at=clock_timestamp() where id=$1',
            [guest.id],
          );
          const projection = await this.carts.updateProjection(
            client,
            targetId,
            'CUSTOMER',
          );
          const conflicts =
            projection.unresolvedMerges.find((x) => x.mergeId === mergeId)
              ?.conflicts ?? [];
          const result = {
            mergeId,
            cart: projection,
            conflicts,
            resolved: conflicts.length === 0,
          };
          await this.save(
            client,
            actor,
            mergeAction,
            key.toLowerCase(),
            fingerprint,
            mergeId,
            result,
          );
          return result;
        },
      );
    });
    return this.unwrap(completed);
  }

  async resolve(
    actor: Actor,
    mergeId: string,
    key: string | undefined,
    input: unknown,
  ) {
    if (
      !cartUuid.test(mergeId) ||
      !key ||
      !cartUuid.test(key) ||
      !object(input) ||
      Object.keys(input).sort().join(',') !== 'decisions,expectedVersion' ||
      !isCartVersion(input.expectedVersion) ||
      !Array.isArray(input.decisions) ||
      input.decisions.length > 50
    )
      cartError('INVALID_INPUT', 400);
    const decisions: Decision[] = [];
    for (const value of input.decisions) {
      if (
        !object(value) ||
        typeof value.skuId !== 'string' ||
        !cartUuid.test(value.skuId) ||
        typeof value.action !== 'string' ||
        ![
          'KEEP_CUSTOMER',
          'KEEP_GUEST',
          'SET_QUANTITY',
          'DISCARD_GUEST',
        ].includes(value.action) ||
        Object.keys(value).some(
          (x) => !['skuId', 'action', 'quantity'].includes(x),
        ) ||
        (value.action === 'SET_QUANTITY'
          ? typeof value.quantity !== 'number' ||
            !Number.isInteger(value.quantity) ||
            value.quantity < 1 ||
            value.quantity > 99
          : value.quantity !== undefined)
      )
        cartError('INVALID_INPUT', 400);
      decisions.push({
        skuId: value.skuId.toLowerCase(),
        action: value.action as Decision['action'],
        ...(value.quantity === undefined
          ? {}
          : { quantity: value.quantity as number }),
      });
    }
    decisions.sort((a, b) => a.skuId.localeCompare(b.skuId));
    if (new Set(decisions.map((x) => x.skuId)).size !== decisions.length)
      cartError('INVALID_INPUT', 400);
    const version = input.expectedVersion;
    mergeId = mergeId.toLowerCase();
    const fingerprint = hash([mergeId, version, decisions]);
    const completed = await this.carts.transact(async (client) => {
      const saved = await this.operation(
        client,
        actor,
        resolutionAction,
        key.toLowerCase(),
        fingerprint,
      );
      const owned = await client.query<{ customer_cart_id: string }>(
        'select customer_cart_id from merchant.cart_merges where id=$1 and account_id=$2',
        [mergeId, actor.accountId],
      );
      if (!owned.rows[0]) cartError('NOT_FOUND', 404);
      if (saved) return this.replay(saved);
      return this.business(
        client,
        actor,
        resolutionAction,
        key.toLowerCase(),
        fingerprint,
        async () => {
          const conflicts = await client.query<{
            sku_id: string;
            guest_quantity: number;
            resolution: string | null;
          }>(
            'select sku_id,guest_quantity,resolution from merchant.cart_merge_conflicts where merge_id=$1 order by sku_id',
            [mergeId],
          );
          if (
            !conflicts.rows.length ||
            conflicts.rows.some((x) => x.resolution !== null)
          )
            cartError('CONFLICT', 409);
          if (
            conflicts.rows.length !== decisions.length ||
            conflicts.rows.some((x, i) => x.sku_id !== decisions[i]!.skuId)
          )
            cartError('INVALID_INPUT', 400);
          const catalog = await this.catalog(
            client,
            decisions.map((x) => x.skuId),
          );
          const carts = await client.query<CartRow>(
            'select id,version,updated_at from merchant.carts where id=$1 and account_id=$2 for update',
            [owned.rows[0]!.customer_cart_id, actor.accountId],
          );
          const cart = carts.rows[0];
          if (!cart) cartError('NOT_FOUND', 404);
          if (cart.version !== version)
            cartError(
              'CONFLICT',
              409,
              await this.carts.project(client, cart, 'CUSTOMER'),
            );
          const fresh = await client.query(
            'select 1 from merchant.cart_merge_conflicts where merge_id=$1 and resolution is not null limit 1',
            [mergeId],
          );
          if (fresh.rowCount) cartError('CONFLICT', 409);
          for (let i = 0; i < decisions.length; i++) {
            const decision = decisions[i]!;
            const previous = await client.query<Line>(
              'select sku_id,quantity,observed_price_vnd from merchant.cart_lines where cart_id=$1 and sku_id=$2',
              [cart.id, decision.skuId],
            );
            const old = previous.rows[0];
            const quantity =
              decision.action === 'SET_QUANTITY'
                ? decision.quantity!
                : decision.action === 'KEEP_GUEST'
                  ? conflicts.rows[i]!.guest_quantity
                  : old?.quantity;
            if (quantity !== undefined) {
              const sku = catalog.get(decision.skuId)!;
              if (!sku.active) cartError('NOT_AVAILABLE', 409);
              if (sku.available < quantity) cartError('OUT_OF_STOCK', 409);
              const slot = await this.carts.freeSlot(client, cart.id);
              if (!old && slot === undefined) cartError('INVALID_INPUT', 400);
              if (old) {
                await client.query(
                  'update merchant.cart_lines set quantity=$3,observed_price_vnd=$4,updated_at=clock_timestamp() where cart_id=$1 and sku_id=$2',
                  [cart.id, decision.skuId, quantity, sku.price_vnd],
                );
              } else {
                await client.query(
                  'insert into merchant.cart_lines(cart_id,sku_id,slot,quantity,observed_price_vnd) values ($1,$2,$3,$4,$5)',
                  [cart.id, decision.skuId, slot, quantity, sku.price_vnd],
                );
              }
            }
            await client.query(
              'update merchant.cart_merge_conflicts set resolution=$3,resolved_at=clock_timestamp() where merge_id=$1 and sku_id=$2 and resolution is null',
              [
                mergeId,
                decision.skuId,
                decision.action === 'DISCARD_GUEST' ? 'DISCARDED' : 'RESOLVED',
              ],
            );
          }
          const result = await this.carts.updateProjection(
            client,
            cart.id,
            'CUSTOMER',
          );
          await this.save(
            client,
            actor,
            resolutionAction,
            key.toLowerCase(),
            fingerprint,
            mergeId,
            result,
          );
          return result;
        },
      );
    });
    return this.unwrap(completed);
  }
}
