import assert from 'node:assert/strict';

const DISABLED =
  'Pilot diagnostics are disabled; O-11 retention remains open until crash-safe storage is available';

export async function preparePilotDiagnostics(path, worktree, initialize) {
  assert(path && worktree && typeof initialize === 'boolean');
  throw new Error(DISABLED);
}
