import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cwd = fileURLToPath(new URL('../infra/apphost/', import.meta.url));
const args = process.argv.slice(2);
const full = args[0] === '--full';
if (full) args.shift();
const profile = full ? 'full' : (process.env.APP_PROFILE ?? 'core');
const child = spawn(
  'aspire',
  ['run', '--apphost', 'apphost.mts', ...args],
  {
    cwd,
    env: { ...process.env, APP_PROFILE: profile },
    stdio: 'inherit',
  },
);
child.on('error', (error) => {
  console.error(error.message);
  process.exitCode = 1;
});
child.on('exit', (code, signal) => {
  process.exitCode = code ?? (signal === 'SIGINT' ? 130 : 1);
});
