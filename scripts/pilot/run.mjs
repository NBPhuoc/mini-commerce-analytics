import assert from 'node:assert/strict';
import { lstat, open, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  catalogProductMedia,
  seedBusiness,
} from '../../tests/integration/aspire-recovery/business.mjs';
import {
  backupPostgres,
  seedPilotMetadataPostgres,
  seedPostgres,
} from '../../tests/integration/aspire-recovery/postgres.mjs';
import { createRun } from '../../tests/integration/aspire-recovery/runtime.mjs';
import {
  seedServices,
  verifyServices,
} from '../../tests/integration/aspire-recovery/services.mjs';
import {
  backupProductMedia,
  backupStorage,
  seedStorage,
} from '../../tests/integration/aspire-recovery/storage.mjs';
import { syncDirectory } from './durability.mjs';
import { openPilot } from './ownership.mjs';
import { assertPrivateAccess } from './private-access.mjs';
import { runPilotDay, supervisePilot } from './schedule.mjs';

const { values } = parseArgs({
  options: {
    'isolated-pilot': { type: 'boolean' },
    'pilot-directory': { type: 'string' },
    init: { type: 'boolean' },
    resume: { type: 'boolean' },
    destroy: { type: 'boolean' },
    'confirm-owner': { type: 'string' },
    once: { type: 'boolean' },
  },
});
assert(values['isolated-pilot'], 'explicit --isolated-pilot required');
const root = fileURLToPath(new URL('../../', import.meta.url));
assert(
  (await lstat(join(root, '.git'))).isFile(),
  'run from a dedicated Git worktree',
);
assert(
  process.env.MEC_TEST_MEMORY_STORAGE !== '1',
  'the pilot requires persistent storage',
);
assert(
  [values.init, values.resume, values.destroy].filter(Boolean).length === 1,
  'specify exactly one of --init, --resume or --destroy',
);
assert(values['pilot-directory'], 'absolute --pilot-directory required');
await assertPrivateAccess(values['pilot-directory'], {
  kind: 'directory',
  protectedAcl: true,
});

const lockPath = join(root, 'infra', 'apphost', '.aspire', 'mec-recovery.lock');
const lock = await open(lockPath, 'wx', 0o600);
const lockIdentity = await lock.stat();
const stop = new AbortController();
const requestStop = () => stop.abort();
process.once('SIGINT', requestStop);
process.once('SIGTERM', requestStop);
let run;
let pilot;
try {
  await lock.sync();
  await syncDirectory(dirname(lockPath));
  pilot = await openPilot({
    directory: values['pilot-directory'],
    mode: values.init ? 'init' : values.destroy ? 'destroy' : 'resume',
  });
  const { config, archiveDirectory: directory } = pilot;
  const { owner } = config;
  run = createRun({ pilot: { ...config, fresh: Boolean(values.init) } });
  if (values.destroy) {
    assert.equal(
      values['confirm-owner'],
      owner,
      'exact --confirm-owner required',
    );
    await run.destroyPilot(owner);
    console.log('Destroyed isolated pilot volumes; archive directory retained');
  } else {
    const context = await run.start();
    let services = pilot.serviceEvidence;
    if (values.init) {
      await seedPostgres(context, owner);
      await seedPilotMetadataPostgres(context, owner);
      await seedStorage(context, owner);
      await seedBusiness(context);
      services = await seedServices(context, owner, config.servicePassword);
      await pilot.markReady(services);
    }
    await verifyServices(context, services, config.servicePassword);
    const capture = async () => {
      await assertPrivateAccess(values['pilot-directory'], {
        kind: 'directory',
        protectedAcl: true,
      });
      await assertPrivateAccess(directory, { kind: 'directory' });
      await verifyServices(context, services, config.servicePassword);
      const result = await context.captureWithWritersStopped(async () => {
        const files = await backupPostgres(context);
        const object = await backupStorage(context, owner);
        const productMedia = [];
        for (const media of await catalogProductMedia(context))
          productMedia.push(await backupProductMedia(context, media));
        return {
          marker: owner,
          files: { ...files, object },
          serviceEvidence: services,
          productMedia,
        };
      });
      await assertPrivateAccess(values['pilot-directory'], {
        kind: 'directory',
        protectedAcl: true,
      });
      await assertPrivateAccess(directory, { kind: 'directory' });
      return result;
    };
    const schedule = { directory, owner, capture };
    console.log(`Pilot archives ${directory}`);
    console.log(`Pilot Storefront ${context.urls.storefront}`);
    console.log(`Pilot Admin ${context.urls.admin}`);
    if (values.once) {
      const result = await runPilotDay(schedule);
      assert.equal(result.status, 'success');
      console.log(`PASS pilot archive ${result.day}`);
    } else {
      await supervisePilot({
        ...schedule,
        signal: stop.signal,
        onError: () =>
          console.error(
            'Pilot backup failed. Inspect the owned pilot and archive directory.',
          ),
      });
    }
  }
} finally {
  process.removeListener('SIGINT', requestStop);
  process.removeListener('SIGTERM', requestStop);
  await run?.cleanup();
  await pilot?.release();
  await lock.close();
  const current = await lstat(lockPath);
  assert(
    current.isFile() &&
      !current.isSymbolicLink() &&
      current.dev === lockIdentity.dev &&
      current.ino === lockIdentity.ino,
    'worktree recovery lock changed; refusing to remove it',
  );
  await unlink(lockPath);
  await syncDirectory(dirname(lockPath));
}
