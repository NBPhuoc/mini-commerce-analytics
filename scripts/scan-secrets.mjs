import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import lock from '../infra/versions.lock.json' with { type: 'json' };

const root = fileURLToPath(new URL('..', import.meta.url));
const pin = lock.images.gitleaks;
const image = pin.repository + ':' + pin.tag + '@' + pin.digest;
const scan = spawnSync(
  'docker',
  [
    'run',
    '--rm',
    '--network',
    'none',
    '--platform',
    pin.platform,
    '--mount',
    'type=bind,src=' + root + ',dst=/repo,readonly',
    '-e',
    'GIT_CONFIG_COUNT=1',
    '-e',
    'GIT_CONFIG_KEY_0=safe.directory',
    '-e',
    'GIT_CONFIG_VALUE_0=/repo',
    image,
    'git',
    '/repo',
    '--gitleaks-ignore-path',
    '/repo/.gitleaksignore',
    '--no-banner',
    '--redact=100',
  ],
  { stdio: 'inherit' },
);
if (scan.error) console.error(scan.error.message);
process.exitCode = scan.status ?? 1;
