import { createHash, randomUUID } from 'node:crypto';
import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpException,
  Module,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import {
  IdentityAccess,
  type Actor,
} from '../identity/identity-access.service.js';
import { IdentityModule } from '../identity/identity.module.js';
import { MERCHANT_POOL } from '../identity/identity-db.js';
import type { Pool } from 'pg';

type Status = 'ACTIVE' | 'LOCKED' | 'DISABLED';
type RoleCode = 'CUSTOMER' | 'OPERATOR' | 'ADMIN' | 'ANALYST' | 'DATA_OPERATOR';
type RoleName = 'Customer' | 'Operator' | 'Admin' | 'Analyst' | 'DataOperator';
type Account = {
  id: string;
  email: string;
  displayName: string;
  status: Status;
  roles: RoleName[];
};
type SafeState = { status: Status; roles: RoleName[] };
type AccountChange = SafeState & { id: string };

const roleNames: Record<RoleCode, RoleName> = {
  CUSTOMER: 'Customer',
  OPERATOR: 'Operator',
  ADMIN: 'Admin',
  ANALYST: 'Analyst',
  DATA_OPERATOR: 'DataOperator',
};
const roleCodes = Object.fromEntries(
  Object.entries(roleNames).map(([code, name]) => [name, code]),
) as Record<RoleName, RoleCode>;
const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const correlationPattern = uuidPattern;
const safeRoles = Object.keys(roleNames) as RoleCode[];

function fail(code: string, status: number): never {
  throw new HttpException(
    {
      code,
      message: 'Không thể thực hiện yêu cầu.',
      fieldErrors: [],
      correlationId: randomUUID(),
      retryable: status === 503,
    },
    status,
  );
}

function inputObject(
  value: unknown,
  keys: readonly string[],
): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    fail('INVALID_INPUT', 400);
  const object = value as Record<string, unknown>;
  if (
    Object.keys(object).length !== keys.length ||
    keys.some((key) => !(key in object))
  )
    fail('INVALID_INPUT', 400);
  return object;
}

function requiredText(value: unknown, max: number): string {
  if (typeof value !== 'string') fail('INVALID_INPUT', 400);
  const text = value.trim().normalize('NFC');
  if (!text || [...text].length > max || /[\p{Cc}\p{Cf}]/u.test(text))
    fail('INVALID_INPUT', 400);
  return text;
}

