import { setImmediate as yieldToEvents } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { supervisePilot } from './schedule.mjs';
import { releaseRecoveryLock } from '../../tests/integration/aspire-recovery/recovery-lock.mjs';

export async function checkpointPilot(signal) {
  // The first check phase can be in the same loop iteration as a blocking
  // poll callback. The second guarantees an intervening poll for queued IPC.
  await yieldToEvents();
  await yieldToEvents();
  signal.throwIfAborted();
}

export async function restoreUnstartedPilot({
  pilot,
  run,
  sealVerificationStarted,
  sealVerified,
}) {
  if (!sealVerificationStarted) {
    await run.verifyPilotSeal(
      pilot.volumeManifest,
      pilot.config.customerHmacKey,
    );
    sealVerified = true;
  }
  assert(sealVerified, 'Pilot seal verification did not complete');
  await run.cleanup();
  const manifest = await run.restoreUnstartedPilotSeal(
    pilot.config.customerHmacKey,
  );
  await pilot.markClean(manifest);
}

export async function supervisePilotForLauncher(schedule, reportError) {
  let lastError;
  const { unresolvedError } = await supervisePilot({
    ...schedule,
    onError: (error) => {
      lastError = error;
      return reportError(error);
    },
  });
  if (unresolvedError)
    throw new Error('Pilot backup failed during supervision', {
      cause: lastError,
    });
}

export async function runPilotStartup(signal, stages) {
  for (const stage of stages) {
    signal.throwIfAborted();
    await stage();
    await checkpointPilot(signal);
  }
  signal.throwIfAborted();
}

export async function releasePilotLock(
  lock,
  { run, pilot, completedNormally, restoreUnstarted },
) {
  await releaseRecoveryLock(lock, [
    async () => {
      if (restoreUnstarted) {
        await restoreUnstarted();
        await pilot.release();
        return;
      }
      await run?.cleanup();
      if (completedNormally) {
        const manifest = await run.sealPilotVolumes(
          pilot.config.customerHmacKey,
        );
        await pilot.markClean(manifest);
      }
      await pilot?.release();
    },
  ]);
}
