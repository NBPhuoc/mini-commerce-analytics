export function installDisconnectGuard() {
  let closed = false;
  process.once('disconnect', () => process.exit(closed ? 0 : 1));
  if (!process.connected) process.exit(1);
  return () => {
    closed = true;
  };
}

export function shutdownDeadline(milliseconds = 5_000) {
  return setTimeout(() => process.exit(1), milliseconds).unref();
}
