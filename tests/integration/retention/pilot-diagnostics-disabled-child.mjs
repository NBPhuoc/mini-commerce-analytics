import { createPilotDiagnostics } from '../../../packages/config/dist/index.js';

try {
  createPilotDiagnostics(process.argv[2]);
} catch {
  if (process.send) process.send('disabled');
}
