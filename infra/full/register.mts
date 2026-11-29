import { createHmac, randomBytes } from 'node:crypto';
import {
  CertificateTrustScope,
  EndpointProperty,
  OtlpProtocol,
  refExpr,
  type DistributedApplicationBuilder,
  type ExecutableResource,
  type ReferenceExpression,
} from '../apphost/.aspire/modules/aspire.mjs';
import lock from '../versions.lock.json' with { type: 'json' };
import { dagsterContainerArgs } from './dagster-container.mjs';

const metabaseImage = lock.images.metabase;

/** sourceConnection must resolve to the restricted extractor URL for containers. */
export async function registerFull(
  builder: DistributedApplicationBuilder,
  root: string,
  sourceConnection: ReferenceExpression,
  sourceReady: ExecutableResource,
  recoveryRunId?: string,
  postgresArgs: string[] = [],
  loadRunId?: string,
  fixtureLabel?: string,
  traceConnection?: ReferenceExpression,
  traceCollector?: { origin: string; credential: ReferenceExpression },
  pilotOwner?: string,
  pilotSecret?: string,
  graphArgs: string[] = [],
) {
  const recoveryArgs = recoveryRunId
    ? ['--label', 'com.mec.recovery-run=' + recoveryRunId]
    : [];
  const secret = (name: string) =>
    builder.addParameter(name, {
      value: pilotOwner
        ? createHmac('sha256', pilotSecret!).update(name).digest('hex')
        : randomBytes(24).toString('hex'),
      secret: true,
    });
  const adminPassword = await secret('analytics-admin-password');
  const loaderPassword = await secret('analytics-loader-password');
  const dbtPassword = await secret('analytics-dbt-password');
  const publisherPassword = await secret('analytics-publisher-password');
  const testBiPassword = process.env.MEC_TEST_BI_PASSWORD;
  if (
    testBiPassword &&
    (recoveryRunId ||
      !/^mec-rustfs-m5-full-[0-9a-f]{24}$/u.test(
        process.env.MEC_S3_VOLUME ?? '',
      ) ||
      !/^[0-9a-f]{64}$/u.test(testBiPassword))
  )
    throw new Error(
      'The synthetic BI password requires the isolated Full acceptance graph.',
    );
  const biPassword = await builder.addParameter('analytics-bi-password', {
    value:
      testBiPassword ||
      (pilotOwner
        ? createHmac('sha256', pilotSecret!)
            .update('analytics-bi-password')
            .digest('hex')
        : randomBytes(24).toString('hex')),
    secret: true,
  });
  const dagsterPassword = await secret('analytics-dagster-password');
  const metabasePassword = await secret('analytics-metabase-password');
  const sessionSecret = await secret('metabase-session-secret');
  const customerKey = await builder.addParameter(
    'analytics-customer-hmac-key',
    {
      value:
        process.env.MEC_CUSTOMER_HMAC_KEY ?? randomBytes(32).toString('hex'),
      secret: true,
    },
  );
  const scheduledFixture = /^mec-rustfs-m5-scheduled-[0-9a-f]{24}$/u.test(
    process.env.MEC_S3_VOLUME ?? '',
  );
  const stopSchedule =
    (recoveryRunId && !pilotOwner) ||
    loadRunId ||
    (postgresArgs.length > 0 && !scheduledFixture);
  const database = `analytics_${pilotOwner?.slice(0, 24) ?? randomBytes(12).toString('hex')}`;

  const pg = await builder
    .addContainer('analytics-postgres', {
      image: lock.images.postgres.repository,
      tag: lock.images.postgres.tag,
    })
    .withImageSHA256(lock.images.postgres.digest.replace(/^sha256:/, ''))
    .withEnvironment('POSTGRES_PASSWORD', adminPassword)
    .withEnvironment('POSTGRES_DB', database)
    .withContainerRuntimeArgs([...recoveryArgs, ...graphArgs, ...postgresArgs])
    .withEndpoint({ name: 'postgres', targetPort: 5432 });
  if (pilotOwner) {
    await pg.withEnvironment('PGDATA', '/var/lib/postgresql/data/pgdata');
    await pg.withVolume('/var/lib/postgresql/data', {
      name: 'mec-analytics-pilot-' + pilotOwner,
    });
  }
  const endpoint = pg.getEndpoint('postgres');
  const port = await endpoint.property(EndpointProperty.Port);
  const host = await endpoint.property(EndpointProperty.Host);
  const url = (
    user: string,
    password: typeof adminPassword,
    database: string,
  ) => refExpr`postgresql://${user}:${password}@${host}:${port}/${database}`;

  const init = await builder
    .addExecutable(
      'analytics-init',
      'node',
      root,
      pilotOwner && process.env.MEC_PILOT_RESUME === '1'
        ? ['infra/apphost/pilot-verify.mjs', 'barrier']
        : ['infra/full/init.mjs'],
    )
    .withEnvironment('APP_ENV', 'development')
    .withEnvironment(
      'ANALYTICS_ADMIN_DATABASE_URL',
      refExpr`postgresql://postgres:${adminPassword}@127.0.0.1:${port}/${database}`,
    )
    .withEnvironment('ANALYTICS_LOADER_PASSWORD', loaderPassword)
    .withEnvironment('ANALYTICS_DBT_PASSWORD', dbtPassword)
    .withEnvironment('ANALYTICS_PUBLISHER_PASSWORD', publisherPassword)
    .withEnvironment('ANALYTICS_BI_PASSWORD', biPassword)
    .withEnvironment('DAGSTER_STORAGE_PASSWORD', dagsterPassword)
    .withEnvironment('METABASE_METADATA_PASSWORD', metabasePassword)
    .waitFor(pg);

  await builder
    .addContainer('metabase', {
      image: metabaseImage.repository,
      tag: metabaseImage.tag,
    })
    .withImageSHA256(metabaseImage.digest.replace(/^sha256:/, ''))
    .withEnvironment('MB_DB_TYPE', 'postgres')
    .withContainerRuntimeArgs([
      ...recoveryArgs,
      ...graphArgs,
      '--user',
      '2000:2000',
      '--tmpfs',
      '/tmp:mode=1777',
    ])
    .withEnvironment('HOME', '/tmp')
    .withEnvironment('MB_PLUGINS_DIR', '/tmp/metabase-plugins')
    .withEnvironment('MB_DB_HOST', host)
    .withEnvironment('MB_DB_PORT', port)
    .withEnvironment('MB_DB_DBNAME', 'metabase')
    .withEnvironment('MB_DB_USER', 'metabase_metadata')
    .withEnvironment('MB_DB_PASS', metabasePassword)
    .withEnvironment('MB_SESSION_SECRET_KEY', sessionSecret)
    .withEnvironment('MB_ENABLE_PUBLIC_SHARING', 'false')
    .withEnvironment('MB_ENABLE_EMBEDDING', 'false')
    .withEnvironment('MB_LOAD_SAMPLE_CONTENT', 'false')
    .withEnvironment('MB_ANON_TRACKING_ENABLED', 'false')
    .withHttpEndpoint({ name: 'http', targetPort: 3000 })
    .withHttpHealthCheck({ path: '/api/health' })
    .waitForCompletion(init);

  // Dagster 1.11 uses psycopg2 connection-context semantics in its webserver pool.
  const dagsterStorage = refExpr`postgresql+psycopg2://dagster_storage:${dagsterPassword}@${host}:${port}/dagster`;
  const dagsterArgs = [
    ...(fixtureLabel ? ['--label', fixtureLabel] : recoveryArgs),
    ...graphArgs,
  ];
  const dagster = (name: string, mode: string) =>
    builder
      .addDockerfile(name, root, { dockerfilePath: 'data/Dockerfile' })
      .withArgs([mode])
      .withContainerRuntimeArgs(
        dagsterContainerArgs(
          dagsterArgs,
          name === 'dagster-code' && Boolean(traceCollector),
        ),
      )
      .withEnvironment('DAGSTER_HOME', '/tmp/mec-dagster')
      .withEnvironment('DAGSTER_STORAGE_URL', dagsterStorage)
      .waitForCompletion(init);

  const code = await dagster('dagster-code', 'code')
    .withEnvironment(
      'ANALYTICS_DATABASE_URL',
      url('analytics_loader', loaderPassword, database),
    )
    .withEnvironment('SOURCE_READONLY_DATABASE_URL', sourceConnection)
    .withEnvironment('MEC_MERCHANT_EXTRACT_DSN', sourceConnection)
    .withEnvironment(
      'MEC_ANALYTICS_DBT_DSN',
      url('analytics_dbt', dbtPassword, database),
    )
    .withEnvironment(
      'MEC_ANALYTICS_PUBLISHER_DSN',
      url('analytics_publisher', publisherPassword, database),
    )
    .withEnvironment('MEC_CUSTOMER_HMAC_KEY', customerKey)
    .withEnvironment(
      'MEC_DAGSTER_SCHEDULE',
      stopSchedule ? 'stopped' : 'running',
    )
    .waitForCompletion(sourceReady)
    .withEndpoint({ name: 'grpc', targetPort: 4000 });
  if (traceConnection) {
    await code
      .withEnvironment('MEC_ELT_TRACING_DSN', traceConnection)
      .withEnvironment('SSL_CERT_FILE', '/etc/ssl/certs/ca-certificates.crt')
      .withDeveloperCertificateTrust(true)
      .withCertificateTrustScope(CertificateTrustScope.System);
    if (traceCollector) {
      await code
        .withEnvironment('OTEL_EXPORTER_OTLP_ENDPOINT', traceCollector.origin)
        .withEnvironment(
          'OTEL_EXPORTER_OTLP_HEADERS',
          traceCollector.credential,
        );
    } else {
      await code.withOtlpExporter({ protocol: OtlpProtocol.HttpProtobuf });
    }
  }
  const codeEndpoint = code.getEndpoint('grpc');
  const codeHost = await codeEndpoint.property(EndpointProperty.Host);
  const codePort = await codeEndpoint.property(EndpointProperty.Port);
  await dagster('dagster-daemon', 'daemon')
    .withEnvironment('DAGSTER_CODE_HOST', codeHost)
    .withEnvironment('DAGSTER_CODE_PORT', codePort)
    .waitFor(code);
  await dagster('dagster-web', 'web')
    .withEnvironment('DAGSTER_CODE_HOST', codeHost)
    .withEnvironment('DAGSTER_CODE_PORT', codePort)
    .withHttpEndpoint({ name: 'http', targetPort: 3000 })
    .withHttpHealthCheck({ path: '/server_info' })
    .waitFor(code);

  return { biConnection: url('analytics_bi', biPassword, database), init };
}
