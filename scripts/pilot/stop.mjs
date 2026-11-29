// Only a Node IPC parent can send this command; no socket or external listener.
export function listenForParentStop(requestStop) {
  if (!process.connected) return () => {};
  const onMessage = (message) => {
    if (message === 'mec-pilot-stop') requestStop();
  };
  process.on('message', onMessage);
  return () => process.removeListener('message', onMessage);
}

export function installStopHandlers() {
  const controller = new AbortController();
  const requestStop = () => controller.abort();
  process.once('SIGINT', requestStop);
  process.once('SIGTERM', requestStop);
  const removeParentStop = listenForParentStop(requestStop);
  return {
    signal: controller.signal,
    remove() {
      process.removeListener('SIGINT', requestStop);
      process.removeListener('SIGTERM', requestStop);
      removeParentStop();
    },
  };
}
