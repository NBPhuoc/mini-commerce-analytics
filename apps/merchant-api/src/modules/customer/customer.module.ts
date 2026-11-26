import { randomUUID } from 'node:crypto';
import {
  Body,
  Controller,
  Delete,
  Headers,
  HttpCode,
  HttpException,
  Inject,
  Module,
  Param,
  Patch,
  Post,
  Get,
} from '@nestjs/common';
import { and, eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { accounts, addresses, storeSettings } from '@mec/merchant-db/schema';
import type { Pool } from 'pg';
import { IdentityModule } from '../identity/identity.module.js';
import { IdentityAccess } from '../identity/identity-access.service.js';
import { MERCHANT_POOL } from '../identity/identity-db.js';

function fail(code: string, status: number): never {
  throw new HttpException(
    {
      code,
      message: 'Không thể thực hiện yêu cầu.',
      fieldErrors: [],
      correlationId: randomUUID(),
      retryable: false,
    },
    status,
  );
}

function object(
  value: unknown,
  keys: readonly string[],
): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    fail('INVALID_INPUT', 400);
  const result = value as Record<string, unknown>;
  if (
    Object.keys(result).length !== keys.length ||
    keys.some((key) => !(key in result))
  )
    fail('INVALID_INPUT', 400);
  return result;
}

function text(value: unknown, max: number): string {
  if (typeof value !== 'string') fail('INVALID_INPUT', 400);
  const result = value.trim().normalize('NFC');
  if (!result || [...result].length > max || /[\p{Cc}\p{Cf}]/u.test(result))
    fail('INVALID_INPUT', 400);
  return result;
}

function addressInput(value: unknown, serviceLocality: string) {
  const body = object(value, ['recipientName', 'phone', 'locality', 'detail']);
  const recipient = text(body.recipientName, 120);
  const phone = text(body.phone, 20).replace(/[ -]/g, '');
  if (!/^\+?\d{8,15}$/.test(phone)) fail('INVALID_INPUT', 400);
  const locality = text(body.locality, 120);
  if (
    locality.toLocaleLowerCase('vi') !==
    serviceLocality.trim().normalize('NFC').toLocaleLowerCase('vi')
  )
    fail('INVALID_ADDRESS', 400);
  return { recipient, phone, locality, detail: text(body.detail, 500) };
}

