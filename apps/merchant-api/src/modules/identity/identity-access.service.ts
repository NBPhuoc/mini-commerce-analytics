import { Inject, Injectable } from '@nestjs/common';
import { and, eq, gt, isNull, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { accounts, accountRoles, sessions } from '@mec/merchant-db/schema';
import type pg from 'pg';
import { MERCHANT_POOL } from './identity-db.js';
import { unauthorized, unavailable } from './identity-error.js';
import { readAccessToken } from './identity-token.js';

const roleCodes = [
  'CUSTOMER',
  'OPERATOR',
  'ADMIN',
  'ANALYST',
  'DATA_OPERATOR',
] as const;
export type RoleCode = (typeof roleCodes)[number];
export interface Actor {
  accountId: string;
  sessionId: string;
  roles: readonly RoleCode[];
}

@Injectable()
export class IdentityAccess {
  constructor(@Inject(MERCHANT_POOL) private readonly pool: pg.Pool | null) {}

  async authenticate(authorization: string | undefined): Promise<Actor> {
    const actor = readAccessToken(authorization);
    if (!this.pool) throw unavailable();
    const roles = await drizzle(this.pool)
      .select({ code: accountRoles.roleCode })
      .from(sessions)
      .innerJoin(accounts, eq(accounts.id, sessions.accountId))
      .leftJoin(accountRoles, eq(accountRoles.accountId, accounts.id))
      .where(
        and(
          eq(sessions.id, actor.sessionId),
          eq(accounts.id, actor.accountId),
          eq(accounts.status, 'ACTIVE'),
          isNull(sessions.revokedAt),
          gt(sessions.expiresAt, sql`statement_timestamp()`),
        ),
      )
      .catch(() => {
        throw unavailable();
      });
    if (roles.length === 0) throw unauthorized();
    return {
      ...actor,
      roles: roleCodes.filter((code) => roles.some((row) => row.code === code)),
    };
  }
}
