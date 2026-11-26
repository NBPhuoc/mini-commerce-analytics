import {
  Controller,
  Get,
  Header,
  Headers,
  Injectable,
  Module,
  OnApplicationShutdown,
  Query,
  Res,
} from '@nestjs/common';
import { IdentityAccess } from '../identity/identity-access.service.js';
import { IdentityModule } from '../identity/identity.module.js';
import { identityError, unavailable } from '../identity/identity-error.js';
import pg from 'pg';
type CsvResponse = {
  setHeader(name: string, value: string): void;
  send(body: string): void;
};

const datePattern = /^\d{4}-\d{2}-\d{2}$/u;
const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const tables = {
  cash: 'mart_daily_orders_cash',
  cancellation: 'mart_daily_cancellation_cohort',
  products: 'mart_daily_delivered_sku',
  customers: 'mart_customers_daily',
  inventory: 'mart_inventory',
} as const;
const views = {
  cash: [
    'business_date',
    'placed_orders',
    'ordered_merchandise_vnd',
    'delivered_orders',
    'completed_orders',
    'delivered_merchandise_vnd',
    'collected_vnd',
    'refunded_vnd',
    'net_cash_vnd',
    'aov_vnd',
  ],
  cancellation: [
    'business_date',
    'placed_orders',
    'cancelled_orders',
    'cancellation_rate',
  ],
  products: [
    'business_date',
    'sku_id',
    'sku_name',
    'category_id',
    'category_name',
    'delivered_quantity',
    'delivered_merchandise_vnd',
  ],
  customers: [
    'business_date',
    'new_customers',
    'repeat_customers',
    'history_complete',
  ],
  inventory: [
    'business_date',
    'cutoff_at',
    'sku_id',
    'physical',
    'reserved',
    'available',
    'low_stock_threshold',
    'is_low_stock',
    'age_seconds_at_publication',
  ],
} as const;
type Dataset = keyof typeof tables;
type Filter = { from: string; to: string; skuId?: string; categoryId?: string };

function invalid(): never {
  throw identityError(400, 'INVALID_INPUT', 'Bộ lọc báo cáo không hợp lệ.');
}
function date(value: unknown): string {
  if (typeof value !== 'string' || !datePattern.test(value)) invalid();
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (
    !Number.isFinite(parsed.getTime()) ||
    parsed.toISOString().slice(0, 10) !== value
  )
    invalid();
  return value;
}
function filters(
  query: Record<string, unknown>,
  allowed: readonly string[],
): Filter {
  if (
    Object.keys(query).some((key) => !['from', 'to', ...allowed].includes(key))
  )
    invalid();
  const from = date(query.from);
  const to = date(query.to);
  if (from >= to) invalid();
  const result: Filter = { from, to };
  for (const key of allowed) {
    const value = query[key];
    if (value !== undefined) {
      if (
        typeof value !== 'string' ||
        !value ||
        value.length > 128 ||
        /[\u0000-\u001f]/u.test(value)
      )
        invalid();
      if (key === 'skuId' && !uuidPattern.test(value)) invalid();
      result[key as 'skuId' | 'categoryId'] = value;
    }
  }
  return result;
}
function safeValue(value: unknown): unknown {
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Date) return value.toISOString();
  return value;
}
function csvCell(value: unknown): string {
  const text =
    value === null || value === undefined ? '' : String(safeValue(value));
  const safe = /^[\s]*[=+\-@]/u.test(text) ? `'${text}` : text;
  return `"${safe.replaceAll('"', '""')}"`;
}

@Injectable()
class AnalyticsService implements OnApplicationShutdown {
  private readonly pool = process.env.ANALYTICS_BI_DATABASE_URL
    ? new pg.Pool({
        connectionString: process.env.ANALYTICS_BI_DATABASE_URL,
        connectionTimeoutMillis: 3000,
        max: 5,
        statement_timeout: 5000,
        query_timeout: 5000,
      })
    : null;
  constructor() {
    this.pool?.on('error', () => {
      // BI connection loss must stay inside the reporting boundary.
    });
  }

  async onApplicationShutdown(): Promise<void> {
    await this.pool?.end();
  }

