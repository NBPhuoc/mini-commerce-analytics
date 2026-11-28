import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  closeJourneyBrowser,
  withJourneyDiagnostics,
} from './journey-diagnostics.mjs';

test('journey failure reports a fixed stage and category and preserves the error', async () => {
  const secret = 'https://example.test/reset?token=private';
  const error = new assert.AssertionError({ message: secret });
  const lines = [];
  await assert.rejects(
    withJourneyDiagnostics(
      (stage) => {
        stage('admin-keyboard-login');
        throw error;
      },
      (line) => lines.push(line),
    ),
    (actual) => actual === error,
  );
  assert.deepEqual(lines, [
    'M1 browser failure: stage=admin-keyboard-login category=assertion',
  ]);
});

test('unknown stages and error contents cannot enter diagnostics', async () => {
  const lines = [];
  const error = new Error('password and payload');
  error.name = 'https://example.test/private';
  await assert.rejects(
    withJourneyDiagnostics(
      (stage) => {
        stage('private-token');
        throw error;
      },
      (line) => lines.push(line),
    ),
    (actual) => actual === error,
  );
  assert.deepEqual(lines, ['M1 browser failure: stage=unknown category=other']);
});

test('timeout is classified without emitting its message and success is silent', async () => {
  const lines = [];
  const error = new Error('private locator and URL');
  error.name = 'TimeoutError';
  await assert.rejects(
    withJourneyDiagnostics(
      () => {
        throw error;
      },
      (line) => lines.push(line),
    ),
    (actual) => actual === error,
  );
  assert.deepEqual(lines, ['M1 browser failure: stage=setup category=timeout']);
  assert.equal(
    await withJourneyDiagnostics(
      () => 42,
      (line) => lines.push(line),
    ),
    42,
  );
  assert.equal(lines.length, 1);
});

test('diagnostic sink failure cannot replace the journey failure', async () => {
  const error = new Error('original');
  await assert.rejects(
    withJourneyDiagnostics(
      () => {
        throw error;
      },
      () => {
        throw new Error('sink');
      },
    ),
    (actual) => actual === error,
  );
});

test('live child fails with only a sanitized setup diagnostic', () => {
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL('./live.mjs', import.meta.url))],
    {
      encoding: 'utf8',
      env: { ...process.env, STOREFRONT_BASE_URL: 'secret-invalid-url' },
    },
  );
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.equal(
    result.stderr.trim(),
    'M1 browser failure: stage=setup category=other',
  );
});

test('cleanup failure is attributed to cleanup and preserves the error', async () => {
  const lines = [];
  const error = new Error('private browser close detail');
  let closeAttempts = 0;
  await assert.rejects(
    withJourneyDiagnostics(
      (stage) =>
        closeJourneyBrowser(
          {
            async close() {
              closeAttempts += 1;
              throw error;
            },
          },
          stage,
          false,
        ),
      (line) => lines.push(line),
    ),
    (actual) => actual === error,
  );
  assert.equal(closeAttempts, 1);
  assert.deepEqual(lines, [
    'M1 browser failure: stage=browser-cleanup category=other',
  ]);
});

test('cleanup failure cannot replace a journey failure or its stage', async () => {
  const lines = [];
  const journeyError = new Error('private journey detail');
  let closeAttempts = 0;
  await assert.rejects(
    withJourneyDiagnostics(
      async (stage) => {
        stage('password-reset');
        try {
          throw journeyError;
        } catch (error) {
          await closeJourneyBrowser(
            {
              async close() {
                closeAttempts += 1;
                throw new Error('private browser close detail');
              },
            },
            stage,
            true,
            async (line) => {
              lines.push(line);
              throw new Error('private diagnostic sink detail');
            },
          );
          throw error;
        }
      },
      (line) => lines.push(line),
    ),
    (actual) => actual === journeyError,
  );
  assert.equal(closeAttempts, 1);
  assert.deepEqual(lines, [
    'M1 browser cleanup failure: category=other',
    'M1 browser failure: stage=password-reset category=other',
  ]);
});
