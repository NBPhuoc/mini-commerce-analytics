import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { dagsterContainerArgs } from '../../../infra/full/dagster-container.mjs';
import { startLoadCollector } from './otlp.mjs';

const exec = promisify(execFile);
const pythonImage =
  'python:3.12.16-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64';

test('isolated collector resolves from a Docker container and requires its bearer', async () => {
  const base = ['--label', 'com.mec.trace-test=synthetic'];
  assert.deepEqual(dagsterContainerArgs(base, false), base);
  const token = randomBytes(32).toString('hex');
  const collector = await startLoadCollector({ token, connectedProof: true });
  try {
    const port = new URL(collector.origin).port;
    const script = `import os, urllib.error, urllib.request
url = 'http://host.docker.internal:' + os.environ['COLLECTOR_PORT'] + '/v1/traces'
for token, expected in [('wrong', 401), (os.environ['COLLECTOR_TOKEN'], 200)]:
    req = urllib.request.Request(url, data=b'{}', headers={'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json'}, method='POST')
    try:
        response = urllib.request.urlopen(req, timeout=5)
        status = response.status
    except urllib.error.HTTPError as error:
        status = error.code
    assert status == expected
`;
    await exec(
      'docker',
      [
        'run',
        '--rm',
        '--pull=never',
        ...dagsterContainerArgs(base, true),
        '-e',
        'COLLECTOR_PORT',
        '-e',
        'COLLECTOR_TOKEN',
        '-e',
        'NO_PROXY=*',
        pythonImage,
        'python',
        '-c',
        script,
      ],
      {
        env: { ...process.env, COLLECTOR_PORT: port, COLLECTOR_TOKEN: token },
        timeout: 30000,
        windowsHide: true,
      },
    );
  } finally {
    await collector.close();
  }
});
