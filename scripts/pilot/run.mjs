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
import { acquireRecoveryLock } from '../../tests/integration/aspire-recovery/recovery-lock.mjs';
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
import {
  checkpointPilot,
  releasePilotLock,
  restoreUnstartedPilot,
  runPilotStartup,
  supervisePilotForLauncher,
} from './lifecycle.mjs';
import { openPilot } from './ownership.mjs';
import { assertPrivateAccess } from './private-access.mjs';
import { installStopHandlers } from './stop.mjs';
import { runPilotDay } from './schedule.mjs';

const stop = installStopHandlers();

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
stop.signal.throwIfAborted();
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
stop.signal.throwIfAborted();

const lockPath = join(root, 'infra', 'apphost', '.aspire', 'mec-recovery.lock');
const lock = await acquireRecoveryLock(lockPath);

let run;
let pilot;
let completedNormally = false;
let launchAttempted = false;
let sealVerificationStarted = false;
let sealVerified = false;
let restoreUnstarted;
const checkpoint = () => checkpointPilot(stop.signal);
try {
  stop.signal.throwIfAborted();
  await lock.handle.sync();
  await syncDirectory(dirname(lockPath));
  stop.signal.throwIfAborted();
  if (!values.destroy) preflightPilotScanner();
  if (values.resume) preflightPilotResume();
  pilot = await openPilot({
    directory: values['pilot-directory'],
    mode: values.init ? 'init' : values.destroy ? 'destroy' : 'resume',
  });
  stop.signal.throwIfAborted();
  const { config, archiveDirectory: directory } = pilot;
  const { owner } = config;
  if (values.destroy) {
    run = createRun({ pilot: { ...config, fresh: Boolean(values.init) } });
    assert.equal(
      values['confirm-owner'],
      owner,
      'exact --confirm-owner required',
    );
    await pilot.destroyVolumes(() => run.destroyPilot(owner));
    console.log('Destroyed isolated pilot volumes; archive directory retained');
  } else {
    let context;
    let services = pilot.serviceEvidence;
    await runPilotStartup(stop.signal, [
      () => {
        run = createRun({
          pilot: { ...config, fresh: Boolean(values.init) },
          diagnostics: true,
        });
      },
      async () => {
        if (values.resume) {
          sealVerificationStarted = true;
          await run.verifyPilotSeal(
            pilot.volumeManifest,
            config.customerHmacKey,
          );
          sealVerified = true;
        }
      },
      async () => {
        launchAttempted = true;
        context = await run.start();
      },
      ...(values.init
        ? [
            () => seedPostgres(context, owner),
            () => seedPilotMetadataPostgres(context, owner),
            () => seedStorage(context, owner),
            () => seedBusiness(context),
            async () => {
              services = await seedServices(
                context,
                owner,
                config.servicePassword,
              );
            },
            () => pilot.markReady(services),
          ]
        : []),
      () => verifyServices(context, services, config.servicePassword),
    ]);
    const capture = async () => {
      await checkpoint();
      await assertPrivateAccess(values['pilot-directory'], {
        kind: 'directory',
        protectedAcl: true,
      });
      await assertPrivateAccess(directory, { kind: 'directory' });
      await checkpoint();
      await verifyServices(context, services, config.servicePassword);
      await checkpoint();
      const result = await captureWithVerifiedServices(
        context,
        services,
        async () => {
          await checkpoint();
          const files = await backupPostgres(context);
          await checkpoint();
          const object = await backupStorage(context, owner);
          await checkpoint();
          const productMedia = [];
          for (const media of await catalogProductMedia(context)) {
            await checkpoint();
            productMedia.push(await backupProductMedia(context, media));
          }
          await checkpoint();
          return {
            marker: owner,
            files: { ...files, object },
            serviceEvidence: services,
            customerHmacKey: config.customerHmacKey,
            productMedia,
          };
        },
      );
      await checkpoint();
      await assertPrivateAccess(values['pilot-directory'], {
        kind: 'directory',
        protectedAcl: true,
      });
      await assertPrivateAccess(directory, { kind: 'directory' });
      await checkpoint();
      return result;
    };
    const schedule = {
      directory,
      owner,
      capture,
      customerHmacKey: config.customerHmacKey,
      signal: stop.signal,
    };
    console.log(`Pilot archives ${directory}`);
    console.log(`Pilot Storefront ${context.urls.storefront}`);
    console.log(`Pilot Admin ${context.urls.admin}`);
    stop.signal.throwIfAborted();
    if (values.once) {
      const result = await runPilotDay(schedule);
      if (result.status !== 'stopped') {
        assert.equal(result.status, 'success');
        console.log(`PASS pilot archive ${result.day}`);
      }
    } else {
      await supervisePilotForLauncher(schedule, () => {
        console.error(
          'Pilot backup failed. Inspect the owned pilot and archive directory.',
        );
      });
    }
    completedNormally = true;
  }
} catch (error) {
  if (
    error !== stop.signal.reason ||
    !stop.signal.aborted ||
    !values.resume ||
    !pilot ||
    launchAttempted
  )
    throw error;
  restoreUnstarted = async () => {
    run ??= createRun({ pilot: { ...pilot.config, fresh: false } });
    await restoreUnstartedPilot({
      pilot,
      run,
      sealVerificationStarted,
      sealVerified,
    });
  };
} finally {
  stop.remove();
  await releasePilotLock(lock, {
    run,
    pilot,
    completedNormally,
    restoreUnstarted,
  });
  await syncDirectory(dirname(lockPath));
}
