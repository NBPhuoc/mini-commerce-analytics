import assert from 'node:assert/strict';
import { lstat } from 'node:fs/promises';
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
import {
  createRun,
  preflightPilotResume,
  preflightPilotScanner,
} from '../../tests/integration/aspire-recovery/runtime.mjs';
import {
  acquireRecoveryLock,
  releaseRecoveryLock,
} from '../../tests/integration/aspire-recovery/recovery-lock.mjs';
import {
  captureWithVerifiedServices,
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
    'archive-parent': { type: 'string' },
    init: { type: 'boolean' },
    resume: { type: 'boolean' },
    destroy: { type: 'boolean' },
    'confirm-owner': { type: 'string' },
    once: { type: 'boolean' },
  },
});
assert(
  values['archive-parent'] === undefined,
  '--archive-parent is no longer supported. Create a private empty directory outside Git and use --pilot-directory <absolute-path> --init --once; existing archives are not adopted. See docs/runbooks/recovery.md.',
);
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
const lock = await acquireRecoveryLock(lockPath);
const stop = new AbortController();
const requestStop = () => stop.abort();
process.once('SIGINT', requestStop);
process.once('SIGTERM', requestStop);
let run;
let pilot;
let completedNormally = false;
try {
  await lock.handle.sync();
  await syncDirectory(dirname(lockPath));
  if (!values.destroy) preflightPilotScanner();
  if (values.resume) preflightPilotResume();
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
    await pilot.destroyVolumes(() => run.destroyPilot(owner));
    console.log('Destroyed isolated pilot volumes; archive directory retained');
  } else {
    if (values.resume)
      await run.verifyPilotSeal(pilot.volumeManifest, config.customerHmacKey);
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
      const result = await captureWithVerifiedServices(
        context,
        services,
        async () => {
          const files = await backupPostgres(context);
          const object = await backupStorage(context, owner);
          const productMedia = [];
          for (const media of await catalogProductMedia(context))
            productMedia.push(await backupProductMedia(context, media));
          return {
            marker: owner,
            files: { ...files, object },
            serviceEvidence: services,
            customerHmacKey: config.customerHmacKey,
            productMedia,
          };
        },
      );
      await assertPrivateAccess(values['pilot-directory'], {
        kind: 'directory',
        protectedAcl: true,
      });
      await assertPrivateAccess(directory, { kind: 'directory' });
      return result;
    };
    const schedule = {
      directory,
      owner,
      capture,
      customerHmacKey: config.customerHmacKey,
    };
    console.log(`Pilot archives ${directory}`);
    console.log(`Pilot Storefront ${context.urls.storefront}`);
    console.log(`Pilot Admin ${context.urls.admin}`);
    if (values.once) {
      const result = await runPilotDay(schedule);
      assert.equal(result.status, 'success');
      console.log(`PASS pilot archive ${result.day}`);
    } else {
      const { unresolvedError } = await supervisePilot({
        ...schedule,
        signal: stop.signal,
        onError: () => {
          console.error(
            'Pilot backup failed. Inspect the owned pilot and archive directory.',
          );
        },
      });
      assert(!unresolvedError, 'Pilot backup failed during supervision');
    }
    completedNormally = true;
  }
} finally {
  process.removeListener('SIGINT', requestStop);
  process.removeListener('SIGTERM', requestStop);
  await releaseRecoveryLock(lock, [
    async () => {
      await run?.cleanup();
      if (completedNormally) {
        const manifest = await run.sealPilotVolumes(
          pilot.config.customerHmacKey,
        );
        await pilot.markClean(manifest);
      }
      await pilot?.release();
    },
  ]);
  await syncDirectory(dirname(lockPath));
}
