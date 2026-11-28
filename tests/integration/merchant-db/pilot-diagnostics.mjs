import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pg from '../../../packages/merchant-db/node_modules/pg/lib/index.js';
import { readMigrationFiles } from '../../../packages/merchant-db/node_modules/drizzle-orm/migrator.js';
import pins from '../../../infra/versions.lock.json' with { type: 'json' };
import { backupPostgres } from '../aspire-recovery/postgres.mjs';
import { createDiagnosticsContainer } from './diagnostics-container.mjs';
import { redactDiagnosticsError } from './diagnostics-lifecycle.mjs';
import { createDiagnosticsCaller } from './diagnostics-lifecycle-caller.mjs';
import { verifyWorkerProbe } from './diagnostics-worker-probe.mjs';

const operationTimeout = 30000;
const childTimeout = 5000;
const caller = createDiagnosticsCaller({ operationTimeout, childTimeout });
const { lifecycle } = caller;
const { withCleanup } = lifecycle;

const secret = () => randomBytes(24).toString('hex');
const passwords = Object.fromEntries(
  [
    'postgres',
    'merchant_migrator',
    'merchant_runtime',
    'merchant_extractor',
    'merchant_tracing',
    'mock_migrator',
    'mock_runtime',
  ].map((role) => [role, secret()]),
);
try {
  await lifecycle.run(
    () => {
      const image = pins.images.postgres;
      return createDiagnosticsContainer({
        image: `${image.repository}:${image.tag}@${image.digest}`,
        password: passwords.postgres,
      });
    },
    async (container) => {
      const port = await container.port();
      const url = (role) =>
        `postgresql://${role}:${passwords[role]}@127.0.0.1:${port}/postgres`;
      const admin = await caller.connectAdmin(
        () =>
          new pg.Client({
            connectionString: url('postgres'),
            connectionTimeoutMillis: operationTimeout,
            query_timeout: operationTimeout,
          }),
        () => new Promise((resolve) => setTimeout(resolve, 500)),
      );
      await caller.bootstrap({
        ...process.env,
        APP_ENV: 'test',
        BOOTSTRAP_ADMIN_DATABASE_URL: url('postgres'),
        MERCHANT_MIGRATOR_PASSWORD: passwords.merchant_migrator,
        MERCHANT_RUNTIME_PASSWORD: passwords.merchant_runtime,
        MERCHANT_EXTRACTOR_PASSWORD: passwords.merchant_extractor,
        MERCHANT_TRACING_PASSWORD: passwords.merchant_tracing,
        MOCK_MIGRATOR_PASSWORD: passwords.mock_migrator,
        MOCK_RUNTIME_PASSWORD: passwords.mock_runtime,
      });

      const connect = (role) =>
        caller.connectClient(
          () =>
            new pg.Client({
              connectionString: url(role),
              connectionTimeoutMillis: operationTimeout,
              query_timeout: operationTimeout,
            }),
        );
      const migrator = await connect('merchant_migrator');
      const migrations = readMigrationFiles({
        migrationsFolder: fileURLToPath(
          new URL(
            '../../../packages/merchant-db/migrations/merchant',
            import.meta.url,
          ),
        ),
      });
      for (const migration of migrations.slice(0, -2))
        for (const sql of migration.sql) await migrator.query(sql);
      const upgradeEventId = randomUUID();
      await assert.rejects(
        migrator.query(
          "INSERT INTO merchant.pilot_diagnostics (source,event,fields) VALUES ('worker','worker.job.started',$1)",
          [{ eventId: upgradeEventId }],
        ),
        (error) => error.code === '23514',
      );
      for (const migration of migrations.slice(-2))
        for (const sql of migration.sql) await migrator.query(sql);
      const providerMigrator = await connect('mock_migrator');
      const providerMigrations = readMigrationFiles({
        migrationsFolder: fileURLToPath(
          new URL(
            '../../../apps/merchant-api/src/modules/mock-payment-gateway/infrastructure/migrations',
            import.meta.url,
          ),
        ),
      });
      for (const migration of providerMigrations)
        for (const sql of migration.sql) await providerMigrator.query(sql);
      let runtime = await connect('merchant_runtime');
      const other = await connect('merchant_runtime');
      const extractor = await connect('merchant_extractor');
      const insert = (client, fields = {}) =>
        client.query(
          "INSERT INTO merchant.pilot_diagnostics (source,event,fields) VALUES ('worker','worker.job.started',$1)",
          [fields],
        );
      await insert(runtime, { job: 'expiry', attempt: 1 });
      await caller.closeClient(runtime, 'runtime shutdown');
      runtime = await connect('merchant_runtime');
      assert.equal(
        (
          await admin.query(
            'SELECT count(*)::int AS n FROM merchant.pilot_diagnostics',
          )
        ).rows[0].n,
        1,
      );
      const childPath = fileURLToPath(
        new URL('./pilot-diagnostics-child.mjs', import.meta.url),
      );
      for (const expected of [1, 2]) {
        const child = fork(childPath, [], {
          env: {
            ...process.env,
            MEC_PILOT_DIAGNOSTICS_ENABLED: '1',
            MERCHANT_DATABASE_URL: url('merchant_runtime'),
          },
          stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        });
        await caller.withChild(child, async (exit) => {
          let rows = [];
          for (let attempt = 0; attempt < 100; attempt++) {
            rows = (
              await admin.query(
                "SELECT fields FROM merchant.pilot_diagnostics WHERE fields->>'attempt' = '2'",
              )
            ).rows;
            if (rows.length === expected) break;
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
          assert.equal(rows.length, expected, 'sink did not persist event');
          assert.deepEqual(rows[0].fields, { job: 'expiry', attempt: 2 });
          child.send('stop');
          await caller.waitForChild(exit, childTimeout);
        });
      }
      assert.equal(
        (
          await admin.query(
            'SELECT count(*)::int AS n FROM merchant.pilot_diagnostics',
          )
        ).rows[0].n,
        3,
      );
      const eventIds = [randomUUID(), randomUUID()];
      const correlationChild = fork(childPath, [], {
        env: {
          ...process.env,
          MEC_PILOT_DIAGNOSTICS_ENABLED: '1',
          MERCHANT_DATABASE_URL: url('merchant_runtime'),
          DIAGNOSTIC_EVENT_IDS: JSON.stringify(eventIds),
        },
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      });
      await caller.withChild(correlationChild, async (correlationExit) => {
        let rows = [];
        for (let attempt = 0; attempt < 100; attempt++) {
          rows = (
            await admin.query(
              "SELECT source, fields FROM merchant.pilot_diagnostics WHERE fields->>'attempt' = '3' ORDER BY id",
            )
          ).rows;
          if (rows.length === 10) break;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        assert.equal(
          rows.length,
          10,
          'correlation diagnostics were not persisted',
        );
        for (const [index, row] of rows.entries()) {
          const expectedId = eventIds[Math.floor(index / 2)];
          assert.deepEqual(row.fields, {
            ...(row.source === 'worker' ? { job: 'notification' } : {}),
            ...(expectedId ? { eventId: expectedId } : {}),
            attempt: 3,
          });
          assert.equal(row.source, index % 2 === 0 ? 'worker' : 'provider');
        }
        correlationChild.send('stop');
        await caller.waitForChild(correlationExit, childTimeout);
      });
      for (const source of ['worker', 'provider', 'application']) {
        const event =
          source === 'worker'
            ? 'worker.job.started'
            : source === 'provider'
              ? 'provider.webhook.delivery_failed'
              : 'payment.capture_late';
        for (const eventId of source === 'application'
          ? [eventIds[0]]
          : ['invalid', null, 42, {}, []]) {
          await assert.rejects(
            runtime.query(
              'INSERT INTO merchant.pilot_diagnostics (source,event,fields) VALUES ($1,$2,$3)',
              [source, event, { eventId }],
            ),
            (error) => error.code === '23514',
          );
        }
      }
      await admin.query(
        "INSERT INTO merchant.pilot_diagnostics (occurred_at,source,event,fields) SELECT now() - interval '31 days','worker','worker.job.started','{}' FROM generate_series(1, 1001)",
      );
      const previousEnv = { ...process.env };
      delete process.env.REDIS_URL;
      delete process.env.MERCHANT_API_INTERNAL_URL;
      process.env.MERCHANT_DATABASE_URL = url('merchant_runtime');
      process.env.MEC_PILOT_DIAGNOSTICS_PURGE = '1';
      await withCleanup(
        async () => {
          const { JobsService } =
            await import('../../../apps/merchant-worker/dist/jobs.service.js');
          await caller.withWorker(
            () => new JobsService(),
            async (worker) => {
              worker.onModuleInit();
              let remaining = 1;
              for (let attempt = 0; attempt < 100 && remaining; attempt++) {
                remaining = (
                  await admin.query(
                    "SELECT count(*)::int AS n FROM merchant.pilot_diagnostics WHERE occurred_at < now() - interval '30 days'",
                  )
                ).rows[0].n;
                if (remaining)
                  await new Promise((resolve) => setTimeout(resolve, 50));
              }
              assert.equal(remaining, 0, 'worker did not purge at startup');
            },
          );
        },
        () => {
          process.env = previousEnv;
        },
      );
      for (const statement of [
        'SELECT * FROM merchant.pilot_diagnostics',
        'DELETE FROM merchant.pilot_diagnostics',
        "UPDATE merchant.pilot_diagnostics SET fields = '{}'",
        "INSERT INTO merchant.pilot_diagnostics (source,event,fields,occurred_at) VALUES ('worker','worker.job.started','{}',now())",
      ])
        await assert.rejects(
          runtime.query(statement),
          (error) => error.code === '42501',
        );
      await assert.rejects(
        extractor.query('SELECT merchant.purge_pilot_diagnostics()'),
        (error) => error.code === '42501',
      );
      await assert.rejects(
        extractor.query('SELECT merchant.pilot_diagnostics_has_expired()'),
        (error) => error.code === '42501',
      );
      await assert.rejects(
        extractor.query('SELECT * FROM merchant.pilot_diagnostics'),
        (error) => error.code === '42501',
      );
      for (const fields of [
        { password: 'secret' },
        { attempt: -1 },
        { job: 'unknown' },
        { durationMs: '5' },
        { traceId: 'a'.repeat(32) },
      ]) {
        await assert.rejects(
          insert(runtime, fields),
          (error) => error.code === '23514',
        );
      }
      await assert.rejects(
        runtime.query(
          "INSERT INTO merchant.pilot_diagnostics (source,event,fields) VALUES ('worker','payment.capture_late','{}')",
        ),
        (error) => error.code === '23514',
      );

      const id = randomUUID();
      await admin.query('SET session_replication_role = replica');
      await admin.query(
        "INSERT INTO merchant.business_events (event_type,event_version,order_id,aggregate_version,service_id,occurred_at,correlation_id) VALUES ('OrderPlaced',1,$1,1,'fixture',now() - interval '31 days',$2)",
        [id, randomUUID()],
      );
      await admin.query(
        "INSERT INTO merchant.receipts (obligation_id,ingress_id,provider_receipt_ref,amount_vnd,currency,disposition,provider_effective_at,created_at) VALUES ($1,$2,$3,1,'VND','MANUAL',now() - interval '31 days',now() - interval '31 days')",
        [randomUUID(), randomUUID(), id],
      );
      await admin.query(
        "INSERT INTO merchant.audit_events (service_id,action,entity_type,entity_id,occurred_at,outcome,correlation_id) VALUES ('fixture','fixture','order',$1,now() - interval '31 days','SUCCESS',$2)",
        [id, randomUUID()],
      );
      await admin.query('SET session_replication_role = origin');
      await admin.query(
        "INSERT INTO mock_payment.transactions (id,merchant_id,order_ref,attempt_ref,idempotency_key,request_hash,amount_vnd,expires_at,return_destination) VALUES ($1,'fixture','order','attempt','fixture-key-123456',$2,1,now() + interval '1 day','PAYMENT_RESULT')",
        [id, 'a'.repeat(64)],
      );
      await admin.query(
        "INSERT INTO mock_payment.events (id,transaction_id,payload) VALUES ('event',$1,'synthetic')",
        [id],
      );
      const archives = await backupPostgres({
        containers: { oltp: container.id, analytics: 'unused' },
        docker: async (args) => {
          if (args.includes('printenv'))
            return 'analytics_0123456789abcdef01234567';
          if (args[1] !== container.id) return Buffer.from('unused');
          return caller.dump(args);
        },
      });
      const listing = await caller.restoreList(container.id, archives.oltp);
      assert.match(listing, /TABLE DATA merchant business_events/u);
      assert.doesNotMatch(listing, /TABLE DATA merchant pilot_diagnostics/u);
      const protectedRows = async () => {
        const rows = [];
        for (const table of [
          'merchant.business_events',
          'merchant.audit_events',
          'merchant.receipts',
          'mock_payment.transactions',
          'mock_payment.events',
        ])
          rows.push(
            (await admin.query(`SELECT row_to_json(t) AS row FROM ${table} t`))
              .rows,
          );
        return rows;
      };
      const protectedBefore = await protectedRows();

      await verifyWorkerProbe({
        admin,
        caller,
        databaseUrl: url('merchant_runtime'),
        protectedRows,
        expectedProtectedRows: protectedBefore,
      });

      await admin.query('BEGIN');
      await admin.query(
        "INSERT INTO merchant.pilot_diagnostics (occurred_at,source,event,fields) SELECT now() - interval '30 days' + delta, 'worker','worker.job.started','{}'::jsonb FROM (VALUES (interval '-1 microsecond'), (interval '0'), (interval '1 microsecond')) AS x(delta)",
      );
      await admin.query('SET LOCAL ROLE merchant_runtime');
      assert.equal(
        (await admin.query('SELECT merchant.purge_pilot_diagnostics() AS n'))
          .rows[0].n,
        1,
      );
      await admin.query('RESET ROLE');
      assert.equal(
        (
          await admin.query(
            "SELECT count(*)::int AS n FROM merchant.pilot_diagnostics WHERE occurred_at = now() - interval '30 days'",
          )
        ).rows[0].n,
        1,
      );
      assert.equal(
        (
          await admin.query(
            "SELECT count(*)::int AS n FROM merchant.pilot_diagnostics WHERE occurred_at = now() - interval '30 days' + interval '1 microsecond'",
          )
        ).rows[0].n,
        1,
      );
      await admin.query('COMMIT');

      await admin.query('TRUNCATE merchant.pilot_diagnostics');
      await admin.query(
        "INSERT INTO merchant.pilot_diagnostics (occurred_at,source,event,fields) VALUES (now() - interval '31 days','worker','worker.job.started','{}')",
      );
      await admin.query('BEGIN');
      await admin.query('SELECT id FROM merchant.pilot_diagnostics FOR UPDATE');
      assert.equal(
        (await runtime.query('SELECT merchant.purge_pilot_diagnostics() AS n'))
          .rows[0].n,
        0,
      );
      assert.equal(
        (
          await runtime.query(
            'SELECT merchant.pilot_diagnostics_has_expired() AS remaining',
          )
        ).rows[0].remaining,
        true,
      );
      await admin.query('COMMIT');
      assert.equal(
        (await runtime.query('SELECT merchant.purge_pilot_diagnostics() AS n'))
          .rows[0].n,
        1,
      );
      assert.equal(
        (
          await runtime.query(
            'SELECT merchant.pilot_diagnostics_has_expired() AS remaining',
          )
        ).rows[0].remaining,
        false,
      );

      await admin.query('TRUNCATE merchant.pilot_diagnostics');
      await admin.query(
        "INSERT INTO merchant.pilot_diagnostics (occurred_at,source,event,fields) SELECT now() - interval '31 days','worker','worker.job.started','{}'::jsonb FROM generate_series(1, 2001)",
      );
      await runtime.query('BEGIN');
      const first = (
        await runtime.query('SELECT merchant.purge_pilot_diagnostics() AS n')
      ).rows[0].n;
      const [second, inserted] = await caller.concurrentPurgeAndInsert(
        other,
        () =>
          new pg.Client({
            connectionString: url('merchant_runtime'),
            connectionTimeoutMillis: operationTimeout,
            query_timeout: operationTimeout,
          }),
        insert,
      );
      assert.equal(first, 1000);
      assert.equal(second.rows[0].n, 1000);
      assert.equal(inserted.rowCount, 1);
      await runtime.query('COMMIT');
      assert.equal(
        (await runtime.query('SELECT merchant.purge_pilot_diagnostics() AS n'))
          .rows[0].n,
        1,
      );
      assert.equal(
        (
          await admin.query(
            'SELECT count(*)::int AS n FROM merchant.pilot_diagnostics',
          )
        ).rows[0].n,
        1,
      );
      const protectedAfter = await protectedRows();
      assert.deepEqual(protectedAfter, protectedBefore);
    },
  );
  console.log(
    'PostgreSQL diagnostics persistence, retention, concurrency and grants passed',
  );
} catch (error) {
  throw redactDiagnosticsError(error, Object.values(passwords));
}
