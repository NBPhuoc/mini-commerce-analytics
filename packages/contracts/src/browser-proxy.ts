const MAX_JSON_BYTES = 1024 * 1024;
const METHODS: Record<string, true> = {
  GET: true,
  POST: true,
  PUT: true,
  PATCH: true,
  DELETE: true,
};
const ADDRESS_ID =
  '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89aAbB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}';
const ACCOUNT_ACTION = new RegExp(
  `^/api/v1/admin/accounts/${ADDRESS_ID}/(?:lock|unlock|disable|reactivate)$`,
);
const ACCOUNT_ROLES = new RegExp(
  `^/api/v1/admin/accounts/${ADDRESS_ID}/roles$`,
);
const ADDRESS = new RegExp(`^/api/v1/me/addresses/${ADDRESS_ID}$`);
const ADDRESS_DEFAULT = new RegExp(
  `^/api/v1/me/addresses/${ADDRESS_ID}/default$`,
);
const STATIC_ROUTES: Record<string, string> = {
  '/api/v1/auth/register': 'POST',
  '/api/v1/auth/login': 'POST',
  '/api/v1/auth/refresh': 'POST',
  '/api/v1/auth/logout': 'POST',
  '/api/v1/auth/password-reset/request': 'POST',
  '/api/v1/auth/password-reset/confirm': 'POST',
  '/api/v1/me': 'GET PATCH',
  '/api/v1/me/addresses': 'GET POST',
  '/api/v1/admin/accounts': 'GET',
  '/api/v1/admin/audit': 'GET',
};
const MUTATIONS: Record<string, true> = {
  POST: true,
  PUT: true,
  PATCH: true,
  DELETE: true,
};
const REQUEST_HEADERS = ['accept', 'authorization', 'cookie'];
const RESPONSE_HEADERS = ['cache-control', 'content-type', 'retry-after'];

export interface BrowserProxyConfig {
  apiInternalBaseUrl?: string;
  browserOrigin?: string;
}

function trustedOrigin(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const parsed = new URL(value);
    return parsed.origin === value &&
      (parsed.protocol === 'http:' || parsed.protocol === 'https:')
      ? parsed.origin
      : undefined;
  } catch {
    return undefined;
  }
}

function loopbackBase(value: string | undefined): URL | undefined {
  if (!value) return undefined;
  try {
    const parsed = new URL(value);
    const hostname = parsed.hostname.toLowerCase();
    if (
      !['http:', 'https:'].includes(parsed.protocol) ||
      !['localhost', '127.0.0.1', '[::1]'].includes(hostname) ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash ||
      parsed.pathname !== '/'
    )
      return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

function allowed(method: string, pathname: string): boolean {
  if (!METHODS[method]) return false;
  const staticMethods = STATIC_ROUTES[pathname];
  if (staticMethods) return staticMethods.split(' ').includes(method);
  if (ADDRESS.test(pathname)) return method === 'PATCH' || method === 'DELETE';
  if (ADDRESS_DEFAULT.test(pathname) || ACCOUNT_ACTION.test(pathname))
    return method === 'POST';
  if (ACCOUNT_ROLES.test(pathname)) return method === 'POST';
  return false;
}

function json(status: number, code: string): Response {
  return Response.json(
    { code },
    { status, headers: { 'cache-control': 'no-store' } },
  );
}

async function readJsonBody(
  request: Request,
): Promise<Uint8Array | Response | undefined> {
  if (!request.body) return undefined;
  const contentType = request.headers
    .get('content-type')
    ?.split(';', 1)[0]
    ?.trim()
    .toLowerCase();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_JSON_BYTES) {
        await reader.cancel();
        return json(413, 'PAYLOAD_TOO_LARGE');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (size === 0) return undefined;
  if (contentType !== 'application/json')
    return json(415, 'UNSUPPORTED_MEDIA_TYPE');

  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    JSON.parse(new TextDecoder().decode(body));
  } catch {
    return json(400, 'INVALID_JSON');
  }
  return body;
}

/** Handles only M1 browser routes. The function must execute in a server runtime. */
export async function proxyBrowserRequest(
  request: Request,
  config: BrowserProxyConfig,
): Promise<Response> {
  if (typeof window !== 'undefined')
    throw new Error('Browser proxy is server-only');

  const incoming = new URL(request.url);
  const method = request.method.toUpperCase();
  if (!allowed(method, incoming.pathname)) return json(404, 'NOT_FOUND');

  const base = loopbackBase(config.apiInternalBaseUrl);
  if (!base) return json(503, 'UPSTREAM_UNAVAILABLE');

  const mutation = Boolean(MUTATIONS[method]);
  const origin = request.headers.get('origin');
  let trustedBrowserOrigin: string | undefined;
  if (mutation) {
    const expected = trustedOrigin(config.browserOrigin);
    if (
      !expected ||
      !origin ||
      trustedOrigin(origin) !== expected ||
      origin !== expected
    ) {
      return json(403, 'ORIGIN_FORBIDDEN');
    }
    trustedBrowserOrigin = origin;
  }

  let body: Uint8Array | undefined;
  if (request.body) {
    if (!['POST', 'PUT', 'PATCH'].includes(method))
      return json(400, 'INVALID_BODY');
    const read = await readJsonBody(request);
    if (read instanceof Response) return read;
    body = read;
  }

  const headers = new Headers();
  for (const name of REQUEST_HEADERS) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  if (body) {
    const contentType = request.headers.get('content-type');
    if (contentType !== null) headers.set('content-type', contentType);
  }
  if (trustedBrowserOrigin) {
    headers.set('origin', trustedBrowserOrigin);
    for (const name of ['x-csrf-token', 'idempotency-key']) {
      const value = request.headers.get(name);
      if (value !== null) headers.set(name, value);
    }
  }

  const target = new URL(`${incoming.pathname}${incoming.search}`, base);
  let upstream: Response;
  try {
    upstream = await fetch(target, {
      method,
      headers,
      body: body as BodyInit | undefined,
      redirect: 'manual',
      cache: 'no-store',
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    return json(502, 'UPSTREAM_UNAVAILABLE');
  }

  if (upstream.status >= 300 && upstream.status < 400) {
    await upstream.body?.cancel();
    return json(502, 'UPSTREAM_REDIRECT_DENIED');
  }

  const responseHeaders = new Headers();
  for (const name of RESPONSE_HEADERS) {
    const value = upstream.headers.get(name);
    if (value !== null) responseHeaders.set(name, value);
  }
  for (const cookie of upstream.headers.getSetCookie())
    responseHeaders.append('set-cookie', cookie);
  return new Response(upstream.body, {
    status: upstream.status,
    headers: responseHeaders,
  });
}
