const MAX_JSON_BYTES = 1024 * 1024;
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024 + 64 * 1024;
const METHODS: Record<string, true> = {
  GET: true,
  POST: true,
  PUT: true,
  PATCH: true,
  DELETE: true,
};
const ID =
  '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89aAbB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}';
const UUID = new RegExp(`^${ID}$`, 'u');
const ACCOUNT_ACTION = new RegExp(
  `^/api/v1/admin/accounts/${ID}/(?:lock|unlock|disable|reactivate)$`,
);
const ACCOUNT_ROLES = new RegExp(`^/api/v1/admin/accounts/${ID}/roles$`);
const ADDRESS = new RegExp(`^/api/v1/me/addresses/${ID}$`);
const ADDRESS_DEFAULT = new RegExp(`^/api/v1/me/addresses/${ID}/default$`);
const PRODUCT_IMAGE_UPLOAD = new RegExp(
  `^/api/v1/admin/products/${ID}/images$`,
);
const RESOURCE_ROUTES: [RegExp, string[]][] = [
  [new RegExp(`^/api/v1/products/${ID}$`), ['GET']],
  [new RegExp(`^/api/v1/catalog/images/${ID}$`), ['GET']],
  [new RegExp(`^/api/v1/admin/categories/${ID}$`), ['PATCH']],
  [new RegExp(`^/api/v1/admin/categories/${ID}/activation$`), ['PUT']],
  [new RegExp(`^/api/v1/admin/products/${ID}$`), ['GET', 'PATCH']],
  [new RegExp(`^/api/v1/admin/products/${ID}/activation$`), ['PUT']],
  [new RegExp(`^/api/v1/admin/products/${ID}/(?:archive|skus)$`), ['POST']],
  [new RegExp(`^/api/v1/admin/skus/${ID}$`), ['PATCH']],
  [new RegExp(`^/api/v1/admin/skus/${ID}/archive$`), ['POST']],
  [PRODUCT_IMAGE_UPLOAD, ['POST']],
  [new RegExp(`^/api/v1/admin/products/${ID}/images/${ID}$`), ['DELETE']],
  [new RegExp(`^/api/v1/admin/inventory/${ID}/movements$`), ['GET']],
  [new RegExp(`^/api/v1/admin/inventory/${ID}/adjustments$`), ['POST']],
  [new RegExp(`^/api/v1/cart/lines/${ID}$`), ['PUT', 'DELETE']],
  [new RegExp(`^/api/v1/cart/merge/${ID}/resolution$`), ['PUT']],
  [new RegExp(`^/api/v1/orders/operations/${ID}$`), ['GET']],
  [new RegExp(`^/api/v1/orders/${ID}$`), ['GET']],
  [
    new RegExp(`^/api/v1/orders/${ID}/(?:cancel|cancellation-requests)$`),
    ['POST'],
  ],
  [new RegExp(`^/api/v1/orders/${ID}/payment-attempts$`), ['POST']],
  [new RegExp(`^/api/v1/orders/${ID}/payment-status$`), ['GET']],
  [new RegExp(`^/api/v1/admin/orders/${ID}$`), ['GET']],
  [
    new RegExp(
      `^/api/v1/admin/orders/${ID}/actions/(?:cancel|confirm|prepare|pack|handover|deliver|fail|retry|inspect|close)$`,
    ),
    ['POST'],
  ],
  [new RegExp(`^/api/v1/admin/orders/${ID}/return$`), ['GET']],
  [
    new RegExp(
      `^/api/v1/admin/orders/${ID}/cancellation-requests/${ID}/(?:approve|reject)$`,
    ),
    ['POST'],
  ],
  [
    new RegExp(`^/api/v1/admin/refunds/${ID}/actions/(?:approve|retry)$`),
    ['POST'],
  ],
];
const STATIC_ROUTES: Record<string, string> = {
  '/api/v1/admin/orders/cancellation-requests/pending': 'GET',
  '/api/v1/admin/refunds': 'GET',
  '/api/v1/analytics/status': 'GET',
  '/api/v1/analytics/overview': 'GET',
  '/api/v1/analytics/orders': 'GET',
  '/api/v1/analytics/products': 'GET',
  '/api/v1/analytics/customers': 'GET',
  '/api/v1/analytics/inventory': 'GET',
  '/api/v1/analytics/export': 'GET',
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
  '/api/v1/categories': 'GET',
  '/api/v1/products': 'GET',
  '/api/v1/admin/categories': 'GET POST',
  '/api/v1/admin/products': 'GET POST',
  '/api/v1/admin/inventory': 'GET',
  '/api/v1/cart': 'GET',
  '/api/v1/cart/merge': 'POST',
  '/api/v1/checkout/quotes': 'POST',
  '/api/v1/orders': 'GET POST',
  '/api/v1/admin/orders': 'GET',
  '/api/v1/admin/settings': 'GET PATCH',
};
const MUTATIONS: Record<string, true> = {
  POST: true,
  PUT: true,
  PATCH: true,
  DELETE: true,
};
const REQUEST_HEADERS = ['accept', 'authorization', 'cookie'];
const RESPONSE_HEADERS = [
  'cache-control',
  'content-type',
  'content-disposition',
  'retry-after',
  'referrer-policy',
  'x-content-type-options',
];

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
  return RESOURCE_ROUTES.some(
    ([route, modes]) => modes.includes(method) && route.test(pathname),
  );
}

function json(status: number, code: string): Response {
  return Response.json(
    { code },
    { status, headers: { 'cache-control': 'no-store' } },
  );
}

async function readBody(
  request: Request,
  upload: boolean,
): Promise<Uint8Array | Response | undefined> {
  if (!request.body) return undefined;
  const contentType = request.headers
    .get('content-type')
    ?.split(';', 1)[0]
    ?.trim()
    .toLowerCase();
  const reader = request.body.getReader();
  const limit = upload ? MAX_UPLOAD_BYTES : MAX_JSON_BYTES;
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        return json(413, 'PAYLOAD_TOO_LARGE');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (size === 0) return undefined;
  if (!['POST', 'PUT', 'PATCH'].includes(request.method))
    return json(400, 'INVALID_BODY');
  if (contentType !== (upload ? 'multipart/form-data' : 'application/json'))
    return json(415, 'UNSUPPORTED_MEDIA_TYPE');

  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  if (upload) return body;
  try {
    JSON.parse(new TextDecoder().decode(body));
  } catch {
    return json(400, 'INVALID_JSON');
  }
  return body;
}

/** Exposes only allowlisted browser routes from a server runtime. */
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
    const read = await readBody(
      request,
      PRODUCT_IMAGE_UPLOAD.test(incoming.pathname),
    );
    if (read instanceof Response) return read;
    body = read;
  }

  const headers = new Headers();
  for (const name of REQUEST_HEADERS) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  const traceparent = request.headers.get('traceparent');
  if (
    traceparent &&
    /^00-(?!0{32}-)[0-9a-f]{32}-(?!0{16}-)[0-9a-f]{16}-[0-9a-f]{2}$/u.test(
      traceparent,
    )
  ) {
    headers.set('traceparent', traceparent);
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
    const correlation = request.headers.get('x-correlation-id');
    if (correlation && UUID.test(correlation)) {
      headers.set('x-correlation-id', correlation);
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
