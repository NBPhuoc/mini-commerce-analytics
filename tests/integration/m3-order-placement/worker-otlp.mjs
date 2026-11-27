import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

export async function verifyWorkerOtlp(
  admin,
  orderId,
  { databaseUrl, traceparent },
) {
  const batches = [];
  const collector = createServer((request, response) => {
    const chunks = [];
    let size = 0;
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > 1_000_000) request.destroy();
      else chunks.push(chunk);
    });
    request.on('end', () => {
      try {
        assert.equal(request.method, 'POST');
        assert.equal(request.url, '/v1/traces');
        batches.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end('{}');
      } catch {
        response.writeHead(400);
        response.end();
      }
    });
  });
  let child;
  try {
    await new Promise((resolve, reject) => {
      collector.once('error', reject);
      collector.listen(0, '127.0.0.1', resolve);
    });
    await admin.query(
      `UPDATE merchant.business_event_deliveries SET status='PENDING', available_at=clock_timestamp()
       WHERE event_id=(SELECT id FROM merchant.business_events WHERE order_id=$1 AND event_type='OrderPlaced')`,
      [orderId],
    );
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith('OTEL_')),
    );
    Object.assign(env, {
      MERCHANT_DATABASE_URL: databaseUrl,
      REDIS_URL: '',
      SMTP_HOST: '',
      MERCHANT_API_INTERNAL_URL: '',
      HOST: '127.0.0.1',
      PORT: '0',
      OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${collector.address().port}`,
      OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json',
      OTEL_BSP_SCHEDULE_DELAY: '200',
      OTEL_METRICS_EXPORTER: 'none',
      OTEL_LOGS_EXPORTER: 'none',
      OTEL_SERVICE_NAME: 'merchant-worker',
    });
    child = spawn(
      process.execPath,
      [
        fileURLToPath(
          new URL(
            '../../../apps/merchant-worker/dist/main.js',
            import.meta.url,
          ),
        ),
      ],
      { env, stdio: 'ignore' },
    );
    let span;
    for (let i = 0; i < 150 && !span; i++) {
      if (child.exitCode !== null)
        throw new Error('Worker exited before OTLP export');
      span = batches
        .flatMap((batch) => batch.resourceSpans ?? [])
        .flatMap((resource) => resource.scopeSpans ?? [])
        .flatMap((scope) => scope.spans ?? [])
        .find((item) => item.name === 'OrderPlaced notification');
      if (!span) await delay(100);
    }
    assert(span, 'Worker did not export an OrderPlaced consumer span');
    assert.equal(span.traceId, traceparent.slice(3, 35));
    assert.equal(span.parentSpanId, traceparent.slice(36, 52));
    assert.equal(span.kind, 5);
    assert.deepEqual(span.attributes ?? [], []);
    assert.deepEqual(span.events ?? [], []);
    assert.deepEqual(span.links ?? [], []);
    console.log(
      'PASS separate worker process exported a redacted OrderPlaced consumer span to local OTLP',
    );
  } finally {
    if (child && child.exitCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill();
      await exited;
    }
    if (collector.listening)
      await new Promise((resolve) => collector.close(resolve));
  }
}
