import assert from 'node:assert/strict';
import { setImmediate as yieldToEvents } from 'node:timers/promises';

// Cancellation stops forward work, but restoration and cleanup must not use this signal.
export function createCancellation(source = process) {
  const controller = new AbortController();
  let uncertain = false;
  const cancel = () =>
    controller.abort(new DOMException('Cancelled', 'AbortError'));
  const onMessage = (message) => {
    if (
      message &&
      typeof message === 'object' &&
      Object.keys(message).length === 2 &&
      message.type === 'cancel' &&
      (message.signal === 'SIGINT' || message.signal === 'SIGTERM')
    )
      cancel();
  };
  const onSignal = () => {
    uncertain = true;
    cancel();
  };
  const onDisconnect = () => {
    uncertain = true;
    cancel();
  };
  source.on('message', onMessage);
  source.on('SIGINT', onSignal);
  source.on('SIGTERM', onSignal);
  source.on('disconnect', onDisconnect);
  return {
    signal: controller.signal,
    markUncertain() {
      uncertain = true;
    },
    get uncertain() {
      return uncertain;
    },
    dispose() {
      source.off('message', onMessage);
      source.off('SIGINT', onSignal);
      source.off('SIGTERM', onSignal);
      source.off('disconnect', onDisconnect);
    },
  };
}

export async function cancellationCheckpoint(cancellation) {
  await yieldToEvents();
  cancellation.signal.throwIfAborted();
}

export async function trackForwardMutation(cancellation, dispatch) {
  let dispatched = false;
  try {
    return await dispatch(() => {
      dispatched = true;
    });
  } catch (error) {
    if (dispatched) cancellation.markUncertain();
    throw error;
  }
}

export function verifyOwnedSession(current, owned) {
  assert(
    owned &&
      Number.isSafeInteger(owned.appHostPid) &&
      Number.isSafeInteger(owned.cliPid) &&
      current.length === 1 &&
      current[0].appHostPid === owned.appHostPid &&
      current[0].cliPid === owned.cliPid,
    'Refusing to operate on an unverified or replacement AppHost session',
  );
}

// A failed launch can leave a detached process whose identity was never returned.
// Even successful cleanup cannot prove that this process will not appear later.
export async function releaseAfterCleanup({
  cleanup,
  close,
  remove,
  launchAttempted,
  launchCompleted,
  retainLock = () => false,
}) {
  try {
    await cleanup();
  } finally {
    await close();
  }
  const safe = (!launchAttempted || launchCompleted) && !retainLock();
  if (safe) await remove();
  return safe;
}

export function freshSensorFailure(state, injectedAt) {
  return (
    state?.cursor === 'check_failed' &&
    state.tick?.status === 'SKIPPED' &&
    Number.isFinite(state.tick.timestamp) &&
    state.tick.timestamp * 1000 >= injectedAt
  );
}

export function freshSensorStale(state, injectedAt) {
  return (
    state?.cursor === 'publication_stale' &&
    state.tick?.status === 'SKIPPED' &&
    Number.isFinite(state.tick.timestamp) &&
    state.tick.timestamp * 1000 >= injectedAt
  );
}
