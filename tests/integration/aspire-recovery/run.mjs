import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { lstat, mkdtemp, open, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readArchive, writeArchive } from './archive.mjs';
import {
  backupPostgres,
  restorePostgres,
  seedPostgres,
  verifyFreshPostgres,
  verifyPostgres,
} from './postgres.mjs';
import { createRun } from './runtime.mjs';
import {
  seedServices,
  verifyFreshServices,
  verifyServices,
} from './services.mjs';
import {
  backupStorage,
  restoreStorage,
  seedStorage,
  verifyFreshStorage,
  verifyStorage,
} from './storage.mjs';

async function drill(path) {
  const source = createRun();
  const marker = randomBytes(16).toString('hex');
  const operatorPassword = 'Aa1!' + randomBytes(24).toString('hex');
  let target;
  try {
    const from = await source.start();
    await seedPostgres(from, marker);
    await verifyPostgres(from, marker);
    await seedStorage(from, marker);
    const serviceEvidence = await seedServices(from, marker, operatorPassword);
    const postgres = await backupPostgres(from);
    const object = await backupStorage(from, marker);
    await verifyStorage(from, marker, object);
    await writeArchive(path, {
      marker,
      serviceEvidence,
      files: { ...postgres, object },
    });
    const backup = await readArchive(path);
    assert.equal(backup.marker, marker);
    assert.deepEqual(backup.serviceEvidence, serviceEvidence);
    console.log(
      'Captured four PostgreSQL databases and private RustFS bytes while Aspire full was running',
    );

    await assert.rejects(source.reset('wrong-run'), /refusing reset/u);
    await source.reset(source.id);
    console.log(
      'Rejected a mismatched reset and removed source-owned containers and volumes',
    );

    target = createRun();
    assert.notEqual(target.id, source.id);
    const to = await target.start();
    assert.notEqual(to.s3.secret, from.s3.secret);
    await verifyFreshPostgres(to, backup.marker);
    await verifyFreshStorage(to, backup.marker);
    await verifyFreshServices(to, backup.serviceEvidence);
    await to.restoreWithServicesStopped(() =>
      restorePostgres(to, backup.files),
    );
    await restoreStorage(to, backup.marker, backup.files.object);
    await verifyPostgres(to, backup.marker);
    await verifyStorage(to, backup.marker, backup.files.object);
    await verifyServices(to, backup.serviceEvidence, operatorPassword);
    console.log(
      'Recovered database owners and grants, private object bytes, successful Dagster run and Metabase collection',
    );
  } finally {
    try {
      await target?.cleanup();
    } finally {
      await source.cleanup();
    }
  }
}

assert.deepEqual(
  process.argv.slice(2),
  ['--isolated-fixture'],
  'explicit --isolated-fixture required',
);
const root = fileURLToPath(new URL('../../../', import.meta.url));
assert(
  (await lstat(join(root, '.git'))).isFile(),
  'run from a dedicated Git worktree',
);
const lock = join(root, 'infra', 'apphost', '.mec-recovery.lock');
const handle = await open(lock, 'wx');
const start = performance.now();
try {
  const folder = await mkdtemp(join(tmpdir(), 'mec-aspire-recovery-'));
  const archive = join(folder, 'fixture.json');
  try {
    await drill(archive);
  } finally {
    await rm(archive, { force: true });
    await rmdir(folder);
  }
} finally {
  await handle.close();
  await rm(lock);
}
console.log(
  'Isolated backup, reset, restore and cleanup passed in ' +
    ((performance.now() - start) / 1000).toFixed(1) +
    ' s',
);
