import assert from 'node:assert/strict';
import { lstat, open, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { readArchive } from '../../tests/integration/aspire-recovery/archive.mjs';
import { catalogProductMedia } from '../../tests/integration/aspire-recovery/business.mjs';
import {
  restorePostgres,
  verifyFreshPostgres,
  verifyPostgres,
} from '../../tests/integration/aspire-recovery/postgres.mjs';
import { createRun } from '../../tests/integration/aspire-recovery/runtime.mjs';
import { verifyFreshServices } from '../../tests/integration/aspire-recovery/services.mjs';
import {
  restoreProductMedia,
  restoreStorage,
  verifyFreshProductMedia,
  verifyFreshStorage,
  verifyProductMediaStorage,
  verifyStorage,
} from '../../tests/integration/aspire-recovery/storage.mjs';
import { assertPrivateAccess } from './private-access.mjs';

const { values } = parseArgs({
  options: {
    'isolated-fixture': { type: 'boolean' },
    archive: { type: 'string' },
  },
});
const root = fileURLToPath(new URL('../../', import.meta.url));
assert(
  values['isolated-fixture'] && isAbsolute(values.archive ?? ''),
  'explicit isolated fixture and absolute archive required',
);
assert(
  (await lstat(join(root, '.git'))).isFile(),
  'dedicated Git worktree required',
);
assert(
  process.env.MEC_TEST_MEMORY_STORAGE !== '1',
  'persistent storage required',
);
const customerHmacKey = process.env.MEC_CUSTOMER_HMAC_KEY;
assert(
  customerHmacKey && /^[a-f0-9]{64}$/u.test(customerHmacKey),
  'MEC_CUSTOMER_HMAC_KEY requires the source pilot key as 64 lower-case hexadecimal characters',
);
await assertPrivateAccess(dirname(values.archive), { kind: 'directory' });
await assertPrivateAccess(values.archive, { kind: 'file' });
const archive = await readArchive(values.archive);
assert(Array.isArray(archive.productMedia), 'catalog media inventory required');
const lockPath = join(root, 'infra', 'apphost', '.aspire', 'mec-recovery.lock');
const lock = await open(lockPath, 'wx', 0o600);
let run;
try {
  run = createRun({ customerHmacKey });
  const ctx = await run.start();
  await verifyFreshPostgres(ctx, archive.marker);
  await verifyFreshStorage(ctx, archive.marker);
  await verifyFreshServices(ctx, archive.serviceEvidence);
  for (const media of archive.productMedia)
    await verifyFreshProductMedia(ctx, media);
  await ctx.captureWithWritersStopped(async () => {
    await restorePostgres(ctx, archive.files);
    await restoreStorage(ctx, archive.marker, archive.files.object);
    for (const media of archive.productMedia)
      await restoreProductMedia(ctx, media);
  });
  await verifyPostgres(ctx, archive.marker);
  await verifyStorage(ctx, archive.marker, archive.files.object);
  assert.deepEqual(
    await catalogProductMedia(ctx),
    archive.productMedia.map(
      ({ productId, objectKey, contentType, sizeBytes }) => ({
        productId,
        objectKey,
        contentType,
        sizeBytes,
      }),
    ),
  );
  for (const media of archive.productMedia) {
    await verifyProductMediaStorage(ctx, media);
    const row = await ctx.docker(
      [
        'exec',
        '-i',
        ctx.containers.oltp,
        'psql',
        '-X',
        '-U',
        'postgres',
        '-d',
        'mec',
        '-qAt',
        '-v',
        'ON_ERROR_STOP=1',
      ],
      {
        input: `SELECT json_build_object('id', i.id, 'public', p.status = 'ACTIVE' AND c.status = 'ACTIVE' AND i.object_key = p.id::text || '/' || i.id::text)::text FROM merchant.product_images i JOIN merchant.products p ON p.id = i.product_id JOIN merchant.categories c ON c.id = p.category_id WHERE i.object_key = '${media.objectKey}';`,
      },
    );
    const { id, public: isPublic } = JSON.parse(row);
    assert.match(id, /^[0-9a-f-]{36}$/u);
    const image = await fetch(
      new URL('/api/v1/catalog/images/' + id, ctx.urls.storefront),
      {
        signal: AbortSignal.timeout(12_000),
        redirect: 'error',
      },
    );
    assert.equal(image.status, isPublic ? 200 : 404);
    const bytes = Buffer.from(await image.arrayBuffer());
    if (isPublic) {
      assert.equal(image.headers.get('content-type'), media.contentType);
      assert.equal(image.headers.get('x-content-type-options'), 'nosniff');
      assert(bytes.equals(media.bytes));
    }
  }
  const response = await fetch(ctx.urls.dagster + '/graphql', {
    method: 'POST',
    signal: AbortSignal.timeout(12_000),
    redirect: 'error',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      query:
        'query($id: ID!) { runOrError(runId: $id) { __typename ... on Run { runId jobName status } } }',
      variables: { id: archive.serviceEvidence.runId },
    }),
  });
  const data = await response.json();
  assert.equal(data.data.runOrError.runId, archive.serviceEvidence.runId);
  assert.equal(data.data.runOrError.jobName, 'synthetic_runtime_job');
  assert.equal(data.data.runOrError.status, 'SUCCESS');
  const collection = await ctx.docker(
    [
      'exec',
      '-i',
      ctx.containers.analytics,
      'psql',
      '-X',
      '-U',
      'postgres',
      '-d',
      'metabase',
      '-qAt',
      '-v',
      'ON_ERROR_STOP=1',
    ],
    {
      input: `SELECT count(*) FROM collection WHERE id = ${archive.serviceEvidence.metabaseId} AND name = 'recovery-${archive.marker}';`,
    },
  );
  assert.equal(collection, '1');
  console.log(
    `PASS independent restore: OLTP schemas, analytics, Dagster, Metabase, private marker and ${archive.productMedia.length} catalog images`,
  );
} finally {
  try {
    await run?.cleanup();
  } finally {
    await lock.close();
    await unlink(lockPath);
  }
}
