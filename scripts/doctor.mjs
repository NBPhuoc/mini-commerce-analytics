import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const pkg = JSON.parse(readFileSync(new URL('package.json', root)));
const nodePin = readFileSync(new URL('.node-version', root), 'utf8').trim();
const checks = [
  [process.execPath, ['--version'], `v${nodePin}`, 'Node'],
  ['pnpm', ['--version'], pkg.packageManager.split('@')[1], 'pnpm'],
  ['git', ['--version'], null, 'Git'],
  ['docker', ['info', '--format', '{{.ServerVersion}}'], null, 'Docker daemon'],
  ['uv', ['--version'], null, 'uv'],
  ['aspire', ['--version'], null, 'Aspire CLI'],
];
for (const [command, args, expected, label] of checks) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    shell: process.platform === 'win32' && command === 'pnpm',
  });
  const actual = result.stdout?.trim();
  const ok = result.status === 0 && (!expected || actual === expected);
  console.log(
    `${ok ? 'OK' : 'FAIL'} ${label}: ${actual || result.error?.code || result.stderr?.trim() || result.status}${expected ? ` (expected ${expected})` : ''}`,
  );
  if (!ok) process.exitCode = 1;
}