const sensitiveReasonPatterns = [
  /[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/iu,
  /\b(?:phone|telephone|tel)\b.{0,12}\+?\d[\d\s().-]{6,14}\d/iu,
  /\+\d[\d\s().-]{6,14}\d/iu,
  /(?:\(\d{3,4}\)|\b\d{3,4})[-. ]\d{3}[-. ]\d{3,4}\b/iu,
  /\b0\d{9,10}\b/iu,
  /\b(?:password|passwd|token|secret|authorization|api[_ -]?key|access[_ -]?key|private[_ -]?key)\b/iu,
  /\bbearer\s+\S+/iu,
  /\b(?:sk_(?:live|test)_|gh[opusr]_|glpat-)[A-Za-z0-9_-]{8,}/iu,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/iu,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/iu,
];

function safeReason(value: unknown): string {
  const reason = requiredText(value, 500);
  for (const pattern of sensitiveReasonPatterns) {
    if (pattern.test(reason)) fail('INVALID_INPUT', 400);
  }
  return reason;
}

function parseReason(value: unknown): string {
  return safeReason(inputObject(value, ['reason']).reason);
}

function parseRoles(value: unknown): { roles: RoleCode[]; reason: string } {
  const body = inputObject(value, ['roles', 'reason']);
  if (!Array.isArray(body.roles)) fail('INVALID_INPUT', 400);
  const names: RoleName[] = [];
  for (const role of body.roles) {
    if (typeof role !== 'string' || !Object.hasOwn(roleCodes, role))
      fail('INVALID_INPUT', 400);
    names.push(role as RoleName);
  }
  if (new Set(names).size !== names.length) fail('INVALID_INPUT', 400);
  return {
    roles: names.map((name) => roleCodes[name]).sort(),
    reason: safeReason(body.reason),
  };
}

function pageInput(pageValue: unknown, sizeValue: unknown) {
  const parse = (value: unknown, fallback: number, max: number) => {
    if (value === undefined) return fallback;
    if (typeof value !== 'string' || !/^[1-9]\d*$/u.test(value))
      fail('INVALID_INPUT', 400);
    const number = Number(value);
    if (!Number.isSafeInteger(number) || number > max)
      fail('INVALID_INPUT', 400);
    return number;
  };
  return {
    page: parse(pageValue, 1, Number.MAX_SAFE_INTEGER),
    pageSize: parse(sizeValue, 20, 100),
  };
}

function normalizeRoles(values: readonly string[]): RoleName[] {
  return values
    .filter((value): value is RoleCode => safeRoles.includes(value as RoleCode))
    .map((value) => roleNames[value]);
}

function parseSafeState(value: string | null): SafeState {
  if (!value) fail('UNAVAILABLE', 503);
  try {
    const parsed = JSON.parse(value) as { status?: unknown; roles?: unknown };
    if (
      !['ACTIVE', 'LOCKED', 'DISABLED'].includes(String(parsed.status)) ||
      !Array.isArray(parsed.roles) ||
      parsed.roles.some(
        (role) => typeof role !== 'string' || !Object.hasOwn(roleCodes, role),
      )
    )
      fail('UNAVAILABLE', 503);
    return {
      status: parsed.status as Status,
      roles: parsed.roles as RoleName[],
    };
  } catch {
    fail('UNAVAILABLE', 503);
  }
}

function toAccount(
  row: {
    id: string;
    email_normalized: string;
    display_name: string;
    status: Status;
  },
  state?: SafeState,
  roles?: string[],
): Account {
  return {
    id: row.id,
    email: row.email_normalized,
    displayName: row.display_name,
    status: state?.status ?? row.status,
    roles: state?.roles ?? normalizeRoles(roles ?? []),
  };
}

class AccessAdminService {
  constructor(private readonly pool: Pool | null) {}

  private database(): Pool {
    if (!this.pool) fail('UNAVAILABLE', 503);
    return this.pool;
  }

  async listAccounts(page: number, pageSize: number, email?: string) {
    const pool = this.database();
    const pattern =
      email === undefined
        ? null
        : requiredText(email, 254)
            .toLowerCase()
            .replace(/[\\%_]/gu, '\\$&');
    const offset = (page - 1) * pageSize;
    if (!Number.isSafeInteger(offset)) fail('INVALID_INPUT', 400);
    const result = await pool.query(
      `SELECT a.id, a.email_normalized, a.display_name, a.status,
              COALESCE(array_agg(ar.role_code ORDER BY ar.role_code) FILTER (WHERE ar.role_code IS NOT NULL), '{}') AS roles
         FROM merchant.accounts a
         LEFT JOIN merchant.account_roles ar ON ar.account_id = a.id
        WHERE $1::text IS NULL OR a.email_normalized = $1 OR a.email_normalized LIKE $1 || '%'
        GROUP BY a.id
        ORDER BY a.created_at DESC, a.id
        LIMIT $2 OFFSET $3`,
      [pattern, pageSize, offset],
    );
    const count = await pool.query(
      `SELECT count(*)::int AS total FROM merchant.accounts a
        WHERE $1::text IS NULL OR a.email_normalized = $1 OR a.email_normalized LIKE $1 || '%'`,
      [pattern],
    );
    return {
      items: result.rows.map((row) => toAccount(row, undefined, row.roles)),
      page,
      pageSize,
      total: count.rows[0].total,
    };
  }

  async listAudit(page: number, pageSize: number, accountId?: string) {
    if (accountId !== undefined && !uuidPattern.test(accountId))
      fail('INVALID_INPUT', 400);
    const pool = this.database();
    const offset = (page - 1) * pageSize;
    if (!Number.isSafeInteger(offset)) fail('INVALID_INPUT', 400);
    const [events, total] = await Promise.all([
      pool.query(
        `SELECT id, actor_id, action, entity_type, entity_id, occurred_at,
                before_state, after_state, reason, outcome, correlation_id
           FROM merchant.audit_events
          WHERE $1::uuid IS NULL OR entity_id = $1
          ORDER BY occurred_at DESC, id DESC LIMIT $2 OFFSET $3`,
        [accountId ?? null, pageSize, offset],
      ),
      pool.query(
        `SELECT count(*)::int AS total FROM merchant.audit_events WHERE $1::uuid IS NULL OR entity_id = $1`,
        [accountId ?? null],
      ),
    ]);
    const safeChanges = (text: string | null) => {
      if (!text) return undefined;
      try {
        const state = JSON.parse(text) as Record<string, unknown>;
        const changes: Record<string, unknown> = {};
        if (['ACTIVE', 'LOCKED', 'DISABLED'].includes(String(state.status)))
          changes.status = state.status;
        if (
          Array.isArray(state.roles) &&
          state.roles.every(
            (role) =>
              typeof role === 'string' && Object.hasOwn(roleCodes, role),
          )
        )
          changes.roles = state.roles;
        return Object.keys(changes).length ? changes : undefined;
      } catch {
        return undefined;
      }
    };
    return {
      items: events.rows.map((row) => {
        const before = safeChanges(row.before_state);
        const after = safeChanges(row.after_state);
        return {
          id: row.id,
          actorId: row.actor_id,
          action: row.action,
          entityType: row.entity_type,
          entityId: row.entity_id,
          occurredAt: new Date(row.occurred_at).toISOString(),
          outcome: row.outcome,
          correlationId: row.correlation_id,
          ...(row.reason ? { reason: row.reason } : {}),
          changes: {
            ...(before ? { before } : {}),
            ...(after ? { after } : {}),
          },
        };
      }),
      page,
      pageSize,
      total: total.rows[0].total,
    };
  }

  async mutate(
    actor: Actor,
    accountId: string,
    action:
      | 'account.lock'
      | 'account.unlock'
      | 'account.disable'
      | 'account.reactivate'
      | 'role.assign',
    key: string,
    reason: string,
    requestedRoles?: RoleCode[],
    correlationId: string = randomUUID(),
  ): Promise<AccountChange> {
    if (!uuidPattern.test(accountId) || !uuidPattern.test(key))
      fail('INVALID_INPUT', 400);
    accountId = accountId.toLowerCase();
    key = key.toLowerCase();
    const canonical = JSON.stringify({
      accountId,
      action,
      roles: requestedRoles ?? null,
      reason,
    });
    const fingerprint = createHash('sha256').update(canonical).digest('hex');
    const pool = this.database();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const lockIdentity = `${actor.accountId}:${action}:${key}`;
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`m1-access-admin:${lockIdentity}`],
      );
      const guard = await client.query(
        'SELECT id FROM merchant.admin_guard WHERE id = true FOR UPDATE',
      );
      if (guard.rowCount !== 1) fail('UNAVAILABLE', 503);
      const affected = [...new Set([actor.accountId, accountId])].sort();
      const locked = await client.query(
        `SELECT id, status FROM merchant.accounts WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`,
        [affected],
      );
      const actorRow = locked.rows.find((row) => row.id === actor.accountId);
      const targetRow = locked.rows.find((row) => row.id === accountId);
      if (!actorRow) fail('UNAUTHENTICATED', 401);
      const liveSession = await client.query(
        `SELECT 1 FROM merchant.sessions
          WHERE id = $1 AND account_id = $2 AND revoked_at IS NULL AND expires_at > statement_timestamp()`,
        [actor.sessionId, actor.accountId],
      );
      const actorRole = await client.query(
        `SELECT 1 FROM merchant.account_roles WHERE account_id = $1 AND role_code = 'ADMIN'`,
        [actor.accountId],
      );
      if (actorRow.status !== 'ACTIVE' || !liveSession.rowCount)
        fail('UNAUTHENTICATED', 401);
      if (!actorRole.rowCount) fail('FORBIDDEN', 403);
      if (!targetRow) fail('NOT_FOUND', 404);

      const prior = await client.query(
        `SELECT fingerprint, outcome, result_ref FROM merchant.operation_keys
          WHERE actor_id = $1 AND action = $2 AND key = $3`,
        [actor.accountId, action, key],
      );
      if (prior.rowCount) {
        if (prior.rows[0].fingerprint !== fingerprint) {
          fail('IDEMPOTENCY_CONFLICT', 409);
        }
        if (prior.rows[0].outcome === 'CONFLICT') fail('CONFLICT', 409);
        const event = await client.query(
          `SELECT entity_id, after_state FROM merchant.audit_events WHERE id = $1 AND actor_id = $2 AND outcome = 'SUCCEEDED'`,
          [prior.rows[0].result_ref, actor.accountId],
        );
        if (!event.rowCount) fail('UNAVAILABLE', 503);
        const state = parseSafeState(event.rows[0].after_state);
        await client.query('COMMIT');
        return { id: event.rows[0].entity_id, ...state };
      }

      const rejectConflict = async (): Promise<never> => {
        const auditId = randomUUID();
        await client.query(
          `INSERT INTO merchant.audit_events
          (id, actor_id, action, entity_type, entity_id, outcome, correlation_id)
          VALUES ($1, $2, $3, 'account', $4, 'DENIED', $5)`,
          [auditId, actor.accountId, action, accountId, correlationId],
        );
        await client.query(
          `INSERT INTO merchant.operation_keys
          (actor_id, action, key, fingerprint, outcome, result_ref)
          VALUES ($1, $2, $3, $4, 'CONFLICT', $5)`,
          [actor.accountId, action, key, fingerprint, auditId],
        );
        await client.query('COMMIT');
        fail('CONFLICT', 409);
      };

      const roleRows = await client.query(
        `SELECT role_code FROM merchant.account_roles WHERE account_id = $1 ORDER BY role_code`,
        [accountId],
      );
      const before: SafeState = {
        status: targetRow.status,
        roles: normalizeRoles(roleRows.rows.map((row) => row.role_code)),
      };
      let nextStatus = before.status;
      let nextRoles = roleRows.rows.map((row) => row.role_code as RoleCode);
      if (action === 'account.lock') {
        if (before.status !== 'ACTIVE') return await rejectConflict();
        nextStatus = 'LOCKED';
      } else if (action === 'account.unlock') {
        if (before.status !== 'LOCKED') return await rejectConflict();
        nextStatus = 'ACTIVE';
      } else if (action === 'account.disable') {
        if (before.status === 'DISABLED') return await rejectConflict();
        nextStatus = 'DISABLED';
      } else if (action === 'account.reactivate') {
        if (before.status !== 'DISABLED') return await rejectConflict();
        nextStatus = 'ACTIVE';
      } else {
        if (!requestedRoles) fail('INVALID_INPUT', 400);
        nextRoles = requestedRoles;
      }

      const wasActiveAdmin =
        before.status === 'ACTIVE' && before.roles.includes('Admin');
      const remainsActiveAdmin =
        nextStatus === 'ACTIVE' && nextRoles.includes('ADMIN');
      if (wasActiveAdmin && !remainsActiveAdmin) {
        const count = await client.query(
          `SELECT count(*)::int AS total FROM merchant.accounts a
            JOIN merchant.account_roles ar ON ar.account_id = a.id
           WHERE a.status = 'ACTIVE' AND ar.role_code = 'ADMIN'`,
        );
        if (count.rows[0].total <= 1) return await rejectConflict();
      }

      if (action === 'role.assign') {
        await client.query(
          'DELETE FROM merchant.account_roles WHERE account_id = $1',
          [accountId],
        );
        if (nextRoles.length)
          await client.query(
            `INSERT INTO merchant.account_roles (account_id, role_code)
             SELECT $1::uuid, role_code FROM unnest($2::text[]) AS role_code`,
            [accountId, nextRoles],
          );
      }
      const updated = await client.query(
        `UPDATE merchant.accounts
            SET status = $2, version = version + 1, authz_version = authz_version + 1,
                updated_at = clock_timestamp()
          WHERE id = $1
        RETURNING id, email_normalized, display_name, status, version`,
        [accountId, nextStatus],
      );
      if (action === 'account.lock' || action === 'account.disable') {
        await client.query(
          `UPDATE merchant.sessions SET revoked_at = COALESCE(revoked_at, clock_timestamp()), version = version + 1
            WHERE account_id = $1 AND revoked_at IS NULL`,
          [accountId],
        );
      }
      const after: SafeState = {
        status: nextStatus,
        roles: normalizeRoles(nextRoles),
      };
      const auditId = randomUUID();
      await client.query(
        `INSERT INTO merchant.audit_events
          (id, actor_id, action, entity_type, entity_id, before_state, after_state, reason, outcome, correlation_id)
         VALUES ($1, $2, $3, 'account', $4, $5, $6, $7, 'SUCCEEDED', $8)`,
        [
          auditId,
          actor.accountId,
          action,
          accountId,
          JSON.stringify(before),
          JSON.stringify(after),
          reason,
          correlationId,
        ],
      );
      await client.query(
        `INSERT INTO merchant.operation_keys (actor_id, action, key, fingerprint, outcome, result_ref)
         VALUES ($1, $2, $3, $4, 'SUCCEEDED', $5)`,
        [actor.accountId, action, key, fingerprint, auditId],
      );
      await client.query(
        `SELECT merchant.record_change('customer', $1::text, $2::bigint, 'upsert')`,
        [accountId.toLowerCase(), updated.rows[0].version],
      );
      await client.query('COMMIT');
      return { id: accountId, ...after };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      if (error instanceof HttpException) throw error;
      fail('UNAVAILABLE', 503);
    } finally {
      client.release();
    }
  }
}

