import assert from 'node:assert/strict';
import { execFile, fork } from 'node:child_process';
import {
  link,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  createPilotDiagnostics,
  purgePilotDiagnostics,
} from '../../../packages/config/dist/index.js';
import { superviseDiagnostics } from '../../../scripts/pilot/diagnostic-schedule.mjs';
import { windowsAcl } from './windows-acl.mjs';

const childScript = fileURLToPath(
  new URL('./pilot-diagnostics-child.mjs', import.meta.url),
);
const producerScript = fileURLToPath(
  new URL('./pilot-diagnostics-producers.mjs', import.meta.url),
);
const execFileAsync = promisify(execFile);

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'pilot-diagnostics-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await windowsAcl(directory);
  const path = join(directory, 'diagnostics.sqlite');
  createPilotDiagnostics(path);
  return { directory, path };
}

function database(path, callback) {
  const db = new DatabaseSync(path);
  try {
    return callback(db);
  } finally {
    db.close();
  }
}

function writer(path) {
  const child = fork(childScript, [], {
    env: { ...process.env, MEC_PILOT_DIAGNOSTICS_DB: path },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  const finished = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (code === 0) resolve(stderr);
      else reject(new Error(`Writer failed (${code ?? signal}): ${stderr}`));
    });
  });
  const ready = new Promise((resolve, reject) => {
    child.once('message', resolve);
    finished.then(
      () => reject(new Error('Writer exited before ready')),
      reject,
    );
  });
  return { child, ready, finished };
}

