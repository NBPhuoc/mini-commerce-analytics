import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

const id = 'a'.repeat(64);
const secret = 'private-arguments-and-stderr';
let failure;
let owner;
let removed;

mock.module('node:child_process', {
  exports: {
    spawnSync(command, args) {
      assert.equal(command, 'docker');
      if (args[0] === 'run') {
        owner = args
          .find((arg) => arg.startsWith('mec.g3.recovery='))
          ?.split('=')[1];
        if (failure.step === 'run') return failure.result;
        return { status: 0, stdout: Buffer.from(id) };
      }
      if (args[0] === 'container') {
        return { status: 0, stdout: `${id} ${owner}` };
      }
      if (args[0] === 'rm') {
        removed = args.at(-1);
        return { status: 0, stdout: Buffer.alloc(0) };
      }
      const operation = args.find((arg) =>
        ['pg_isready', 'createdb', 'psql', 'dropdb'].includes(arg),
      );
      const step =
        operation === 'psql' && args.some((arg) => arg.includes('CREATE TABLE'))
          ? 'create-table'
          : operation === 'psql'
            ? 'verify'
            : operation;
      if (step === failure.step) return failure.result;
      return { status: 0, stdout: Buffer.from(step === 'verify' ? '0' : '') };
    },
  },
});

const { resetFixture, cleanup } =
  await import('../../../scripts/recovery/fixture.mjs');

const target = 'synthetic-recovery-target';
const options = { env: 'test', target, confirm: target };

test('reset reports safe stage and exit classification and cleans up only owned containers', async () => {
  const cases = [
    ['run', { status: 125 }, 'reset start postgres failed: exit status 125'],
    ['createdb', { status: 2 }, 'reset create database failed: exit status 2'],
    [
      'create-table',
      { error: { code: 'ETIMEDOUT' } },
      'reset create table failed: timeout',
    ],
    [
      'dropdb',
      { status: null, signal: 'SIGKILL' },
      'reset drop database failed: terminated by signal',
    ],
    [
      'verify',
      { error: { code: secret } },
      'reset verify database removal failed: spawn error',
    ],
  ];
  const log = mock.method(console, 'log', () => {});
  try {
    for (const [step, result, message] of cases) {
      failure = { step, result: { ...result, stderr: secret, stdout: secret } };
      removed = undefined;
      await assert.rejects(resetFixture(options), (error) => {
        assert.equal(error.message, message);
        assert.doesNotMatch(
          error.message,
          /private-arguments-and-stderr|fixture_oltp|postgres_password/i,
        );
        return true;
      });
      cleanup();
      assert.equal(removed, id);
    }
  } finally {
    log.mock.restore();
  }
});
