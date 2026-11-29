import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { createGate } from './gate.mjs';

test('recovery gate holds both payment sources and retries original signed bytes', async () => {
  const seen = [];
  const upstream = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    seen.push({
      path: req.url,
      body,
      signature: req.headers['x-mock-signature'],
    });
    res.writeHead(204).end();
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const gate = await createGate();
  try {
    gate.upstream(`http://127.0.0.1:${upstream.address().port}`);
    const send = (path) =>
      fetch(gate.origin + path, {
        method: 'POST',
        headers: { 'x-mock-signature': 'synthetic-signature' },
        body: '{"eventId":"fixture"}',
      });
    const webhook = '/api/v1/integrations/mock/webhooks';
    const reconciliation = '/internal/v1/payments/jobs/reconcile';
    assert.equal((await send(webhook)).status, 503);
    assert.equal((await send(reconciliation)).status, 503);
    assert.equal(seen.length, 0);
    gate.allow({ webhook: true, jobs: false, dropAck: 'fixture' });
    assert.equal((await send(webhook)).status, 503);
    assert.equal((await send(webhook)).status, 204);
    assert.equal((await send(reconciliation)).status, 503);
    assert.equal(gate.lostAcknowledgements, 1);
    assert.deepEqual(
      seen,
      [1, 2].map(() => ({
        path: webhook,
        body: '{"eventId":"fixture"}',
        signature: 'synthetic-signature',
      })),
    );
    gate.allow({ webhook: true, jobs: true });
    assert.equal((await send(reconciliation)).status, 204);
    await gate.hold();
    assert.equal((await send(webhook)).status, 503);
    assert.equal((await send('/unrelated')).status, 503);
  } finally {
    await gate.close();
    upstream.closeAllConnections();
    await new Promise((resolve) => upstream.close(resolve));
  }
});
