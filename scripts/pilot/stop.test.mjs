import assert from 'node:assert/strict';
import { execFileSync, fork, spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs';
import test from 'node:test';
import { runPilotStartup } from './lifecycle.mjs';
import { listenForParentStop } from './stop.mjs';

if (process.argv[2] === 'child') {
  const stop = new AbortController();
  const remove = listenForParentStop(() => stop.abort());
  process.on('message', (message) => {
    if (message !== 'mec-pilot-stop') process.send('ignored');
  });
  process.send('ready');
  await once(stop.signal, 'abort');
  remove();
  process.send('stopped');
  process.disconnect();
} else if (process.argv[2] === 'blocking-child') {
  const stop = new AbortController();
  const remove = listenForParentStop(() => stop.abort());
  let nextStageStarted = false;
  try {
    await new Promise((resolve, reject) => {
      readFile(import.meta.filename, (error) => {
        if (error) return reject(error);
        runPilotStartup(stop.signal, [
          () => {
            process.send('blocking');
            execFileSync(process.execPath, [
              '-e',
              'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500)',
            ]);
          },
          () => {
            nextStageStarted = true;
          },
        ]).then(resolve, reject);
      });
    });
  } catch (error) {
    if (error !== stop.signal.reason) throw error;
  } finally {
    remove();
  }
  process.send({ aborted: stop.signal.aborted, nextStageStarted });
  process.disconnect();
} else {
  test(
    'parent stop ignores invalid IPC messages',
    { timeout: 5000 },
    async (t) => {
      const child = fork(import.meta.filename, ['child'], { silent: true });
      t.after(() => {
        if (child.exitCode === null) child.kill();
      });
      assert.equal((await once(child, 'message'))[0], 'ready');
      for (const value of [
        [],
        {},
        { type: 'mec-pilot-stop' },
        'stop',
        'mec-pilot-stop ',
      ]) {
        const ignored = once(child, 'message');
        child.send(value);
        assert.equal((await ignored)[0], 'ignored');
      }
      const exited = once(child, 'exit');
      const stopped = once(child, 'message');
      child.send('mec-pilot-stop');
      assert.deepEqual(await stopped, ['stopped', undefined]);
      const [code, signal] = await exited;
      assert.equal(code, 0);
      assert.equal(signal, null);
    },
  );

  test(
    'stop queued during a synchronous subprocess prevents the next startup stage',
    { timeout: 5000 },
    async (t) => {
      const child = fork(import.meta.filename, ['blocking-child'], {
        silent: true,
      });
      t.after(() => {
        if (child.exitCode === null) child.kill();
      });
      assert.equal((await once(child, 'message'))[0], 'blocking');
      const result = once(child, 'message');
      const exited = once(child, 'exit');
      child.send('mec-pilot-stop');
      assert.deepEqual((await result)[0], {
        aborted: true,
        nextStageStarted: false,
      });
      assert.deepEqual(await exited, [0, null]);
    },
  );

  test(
    'signal handler aborts without an IPC channel',
    { timeout: 5000 },
    async () => {
      const source = `
      import { installStopHandlers } from ${JSON.stringify(new URL('./stop.mjs', import.meta.url).href)};
      const stop = installStopHandlers();
      if (process.connected) process.exit(2);
      process.emit('SIGTERM');
      if (!stop.signal.aborted) process.exit(3);
      stop.remove();
    `;
      const child = spawn(
        process.execPath,
        ['--input-type=module', '-e', source],
        {
          stdio: 'ignore',
        },
      );
      const [code, signal] = await once(child, 'exit');
      assert.equal(code, 0);
      assert.equal(signal, null);
    },
  );
}
