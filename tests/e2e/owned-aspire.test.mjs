import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolve } from 'node:path';
import {
  assertNoAppHostSession,
  assertOwnedSession,
  refuseUnsafeSessionInventory,
  validateOwnedSession,
} from './owned-aspire.mjs';

const appHost = resolve('infra/apphost/apphost.mts');
const session = {
  appHostPath: appHost,
  appHostPid: 1204,
  cliPid: 5840,
};

test('validates and freezes the launched Aspire session identity', () => {
  const identity = validateOwnedSession(session, appHost);

  assert.deepEqual(identity, session);
  assert.equal(Object.isFrozen(identity), true);
});

test('rejects a missing or malformed launched session with a fixed error', () => {
  for (const detached of [
    undefined,
    null,
    {},
    { ...session, appHostPid: 0 },
    { ...session, appHostPid: Number.MAX_SAFE_INTEGER + 1 },
    { ...session, cliPid: 1.5 },
    { ...session, cliPid: '5840' },
  ]) {
    assert.throws(() => validateOwnedSession(detached, appHost), {
      message: 'Invalid launched Aspire session identity',
    });
  }
});

test('rejects a launched session for another AppHost path', () => {
  assert.throws(
    () =>
      validateOwnedSession(
        { ...session, appHostPath: resolve('other/apphost.mts') },
        appHost,
      ),
    { message: 'Invalid launched Aspire session identity' },
  );
});

test('permits stopping only the single current session with the owned PIDs', () => {
  const owned = validateOwnedSession(session, appHost);

  assert.equal(assertOwnedSession([session], owned, appHost), undefined);
});

test('refuses missing, duplicated, or replaced current AppHost sessions', () => {
  const owned = validateOwnedSession(session, appHost);
  const replacement = { ...session, appHostPid: session.appHostPid + 1 };

  for (const sessions of [
    [],
    [session, session],
    [replacement],
    [{ ...session, cliPid: session.cliPid + 1 }],
  ]) {
    assert.throws(() => assertOwnedSession(sessions, owned, appHost), {
      message: 'Aspire session ownership changed; refusing to stop',
    });
  }
});

test('ignores unrelated AppHost sessions when checking ownership', () => {
  const owned = validateOwnedSession(session, appHost);
  const otherSession = {
    ...session,
    appHostPath: resolve('other/apphost.mts'),
  };

  assert.equal(
    assertOwnedSession([otherSession, session], owned, appHost),
    undefined,
  );
});

test('rejects malformed session records before collision or ownership decisions', () => {
  const owned = validateOwnedSession(session, appHost);
  for (const malformed of [
    null,
    {},
    { appHostPath: 42 },
    { appHostPath: '' },
    { appHostPath: '   ' },
    { appHostPath: 'other/apphost.mts' },
  ]) {
    assert.throws(() => assertNoAppHostSession([malformed], appHost));
    assert.throws(() =>
      assertOwnedSession([session, malformed], owned, appHost),
    );
  }
  assert.doesNotThrow(() => assertNoAppHostSession([], appHost));
  assert.throws(() => assertNoAppHostSession([session], appHost));
});
test('refuses Aspire session inventory without invoking the mutating collector', () => {
  assert.throws(refuseUnsafeSessionInventory, {
    message:
      'Aspire session inventory is not read-only; refusing to inspect or mutate sessions',
  });
});
