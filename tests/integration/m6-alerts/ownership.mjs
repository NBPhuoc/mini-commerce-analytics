import assert from 'node:assert/strict';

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
}) {
  try {
    await cleanup();
    if (!launchAttempted || launchCompleted) await remove();
  } finally {
    await close();
  }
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