@Controller('api/v1/admin')
class AccessAdminController {
  constructor(
    private readonly identity: IdentityAccess,
    private readonly service: AccessAdminService,
  ) {}

  private async authorize(authorization?: string): Promise<Actor> {
    const actor = await this.identity.authenticate(authorization);
    if (!actor.roles.includes('ADMIN')) fail('FORBIDDEN', 403);
    return actor;
  }

  @Get('accounts')
  async accounts(
    @Headers('authorization') authorization: string | undefined,
    @Query('page') pageValue?: string,
    @Query('pageSize') sizeValue?: string,
    @Query('email') email?: string,
  ) {
    await this.authorize(authorization);
    const { page, pageSize } = pageInput(pageValue, sizeValue);
    return this.service.listAccounts(page, pageSize, email);
  }

  @Get('audit')
  async audit(
    @Headers('authorization') authorization: string | undefined,
    @Query('page') pageValue?: string,
    @Query('pageSize') sizeValue?: string,
    @Query('accountId') accountId?: string,
  ) {
    await this.authorize(authorization);
    const { page, pageSize } = pageInput(pageValue, sizeValue);
    return this.service.listAudit(page, pageSize, accountId);
  }

  @Post('accounts/:accountId/lock')
  @HttpCode(200)
  lock(
    @Headers('authorization') auth: string | undefined,
    @Param('accountId') id: string,
    @Headers('idempotency-key') key: string | undefined,
    @Headers('x-correlation-id') correlation: string | undefined,
    @Body() body: unknown,
  ) {
    return this.command(auth, id, key, correlation, body, 'account.lock');
  }