function presentAddress(row: typeof addresses.$inferSelect) {
  return {
    id: row.id,
    recipientName: row.recipient,
    phone: row.phone,
    locality: row.locality,
    detail: row.detail,
    isDefault: row.isDefault,
    version: row.version.toString(),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

const roleNames: Record<string, string> = {
  CUSTOMER: 'Customer',
  OPERATOR: 'Operator',
  ADMIN: 'Admin',
  ANALYST: 'Analyst',
  DATA_OPERATOR: 'DataOperator',
};
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Controller('api/v1/me')
class CustomerController {
  constructor(
    private readonly identity: IdentityAccess,
    @Inject(MERCHANT_POOL) private readonly pool: Pool | null,
  ) {}

  private db() {
    if (!this.pool) fail('UNAVAILABLE', 503);
    return drizzle(this.pool);
  }

  private async actor(authorization: string | undefined, customer = true) {
    const actor = await this.identity.authenticate(authorization);
    if (customer && !actor.roles.includes('CUSTOMER')) fail('FORBIDDEN', 403);
    return actor;
  }

  private async serviceLocality() {
    const [settings] = await this.db()
      .select({ locality: storeSettings.locality })
      .from(storeSettings)
      .where(eq(storeSettings.id, true));
    return settings?.locality ?? process.env.SERVICE_LOCALITY ?? 'TP.HCM';
  }

  @Get()
  async profile(@Headers('authorization') authorization: string | undefined) {
    const actor = await this.actor(authorization, false);
    const [row] = await this.db()
      .select()
      .from(accounts)
      .where(eq(accounts.id, actor.accountId));
    if (!row) fail('UNAUTHENTICATED', 401);
    return {
      id: row.id,
      email: row.emailNormalized,
      displayName: row.displayName,
      status: row.status,
      roles: actor.roles.map((role: string) => roleNames[role]),
    };
  }

  @Patch()
  async updateProfile(
    @Headers('authorization') authorization: string | undefined,
    @Body() input: unknown,
  ) {
    const actor = await this.actor(authorization);
    const displayName = text(object(input, ['displayName']).displayName, 120);
    const row = await this.db().transaction(async (tx) => {
      const [updated] = await tx
        .update(accounts)
        .set({
          displayName,
          version: sql`${accounts.version} + 1`,
          updatedAt: new Date(),
        })
        .where(
          and(eq(accounts.id, actor.accountId), eq(accounts.status, 'ACTIVE')),
        )
        .returning();
      if (!updated) fail('UNAUTHENTICATED', 401);
      await tx.execute(
        sql`select merchant.record_change('customer', ${updated.id}::text, ${updated.version.toString()}::bigint, 'upsert')`,
      );
      return updated;
    });
    return {
      id: row.id,
      email: row.emailNormalized,
      displayName: row.displayName,
      status: row.status,
      roles: actor.roles.map((role: string) => roleNames[role]),
    };
  }

  @Get('addresses')
  async list(@Headers('authorization') authorization: string | undefined) {
    const actor = await this.actor(authorization);
    const rows = await this.db()
      .select()
      .from(addresses)
      .where(
        and(
          eq(addresses.accountId, actor.accountId),
          eq(addresses.active, true),
        ),
      )
      .orderBy(addresses.createdAt, addresses.id);
    return { items: rows.map(presentAddress) };
  }

  @Post('addresses')
  async create(
    @Headers('authorization') authorization: string | undefined,
    @Body() input: unknown,
  ) {
    const actor = await this.actor(authorization);
    const [row] = await this.db()
      .insert(addresses)
      .values({
        accountId: actor.accountId,
        ...addressInput(input, await this.serviceLocality()),
      })
      .returning();
    return presentAddress(row!);
  }

  @Patch('addresses/:id')
  async update(
    @Headers('authorization') authorization: string | undefined,
    @Param('id') id: string,
    @Body() input: unknown,
  ) {
    const actor = await this.actor(authorization);
    if (!uuid.test(id)) fail('NOT_FOUND', 404);
    const [row] = await this.db()
      .update(addresses)
      .set({
        ...addressInput(input, await this.serviceLocality()),
        version: sql`${addresses.version} + 1`,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(addresses.id, id),
          eq(addresses.accountId, actor.accountId),
          eq(addresses.active, true),
        ),
      )
      .returning();
    if (!row) fail('NOT_FOUND', 404);
    return presentAddress(row);
  }

  @Delete('addresses/:id')
  @HttpCode(204)
  async remove(
    @Headers('authorization') authorization: string | undefined,
    @Param('id') id: string,
  ) {
    const actor = await this.actor(authorization);
    if (!uuid.test(id)) fail('NOT_FOUND', 404);
    const [row] = await this.db()
      .update(addresses)
      .set({
        active: false,
        isDefault: false,
        version: sql`${addresses.version} + 1`,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(addresses.id, id),
          eq(addresses.accountId, actor.accountId),
          eq(addresses.active, true),
        ),
      )
      .returning({ id: addresses.id });
    if (!row) fail('NOT_FOUND', 404);
  }

  @Post('addresses/:id/default')
  @HttpCode(200)
  async defaultAddress(
    @Headers('authorization') authorization: string | undefined,
    @Param('id') id: string,
  ) {
    const actor = await this.actor(authorization);
    if (!uuid.test(id)) fail('NOT_FOUND', 404);
    return this.db().transaction(async (tx) => {
      await tx.execute(
        sql`select id from merchant.accounts where id = ${actor.accountId}::uuid for update`,
      );
      const [target] = await tx
        .select()
        .from(addresses)
        .where(
          and(
            eq(addresses.id, id),
            eq(addresses.accountId, actor.accountId),
            eq(addresses.active, true),
          ),
        )
        .for('update');
      if (!target) fail('NOT_FOUND', 404);
      if (!target.isDefault) {
        await tx
          .update(addresses)
          .set({
            isDefault: false,
            version: sql`${addresses.version} + 1`,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(addresses.accountId, actor.accountId),
              eq(addresses.active, true),
              eq(addresses.isDefault, true),
            ),
          );
        const [row] = await tx
          .update(addresses)
          .set({
            isDefault: true,
            version: sql`${addresses.version} + 1`,
            updatedAt: new Date(),
          })
          .where(eq(addresses.id, id))
          .returning();
        return presentAddress(row!);
      }
      return presentAddress(target);
    });
  }
}

@Module({ imports: [IdentityModule], controllers: [CustomerController] })
export class CustomerModule {}
