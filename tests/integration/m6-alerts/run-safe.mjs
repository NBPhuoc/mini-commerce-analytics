import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { safeOutput } from './safe-output.mjs';

const result = spawnSync(
  process.execPath,
  [fileURLToPath(new URL('./run.mjs', import.meta.url))],
  { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true },
);
console.log(safeOutput(result.stdout, result.stderr, result.status));
if (result.error) console.error('M6_ALERT_WRAPPER launch or capture failure');
if (result.signal) console.error('M6_ALERT_WRAPPER child terminated by signal');
process.exitCode = result.status === 0 && !result.error ? 0 : 1;
