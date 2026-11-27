import assert from 'node:assert/strict';
import test from 'node:test';
import { expireOwnedSession, sessionClaims } from './session-expiry.mjs';
import { withJourneyDiagnostics } from './journey-diagnostics.mjs';

const id = 'a'.repeat(64);
const runId = 'b'.repeat(24);
const account = '11111111-1111-4111-8111-111111111111';
const sid = '22222222-2222-4222-8222-222222222222';
const env = {
  APP_PROFILE: 'core',
  MEC_TEST_MEMORY_STORAGE: '1',
  MEC_M1_POSTGRES_ID: id,
  MEC_M1_RUN_ID: runId,
};
const session = (claims = {}) => ({
  profile: { id: account },
  accessToken: `header.${Buffer.from(JSON.stringify({ sub: account, sid, exp: Math.floor(Date.now() / 1000) + 300, ...claims })).toString('base64url')}.signature`,
});
const inspected = (changes = {}) =>
  JSON.stringify([
    {
      Id: id,
      State: { Running: true },
      Config: { Labels: { 'com.mec.m1-run': runId } },
      ...changes,
    },
  ]);

test('only an owned running exact container receives the targeted transaction', () => {
  const calls = [];
  expireOwnedSession(session(), env, (args, input) => {
    calls.push({ args, input });
    return args[0] === 'inspect' ? inspected() : '';
  });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].args, ['inspect', id]);
  assert.deepEqual(calls[1].args.slice(0, 3), ['exec', '-i', id]);
  assert(calls[1].args.includes(`sid=${sid}`));
  assert(calls[1].args.includes(`account=${account}`));
  assert.match(
    calls[1].input,
    /^BEGIN;\s+SET LOCAL lock_timeout = '2s';\s+SET LOCAL statement_timeout = '5s';\s+WITH aged AS \(/u,
  );
  assert.match(
    calls[1].input,
    /SELECT 1 \/ count\(\*\)::integer FROM aged;\s+COMMIT;/u,
  );
  assert(calls[1].args.includes('ON_ERROR_STOP=1'));
  assert.match(
    calls[1].input,
    /revoked_at IS NULL AND expires_at > statement_timestamp\(\)/u,
  );
  assert.match(calls[1].input, /SELECT 1 \/ count\(\*\)::integer FROM aged/u);
});

test('invalid configuration and token claims never call Docker', () => {
  for (const bad of [
    { ...env, APP_PROFILE: 'full' },
    { ...env, MEC_TEST_MEMORY_STORAGE: '0' },
    { ...env, MEC_M1_POSTGRES_ID: id.slice(1) },
    { ...env, MEC_M1_RUN_ID: 'bad' },
  ])
    assert.throws(() =>
      expireOwnedSession(session(), bad, () => assert.fail('Docker called')),
    );
  for (const bad of [
    session({ sub: sid }),
    session({ sid: 'invalid' }),
    session({ exp: 1 }),
    { accessToken: 'private', profile: { id: account } },
  ]) {
    assert.throws(
      () => expireOwnedSession(bad, env, () => assert.fail('Docker called')),
      /Invalid synthetic session/u,
    );
  }
  assert.deepEqual(sessionClaims(session()), { account, sid });
});

test('failed inspection or ownership mismatch cannot execute SQL', () => {
  for (const result of [
    'invalid',
    '[]',
    inspected({ Id: 'c'.repeat(64) }),
    inspected({ State: { Running: false } }),
    inspected({ Config: { Labels: { 'com.mec.m1-run': 'c'.repeat(24) } } }),
  ]) {
    let calls = 0;
    assert.throws(() =>
      expireOwnedSession(session(), env, () => {
        calls++;
        return result;
      }),
    );
    assert.equal(calls, 1);
  }
  assert.throws(
    () =>
      expireOwnedSession(session(), env, () => {
        throw new Error('secret stderr');
      }),
    /^Error: M1 database inspection failed$/u,
  );
});

test('execution failures are sanitized', () => {
  assert.throws(
    () =>
      expireOwnedSession(session(), env, (args) => {
        if (args[0] === 'inspect') return inspected();
        throw new Error('private stderr');
      }),
    /^Error: M1 session expiry failed$/u,
  );
});

test('expiry diagnostic stages are fixed and do not expose errors', async () => {
  for (const stageName of [
    'session-expiry-registration',
    'session-expiry-mutation',
    'session-expiry-denial',
    'session-expiry-retry',
  ]) {
    const lines = [];
    await assert.rejects(
      withJourneyDiagnostics(
        (stage) => {
          stage(stageName);
          throw new Error('private token');
        },
        (line) => lines.push(line),
      ),
    );
    assert.deepEqual(lines, [
      `M1 browser failure: stage=${stageName} category=other`,
    ]);
  }
});
