import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const pkg = JSON.parse(readFileSync(new URL('package.json', root)));
const nodePin = readFileSync(new URL('.node-version', root), 'utf8').trim();
const { toolchain } = JSON.parse(
  readFileSync(new URL('infra/versions.lock.json', root)),
);
const checks = [
  [process.execPath, ['--version'], `v${nodePin}`, 'Node'],
  ['pnpm', ['--version'], pkg.packageManager.split('@')[1], 'pnpm'],
  ['git', ['--version'], null, 'Git'],
  ['docker', ['info', '--format', '{{.ServerVersion}}'], null, 'Docker daemon'],
  [
    'uv',
    ['--version'],
    new RegExp('^uv ' + toolchain.uv.replaceAll('.', '\\.') + ' '),
    'uv',
  ],
  [
    'uv',
    ['python', 'find', toolchain.python],
    null,
    'Python ' + toolchain.python,
  ],
  [
    'aspire',
    ['--version'],
    new RegExp('^' + toolchain.aspire.replaceAll('.', '\\.') + '(?:[+\\s]|$)'),
    'Aspire CLI',
  ],
];
for (const [command, args, expected, label] of checks) {
  const result =
    process.platform === 'win32' && command === 'pnpm'
      ? spawnSync('cmd.exe', ['/d', '/s', '/c', 'pnpm --version'], {
          encoding: 'utf8',
        })
      : spawnSync(command, args, { encoding: 'utf8' });
  const actual = result.stdout?.trim();
  const ok =
    result.status === 0 &&
    (!expected ||
      (expected instanceof RegExp
        ? expected.test(actual ?? '')
        : actual === expected));
  console.log(
    `${ok ? 'OK' : 'FAIL'} ${label}: ${actual || result.error?.code || result.stderr?.trim() || result.status}${expected ? ` (expected ${expected})` : ''}`,
  );
  if (!ok) process.exitCode = 1;
}
