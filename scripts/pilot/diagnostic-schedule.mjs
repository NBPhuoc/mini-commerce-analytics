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

// Keep retention alive while startup or the pilot is running, and join it on
// every exit path before returning control to the owner of the graph.
export async function withDiagnosticsSupervisor(
  { controller, purge, onError },
  run,
) {
  let failure;
  const supervision = superviseDiagnostics({
    purge,
    onError,
    signal: controller.signal,
  }).catch((error) => {
    failure = error;
    controller.abort(error);
  });
  try {
    controller.signal.throwIfAborted();
    return await run();
  } finally {
    controller.abort();
    await supervision;
    if (failure) throw failure;
  }
}
