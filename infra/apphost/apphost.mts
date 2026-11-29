import { createHash, createHmac, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  createBuilder,
  EndpointProperty,
  OtlpProtocol,
  refExpr,
} from './.aspire/modules/aspire.mjs';
import lock from '../versions.lock.json' with { type: 'json' };

const profile = process.env.APP_PROFILE ?? 'core';
if (profile !== 'core' && profile !== 'full')
  throw new Error('APP_PROFILE must be core or full');

const resetDeliveryKeyValue = process.env.MEC_RESET_DELIVERY_KEY;
if (
  typeof resetDeliveryKeyValue !== 'string' ||
  !/^[0-9a-f]{64}$/iu.test(resetDeliveryKeyValue)
)
  throw new Error(
    'MEC_RESET_DELIVERY_KEY must be a stable 32-byte hexadecimal secret.',
  );

const pilotOwner = process.env.MEC_PILOT_OWNER;
const pilotSecret = process.env.MEC_PILOT_SECRET;
const pilotResume = process.env.MEC_PILOT_RESUME === '1';
if (
  process.env.MEC_PILOT_RESUME !== undefined &&
  (!pilotOwner || !['0', '1'].includes(process.env.MEC_PILOT_RESUME))
)
  throw new Error('Invalid pilot resume mode.');
if (
  (pilotOwner !== undefined || pilotSecret !== undefined) &&
  (!/^[0-9a-f]{32}$/u.test(pilotOwner ?? '') ||
    !/^[0-9a-f]{64}$/u.test(pilotSecret ?? '') ||
    process.env.MEC_RECOVERY_RUN_ID !== pilotOwner ||
    process.env.MEC_S3_VOLUME !== 'mec-rustfs-pilot-' + pilotOwner)
)
  throw new Error('Invalid isolated pilot configuration.');
const pilotValue = (name: string) =>
  createHmac('sha256', pilotSecret!).update(name).digest('hex');

const recoveryRunId = process.env.MEC_RECOVERY_RUN_ID;
if (
  recoveryRunId !== undefined &&
  (!/^[0-9a-f]{32}$/u.test(recoveryRunId) ||
    profile !== 'full' ||
    process.env.MEC_S3_VOLUME !==
      (pilotOwner ? 'mec-rustfs-pilot-' : 'mec-rustfs-recovery-') +
        recoveryRunId)
) {
  throw new Error(
    'Isolated recovery requires the full profile and its dedicated RustFS volume.',
  );
}
const recoveryGate = process.env.MEC_RECOVERY_GATE_ORIGIN;
if (
  recoveryGate !== undefined &&
  (!recoveryRunId ||
    !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/u.test(recoveryGate) ||
    Number(new URL(recoveryGate).port) > 65535)
)
  throw new Error(
    'Recovery gate requires an isolated recovery run and loopback origin',
  );

const recoveryArgs = recoveryRunId
  ? ['--label', 'com.mec.recovery-run=' + recoveryRunId]
  : [];
const inMemoryTestStorage = process.env.MEC_TEST_MEMORY_STORAGE === '1';
const loadRunId = /^mec-rustfs-m6-load-([0-9a-f]{24})$/u.exec(
  process.env.MEC_S3_VOLUME ?? '',
)?.[1];
const loadOtlpOrigin = process.env.MEC_LOAD_OTLP_ORIGIN;
const loadOtlpToken = process.env.MEC_LOAD_OTLP_TOKEN;
const traceFixture =
  /^mec-rustfs-m5-full-[0-9a-f]{24}$/u.test(process.env.MEC_S3_VOLUME ?? '') &&
  Boolean(loadOtlpOrigin || loadOtlpToken);
