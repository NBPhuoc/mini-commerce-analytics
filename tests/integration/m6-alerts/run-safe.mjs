import { spawn } from 'node:child_process';
import { constants } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { safeOutput } from './safe-output.mjs';

const fixture = fileURLToPath(new URL('./run.mjs', import.meta.url));
const requiredPasses = 7;
const maxEvents = 64;
const maxPermits = 10000;

// The fixture owns its graph and lock. Cancellation is cooperative, never a kill.
export function runFixture(script = fixture) {
  return new Promise((resolveResult) => {
    const child = spawn(process.execPath, [script], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      windowsHide: true,
    });
    const passes = new Set();
    let cleanup;
    let invalid = false;
    let failed = false;
    let launchError = false;
    let cancellation;
    let events = 0;
    let lastPermit = 0;

    function cancel(signal) {
      if (cancellation) return;
      cancellation = signal;
      if (!child.connected) {
        invalid = true;
        return;
      }
      child.send({ type: 'cancel', signal }, (error) => {
        if (error) invalid = true;
      });
    }
    const onInterrupt = () => cancel('SIGINT');
    const onTerminate = () => cancel('SIGTERM');
    process.on('SIGINT', onInterrupt);
    process.on('SIGTERM', onTerminate);
    child.on('error', () => {
      launchError = true;
    });
    child.on('message', (event) => {
      if (event?.type === 'permit-request') {
        if (
          cleanup !== undefined ||
          Object.keys(event).length !== 2 ||
          !Number.isSafeInteger(event.id) ||
          event.id !== lastPermit + 1 ||
          event.id > maxPermits
        ) {
          invalid = true;
          cancel('SIGTERM');
          return;
        }
        lastPermit = event.id;
        setImmediate(() => {
          if (cancellation || cleanup !== undefined || !child.connected) return;
          child.send({ type: 'permit', id: event.id }, (error) => {
            if (error) {
              invalid = true;
              cancel('SIGTERM');
            }
          });
        });
        return;
      }
      events += 1;
      if (events > maxEvents) {
        invalid = true;
        return;
      }
      const line = safeOutput(event);
      if (line === null || cleanup !== undefined) {
        invalid = true;
        return;
      }
      if (event.type === 'cleanup') {
        cleanup = event.safe;
        return;
      }
      if (event.type === 'pass') passes.add(event.name);
      if (event.type === 'failure') failed = true;
      console.log(line);
    });
    child.on('close', (status, signal) => {
      process.removeListener('SIGINT', onInterrupt);
      process.removeListener('SIGTERM', onTerminate);
      const safe = cleanup === true && !invalid && !launchError && !signal;
      console.log(`M6_ALERT_CLEANUP ${safe ? 'safe' : 'unsafe'}`);
      if (invalid)
        console.error('M6_ALERT_WRAPPER invalid IPC or cancellation delivery');
      if (launchError) console.error('M6_ALERT_WRAPPER launch or IPC failure');
      if (signal) {
        const number = constants.signals[signal];
        console.error(
          `M6_ALERT_WRAPPER child terminated by signal ${number ?? 'unknown'}`,
        );
      } else if (status !== null && status !== 0) {
        console.error(`M6_ALERT_WRAPPER child exit status ${status}`);
      }
      if (cancellation)
        console.error(`M6_ALERT_WRAPPER cancelled ${cancellation}`);
      if (
        status === 0 &&
        !signal &&
        !launchError &&
        !cancellation &&
        !failed &&
        safe &&
        passes.size === requiredPasses
      ) {
        resolveResult(0);
      } else if (cancellation) {
        resolveResult(128 + constants.signals[cancellation]);
      } else if (signal) {
        resolveResult(128 + (constants.signals[signal] ?? 1));
      } else {
        resolveResult(status && status > 0 ? status : 1);
      }
    });
  });
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  process.exitCode = await runFixture();
}
