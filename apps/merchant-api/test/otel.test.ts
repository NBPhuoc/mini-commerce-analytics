import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { afterAll, describe, expect, it } from 'vitest';

const servers: Server[] = [];
const children: ChildProcess[] = [];

async function listen(server: Server): Promise<number> {
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('Expected TCP listener');
  return address.port;
}

async function launch(
  env: NodeJS.ProcessEnv,
): Promise<{ child: ChildProcess; url: string }> {
  const reservation = createServer();
  const port = await listen(reservation);
  await new Promise<void>((resolve, reject) =>
    reservation.close((error) => (error ? reject(error) : resolve())),
  );
  const child = spawn(process.execPath, ['dist/main.js'], {
    env: {
      ...process.env,
      MERCHANT_DATABASE_URL: '',
      HOST: '127.0.0.1',
      PORT: String(port),
      ...env,
    },
    stdio: 'ignore',
  });
  children.push(child);
  const url = `http://127.0.0.1:${port}/health/live`;
  // The API is a separate process; fake timers cannot drive its startup.
  const deadline = performance.now() + 10_000;
  while (performance.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null)
      throw new Error('API exited before becoming live');
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(250) });
      if (response.ok) return { child, url };
    } catch {
      /* waiting for the child to listen */
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('API did not become live');
}

afterAll(async () => {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      await once(child, 'exit');
    }
  }
  await Promise.all(
    servers
      .filter((server) => server.listening)
      .map(
        (server) =>
          new Promise<void>((resolve, reject) =>
            server.close((error) => (error ? reject(error) : resolve())),
          ),
      ),
  );
});

describe('production OTLP tracing', () => {
  it('exports a real health request without its credentials or query', async () => {
    const payloads: string[] = [];
    const authHeaders: (string | undefined)[] = [];
    const delivered = Promise.withResolvers<void>();
    const traceId = '1234567890abcdef1234567890abcdef';
    const collector = createServer((request, response) => {
      authHeaders.push(request.headers.authorization);
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        payloads.push(Buffer.concat(chunks).toString('utf8'));
        if (payloads[payloads.length - 1]?.includes(traceId))
          delivered.resolve();
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end('{}');
      });
    });
    const port = await listen(collector);
    const exporterSecret = 'synthetic-exporter-credential';
    const requestSecret = 'synthetic-request-credential';
    const querySecret = 'synthetic-query-secret';
    const { url } = await launch({
      OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${port}`,
      OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json',
      OTEL_EXPORTER_OTLP_HEADERS: `authorization=Bearer%20${exporterSecret}`,
      OTEL_BSP_SCHEDULE_DELAY: '100',
    });
    const response = await fetch(`${url}?token=${querySecret}`, {
      headers: {
        authorization: `Bearer ${requestSecret}`,
        traceparent: `00-${traceId}-0123456789abcdef-01`,
      },
    });
    expect(response.status).toBe(200);
    await delivered.promise;
    const payload = payloads.join('\n');
    expect(authHeaders).toContain(`Bearer ${exporterSecret}`);
    expect(payload).toContain('HTTP GET');
    expect(payload).toContain(traceId);
    expect(payload).toContain('merchant-api');
    expect(payload).not.toContain(requestSecret);
    expect(payload).not.toContain(querySecret);
    expect(payload).not.toContain(exporterSecret);
  });

  it('serves health with no collector configured', async () => {
    const { url } = await launch({
      OTEL_EXPORTER_OTLP_ENDPOINT: '',
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: '',
    });
    expect((await fetch(url)).status).toBe(200);
  });
});