if (
  (loadRunId || loadOtlpOrigin || loadOtlpToken) &&
  (!(loadRunId || traceFixture) ||
    profile !== 'full' ||
    !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/u.test(loadOtlpOrigin ?? '') ||
    !/^[0-9a-f]{64}$/u.test(loadOtlpToken ?? ''))
) {
  throw new Error(
    'The load exporter requires a dedicated Full fixture and loopback collector.',
  );
}
if (
  inMemoryTestStorage &&
  (recoveryRunId ||
    !/^mec-rustfs-(?:m1|m2|m3|m4-provider|m4-commerce|m4-browser|m4-returns|m4-exceptions|m4-expiry|m5-full|m5-scheduled|m6-load|m6-proxy|m6-pg26)-[0-9a-f]{24}$/u.test(
      process.env.MEC_S3_VOLUME ?? '',
    ))
) {
  throw new Error(
    'In-memory storage is limited to isolated acceptance suites.',
  );
}
const pg26RunId = /^mec-rustfs-m6-pg26-([0-9a-f]{24})$/u.exec(
  process.env.MEC_S3_VOLUME ?? '',
)?.[1];
const m1RunId = /^mec-rustfs-m1-([0-9a-f]{24})$/u.exec(
  process.env.MEC_S3_VOLUME ?? '',
)?.[1];
if (m1RunId && (profile !== 'core' || !inMemoryTestStorage))
  throw new Error('M1 tester requires isolated Core profile');
const testerSecret = process.env.MEC_TEST_PROVIDER_SECRET;
if (
  testerSecret &&
  (!inMemoryTestStorage ||
    !/^mec-rustfs-(?:m4-(?:exceptions|expiry)|m6-pg26)-[0-9a-f]{24}$/u.test(
      process.env.MEC_S3_VOLUME ?? '',
    ) ||
    !/^[0-9a-f]{64}$/u.test(testerSecret))
) {
  throw new Error(
    'Mock tester controls require the isolated provider exception fixture.',
  );
}
if (pg26RunId && (profile !== 'full' || !inMemoryTestStorage || !testerSecret))
  throw new Error('PG-26 tester requires isolated Full profile');
const postgresArgs = inMemoryTestStorage
  ? ['--tmpfs', '/var/lib/postgresql/data']
  : [];
const graphRunId =
  /^mec-rustfs-(?:m1|m2|m3|m4-provider|m4-commerce|m4-browser|m4-returns|m4-exceptions|m4-expiry|m5-full|m5-scheduled|m6-load|m6-proxy|m6-pg26)-([0-9a-f]{24})$/u.exec(
    process.env.MEC_S3_VOLUME ?? '',
  )?.[1];
const graphArgs = graphRunId
  ? ['--label', 'com.mec.e2e-run=' + graphRunId]
  : [];
const builder = await createBuilder();
const root = fileURLToPath(new URL('../../', import.meta.url));
const image = (
  name: string,
  pin: (typeof lock.images)['postgres'],
  runtimeArgs: string[] = [],
) =>
  builder
    .addContainer(name, { image: pin.repository, tag: pin.tag })
    .withImageSHA256(pin.digest.replace(/^sha256:/, ''))
    .withContainerRuntimeArgs([...recoveryArgs, ...graphArgs, ...runtimeArgs]);
const secret = (name: string) =>
  builder.addParameter(name, {
    value: pilotOwner ? pilotValue(name) : randomBytes(24).toString('hex'),
    secret: true,
  });

const pgPassword = await secret('local-postgres-password');
const database = loadRunId ? 'm6_fixture_' + loadRunId : 'mec';
const fixtureLabel = loadRunId
  ? 'com.mec.load-run=' + loadRunId
  : pg26RunId
    ? 'com.mec.pg26-run=' + pg26RunId
    : m1RunId
      ? 'com.mec.m1-run=' + m1RunId
      : undefined;
const postgres = await image(
  'oltp-postgres',
  lock.images.postgres,
  fixtureLabel ? [...postgresArgs, '--label', fixtureLabel] : postgresArgs,
)
  .withEnvironment('POSTGRES_PASSWORD', pgPassword)
  .withEnvironment('POSTGRES_DB', database)
  .withArgs(['-c', 'track_commit_timestamp=on'])
  .withEndpoint({ name: 'postgres', targetPort: 5432 });
if (pilotOwner) {
  await postgres.withEnvironment('PGDATA', '/var/lib/postgresql/data/pgdata');
  await postgres.withVolume('/var/lib/postgresql/data', {
    name: 'mec-postgres-pilot-' + pilotOwner,
  });
}
const postgresPort = await postgres
  .getEndpoint('postgres')
  .property(EndpointProperty.Port);