  async query<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    if (!this.pool) throw unavailable();
    const client = await this.pool.connect().catch(() => {
      throw unavailable();
    });
    let committed = false;
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const role = await client.query('SELECT current_user AS role');
      if (role.rows[0]?.role !== 'analytics_bi') throw unavailable();
      const value = await work(client);
      await client.query('COMMIT');
      committed = true;
      return value;
    } catch {
      throw unavailable();
    } finally {
      // Dispose failed read-only sessions without waiting for an unreachable database.
      client.release(!committed);
    }
  }

  async published<T extends pg.QueryResultRow>(
    client: pg.PoolClient,
    name: Dataset,
    params: unknown[] = [],
  ): Promise<T[]> {
    const predicate =
      params.length > 2
        ? ' AND ($3::text IS NULL OR sku_id::text = $3) AND ($4::text IS NULL OR category_id::text = $4)'
        : '';
    if (name === 'inventory') {
      const result = await client.query<T>(
        'SELECT business_date::text, cutoff_at, sku_id, physical, reserved, available, low_stock_threshold, is_low_stock, age_seconds_at_publication ' +
          'FROM published.mart_inventory WHERE business_date >= $1::date AND business_date < $2::date ' +
          "AND (valid_until IS NULL OR valid_until >= ($2::date::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')) " +
          'ORDER BY cutoff_at, sku_id',
        params,
      );
      return result.rows;
    }
    const columns = views[name]
      .map((column) =>
        column === 'business_date' ? 'business_date::text' : column,
      )
      .join(', ');
    const result = await client.query<T>(
      `SELECT ${columns} FROM published.${tables[name]} WHERE business_date >= $1::date AND business_date < $2::date${predicate} ORDER BY business_date`,
      params,
    );
    return result.rows;
  }

  async status(client: pg.PoolClient) {
    const relation = await client.query<{ present: boolean }>(
      "SELECT to_regclass('published.status') IS NOT NULL AS present",
    );
    if (!relation.rows[0]?.present)
      return { state: 'no-data', publication: null };
    const result = await client.query(
      'SELECT current_version, cutoff_revision::text AS cutoff_revision, last_success_at, stale, source_cutoff_at FROM published.status',
    );
    if (!result.rowCount) return { state: 'no-data', publication: null };
    const row = result.rows[0];
    if (!row.current_version) return { state: 'no-data', publication: null };
    return {
      state: row.stale ? 'stale' : 'current',
      publication: {
        version: row.current_version,
        cutoffRevision: row.cutoff_revision,
        lastSuccessAt: row.last_success_at,
        cutoffAt: row.source_cutoff_at,
        stale: row.stale,
      },
    };
  }
}

@Controller('api/v1/analytics')
class AnalyticsController {
  constructor(
    private readonly identity: IdentityAccess,
    private readonly analytics: AnalyticsService,
  ) {}

  private async authorize(header?: string) {
    const actor = await this.identity.authenticate(header);
    if (!actor.roles.includes('ADMIN') && !actor.roles.includes('ANALYST'))
      throw identityError(403, 'FORBIDDEN', 'Bạn không có quyền xem báo cáo.');
  }

  private async run<T>(
    header: string | undefined,
    work: (client: pg.PoolClient) => Promise<T>,
  ) {
    await this.authorize(header);
    return this.analytics.query(work);
  }

  @Get('status')
  @Header('Cache-Control', 'no-store')
  async status(@Headers('authorization') auth: string | undefined) {
    return this.run(auth, (client) => this.analytics.status(client));
  }

  private async dailyRows(
    client: pg.PoolClient,
    f: Filter,
    dataset: 'overview' | 'orders',
  ) {
    const range = [f.from, f.to];
    const [cash, cohorts] = await Promise.all([
      this.analytics.published<Record<string, unknown>>(client, 'cash', range),
      this.analytics.published<Record<string, unknown>>(
        client,
        'cancellation',
        range,
      ),
    ]);
    const byDay = new Map(cohorts.map((row) => [row.business_date, row]));
    return cash.map((row) => {
      const cohort = byDay.get(row.business_date);
      return {
        ...this.money(row),
        ...(dataset === 'orders'
          ? { cancelledOrders: String(cohort?.cancelled_orders ?? '0') }
          : {}),
        cancellationRate: cohort?.cancellation_rate ?? null,
      };
    });
  }

  private dailyReport(
    auth: string | undefined,
    query: Record<string, unknown>,
    dataset: 'overview' | 'orders',
  ) {
    const f = filters(query, []);
    return this.run(auth, async (client) => {
      const status = await this.analytics.status(client);
      const items = status.publication
        ? await this.dailyRows(client, f, dataset)
        : [];
      return {
        ...status,
        dataState: items.length ? 'available' : 'no-data',
        items,
      };
    });
  }

  @Get('overview')
  @Header('Cache-Control', 'no-store')
  async overview(
    @Headers('authorization') auth: string | undefined,
    @Query() query: Record<string, unknown>,
  ) {
    return this.dailyReport(auth, query, 'overview');
  }

