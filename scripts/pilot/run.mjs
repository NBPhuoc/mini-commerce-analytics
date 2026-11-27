import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import {
  lstat,
  mkdtemp,
  open,
  realpath,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  createPilotDiagnostics,
  openPilotDiagnostics,
  purgePilotDiagnostics,
} from '../../packages/config/dist/index.js';
import {
  catalogProductMedia,
  seedBusiness,
} from '../../tests/integration/aspire-recovery/business.mjs';
import {
  backupPostgres,
  seedPostgres,
} from '../../tests/integration/aspire-recovery/postgres.mjs';
import { createRun } from '../../tests/integration/aspire-recovery/runtime.mjs';
import { seedServices } from '../../tests/integration/aspire-recovery/services.mjs';
import {
  backupProductMedia,
  backupStorage,
  seedStorage,
} from '../../tests/integration/aspire-recovery/storage.mjs';
import { runPilotDay, supervisePilot } from './schedule.mjs';
import { superviseDiagnostics } from './diagnostic-schedule.mjs';

const { values } = parseArgs({
  options: {
    'isolated-pilot': { type: 'boolean' },
    'diagnostics-db': { type: 'string' },
    'archive-parent': { type: 'string' },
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
const parentInput = values['archive-parent'];
assert(
  parentInput && isAbsolute(parentInput),
  'absolute --archive-parent required',
);
const parentInfo = await lstat(parentInput);
assert(
  parentInfo.isDirectory() && !parentInfo.isSymbolicLink(),
  'archive parent must be a real directory',
);
const parent = await realpath(parentInput);
assert(
  /^(?:\.\.(?:[\\/]|$)|[a-zA-Z]:)/u.test(relative(root, parent)),
  'archives must be outside the worktree',
);
const adminPassword = process.env.MEC_PILOT_ADMIN_PASSWORD;
assert(
  adminPassword && /^[a-f0-9]{64}$/u.test(adminPassword),
  'MEC_PILOT_ADMIN_PASSWORD requires 64 lower-case hexadecimal characters',
);

const lockPath = join(root, 'infra', 'apphost', '.aspire', 'mec-recovery.lock');
const lock = await open(lockPath, 'wx', 0o600);
const stop = new AbortController();
const requestStop = () => stop.abort();
process.once('SIGINT', requestStop);
process.once('SIGTERM', requestStop);
let run;
try {
  const directory = await realpath(await mkdtemp(join(parent, 'mec-pilot-')));
  const owner = randomBytes(16).toString('hex');
  await writeFile(join(directory, '.pilot-owner'), `${owner}\n`, {
    flag: 'wx',
    mode: 0o600,
  });
  let diagnostics;
  if (values['diagnostics-db']) {
    assert(
      isAbsolute(values['diagnostics-db']),
      'absolute --diagnostics-db required',
    );
    diagnostics = values['diagnostics-db'];
    openPilotDiagnostics(diagnostics);
  } else {
    const diagnosticsDirectory = await realpath(
      await mkdtemp(join(parent, 'mec-pilot-diagnostics-')),
    );
    diagnostics = join(diagnosticsDirectory, 'diagnostics.sqlite');
    createPilotDiagnostics(diagnostics);
  }
  run = createRun({ adminPassword, diagnostics });
  const context = await run.start();
  await seedPostgres(context, owner);
  await seedStorage(context, owner);
  await seedBusiness(context);
  const services = await seedServices(
    context,
    owner,
    randomBytes(32).toString('hex'),
  );
  const capture = () =>
    context.captureWithWritersStopped(async () => {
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
  const schedule = { directory, owner, capture };
  console.log(`Pilot archives ${directory}`);
  console.log(`Pilot diagnostics ${diagnostics}`);
  console.log(`Pilot Storefront ${context.urls.storefront}`);
  console.log(`Pilot Admin ${context.urls.admin}`);
  if (values.once) {
    purgePilotDiagnostics(diagnostics);
    const result = await runPilotDay(schedule);
    assert.equal(result.status, 'success');
    console.log(`PASS pilot durable archive ${result.day}`);
  } else {
    await Promise.all([
      supervisePilot({
        ...schedule,
        signal: stop.signal,
        onError: () =>
          console.error(
            'Pilot backup failed. Inspect the owned pilot and archive directory.',
          ),
      }),
      superviseDiagnostics({
        purge: () => purgePilotDiagnostics(diagnostics),
        signal: stop.signal,
        onError: () =>
          console.error(
            'Pilot diagnostics purge failed. Inspect the owned diagnostics store.',
          ),
      }),
    ]);
  }
} finally {
  stop.abort();
  process.removeListener('SIGINT', requestStop);
  process.removeListener('SIGTERM', requestStop);
  try {
    await run?.cleanup();
  } finally {
    await lock.close();
    await unlink(lockPath);
  }
}
