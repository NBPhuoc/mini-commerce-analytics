import { createServer, request } from 'node:http';

// Test-only: exact request targets, with a fixed loopback upstream and no client headers.
export function createHealthProxy(upstreamPort) {
  const routes = new Map([
    ['/proxy/health/live', '/health/live'],
    ['/proxy/health/ready', '/health/ready'],
  ]);
  return createServer((incoming, outgoing) => {
    if (incoming.method === 'GET' && incoming.url === '/') {
      outgoing.writeHead(200, { 'content-type': 'text/html' });
      outgoing.end('<!doctype html><title>Proxy fixture</title>');
      return;
    }
    const path = routes.get(incoming.url);
    if (incoming.method !== 'GET' || !path) {
      outgoing.writeHead(404).end();
      return;
    }
    const upstream = request(
      {
        hostname: '127.0.0.1',
        port: upstreamPort,
        method: 'GET',
        path,
        headers: { accept: 'application/json' },
        timeout: 3000,
      },
      (response) => {
        outgoing.writeHead(response.statusCode, {
          'content-type': 'application/json',
        });
        response.pipe(outgoing);
      },
    );
    upstream.on('timeout', () => upstream.destroy());
    upstream.on('error', () => {
      if (!outgoing.headersSent) outgoing.writeHead(502);
      outgoing.end();
    });
    upstream.end();
  });
}