test('concurrent API producers persist only safe diagnostics', async (t) => {
  const { path } = await fixture(t);
  const writers = Array.from({ length: 4 }, () => writer(path));
  t.after(() => {
    for (const { child } of writers) child.kill();
  });
  await Promise.all(writers.map(({ ready }) => ready));
  for (const { child } of writers) child.send('start');
  const logs = await Promise.all(writers.map(({ finished }) => finished));

  const rows = database(path, (db) =>
    db.prepare('SELECT source, event, fields FROM pilot_diagnostics').all(),
  );
  const paymentRows = rows.filter(
    ({ event }) => event === 'payment.outcome_unknown',
  );
  assert.equal(paymentRows.length, 48);
  for (const row of paymentRows) {
    const fields = JSON.parse(row.fields);
    assert.equal(fields.orderId, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
    assert.equal(fields.attemptId, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
  }
  assert.equal(
    rows.filter(({ event }) => event === 'payment.capture_late').length,
    4,
  );
  assert.equal(
    rows.filter(({ event }) => event === 'payment.webhook_signature_rejected')
      .length,
    0,
  );
  const persisted = Buffer.concat([
    Buffer.from(JSON.stringify(rows)),
    Buffer.from(logs.join('\n')),
    await readFile(path),
  ]);
  for (const secret of [
    'synthetic-secret.invalid',
    'synthetic-private-token',
    'synthetic-provider-payload',
    'synthetic-authorization-secret',
  ]) {
    assert.equal(persisted.includes(secret), false, `persisted ${secret}`);
  }
});

test('worker and provider record loopback outcomes', async (t) => {
  const { path } = await fixture(t);
  const { stdout, stderr } = await execFileAsync(
    process.execPath,
    [producerScript],
    {
      env: { ...process.env, MEC_PILOT_DIAGNOSTICS_DB: path },
      timeout: 15_000,
    },
  );
  const rows = database(path, (db) =>
    db.prepare('SELECT source, event, fields FROM pilot_diagnostics').all(),
  );
  assert.equal(rows.length, 6);
  const events = rows.map(({ source, event, fields }) => ({
    source,
    event,
    ...JSON.parse(fields),
  }));
  const worker = events.filter(({ source }) => source === 'worker');
  const provider = events.filter(({ source }) => source === 'provider');
  assert.deepEqual(
    worker.map(({ event, job, statusCode }) => ({ event, job, statusCode })),
    [
      { event: 'worker.job.started', job: 'expiry', statusCode: undefined },
      { event: 'worker.job.completed', job: 'expiry', statusCode: undefined },
      {
        event: 'worker.job.started',
        job: 'reconciliation',
        statusCode: undefined,
      },
      { event: 'worker.job.failed', job: 'reconciliation', statusCode: 503 },
    ],
  );
  assert.deepEqual(
    provider.map(({ event, attempt, statusCode }) => ({
      event,
      attempt,
      statusCode,
    })),
    [
      {
        event: 'provider.webhook.delivery_succeeded',
        attempt: 2,
        statusCode: 202,
      },
      {
        event: 'provider.webhook.delivery_failed',
        attempt: 2,
        statusCode: 503,
      },
    ],
  );
  for (const event of [worker[1], worker[3], ...provider]) {
    assert.ok(Number.isSafeInteger(event.durationMs));
    assert.ok(event.durationMs >= 0);
  }
  const persisted = Buffer.concat([
    Buffer.from(JSON.stringify(rows)),
    Buffer.from(stdout),
    Buffer.from(stderr),
    await readFile(path),
  ]);
  for (const secret of [
    'synthetic-webhook-private-payload',
    'synthetic-worker-token-not-a-real-secret',
    'synthetic-signing-secret-not-a-real-secret',
    'synthetic-key-id',
  ]) {
    assert.equal(persisted.includes(secret), false, `persisted ${secret}`);
  }
});

test('scheduled purge preserves boundary and audit', async (t) => {
  const { directory, path } = await fixture(t);
  const auditPath = join(directory, 'business-audit.sqlite');
  database(auditPath, (db) => {
    db.exec('CREATE TABLE audit (entry TEXT NOT NULL)');
    db.prepare('INSERT INTO audit VALUES (?)').run(
      'synthetic business audit sentinel',
    );
  });
  const auditBefore = await readFile(auditPath);
  const now = new Date('2026-11-30T12:00:00.000Z');
  database(path, (db) => {
    const insert = db.prepare(
      'INSERT INTO pilot_diagnostics (timestamp, source, event, fields) VALUES (?, ?, ?, ?)',
    );
    for (const timestamp of [
      Date.parse('2026-10-31T11:59:59.999Z'),
      Date.parse('2026-10-31T12:00:00.000Z'),
      Date.parse('2026-10-31T12:00:00.001Z'),
    ]) {
      insert.run(timestamp, 'worker', 'worker.job.started', '{"job":"expiry"}');
    }
  });
  const controller = new AbortController();
  const removed = [];
  const sleeps = [];
  await superviseDiagnostics({
    signal: controller.signal,
    purge: () => removed.push(purgePilotDiagnostics(path, now)),
    onError: (error) => {
      throw error;
    },
    sleep: async (ms) => {
      sleeps.push(ms);
      controller.abort();
    },
  });
  assert.deepEqual(removed, [1]);
  assert.deepEqual(sleeps, [3_600_000]);
  const timestamps = database(path, (db) =>
    db
      .prepare('SELECT timestamp FROM pilot_diagnostics ORDER BY timestamp')
      .all()
      .map((row) => row.timestamp),
  );
  assert.deepEqual(timestamps, [
    Date.parse('2026-10-31T12:00:00.000Z'),
    Date.parse('2026-10-31T12:00:00.001Z'),
  ]);
  assert.deepEqual(await readFile(auditPath), auditBefore);
  assert.equal(
    database(
      auditPath,
      (db) => db.prepare('SELECT entry FROM audit').get().entry,
    ),
    'synthetic business audit sentinel',
  );
});

test('foreign and linked stores leave targets unchanged', async (t) => {
  const { directory, path } = await fixture(t);
  const foreign = join(directory, 'foreign.sqlite');
  const bytes = Buffer.from('synthetic foreign business data');
  await writeFile(foreign, bytes);
  assert.throws(() => createPilotDiagnostics(foreign));
  assert.throws(() => purgePilotDiagnostics(foreign));
  assert.deepEqual(await readFile(foreign), bytes);

  const hardlink = join(directory, 'hardlink.sqlite');
  await link(path, hardlink);
  const before = await readFile(path);
  assert.throws(() => purgePilotDiagnostics(hardlink));
  assert.deepEqual(await readFile(path), before);

  const symlinkPath = join(directory, 'symlink.sqlite');
  try {
    await symlink(foreign, symlinkPath, 'file');
  } catch (error) {
    if (
      process.platform === 'win32' &&
      ['EPERM', 'EACCES'].includes(error.code)
    ) {
      t.diagnostic(
        'Symlink rejection not exercised: Windows denied symlink creation',
      );
      return;
    }
    throw error;
  }
  assert.throws(() => createPilotDiagnostics(symlinkPath));
  assert.throws(() => purgePilotDiagnostics(symlinkPath));
  assert.deepEqual(await readFile(foreign), bytes);
});

test(
  'Windows rejects broadly accessible parents and accepts private ACLs',
  {
    skip: process.platform !== 'win32',
  },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'pilot-acl-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const path = join(directory, 'diagnostics.sqlite');
    await windowsAcl(directory, true);
    assert.throws(() => createPilotDiagnostics(path));
    await windowsAcl(directory);
    createPilotDiagnostics(path);
    assert.equal(purgePilotDiagnostics(path), 0);
    await windowsAcl(directory, true);
    assert.throws(() => purgePilotDiagnostics(path));
    await windowsAcl(directory);
  },
);

test('a held SQLite exclusive lock does not block the business event loop', async (t) => {
  const { path } = await fixture(t);
  const db = new DatabaseSync(path);
  db.exec('BEGIN EXCLUSIVE');
  const { child, ready, finished } = writer(path);
  t.after(() => child.kill());
  try {
    await ready;
    const measured = new Promise((resolve, reject) => {
      child.once('message', resolve);
      child.once('error', reject);
    });
    const start = performance.now();
    child.send('latency');
    const { elapsed } = await measured;
    assert.ok(elapsed < 1500, `event loop delayed ${elapsed}ms`);
    const logs = await finished;
    assert.ok(
      performance.now() - start >= 4000,
      'writer did not wait on the held lock',
    );
    const lossSignals = logs
      .split(/\r?\n/u)
      .filter((line) => line.includes('Pilot diagnostics event dropped'));
    assert.deepEqual(lossSignals, ['Pilot diagnostics event dropped']);
  } finally {
    db.exec('ROLLBACK');
    db.close();
  }
  const count = database(
    path,
    (store) =>
      store.prepare('SELECT COUNT(*) AS count FROM pilot_diagnostics').get()
        .count,
  );
  assert.equal(count, 0);
});

async function crashTransaction(path) {
  const child = fork(childScript, ['crash', path], {
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  const ready = new Promise((resolve, reject) => {
    child.once('message', resolve);
    child.once('error', reject);
    child.once('exit', (code) =>
      reject(new Error(`crash fixture exited: ${code}`)),
    );
  });
  await ready;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGKILL');
  await exited;
}

test('hot journal recovery authenticates first and retains only recent committed data', async (t) => {
  const { directory, path } = await fixture(t);
  database(path, (db) => {
    const insert = db.prepare(
      'INSERT INTO pilot_diagnostics (timestamp, source, event, fields) VALUES (?, ?, ?, ?)',
    );
    insert.run(1, 'worker', 'worker.job.started', '{}');
    insert.run(
      Date.parse('2026-11-30T12:00:00Z'),
      'worker',
      'worker.job.completed',
      '{}',
    );
  });
  await crashTransaction(path);
  const journal = await readFile(`${path}-journal`);
  assert.ok(
    journal.subarray(0, 8).some((byte) => byte !== 0),
    'journal must be hot',
  );
  assert.equal(
    purgePilotDiagnostics(path, new Date('2026-11-30T12:00:00Z')),
    1,
  );
  assert.equal(
    database(
      path,
      (db) =>
        db.prepare('SELECT COUNT(*) AS count FROM pilot_diagnostics').get()
          .count,
    ),
    1,
  );

  const foreign = join(directory, 'foreign-hot.sqlite');
  createPilotDiagnostics(foreign);
  await crashTransaction(foreign);
  const ownerPath = `${foreign}.owner`;
  const owner = await readFile(ownerPath, 'utf8');
  await writeFile(
    ownerPath,
    owner.replace(/[0-9a-f]{64}\n$/u, `${'0'.repeat(64)}\n`),
  );
  const before = await readFile(foreign);
  const journalBefore = await readFile(`${foreign}-journal`);
  assert.throws(() => purgePilotDiagnostics(foreign));
  assert.deepEqual(await readFile(foreign), before);
  assert.deepEqual(await readFile(`${foreign}-journal`), journalBefore);
});
