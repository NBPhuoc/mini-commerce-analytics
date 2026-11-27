import { releaseRecoveryLock } from '../../tests/integration/aspire-recovery/recovery-lock.mjs';

export async function runPilotStartup(signal, stages) {
  for (const stage of stages) {
    signal.throwIfAborted();
    await stage();
  }
  signal.throwIfAborted();
}

export async function releasePilotLock(
  lock,
  { run, pilot, completedNormally },
) {
  await releaseRecoveryLock(lock, [
    async () => {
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