  @Post('accounts/:accountId/unlock')
  @HttpCode(200)
  unlock(
    @Headers('authorization') auth: string | undefined,
    @Param('accountId') id: string,
    @Headers('idempotency-key') key: string | undefined,
    @Headers('x-correlation-id') correlation: string | undefined,
    @Body() body: unknown,
  ) {
    return this.command(auth, id, key, correlation, body, 'account.unlock');
  }

  @Post('accounts/:accountId/disable')
  @HttpCode(200)
  disable(
    @Headers('authorization') auth: string | undefined,
    @Param('accountId') id: string,
    @Headers('idempotency-key') key: string | undefined,
    @Headers('x-correlation-id') correlation: string | undefined,
    @Body() body: unknown,
  ) {
    return this.command(auth, id, key, correlation, body, 'account.disable');
  }

  @Post('accounts/:accountId/reactivate')
  @HttpCode(200)
  reactivate(
    @Headers('authorization') auth: string | undefined,
    @Param('accountId') id: string,
    @Headers('idempotency-key') key: string | undefined,
    @Headers('x-correlation-id') correlation: string | undefined,
    @Body() body: unknown,
  ) {
    return this.command(auth, id, key, correlation, body, 'account.reactivate');
  }

  @Post('accounts/:accountId/roles')
  @HttpCode(200)
  replaceRoles(
    @Headers('authorization') auth: string | undefined,
    @Param('accountId') id: string,
    @Headers('idempotency-key') key: string | undefined,
    @Headers('x-correlation-id') correlation: string | undefined,
    @Body() body: unknown,
  ) {
    const parsed = parseRoles(body);
    return this.mutate(
      auth,
      id,
      key,
      correlation,
      parsed.reason,
      'role.assign',
      parsed.roles,
    );
  }

