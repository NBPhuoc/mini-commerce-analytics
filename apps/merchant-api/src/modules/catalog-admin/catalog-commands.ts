import { createHash, randomUUID } from 'node:crypto';
import { HttpException, Inject, Injectable } from '@nestjs/common';
import { and, eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { auditEvents, operationKeys } from '@mec/merchant-db/schema';
import type { Pool } from 'pg';
import { IdentityAccess } from '../identity/identity-access.service.js';
import { MERCHANT_POOL } from '../identity/identity-db.js';
import {
  identityError,
  unauthorized,
  unavailable,
} from '../identity/identity-error.js';

export const catalogUuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

export function catalogError(code: string, status: number): never {
  throw identityError(status, code, 'Không thể thực hiện yêu cầu.');
}

type CatalogChange = {
  entity: 'category' | 'product' | 'sku' | 'inventory_balance';
  id: string;
  version: bigint | string;
};

export type CatalogResult = {
  status: number;
  body: unknown;
  ref: string;
  error?: string;
  changes?: CatalogChange[];
};

function fingerprintOf(payload: Record<string, unknown>): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function throwRejection(result: CatalogResult): void {
  if (!result.error) return;
  if (result.body && typeof result.body === 'object')
    throw new HttpException(result.body, result.status);
  catalogError(result.error, result.status);
}

@Injectable()
export class CatalogCommands {
  constructor(
    private readonly identity: IdentityAccess,
    @Inject(MERCHANT_POOL) private readonly pool: Pool | null,
  ) {}

  async requireActor(
    authorization: string | undefined,
    requiredRole: 'CATALOG' | 'ADMIN' = 'CATALOG',
  ) {
    const actor = await this.identity.authenticate(authorization);
    if (
      !actor.roles.includes('ADMIN') &&
      (requiredRole === 'ADMIN' || !actor.roles.includes('OPERATOR'))
    )
      catalogError('FORBIDDEN', 403);
    return actor;
  }

  db() {
    if (!this.pool) throw unavailable();
    return drizzle(this.pool);
  }

  async committedResult(
    authorization: string | undefined,
    key: string,
    action: string,
    payload: Record<string, unknown>,
  ): Promise<CatalogResult | undefined> {
    const actor = await this.requireActor(authorization);
    const [previous] = await this.db()
      .select()
      .from(operationKeys)
      .where(
        and(
          eq(operationKeys.actorId, actor.accountId),
          eq(operationKeys.action, action),
          eq(operationKeys.key, key.toLowerCase()),
        ),
      );
    if (!previous) return undefined;
    if (previous.fingerprint !== fingerprintOf(payload))
      catalogError('IDEMPOTENCY_CONFLICT', 409);
    if (!previous.resultBody) throw unavailable();
    const result = previous.resultBody as CatalogResult;
    throwRejection(result);
    return result;
  }

  async run(
    authorization: string | undefined,
    key: string | undefined,
    action: string,
    payload: Record<string, unknown>,
    perform: (
      tx: CatalogTransaction,
      actorId: string,
    ) => Promise<CatalogResult>,
    requiredRole: 'CATALOG' | 'ADMIN' = 'CATALOG',
  ): Promise<{ result: Omit<CatalogResult, 'changes'>; replay: boolean }> {
    const actor = await this.requireActor(authorization, requiredRole);
    if (!key || !catalogUuid.test(key)) catalogError('INVALID_INPUT', 400);
    const operationKey = key.toLowerCase();
    const fingerprint = fingerprintOf(payload);

    const output = await this.db()
      .transaction(async (tx) => {
        const lock = actor.accountId + ':' + action + ':' + operationKey;
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${lock}, 0))`,
        );
        const lockedAccount = await tx.execute(
          sql`select status from merchant.accounts where id = ${actor.accountId}::uuid for update`,
        );
        if (lockedAccount.rows[0]?.status !== 'ACTIVE') throw unauthorized();
        const session = await tx.execute(sql`
        select id from merchant.sessions where id = ${actor.sessionId}::uuid
        and account_id = ${actor.accountId}::uuid and revoked_at is null
        and expires_at > statement_timestamp()
      `);
        if (session.rowCount !== 1) throw unauthorized();
        const grant = await tx.execute(sql`
        select role_code from merchant.account_roles where account_id = ${actor.accountId}::uuid
        and (role_code = 'ADMIN' or (${requiredRole} <> 'ADMIN' and role_code = 'OPERATOR')) limit 1
      `);
        if (!grant.rowCount) catalogError('FORBIDDEN', 403);
        const [previous] = await tx
          .select()
          .from(operationKeys)
          .where(
            and(
              eq(operationKeys.actorId, actor.accountId),
              eq(operationKeys.action, action),
              eq(operationKeys.key, operationKey),
            ),
          );
        if (previous) {
          if (previous.fingerprint !== fingerprint)
            catalogError('IDEMPOTENCY_CONFLICT', 409);
          if (!previous.resultBody) throw unavailable();
          return { result: previous.resultBody as CatalogResult, replay: true };
        }
        const { changes, ...result } = await perform(tx, actor.accountId);
        if (result.error) {
          result.body = identityError(
            result.status,
            result.error,
            'Không thể thực hiện yêu cầu.',
          ).getResponse();
        }
        await tx.insert(operationKeys).values({
          actorId: actor.accountId,
          action,
          key: operationKey,
          fingerprint,
          outcome: result.error ?? 'SUCCEEDED',
          resultRef: result.ref,
          resultBody: result,
        });
        if (result.error) {
          await tx.insert(auditEvents).values({
            actorId: actor.accountId,
            action,
            entityType: action.split('.')[1] ?? 'catalog',
            entityId: result.ref,
            outcome: 'DENIED',
            correlationId: randomUUID(),
          });
        } else if (changes?.length) {
          const entries = changes.map(
            ({ entity, id, version }) => sql`
          jsonb_build_object('entity', ${entity}::text, 'entity_key', ${id}::text,
                             'version', ${version.toString()}::bigint, 'op', 'upsert')
        `,
          );
          await tx.execute(
            sql`select merchant.record_changes(jsonb_build_array(${sql.join(entries, sql`, `)}))`,
          );
        }
        return { result, replay: false };
      })
      .catch((error: unknown) => {
        if (error instanceof HttpException) throw error;
        throw unavailable();
      });
    throwRejection(output.result);
    return output;
  }
}

export type CatalogTransaction = Parameters<
  Parameters<ReturnType<CatalogCommands['db']>['transaction']>[0]
>[0];