  @Get('orders')
  @Header('Cache-Control', 'no-store')
  async orders(
    @Headers('authorization') auth: string | undefined,
    @Query() query: Record<string, unknown>,
  ) {
    return this.dailyReport(auth, query, 'orders');
  }

  @Get('products')
  @Header('Cache-Control', 'no-store')
  async products(
    @Headers('authorization') auth: string | undefined,
    @Query() query: Record<string, unknown>,
  ) {
    const f = filters(query, ['skuId', 'categoryId']);
    return this.run(auth, async (client) => {
      const status = await this.analytics.status(client);
      if (!status.publication)
        return { ...status, dataState: 'no-data', items: [] };
      const items = await this.analytics.published<Record<string, unknown>>(
        client,
        'products',
        [f.from, f.to, f.skuId ?? null, f.categoryId ?? null],
      );
      return {
        ...status,
        dataState: items.length ? 'available' : 'no-data',
        items: items.map((row) => this.money(row)),
      };
    });
  }

  @Get('customers')
  @Header('Cache-Control', 'no-store')
  async customers(
    @Headers('authorization') auth: string | undefined,
    @Query() query: Record<string, unknown>,
  ) {
    const f = filters(query, []);
    return this.run(auth, async (client) => {
      const status = await this.analytics.status(client);
      if (!status.publication)
        return { ...status, dataState: 'no-data', items: [] };
      const items = await this.analytics.published(client, 'customers', [
        f.from,
        f.to,
      ]);
      return {
        ...status,
        dataState: items.length ? 'available' : 'no-data',
        items,
      };
    });
  }

  @Get('inventory')
  @Header('Cache-Control', 'no-store')
  async inventory(
    @Headers('authorization') auth: string | undefined,
    @Query() query: Record<string, unknown>,
  ) {
    const f = filters(query, []);
    return this.run(auth, async (client) => {
      const status = await this.analytics.status(client);
      if (!status.publication)
        return { ...status, dataState: 'no-data', items: [] };
      const items = await this.analytics.published(client, 'inventory', [
        f.from,
        f.to,
      ]);
      return {
        ...status,
        dataState: items.length ? 'available' : 'no-data',
        items,
      };
    });
  }

  @Get('export')
  @Header('Cache-Control', 'no-store')
  async export(
    @Headers('authorization') auth: string | undefined,
    @Query() query: Record<string, unknown>,
    @Res() response: CsvResponse,
  ) {
    const dataset = query.dataset;
    if (
      typeof dataset !== 'string' ||
      (dataset !== 'overview' &&
        dataset !== 'orders' &&
        !Object.hasOwn(tables, dataset))
    )
      invalid();
    const allowed = dataset === 'products' ? ['skuId', 'categoryId'] : [];
    const f = filters(
      Object.fromEntries(
        Object.entries(query).filter(([key]) => key !== 'dataset'),
      ),
      allowed,
    );
    const csv = await this.run(auth, async (client) => {
      const status = await this.analytics.status(client);
      const isDaily = dataset === 'overview' || dataset === 'orders';
      const rows: Record<string, unknown>[] = status.publication
        ? isDaily
          ? await this.dailyRows(client, f, dataset)
          : await this.analytics.published<Record<string, unknown>>(
              client,
              dataset as Dataset,
              dataset === 'products'
                ? [f.from, f.to, f.skuId ?? null, f.categoryId ?? null]
                : [f.from, f.to],
            )
        : [];
      const columns = isDaily
        ? [
            ...views.cash,
            ...(dataset === 'orders' ? ['cancelledOrders'] : []),
            'cancellationRate',
          ]
        : views[dataset as Dataset];
      return [
        columns.map(csvCell).join(','),
        ...rows.map((row) =>
          columns.map((column) => csvCell(row[column])).join(','),
        ),
        `# publication=${status.publication?.version ?? 'none'};state=${status.state};data=${rows.length ? 'available' : 'no-data'};from=${f.from};to=${f.to};cutoffRevision=${status.publication?.cutoffRevision ?? 'none'};cutoffAt=${safeValue(status.publication?.cutoffAt) ?? 'none'}`,
      ].join('\r\n');
    });
    response.setHeader('Content-Type', 'text/csv; charset=utf-8');
    response.setHeader(
      'Content-Disposition',
      'attachment; filename="analytics.csv"',
    );
    response.send(csv);
  }

  private money<T extends Record<string, unknown>>(row: T): T {
    return Object.fromEntries(
      Object.entries(row).map(([key, value]) => [key, safeValue(value)]),
    ) as T;
  }
}

@Module({
  imports: [IdentityModule],
  controllers: [AnalyticsController],
  providers: [AnalyticsService],
})
export class AnalyticsModule {}
