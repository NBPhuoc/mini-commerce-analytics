// Test-only API process. Both invocations use the same fixture code and DB contracts.
const { createRequire } = require('node:module');
const { createServer } = require('node:http');
const { createHmac, timingSafeEqual } = require('node:crypto');
const path = require('node:path');
const { Pool } = createRequire(path.resolve('apps/merchant-api/package.json'))('pg');
const config = JSON.parse(process.env.SPIKE_CHILD_CONFIG);
const provider = new Pool(config.provider);
const merchant = new Pool(config.merchant);
const sign = (timestamp, raw) => createHmac('sha256', config.secret).update(timestamp + '.').update(raw).digest('hex');

async function main() {
  if (config.mode === 'commit') {
    const client = await provider.connect();
    try {
      await client.query('BEGIN');
      await client.query('INSERT INTO mock_payment.sessions VALUES ($1,$2)', [config.ref, config.transaction]);
      await client.query('INSERT INTO mock_payment.outbox (event_id,attempt_ref) VALUES ($1,$2)', [config.event, config.ref]);
      await client.query('COMMIT');
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
    console.log(JSON.stringify({ pid: process.pid }));
    return; // Exit after durable commit, before any callback.
  }
  const server = createServer(async (req, res) => {
    try {
      if (req.url !== '/webhook' || req.method !== 'POST') { res.writeHead(404).end(); return; }
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks), timestamp = req.headers['x-mock-timestamp'], signature = req.headers['x-mock-signature'];
      if (!timestamp || !/^\d+$/.test(timestamp) || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300 || typeof signature !== 'string' || !/^[a-f0-9]{64}$/.test(signature) || !timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(sign(timestamp, raw), 'hex'))) { res.writeHead(403).end(); return; }
      const event = JSON.parse(raw);
      const client = await merchant.connect();
      try {
        await client.query('BEGIN');
        const inserted = await client.query('INSERT INTO merchant.inbox VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING event_id', [event.id, event.version]);
        if (inserted.rowCount) await client.query("UPDATE merchant.attempts SET state='EVIDENCE_RECEIVED' WHERE ref=$1", [event.ref]);
        await client.query('COMMIT');
      } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
      res.writeHead(204).end();
    } catch { res.writeHead(500).end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const pending = await provider.query('SELECT event_id, attempt_ref FROM mock_payment.outbox WHERE event_id=$1 AND NOT delivered', [config.event]);
    for (const row of pending.rows) {
      const raw = JSON.stringify({ id: row.event_id, ref: row.attempt_ref, version: 2 });
      const timestamp = Math.floor(Date.now() / 1000).toString();
      const response = await fetch(`http://127.0.0.1:${server.address().port}/webhook`, { method: 'POST', headers: { 'x-mock-timestamp': timestamp, 'x-mock-signature': sign(timestamp, raw) }, body: raw, signal: AbortSignal.timeout(5000) });
      if (response.status !== 204) throw new Error(`callback failed: ${response.status}`);
      await provider.query('UPDATE mock_payment.outbox SET delivered=true WHERE event_id=$1', [row.event_id]);
    }
    console.log(JSON.stringify({ delivered: pending.rowCount, pid: process.pid }));
  } finally { await new Promise(resolve => server.close(resolve)); }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; }).finally(async () => { await Promise.all([provider.end(), merchant.end()]); });
