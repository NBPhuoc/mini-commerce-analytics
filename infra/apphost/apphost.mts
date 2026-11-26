import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createBuilder } from './.aspire/modules/aspire.mjs';
import lock from '../versions.lock.json' with { type: 'json' };

const builder = await createBuilder();
const image = (name: string, pin: (typeof lock.images)['postgres']) =>
  builder
    .addContainer(name, { image: pin.repository, tag: pin.tag })
    .withImageSHA256(pin.digest);

const pgPassword = await builder.addParameter('local-postgres-password', {
  value: randomBytes(24).toString('hex'),
  secret: true,
});

await image('oltp-postgres', lock.images.postgres)
  .withEnvironment('POSTGRES_PASSWORD', pgPassword)
  .withEnvironment('POSTGRES_DB', 'mec')
  .withArgs(['-c', 'track_commit_timestamp=on'])
  .withEndpoint({ name: 'postgres', targetPort: 5432 });

await image('redis', lock.images.redis).withEndpoint({
  name: 'redis',
  targetPort: 6379,
});

await image('mailpit', lock.images.mailpit)
  .withEndpoint({ name: 'smtp', targetPort: 1025 })
  .withHttpEndpoint({ name: 'http', targetPort: 8025 })
  .withHttpHealthCheck({ path: '/livez' });

const root = fileURLToPath(new URL('../../', import.meta.url));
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

await builder.build().run();
