import { createRequire } from 'node:module';
import { Readable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { proxyBrowserRequest } from '../../packages/contracts/dist/browser-proxy.js';

const root = new URL('../../apps/admin/', import.meta.url);
const proxyConfig = Object.freeze({
  apiInternalBaseUrl: process.env.API_INTERNAL_BASE_URL,
  browserOrigin: process.env.BROWSER_ORIGIN,
});
const loadDependency = createRequire(new URL('package.json', root));
const { preview } = await import(
  pathToFileURL(loadDependency.resolve('vite')).href
);
await preview({
  root: fileURLToPath(root),
  preview: {
    host: '127.0.0.1',
    port: Number(process.env.PORT ?? 3001),
    strictPort: true,
  },
  plugins: [
    {
      name: 'mec-browser-proxy',
      configurePreviewServer(server) {
        server.middlewares.use(async (incoming, outgoing, next) => {
          const pathname = new URL(incoming.url ?? '/', 'http://127.0.0.1')
            .pathname;
          if (pathname !== '/api/v1' && !pathname.startsWith('/api/v1/')) {
            next();
            return;
          }

          try {
            const headers = new Headers();
            for (const [name, value] of Object.entries(incoming.headers)) {
              if (Array.isArray(value)) {
                for (const item of value) headers.append(name, item);
              } else if (value !== undefined) {
                headers.set(name, value);
              }
            }
            const method = incoming.method ?? 'GET';
            const hasBody =
              Number(incoming.headers['content-length'] ?? 0) > 0 ||
              incoming.headers['transfer-encoding'] !== undefined;
            const request = new Request(
              new URL(incoming.url ?? '/', 'http://127.0.0.1'),
              {
                method,
                headers,
                body:
                  ['GET', 'HEAD'].includes(method) || !hasBody
                    ? undefined
                    : Readable.toWeb(incoming),
                duplex: 'half',
              },
            );
            const response = await proxyBrowserRequest(request, proxyConfig);
            outgoing.statusCode = response.status;
            for (const name of [
              'cache-control',
              'content-type',
              'retry-after',
            ]) {
              const value = response.headers.get(name);
              if (value) outgoing.setHeader(name, value);
            }
            const cookies = response.headers.getSetCookie();
            if (cookies.length) outgoing.setHeader('set-cookie', cookies);
            if (response.body) Readable.fromWeb(response.body).pipe(outgoing);
            else outgoing.end();
          } catch {
            if (!outgoing.headersSent) {
              outgoing.statusCode = 502;
              outgoing.setHeader('content-type', 'application/json');
              outgoing.setHeader('cache-control', 'no-store');
            }
            outgoing.end(JSON.stringify({ code: 'UPSTREAM_UNAVAILABLE' }));
          }
        });
      },
    },
  ],
});
