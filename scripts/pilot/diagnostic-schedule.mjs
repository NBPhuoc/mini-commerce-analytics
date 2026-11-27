import { setTimeout as delay } from 'node:timers/promises';

// Independent of backup success: retention must continue even if capture fails.
export async function superviseDiagnostics({
  purge,
  signal,
  onError,
  sleep = delay,
  intervalMs = 3_600_000,
}) {
  if (
    typeof purge !== 'function' ||
    typeof onError !== 'function' ||
    !signal ||
    !Number.isFinite(intervalMs) ||
    intervalMs <= 0
  )
    throw new Error(
      'Diagnostics supervisor requires purge, error reporting and an abort signal',
    );
  while (!signal.aborted) {
    try {
      await purge();
    } catch (error) {
      await onError(error);
    }
    if (signal.aborted) break;
    try {
      await sleep(intervalMs, undefined, { signal });
    } catch (error) {
      if (!signal.aborted) throw error;
    }
  }
}