const dbUrl = (role: string, password: typeof pgPassword) =>
  refExpr`postgresql://${role}:${password}@127.0.0.1:${postgresPort}/${database}`;

const merchantMigrator = await secret('merchant-migrator-password');
const merchantRuntime = await secret('merchant-runtime-password');
const merchantExtractor = await secret('merchant-extractor-password');
const merchantTracing =
  profile === 'full' ? await secret('merchant-tracing-password') : undefined;
const mockMigrator = await secret('mock-migrator-password');
const mockRuntime = await secret('mock-runtime-password');
const bootstrap = await builder
  .addExecutable(
    'oltp-init',
    'node',
    root,
    pilotResume
      ? ['infra/apphost/pilot-verify.mjs', 'oltp']
      : ['infra/apphost/bootstrap-oltp.mjs'],
  )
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
if (pilotResume)
  await bootstrap.withEnvironment('MEC_PILOT_OWNER', pilotOwner!);
if (merchantTracing)
  await bootstrap.withEnvironment('MERCHANT_TRACING_PASSWORD', merchantTracing);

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

const mailpit = await image('mailpit', lock.images.mailpit)
  .withEndpoint({ name: 'smtp', targetPort: 1025 })
  .withHttpEndpoint({ name: 'http', targetPort: 8025 })
  .withHttpHealthCheck({ path: '/livez' });

const checkoutId = createHash('sha256').update(root).digest('hex').slice(0, 16);
const storageVolume = process.env.MEC_S3_VOLUME ?? `mec-rustfs-${checkoutId}`;
if (!/^mec-rustfs-[a-z0-9-]+$/u.test(storageVolume)) {
  throw new Error(
    'MEC_S3_VOLUME must start with mec-rustfs- and use lowercase letters, digits or hyphens',
  );
}
const storageRootKey = await builder.addParameter('rustfs-root-access-key', {
  value: pilotOwner
    ? 'mec-' + pilotValue('rustfs-root-access-key').slice(0, 24)
    : `mec-${randomBytes(8).toString('hex')}`,
  secret: true,
});
const storageRootSecret = await secret('rustfs-root-secret-key');
const storageAccessKey = 'mec-media-app';
const storageAppSecret = await builder.addParameter('rustfs-app-secret-key', {
  value: process.env.MEC_S3_APP_SECRET ?? randomBytes(24).toString('hex'),
  secret: true,
});
const storageBucket = 'mec-media';
const storage = await image(
  'object-storage',
  lock.images.rustfs,
  inMemoryTestStorage
    ? ['--tmpfs', '/data:mode=1777', '--tmpfs', '/logs:mode=1777']
    : [],
)
  .withEnvironment('RUSTFS_ACCESS_KEY', storageRootKey)
  .withEnvironment('RUSTFS_SECRET_KEY', storageRootSecret)
  .withEnvironment('RUSTFS_CONSOLE_ENABLE', 'false')
  .withEnvironment('RUSTFS_ADDRESS', ':9000')
  .withEnvironment('RUSTFS_REGION', 'us-east-1')
  .withArgs(['/data'])
  .withHttpEndpoint({ name: 's3', targetPort: 9000 })
  .withHttpHealthCheck({ path: '/health/ready', endpointName: 's3' });
if (!inMemoryTestStorage)
  await storage.withVolume('/data', { name: storageVolume });
const storageEndpoint = storage.getEndpoint('s3');
const storageInit = await builder
  .addExecutable(
    'object-storage-init',
    'node',
    root,
    pilotResume
      ? ['infra/apphost/pilot-verify.mjs', 'storage']
      : ['infra/object-storage/init.mjs'],
  )
  .withEnvironment('S3_ENDPOINT', storageEndpoint)
  .withEnvironment('S3_BUCKET', storageBucket)
  .withEnvironment('S3_ACCESS_KEY', storageAccessKey)
  .withEnvironment('S3_SECRET_KEY', storageAppSecret)
  .withEnvironment('RUSTFS_ACCESS_KEY', storageRootKey)
  .withEnvironment('RUSTFS_SECRET_KEY', storageRootSecret)
  .waitFor(storage);
