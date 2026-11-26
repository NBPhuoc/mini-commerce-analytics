import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  createBuilder,
  EndpointProperty,
  refExpr,
} from './.aspire/modules/aspire.mjs';
import lock from '../versions.lock.json' with { type: 'json' };

const builder = await createBuilder();
const root = fileURLToPath(new URL('../../', import.meta.url));
const image = (name: string, pin: (typeof lock.images)['postgres']) =>
  builder
    .addContainer(name, { image: pin.repository, tag: pin.tag })
    .withImageSHA256(pin.digest.replace(/^sha256:/, ''));
const secret = (name: string) =>
  builder.addParameter(name, {
    value: randomBytes(24).toString('hex'),
    secret: true,
  });

const pgPassword = await secret('local-postgres-password');
const postgres = await image('oltp-postgres', lock.images.postgres)
  .withEnvironment('POSTGRES_PASSWORD', pgPassword)
  .withEnvironment('POSTGRES_DB', 'mec')
  .withArgs(['-c', 'track_commit_timestamp=on'])
  .withEndpoint({ name: 'postgres', targetPort: 5432 });
const postgresPort = await postgres
  .getEndpoint('postgres')
  .property(EndpointProperty.Port);
const dbUrl = (role: string, password: typeof pgPassword) =>
  refExpr`postgresql://${role}:${password}@127.0.0.1:${postgresPort}/mec`;

const merchantMigrator = await secret('merchant-migrator-password');
const merchantRuntime = await secret('merchant-runtime-password');
const merchantExtractor = await secret('merchant-extractor-password');
const mockMigrator = await secret('mock-migrator-password');
const mockRuntime = await secret('mock-runtime-password');
const bootstrap = await builder
  .addExecutable('oltp-init', 'node', root, [
    'infra/apphost/bootstrap-oltp.mjs',
  ])
  .withEnvironment('APP_ENV', 'development')
  .withEnvironment(
    'BOOTSTRAP_ADMIN_DATABASE_URL',
    dbUrl('postgres', pgPassword),
  )
  .withEnvironment('MERCHANT_MIGRATOR_PASSWORD', merchantMigrator)
  .withEnvironment('MERCHANT_RUNTIME_PASSWORD', merchantRuntime)
  .withEnvironment('MERCHANT_EXTRACTOR_PASSWORD', merchantExtractor)
  .withEnvironment('MOCK_MIGRATOR_PASSWORD', mockMigrator)
  .withEnvironment('MOCK_RUNTIME_PASSWORD', mockRuntime)
  .waitFor(postgres);

const migrate = await builder
  .addExecutable('merchant-migrate', 'node', root, ['scripts/migrate.mjs'])
  .withEnvironment('APP_ENV', 'development')
  .withEnvironment(
    'MERCHANT_MIGRATOR_DATABASE_URL',
    dbUrl('merchant_migrator', merchantMigrator),
  )
  .withEnvironment(
    'MOCK_MIGRATOR_DATABASE_URL',
    dbUrl('mock_migrator', mockMigrator),
  )
  .waitForCompletion(bootstrap);

const redis = await image('redis', lock.images.redis).withEndpoint({
  name: 'redis',
  targetPort: 6379,
});
const redisPort = await redis
  .getEndpoint('redis')
  .property(EndpointProperty.Port);

await image('mailpit', lock.images.mailpit)
  .withEndpoint({ name: 'smtp', targetPort: 1025 })
  .withHttpEndpoint({ name: 'http', targetPort: 8025 })
  .withHttpHealthCheck({ path: '/livez' });

const merchant = (name: string) =>
  builder
    .addExecutable(name, 'node', root, [`apps/${name}/dist/main.js`])
    .withEnvironment(
      'MERCHANT_DATABASE_URL',
      dbUrl('merchant_runtime', merchantRuntime),
    )
    .withHttpEndpoint({ env: 'PORT' })
    .withHttpHealthCheck({ path: '/health/ready' })
    .waitForCompletion(migrate);

await merchant('merchant-api');
await merchant('merchant-worker')
  .withEnvironment('REDIS_URL', refExpr`redis://127.0.0.1:${redisPort}`)
  .waitFor(redis);

await builder
  .addExecutable('storefront', 'node', root, [
    'apps/storefront/node_modules/next/dist/bin/next',
    'start',
    'apps/storefront',
    '--hostname',
    '127.0.0.1',
  ])
  .withHttpEndpoint({ env: 'PORT' })
  .withHttpHealthCheck({ path: '/' });

await builder
  .addExecutable('admin', 'node', root, ['infra/apphost/preview-admin.mjs'])
  .withHttpEndpoint({ env: 'PORT' })
  .withHttpHealthCheck({ path: '/' });

await builder.build().run();
