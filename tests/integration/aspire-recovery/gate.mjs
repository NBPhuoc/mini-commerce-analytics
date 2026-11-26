import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';

const webhook = '/api/v1/integrations/mock/webhooks';
const maxCallbackBytes = 65_536;
const jobs = new Set([
  '/internal/v1/payments/jobs/reconcile',
  '/internal/v1/orders/jobs/expiry',
]);

// Only the dedicated recovery graph points at this loopback relay. Never log or
// retain callback bytes, signatures, job credentials, or hosted capabilities.
export async function createGate() {
  let upstream;
  let callbacks = false;
  let workers = false;
  let active = 0;
  let lost = 0;
  let loseAcknowledgement;
  const server = createServer((req, res) => {
    const callback = req.method === 'POST' && req.url === webhook;
    const job = req.method === 'POST' && jobs.has(req.url);
    if (
      !upstream ||
      (!callback && !job) ||
      (callback && !callbacks) ||
      (job && !workers)
    ) {
      res.writeHead(503).end();
      req.resume();
      return;
    }
    active++;
    res.once('close', () => {
      active--;
    });
    const chunks = [];
    if (callback && loseAcknowledgement) {
      let bytes = 0;
      req.on('data', (chunk) => {
        bytes += chunk.length;
        if (bytes <= maxCallbackBytes) chunks.push(chunk);
        else chunks.length = 0;
      });
    }
    const forward = request(
      new URL(req.url, upstream),
      {
        method: req.method,
        headers: req.headers,
      },
      (response) => {
        let eventId;
        if (chunks.length) {
          try {
            eventId = JSON.parse(
              Buffer.concat(chunks).toString('utf8'),
            ).eventId;
          } catch {
            /* forward unchanged */
          }
        }
        if (
          callback &&
          loseAcknowledgement &&
          eventId === loseAcknowledgement &&
          response.statusCode >= 200 &&
          response.statusCode < 300
        ) {
          lost++;
          loseAcknowledgement = undefined;
          response.resume();
          res.writeHead(503).end();
        } else {
          res.writeHead(response.statusCode, response.headers);
          response.pipe(res);
        }
      },
    );
    forward.on('error', () => {
      if (!res.headersSent) res.writeHead(503);
      res.end();
    });
    req.pipe(forward);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    upstream(value) {
      const url = new URL(value);
      assert.equal(url.protocol, 'http:');
      assert(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname));
      assert.equal(url.pathname, '/');
      assert(!url.username && !url.password && !url.search && !url.hash);
      upstream = url;
    },
    async hold() {
      callbacks = false;
      workers = false;
      const deadline = Date.now() + 10_000;
      while (active && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.equal(
        active,
        0,
        'Recovery relay still has active payment requests',
      );
    },
    get lostAcknowledgements() {
      return lost;
    },
    allow({ webhook: allowWebhook, jobs: allowJobs, dropAck }) {
      callbacks = allowWebhook;
      workers = allowJobs;
      loseAcknowledgement = dropAck;
    },
    async close() {
      server.closeAllConnections();
      await new Promise((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}
