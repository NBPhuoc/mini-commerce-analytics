import { randomBytes } from 'node:crypto';
import {
  EndpointProperty,
  refExpr,
  type DistributedApplicationBuilder,
  type ReferenceExpression,
} from '../apphost/.aspire/modules/aspire.mjs';
import lock from '../versions.lock.json' with { type: 'json' };

// This is the exact image used by the protected SP-05 runtime. The integration
// owner must move this pin into versions.lock.json when integrating the graph.
const metabaseImage = {
  repository: 'metabase/metabase',
  tag: 'v0.65.6',
  digest: '21a0c25c12a9d6334c9efb3d74db9973707baaf543ae6abb43bd6d42818e01af',
};

/** sourceConnection must resolve to the restricted extractor URL for containers. */
export async function registerFull(
  builder: DistributedApplicationBuilder,
  root: string,
  sourceConnection: string | ReferenceExpression,
) {
  const secret = (name: string) =>
    builder.addParameter(name, { value: randomBytes(24).toString('hex'), secret: true });
  const adminPassword = await secret('analytics-admin-password');
  const loaderPassword = await secret('analytics-loader-password');
  const dbtPassword = await secret('analytics-dbt-password');
  const publisherPassword = await secret('analytics-publisher-password');
  const biPassword = await secret('analytics-bi-password');
  const dagsterPassword = await secret('analytics-dagster-password');
  const metabasePassword = await secret('analytics-metabase-password');
  const sessionSecret = await secret('metabase-session-secret');
  const database = `analytics_${randomBytes(12).toString('hex')}`;

  const pg = await builder
    .addContainer('analytics-postgres', {
      image: lock.images.postgres.repository,
      tag: lock.images.postgres.tag,
    })
    .withImageSHA256(lock.images.postgres.digest.replace(/^sha256:/, ''))
    .withEnvironment('POSTGRES_PASSWORD', adminPassword)
    .withEnvironment('POSTGRES_DB', database)
    .withEndpoint({ name: 'postgres', targetPort: 5432 });
  const endpoint = pg.getEndpoint('postgres');
  const port = await endpoint.property(EndpointProperty.Port);
  const host = await endpoint.property(EndpointProperty.Host);
  const url = (user: string, password: typeof adminPassword, database: string) =>
    refExpr`postgresql://${user}:${password}@${host}:${port}/${database}`;

  const init = await builder
    .addExecutable('analytics-init', 'node', root, ['infra/full/init.mjs'])
    .withEnvironment('APP_ENV', 'development')
    .withEnvironment('ANALYTICS_ADMIN_DATABASE_URL', refExpr`postgresql://postgres:${adminPassword}@127.0.0.1:${port}/${database}`)
    .withEnvironment('ANALYTICS_LOADER_PASSWORD', loaderPassword)
    .withEnvironment('ANALYTICS_DBT_PASSWORD', dbtPassword)
    .withEnvironment('ANALYTICS_PUBLISHER_PASSWORD', publisherPassword)
    .withEnvironment('ANALYTICS_BI_PASSWORD', biPassword)
    .withEnvironment('DAGSTER_STORAGE_PASSWORD', dagsterPassword)
    .withEnvironment('METABASE_METADATA_PASSWORD', metabasePassword)
    .waitFor(pg);

  await builder
    .addContainer('metabase', { image: metabaseImage.repository, tag: metabaseImage.tag })
    .withImageSHA256(metabaseImage.digest)
    .withEnvironment('MB_DB_TYPE', 'postgres')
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

  const dagster = (name: string, mode: string) =>
    builder
      .addDockerfile(name, root, { dockerfilePath: 'data/Dockerfile' })
      .withEntrypoint('python')
      .withArgs(['/workspace/infra/full/dagster-start.py', mode])
      .withBindMount(`${root}/infra/full/dagster-start.py`, '/workspace/infra/full/dagster-start.py', { isReadOnly: true })
      .withEnvironment('DAGSTER_HOME', '/tmp/mec-dagster')
      .withEnvironment('DAGSTER_STORAGE_URL', url('dagster_storage', dagsterPassword, 'dagster'))
      .withEnvironment('ANALYTICS_DATABASE_URL', url('analytics_loader', loaderPassword, database))
      .withEnvironment('SOURCE_READONLY_DATABASE_URL', sourceConnection)
      .waitForCompletion(init);

  const code = await dagster('dagster-code', 'code')
    .withEndpoint({ name: 'grpc', targetPort: 4000 });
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
  return { biConnection: url('analytics_bi', biPassword, database) };
}