if (pilotResume)
  await storageInit.withEnvironment('MEC_PILOT_OWNER', pilotOwner!);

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

const merchantApi = await merchant('merchant-api')
  .withEnvironment('S3_ENDPOINT', storageEndpoint)
  .withEnvironment('S3_BUCKET', storageBucket)
  .withEnvironment('S3_ACCESS_KEY', storageAccessKey)
  .withEnvironment('S3_SECRET_KEY', storageAppSecret)
  .withEnvironment('NODE_USE_SYSTEM_CA', '1');
const collectorCredential = loadOtlpToken
  ? await builder.addParameter('load-otlp-credential', {
      value: 'authorization=Bearer%20' + loadOtlpToken,
      secret: true,
    })
  : undefined;
if (loadOtlpOrigin && collectorCredential) {
  await merchantApi
    .withEnvironment('OTEL_EXPORTER_OTLP_ENDPOINT', loadOtlpOrigin)
    .withEnvironment('OTEL_EXPORTER_OTLP_PROTOCOL', 'http/json')
    .withEnvironment('OTEL_EXPORTER_OTLP_HEADERS', collectorCredential)
    .withEnvironment('OTEL_METRICS_EXPORTER', 'none')
    .withEnvironment('OTEL_LOGS_EXPORTER', 'none')
    .withEnvironment('OTEL_BSP_SCHEDULE_DELAY', '500');
} else {
  await merchantApi.withOtlpExporter({ protocol: OtlpProtocol.HttpProtobuf });
}
const merchantWorker = await merchant('merchant-worker')
  .withEnvironment('REDIS_URL', refExpr`redis://127.0.0.1:${redisPort}`)
  .withEnvironment('NODE_USE_SYSTEM_CA', '1')
  .waitFor(redis);
if (process.env.MEC_PILOT_DIAGNOSTICS_ENABLED === '1') {
  if (!recoveryRunId)
    throw new Error('Pilot diagnostics require an isolated recovery graph.');
  await merchantApi.withEnvironment('MEC_PILOT_DIAGNOSTICS_ENABLED', '1');
  await merchantWorker.withEnvironment('MEC_PILOT_DIAGNOSTICS_ENABLED', '1');
  await merchantWorker.withEnvironment('MEC_PILOT_DIAGNOSTICS_PURGE', '1');
}
if (traceFixture && loadOtlpOrigin && collectorCredential) {
  await merchantWorker
    .withEnvironment('OTEL_EXPORTER_OTLP_ENDPOINT', loadOtlpOrigin)
    .withEnvironment('OTEL_EXPORTER_OTLP_PROTOCOL', 'http/json')
    .withEnvironment('OTEL_EXPORTER_OTLP_HEADERS', collectorCredential)
    .withEnvironment('OTEL_METRICS_EXPORTER', 'none')
    .withEnvironment('OTEL_LOGS_EXPORTER', 'none')
    .withEnvironment('OTEL_BSP_SCHEDULE_DELAY', '500');
} else {
  await merchantWorker.withOtlpExporter({
    protocol: OtlpProtocol.HttpProtobuf,
  });
}

const storefront = await builder
  .addExecutable('storefront', 'node', root, [
    'apps/storefront/node_modules/next/dist/bin/next',
    'start',
    'apps/storefront',
    '--hostname',
    '127.0.0.1',
  ])
  .withHttpEndpoint({ env: 'PORT' })
  .withHttpHealthCheck({ path: '/' });

const admin = await builder
  .addExecutable('admin', 'node', root, ['infra/apphost/preview-admin.mjs'])
  .withHttpEndpoint({ env: 'PORT' })
  .withHttpHealthCheck({ path: '/' });

