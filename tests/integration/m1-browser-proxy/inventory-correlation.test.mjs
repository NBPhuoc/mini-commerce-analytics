import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { InventoryModule } from '../../../apps/merchant-api/dist/modules/inventory/inventory.module.js';

const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

test('Admin preview forwards only trusted UUID correlation to inventory', async () => {
  const [InventoryController] = Reflect.getMetadata(
    'controllers',
    InventoryModule,
  );
  const controller = new InventoryController(
    { authenticate: async () => ({ roles: ['ADMIN'] }) },
    {
      adjust: async (_actor, _sku, _key, _payload, correlation) => ({
        correlation,
      }),
    },
  );
  const seen = [];
  const upstream = createServer(async (request, response) => {
    seen.push(request.headers['x-correlation-id']);
    if (request.method === 'GET') {
      response.end('{}');
      return;
    }
    const result = await controller.adjust(
      request.headers.authorization,
      sku,
      request.headers['idempotency-key'],
      request.headers['x-correlation-id'],
      { deltaPhysical: 1, expectedVersion: '1', reason: 'synthetic' },
    );
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(result));
  });
  const sku = randomUUID();
  const upstreamPort = await listen(upstream);
  const reservation = createServer();
  const port = await listen(reservation);
  await new Promise((resolve) => reservation.close(resolve));
  const origin = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['infra/apphost/preview-admin.mjs'], {
    env: {
      ...process.env,
      PORT: String(port),
      BROWSER_ORIGIN: origin,
      API_INTERNAL_BASE_URL: `http://127.0.0.1:${upstreamPort}`,
    },
    stdio: 'ignore',
  });
  try {
    let ready = false;
    for (let i = 0; i < 100 && child.exitCode === null; i++) {
      try {
        const response = await fetch(`${origin}/`);
        await response.arrayBuffer();
        ready = true;
        break;
      } catch {
        await delay(50);
      }
    }
    assert.equal(ready, true, 'Admin preview did not start');
    const path = `/api/v1/admin/inventory/${sku}/adjustments`;
    const valid = randomUUID().toUpperCase();
    for (const value of [valid, 'not-a-uuid', `${valid}, ${valid}`]) {
      const response = await fetch(origin + path, {
        method: 'POST',
        headers: {
          origin,
          'content-type': 'application/json',
          'idempotency-key': randomUUID(),
          'x-correlation-id': value,
        },
        body: '{}',
      });
      assert.equal(response.status, 200);
      const result = await response.json();
      assert.equal(seen.at(-1), value === valid ? valid : undefined);
      assert.match(result.correlation, uuid);
      if (value === valid)
        assert.equal(result.correlation, valid.toLowerCase());
    }
    const before = seen.length;
    const denied = await fetch(origin + path, {
      method: 'POST',
      headers: { origin: 'http://attacker.invalid', 'x-correlation-id': valid },
    });
    assert.equal(denied.status, 403);
    assert.equal(seen.length, before);
    const get = await fetch(`${origin}/api/v1/admin/inventory`, {
      headers: { 'x-correlation-id': valid },
    });
    assert.equal(get.status, 200);
    assert.equal(seen.at(-1), undefined);
    const directInvalid = await controller.adjust(
      undefined,
      sku,
      randomUUID(),
      'invalid',
      { deltaPhysical: 1, expectedVersion: '1', reason: 'synthetic' },
    );
    assert.match(directInvalid.correlation, uuid);
  } finally {
    child.kill();
    if (child.exitCode === null && child.signalCode === null)
      await once(child, 'exit');
    await new Promise((resolve) => upstream.close(resolve));
  }
});
