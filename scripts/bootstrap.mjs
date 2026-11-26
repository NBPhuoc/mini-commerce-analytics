import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const data = fileURLToPath(new URL('../data/', import.meta.url));
const commands = [
  [process.execPath, ['scripts/doctor.mjs'], root],
  ['pnpm', ['install', '--frozen-lockfile'], root],
  ['uv', ['sync', '--locked'], data],
  [
    'aspire',
    ['restore', '--apphost', 'infra/apphost/apphost.mts', '--non-interactive'],
    root,
  ],
];
for (const [command, args, cwd] of commands) {
  const result =
    process.platform === 'win32' && command === 'pnpm'
      ? spawnSync(
          'cmd.exe',
          ['/d', '/s', '/c', 'pnpm install --frozen-lockfile'],
          { cwd, stdio: 'inherit' },
        )
      : spawnSync(command, args, { cwd, stdio: 'inherit' });
  if (result.status !== 0) {
    if (result.error) console.error(result.error.message);
    process.exitCode = result.status ?? 1;
    break;
  }
}