  private async command(
    auth: string | undefined,
    id: string,
    key: string | undefined,
    correlation: string | undefined,
    body: unknown,
    action:
      | 'account.lock'
      | 'account.unlock'
      | 'account.disable'
      | 'account.reactivate',
  ) {
    return this.mutate(auth, id, key, correlation, parseReason(body), action);
  }

  private async mutate(
    auth: string | undefined,
    id: string,
    key: string | undefined,
    correlation: string | undefined,
    reason: string,
    action:
      | 'account.lock'
      | 'account.unlock'
      | 'account.disable'
      | 'account.reactivate'
      | 'role.assign',
    roles?: RoleCode[],
  ) {
    const actor = await this.identity.authenticate(auth);
    if (!actor.roles.includes('ADMIN')) fail('FORBIDDEN', 403);
    if (!key || !uuidPattern.test(key)) fail('INVALID_INPUT', 400);
    const correlationId =
      correlation && correlationPattern.test(correlation)
        ? correlation
        : randomUUID();
    return this.service.mutate(
      actor,
      id,
      action,
      key,
      reason,
      roles,
      correlationId,
    );
  }
}

@Module({
  imports: [IdentityModule],
  controllers: [AccessAdminController],
  providers: [
    {
      provide: AccessAdminService,
      inject: [MERCHANT_POOL],
      useFactory: (pool: Pool | null) => new AccessAdminService(pool),
    },
  ],
})
export class AccessAdminModule {}
