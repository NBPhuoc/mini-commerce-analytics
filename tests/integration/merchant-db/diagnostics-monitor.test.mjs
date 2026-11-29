import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { probe } from './diagnostics-monitor.mjs';
import { createDiagnosticsLifecycle } from './diagnostics-lifecycle.mjs';

const monitor = fileURLToPath(
  new URL('./diagnostics-monitor.mjs', import.meta.url),
);
const run = promisify(execFile);

test('independent monitor classifies retention and worker diagnostics loss', async () => {
  let status = 200;
  let droppedDiagnostics = false;
  const server = createServer((request, response) => {
    assert.equal(request.url, '/health/diagnostics');
    response.statusCode = droppedDiagnostics ? 503 : status;
    response.end(
      response.statusCode === 201
        ? 'x'.repeat(2048)
        : JSON.stringify({
            status: response.statusCode === 200 ? 'ok' : 'unavailable',
            secret: 'do-not-print',
          }),
    );
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    assert.equal(
      (await run(process.execPath, [monitor, String(port)])).stdout.trim(),
      'healthy',
    );
    const lifecycle = createDiagnosticsLifecycle({ operationTimeout: 5_000 });
    assert.equal(
      (
        await lifecycle.cli(process.execPath, [monitor, String(port)], {
          name: 'independent monitor',
        })
      )
        .toString('utf8')
        .trim(),
      'healthy',
    );
    droppedDiagnostics = true;
    assert.equal(
      (await run(process.execPath, [monitor, String(port)])).stdout.trim(),
      'unhealthy',
    );
    droppedDiagnostics = false;
    status = 503;
    assert.equal(
      (await run(process.execPath, [monitor, String(port)])).stdout.trim(),
      'unhealthy',
    );
    status = 500;
    assert.equal(
      (await run(process.execPath, [monitor, String(port)])).stdout.trim(),
      'unexpected',
    );
    status = 201;
    assert.equal(
      (await run(process.execPath, [monitor, String(port)])).stdout.trim(),
      'unexpected',
    );
  } finally {
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
  assert.equal(
    (await run(process.execPath, [monitor, String(port)])).stdout.trim(),
    'unreachable',
  );
  await assert.rejects(probe(0), /Invalid monitor port/u);
});
