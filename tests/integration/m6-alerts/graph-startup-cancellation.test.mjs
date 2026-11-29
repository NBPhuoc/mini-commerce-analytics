import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createRun } from '../aspire-recovery/runtime.mjs';
import { createCancellation, releaseAfterCleanup } from './ownership.mjs';

const owner = 'a'.repeat(32);
const secret = 'b'.repeat(64);
const pilot = {
  owner,
  fresh: true,
  adminPassword: secret,
  customerHmacKey: secret,
  appSecret: secret,
  mockWriter: secret,
  mockReader: secret,
};

for (const cancelAt of ['preflight', 'volume create']) {
  test(`queued IPC cancellation during synchronous ${cancelAt} prevents further startup`, async () => {
    const source = new EventEmitter();
    const cancellation = createCancellation(source);
    const calls = [];
    const queueCancel = () =>
      setImmediate(() =>
        source.emit('message', { type: 'cancel', signal: 'SIGTERM' }),
      );
    const run = createRun({
      pilot,
      commandExecute(bin, args) {
        calls.push([bin, ...args]);
        if (bin === 'aspire' && cancelAt === 'preflight') queueCancel();
        return {
          status: 0,
          stdout: bin === 'aspire' ? 'No AppHost is currently running' : '',
          stderr: '',
        };
      },
      commandResult() {
        return '[]';
      },
      commandAspire(args) {
        calls.push(['aspire', ...args]);
        throw new Error('unexpected graph launch');
      },
      commandDocker(args) {
        calls.push(['docker', ...args]);
        if (args[0] === 'volume' && args[1] === 'ls') return '';
        if (args[0] === 'volume' && args[1] === 'create') {
          if (cancelAt === 'volume create') queueCancel();
          return args.at(-1);
        }
        if (args[0] === 'volume' && args[1] === 'inspect') {
          return JSON.stringify([
            {
              Name: args[2],
              Driver: 'local',
              Labels: {
                'com.mec.pilot-owner': owner,
                'com.mec.pilot-role': 'storage',
              },
            },
          ]);
        }
        if (args[0] === 'container' && args[1] === 'ls') return '';
        throw new Error('unexpected Docker mutation: ' + args.join(' '));
      },
    });
    try {
      await assert.rejects(
        run.start({
          signal: cancellation.signal,
          permit: () => cancellation.permit(),
        }),
        { name: 'AbortError' },
      );
      assert.equal(run.launchAttempted, false);
      assert.equal(
        calls.some(([bin, action]) => bin === 'aspire' && action === 'run'),
        false,
      );
      assert.equal(
        calls.filter(
          ([bin, action, sub]) =>
            bin === 'docker' && action === 'volume' && sub === 'create',
        ).length,
        cancelAt === 'preflight' ? 0 : 1,
      );
      assert.equal(
        calls.some(
          ([bin, action]) =>
            bin === 'docker' && (action === 'run' || action === 'pull'),
        ),
        false,
      );
      const events = [];
      await assert.rejects(
        releaseAfterCleanup({
          cleanup: () => {
            events.push('cleanup');
            throw new Error('cannot prove cleanup');
          },
          close: () => events.push('close'),
          remove: () => events.push('remove'),
          launchAttempted: run.launchAttempted,
          launchCompleted: false,
        }),
        /cannot prove cleanup/u,
      );
      assert.deepEqual(events, ['cleanup', 'close']);
    } finally {
      cancellation.dispose();
    }
  });
}

test('dockerForward handles cancellation queued during container authorization before dispatch', async () => {
  const source = new EventEmitter();
  const cancellation = createCancellation(source);
  const names = [
    'oltp-postgres',
    'analytics-postgres',
    'object-storage',
    'dagster-code',
    'dagster-daemon',
    'dagster-web',
    'metabase',
    'redis',
    'mailpit',
    'merchant-api',
    'merchant-worker',
    'storefront',
    'admin',
  ];
  const jobs = [
    'oltp-init',
    'merchant-migrate',
    'object-storage-init',
    'analytics-init',
    'demo-admin-init',
  ];
  const session = {
    appHostPath: fileURLToPath(
      new URL('../../../infra/apphost/apphost.mts', import.meta.url),
    ),
    appHostPid: 123,
    cliPid: 456,
  };
  const ids = Object.fromEntries(
    names.map((name, index) => [
      name,
      (index + 1).toString(16).padStart(64, '0'),
    ]),
  );
  let ownerId;
  let launched = false;
  let queueOnInspect = false;
  let dispatched = false;
  let marked = false;
  const run = createRun({
    commandExecute: () => ({
      status: 0,
      stdout: 'No AppHost is currently running',
      stderr: '',
    }),
    commandResult: () => JSON.stringify(launched ? [session] : []),
    commandAspire(args) {
      if (args[0] === 'run') {
        launched = true;
        return JSON.stringify(session);
      }
      return JSON.stringify({
        resources: [
          ...names.map((name) => ({
            displayName: name,
            name,
            state: 'Running',
            urls: [{ url: 'http://localhost:1234/' }],
          })),
          ...jobs.map((name) => ({
            displayName: name,
            name,
            state: 'Finished',
          })),
        ],
      });
    },
    commandDocker(args) {
      if (args[0] === 'volume') return '';
      if (args[0] === 'exec') {
        dispatched = true;
        return '';
      }
      if (args[0] === 'container' && args[1] === 'inspect') {
        if (queueOnInspect) {
          queueOnInspect = false;
          setImmediate(() =>
            source.emit('message', { type: 'cancel', signal: 'SIGTERM' }),
          );
        }
        const name = Object.keys(ids).find(
          (key) => key === args[2] || ids[key] === args[2],
        );
        return JSON.stringify([
          {
            Id: ids[name],
            Config: { Labels: { 'com.mec.recovery-run': ownerId } },
            State: { Running: true },
            Mounts:
              name === 'object-storage'
                ? [
                    {
                      Type: 'volume',
                      Name: 'mec-rustfs-recovery-' + ownerId,
                      Destination: '/data',
                    },
                  ]
                : [],
            NetworkSettings: { Ports: {} },
          },
        ]);
      }
      throw new Error('unexpected Docker command');
    },
  });
  ownerId = run.id;
  try {
    const context = await run.start();
    queueOnInspect = true;
    await assert.rejects(
      context.dockerForward(
        ['exec', context.containers.oltp, 'true'],
        undefined,
        {
          signal: cancellation.signal,
          permit: () => cancellation.permit(),
          beforeDispatch: () => {
            marked = true;
          },
        },
      ),
      { name: 'AbortError' },
    );
    assert.equal(marked, false);
    assert.equal(dispatched, false);
  } finally {
    cancellation.dispose();
  }
});
