import {
  installDisconnectGuard,
  shutdownDeadline,
} from './diagnostics-worker-guard.mjs';

installDisconnectGuard();
process.on('message', () => {
  shutdownDeadline(200);
  if (process.connected) process.send({ type: 'stopping' });
});
if (process.connected) process.send({ type: 'ready' });
