import { randomUUID } from 'node:crypto';
import {
  Body,
  Controller,
  Get,
  Header,
  Headers,
  Module,
  Patch,
} from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import { auditEvents, storeSettings } from '@mec/merchant-db/schema';
import { parseUnitPriceVnd } from '@mec/domain';
import { CatalogAdminModule } from '../catalog-admin/catalog-admin.module.js';
import {
  CatalogCommands,
  catalogError as fail,
} from '../catalog-admin/catalog-commands.js';
import { unavailable } from '../identity/identity-error.js';

const settingsId = '00000000-0000-4000-8000-000000000001';
const settingsAction = 'store.settings.update';

function text(value: unknown, max: number): string {
  if (typeof value !== 'string') fail('INVALID_INPUT', 400);
  const result = value.trim().normalize('NFC');
  if (
    !result ||
    [...result].length > max ||
    /[\p{Cc}\p{Cf}\p{Cs}]/u.test(result)
  )
    fail('INVALID_INPUT', 400);
  return result;
}

function present(settings: typeof storeSettings.$inferSelect) {
  return {
    locality: settings.locality,
    shippingFee: settings.shippingFeeVnd.toString(),
    freeShippingThreshold:
      settings.freeShippingThresholdVnd?.toString() ?? null,
    version: settings.version.toString(),
    updatedAt: settings.updatedAt.toISOString(),
  };
}

@Controller('api/v1/admin/settings')
class SettingsController {
  constructor(private readonly commands: CatalogCommands) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  async get(@Headers('authorization') auth: string | undefined) {
    await this.commands.requireActor(auth, 'ADMIN');
    const [settings] = await this.commands.db().select().from(storeSettings);
    if (!settings) throw unavailable();
    return present(settings);
  }

  @Patch()
  @Header('Cache-Control', 'no-store')
  async update(
    @Headers('authorization') auth: string | undefined,
    @Headers('idempotency-key') key: string | undefined,
    @Body() input: unknown,
  ) {
    if (!input || typeof input !== 'object' || Array.isArray(input))
      fail('INVALID_INPUT', 400);
    const values = input as Record<string, unknown>;
    const fields = [
      'locality',
      'shippingFee',
      'freeShippingThreshold',
      'expectedVersion',
      'reason',
    ];
    if (
      Object.keys(values).length !== fields.length ||
      fields.some((field) => !Object.hasOwn(values, field))
    )
      fail('INVALID_INPUT', 400);

    const locality = text(values.locality, 120);
    const reason = text(values.reason, 500);
    const expectedVersion = values.expectedVersion;
    const shippingFeeVnd = parseUnitPriceVnd(values.shippingFee);
    const rawThreshold = values.freeShippingThreshold;
    if (
      typeof expectedVersion !== 'string' ||
      !/^[1-9]\d{0,18}$/u.test(expectedVersion) ||
      BigInt(expectedVersion) > 9223372036854775807n ||
      shippingFeeVnd === undefined ||
      (rawThreshold !== null &&
        (typeof rawThreshold !== 'string' ||
          !/^(0|[1-9]\d{0,12})$/u.test(rawThreshold)))
    )
      fail('INVALID_INPUT', 400);
    const freeShippingThresholdVnd =
      rawThreshold === null ? null : BigInt(rawThreshold);

    const { result } = await this.commands.run(
      auth,
      key,
      settingsAction,
      {
        locality,
        shippingFee: shippingFeeVnd.toString(),
        freeShippingThreshold: rawThreshold,
        expectedVersion,
        reason,
      },
      async (tx, actorId) => {
        const [before] = await tx.select().from(storeSettings).for('update');
        if (!before) throw unavailable();
        if (before.version.toString() !== expectedVersion)
          return {
            status: 409,
            body: null,
            ref: settingsId,
            error: 'CONFLICT',
          };

        const [after] = await tx
          .update(storeSettings)
          .set({
            locality,
            shippingFeeVnd,
            freeShippingThresholdVnd,
            version: sql`${storeSettings.version} + 1`,
            updatedAt: sql`clock_timestamp()`,
          })
          .where(eq(storeSettings.id, true))
          .returning();
        if (!after) throw unavailable();
        await tx.insert(auditEvents).values({
          actorId,
          action: settingsAction,
          entityType: 'settings',
          entityId: settingsId,
          beforeState: JSON.stringify(present(before)),
          afterState: JSON.stringify(present(after)),
          reason,
          outcome: 'SUCCEEDED',
          correlationId: randomUUID(),
        });
        return { status: 200, body: present(after), ref: settingsId };
      },
      'ADMIN',
    );
    return result.body;
  }
}

@Module({ imports: [CatalogAdminModule], controllers: [SettingsController] })
export class SettingsModule {}
