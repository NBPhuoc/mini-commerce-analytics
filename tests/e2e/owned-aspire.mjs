import { isAbsolute, relative } from 'node:path';

const invalidIdentityMessage = 'Invalid launched Aspire session identity';
const ownershipChangedMessage =
  'Aspire session ownership changed; refusing to stop';

export function refuseUnsafeSessionInventory() {
  throw new Error(
    'Aspire session inventory is not read-only; refusing to inspect or mutate sessions',
  );
}

function isRecord(value) {
  return typeof value === 'object' && value !== null;
}

function isPositiveSafeInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function isAbsoluteAppHostPath(value) {
  return (
    typeof value === 'string' && value.trim().length > 0 && isAbsolute(value)
  );
}

function hasSameAppHost(candidate, appHost) {
  if (!isAbsoluteAppHostPath(candidate) || !isAbsoluteAppHostPath(appHost)) {
    return false;
  }

  try {
    return relative(appHost, candidate) === '';
  } catch {
    return false;
  }
}

export function assertNoAppHostSession(sessions, appHost) {
  if (
    !Array.isArray(sessions) ||
    sessions.some(
      (session) =>
        !isRecord(session) ||
        !isAbsoluteAppHostPath(session.appHostPath) ||
        hasSameAppHost(session.appHostPath, appHost),
    )
  ) {
    throw new Error('Aspire sessions malformed or AppHost already running');
  }
}

export function validateOwnedSession(detached, appHost) {
  if (
    !isRecord(detached) ||
    !hasSameAppHost(detached.appHostPath, appHost) ||
    !isPositiveSafeInteger(detached.appHostPid) ||
    !isPositiveSafeInteger(detached.cliPid)
  ) {
    throw new Error(invalidIdentityMessage);
  }

  return Object.freeze({
    appHostPath: detached.appHostPath,
    appHostPid: detached.appHostPid,
    cliPid: detached.cliPid,
  });
}

export function assertOwnedSession(sessions, owned, appHost) {
  if (
    !Array.isArray(sessions) ||
    sessions.some(
      (session) =>
        !isRecord(session) || !isAbsoluteAppHostPath(session.appHostPath),
    ) ||
    !isRecord(owned) ||
    !hasSameAppHost(owned.appHostPath, appHost) ||
    !isPositiveSafeInteger(owned.appHostPid) ||
    !isPositiveSafeInteger(owned.cliPid)
  ) {
    throw new Error(ownershipChangedMessage);
  }

  const matchingSessions = sessions.filter(
    (session) =>
      isRecord(session) && hasSameAppHost(session.appHostPath, appHost),
  );
  const [current] = matchingSessions;

  if (
    matchingSessions.length !== 1 ||
    !isPositiveSafeInteger(current?.appHostPid) ||
    !isPositiveSafeInteger(current?.cliPid) ||
    current.appHostPid !== owned.appHostPid ||
    current.cliPid !== owned.cliPid
  ) {
    throw new Error(ownershipChangedMessage);
  }
}
