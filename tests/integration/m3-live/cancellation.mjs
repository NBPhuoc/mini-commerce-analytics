import { randomUUID } from 'node:crypto';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';

// Optional for the alert fixture; other commerce fixtures retain their normal behavior.
let cancellation;

export function setCommerceCancellation(value) {
  cancellation = value;
}

export function commerceCancellation() {
  return cancellation;
}

// Keep tracking through response consumption when a caller supplies a reader.
export async function trackedCommerceFetch(
  url,
  options = {},
  { mutating = false, consume = (response) => response } = {},
) {
  const current = commerceCancellation();
  current?.signal.throwIfAborted();
  options.signal?.throwIfAborted();
  // The parent must grant each forward mutation before it is dispatched.
  // Older callers without a permit still yield to queued cancellation events.
  if (current && mutating) {
    if (current.permit) await current.permit();
    else await yieldToEventLoop();
  }
  current?.signal.throwIfAborted();
  options.signal?.throwIfAborted();
  const signals = [current?.signal, options.signal].filter(Boolean);
  const signal = signals.length ? AbortSignal.any(signals) : undefined;
  let dispatched = false;
  const onAbort = () => {
    if (dispatched && mutating) current?.markUncertain();
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    signal?.throwIfAborted();
    dispatched = true;
    const response = await fetch(url, { ...options, signal });
    // A gateway can report failure while the upstream mutation continues.
    if (mutating && response.status === 502) current?.markUncertain();
    return await consume(response);
  } catch (error) {
    if (dispatched && mutating) current?.markUncertain();
    throw error;
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}

export async function commerceCall(
  origin,
  method,
  path,
  { token, cookie, body, key } = {},
) {
  const multipart = body instanceof FormData;
  return trackedCommerceFetch(
    new URL('/api/v1' + path, origin),
    {
      method,
      headers: {
        Origin: origin.origin,
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
        ...(cookie ? { Cookie: cookie } : {}),
        ...(method === 'GET' ? {} : { 'Idempotency-Key': key ?? randomUUID() }),
        ...(body === undefined || multipart
          ? {}
          : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined || multipart ? body : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(12_000),
    },
    {
      mutating: method !== 'GET' || path.split('?')[0] === '/cart',
      consume: async (response) => ({
        status: response.status,
        headers: response.headers,
        data: await response.json(),
      }),
    },
  );
}