const apiEndpoint = merchantApi.getEndpoint('http');
const storefrontEndpoint = storefront.getEndpoint('http');
const adminEndpoint = admin.getEndpoint('http');
const mockSessionKey = await secret('mock-session-hmac-key');
const mockWebhookKey = await secret('mock-webhook-signing-key');
const orderJobsToken = await secret('merchant-order-jobs-token');
const mockRefundWriter = await secret('mock-refund-write-token');
const mockRefundReader = await secret('mock-refund-read-token');
const mockSessionWriter = await builder.addParameter(
  'mock-session-writer-token',
  {
    value:
      process.env.MEC_DEMO_MOCK_SESSION_WRITER ??
      randomBytes(32).toString('hex'),
    secret: true,
  },
);
const mockTransactionReader = await builder.addParameter(
  'mock-transaction-reader-token',
  {
    value:
      process.env.MEC_DEMO_MOCK_TRANSACTION_READER ??
      randomBytes(32).toString('hex'),
    secret: true,
  },
);
const proxyTestKey = process.env.MEC_PROXY_TEST_JWT_KEY;
if (
  proxyTestKey &&
  (profile !== 'core' ||
    !/^[0-9a-f]{64}$/u.test(proxyTestKey) ||
    !/^mec-rustfs-m6-proxy-[0-9a-f]{24}$/u.test(
      process.env.MEC_S3_VOLUME ?? '',
    ))
) {
  throw new Error(
    'The proxy test signing key requires the isolated Core proxy suite.',
  );
}
const jwtSecret = await builder.addParameter('merchant-jwt-secret', {
  value:
    proxyTestKey ||
    (pilotOwner
      ? pilotValue('merchant-jwt-secret')
      : randomBytes(32).toString('hex')),
  secret: true,
});
const resetDeliveryKey = await builder.addParameter(
  'merchant-reset-delivery-key',
  { value: resetDeliveryKeyValue.toLowerCase(), secret: true },
);
const demoAdminPassword = await builder.addParameter('demo-admin-password', {
  value: process.env.MEC_DEMO_ADMIN_PASSWORD ?? randomBytes(32).toString('hex'),
  secret: true,
});
const demoAdminInit = await builder
  .addExecutable(
    'demo-admin-init',
    'node',
    root,
    pilotResume
      ? ['infra/apphost/pilot-verify.mjs', 'admin']
      : ['scripts/seed-admin.mjs', '--order-jobs'],
  )
  .withEnvironment('APP_ENV', 'development')
  .withEnvironment(
    'MERCHANT_DATABASE_URL',
    dbUrl('merchant_runtime', merchantRuntime),
  )
  .withEnvironment(
    'MEC_DEMO_ADMIN_EMAIL',
    loadRunId ? 'm6-operator@example.test' : 'admin@example.test',
  )
  .withEnvironment('MEC_DEMO_ADMIN_PASSWORD', demoAdminPassword)
  .waitForCompletion(migrate);
if (pilotResume)
  await demoAdminInit.withEnvironment('MEC_PILOT_OWNER', pilotOwner!);

if (testerSecret) {
  const credential = await builder.addParameter('mock-tester-secret', {
    value: testerSecret,
    secret: true,
  });
  await merchantApi
    .withEnvironment('MOCK_TESTER_ENABLED', 'true')
    .withEnvironment('MOCK_TESTER_SECRET', credential);
}
await merchantApi
  .withEnvironment('APP_ENV', testerSecret ? 'test' : 'development')
  .withEnvironment('MERCHANT_ORDER_JOBS_TOKEN', orderJobsToken)
  .withEnvironment(
    'MOCK_RUNTIME_DATABASE_URL',
    dbUrl('mock_runtime', mockRuntime),
  )
  .withEnvironment('MOCK_MERCHANT_ID', 'mec-demo')
  .withEnvironment('MOCK_SESSION_HMAC_SECRET', mockSessionKey)
  .withEnvironment('MOCK_HOSTED_ORIGIN', apiEndpoint)
  .withEnvironment('MOCK_RETURN_ORIGIN', storefrontEndpoint)
  .withEnvironment('MOCK_WEBHOOK_ORIGIN', recoveryGate ?? apiEndpoint)
  .withEnvironment('MOCK_WEBHOOK_KEY_ID', 'mec-local-v1')
  .withEnvironment('MOCK_WEBHOOK_SIGNING_SECRET', mockWebhookKey)
  .withEnvironment('MOCK_WORKER_REFUND_WRITE_TOKEN', mockRefundWriter)
  .withEnvironment('MOCK_WORKER_REFUND_READ_TOKEN', mockRefundReader)
  .withEnvironment('MOCK_WORKER_SESSION_WRITE_TOKEN', mockSessionWriter)
  .withEnvironment('MOCK_WORKER_TRANSACTION_READ_TOKEN', mockTransactionReader)
  .withEnvironment('REDIS_URL', refExpr`redis://127.0.0.1:${redisPort}`)
  .withEnvironment('MEC_RESET_DELIVERY_KEY', resetDeliveryKey)
  .withEnvironment('JWT_SECRET', jwtSecret)
  .withEnvironment('JWT_ISSUER', 'mini-commerce-analytics')
  .withEnvironment('JWT_AUDIENCE', 'merchant-api')
  .withEnvironment('STOREFRONT_ORIGIN', storefrontEndpoint)
  .withEnvironment('ADMIN_ORIGIN', adminEndpoint)
  .withEnvironment('SMTP_HOST', '127.0.0.1')
  .withEnvironment(
    'SMTP_PORT',
    mailpit.getEndpoint('smtp').property(EndpointProperty.Port),
  )
  .withEnvironment('SMTP_FROM', 'demo@example.test')
  .waitFor(redis)
  .waitForCompletion(demoAdminInit);

