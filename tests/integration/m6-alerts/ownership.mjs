import assert from 'node:assert/strict';
import { setImmediate as yieldToEvents } from 'node:timers/promises';

// Cancellation stops forward work, but restoration and cleanup must not use this signal.
export function createCancellation(source = process) {
  const controller = new AbortController();
  let uncertain = false;
  let nextPermit = 0;
  const pending = new Map();
  const cancel = () =>
    controller.abort(new DOMException('Cancelled', 'AbortError'));
  const onMessage = (message) => {
    if (
      message &&
      typeof message === 'object' &&
      Object.keys(message).length === 2 &&
      message.type === 'cancel' &&
      (message.signal === 'SIGINT' || message.signal === 'SIGTERM')
    ) {
      cancel();
      return;
    }
    if (
      message &&
      typeof message === 'object' &&
      Object.keys(message).length === 2 &&
      message.type === 'permit' &&
      Number.isSafeInteger(message.id) &&
      pending.has(message.id)
    ) {
      pending.get(message.id)();
    }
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
    stop(reason) {
      controller.abort(reason);
    },
    signal: controller.signal,
    async permit() {
      controller.signal.throwIfAborted();
      if (source !== process && typeof source.send !== 'function') {
        await yieldToEvents();
        controller.signal.throwIfAborted();
        return;
      }
      if (!source.connected || typeof source.send !== 'function') {
        onDisconnect();
        controller.signal.throwIfAborted();
      }
      const id = ++nextPermit;
      await new Promise((resolve, reject) => {
        const finish = (error) => {
          pending.delete(id);
          controller.signal.removeEventListener('abort', aborted);
          if (error) reject(error);
          else resolve();
        };
        const aborted = () => finish(controller.signal.reason);
        pending.set(id, () => finish());
        controller.signal.addEventListener('abort', aborted, { once: true });
        try {
          source.send({ type: 'permit-request', id }, (error) => {
            if (error) {
              onDisconnect();
              finish(controller.signal.reason);
            }
          });
        } catch {
          onDisconnect();
          finish(controller.signal.reason);
        }
      });
      controller.signal.throwIfAborted();
    },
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
  await cancellation.permit();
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
  restore,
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
  if (!safe) return false;

  await remove();
  if (retainLock()) {
    assert.equal(typeof restore, 'function', 'Lock restoration is required');
    await restore();
    return false;
  }
  return true;
}

export function releaseAlertLock({
  cancellation,
  restorationSafe,
  ...options
}) {
  return releaseAfterCleanup({
    ...options,
    retainLock: () =>
      !restorationSafe() ||
      cancellation.signal.aborted ||
      cancellation.uncertain,
  });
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