await storefront
  .withEnvironment('API_INTERNAL_BASE_URL', apiEndpoint)
  .withEnvironment('BROWSER_ORIGIN', storefrontEndpoint);
await admin
  .withEnvironment('API_INTERNAL_BASE_URL', apiEndpoint)
  .withEnvironment('BROWSER_ORIGIN', adminEndpoint);

await merchantWorker
  .withEnvironment('APP_ENV', 'development')
  .withEnvironment('MERCHANT_API_INTERNAL_URL', recoveryGate ?? apiEndpoint)
  .withEnvironment('MERCHANT_ORDER_JOBS_TOKEN', orderJobsToken)
  .withEnvironment(
    'MERCHANT_DATABASE_URL',
    dbUrl('merchant_runtime', merchantRuntime),
  )
  .withEnvironment('SMTP_HOST', '127.0.0.1')
  .withEnvironment(
    'SMTP_PORT',
    mailpit.getEndpoint('smtp').property(EndpointProperty.Port),
  )
  .withEnvironment('SMTP_FROM', 'demo@example.test')
  .withEnvironment('MEC_RESET_DELIVERY_KEY', resetDeliveryKey)
  .withEnvironment('STOREFRONT_ORIGIN', storefrontEndpoint)
  .waitForCompletion(demoAdminInit)
  .waitFor(merchantApi);

if (profile === 'full') {
  const { registerFull } = await import('../full/register.mjs');
  const source = await postgres
    .getEndpoint('postgres')
    .property(EndpointProperty.HostAndPort);
  const { biConnection, init: analyticsInit } = await registerFull(
    builder,
    root,
    refExpr`postgresql://merchant_extractor:${merchantExtractor}@${source}/${database}`,
    migrate,
    recoveryRunId,
    postgresArgs,
    loadRunId,
    fixtureLabel,
    merchantTracing &&
      refExpr`postgresql://merchant_tracing:${merchantTracing}@${source}/${database}`,
    traceFixture && loadOtlpOrigin && collectorCredential
      ? {
          origin: `http://host.docker.internal:${new URL(loadOtlpOrigin).port}`,
          credential: refExpr`${collectorCredential}`,
        }
      : undefined,
    pilotOwner,
    pilotSecret,
    graphArgs,
  );
  if (pilotResume) {
    await analyticsInit
      .withEnvironment('MEC_PILOT_OWNER', pilotOwner!)
      .withEnvironment(
        'BOOTSTRAP_ADMIN_DATABASE_URL',
        dbUrl('postgres', pgPassword),
      )
      .withEnvironment('S3_ENDPOINT', storageEndpoint)
      .withEnvironment('S3_BUCKET', storageBucket)
      .withEnvironment('S3_ACCESS_KEY', storageAccessKey)
      .withEnvironment('S3_SECRET_KEY', storageAppSecret)
      .waitFor(postgres)
      .waitFor(storage);
    await migrate.waitForCompletion(analyticsInit);
  }
  await merchantApi.withEnvironment('ANALYTICS_BI_DATABASE_URL', biConnection);
}

await builder.build().run();
