import { fileURLToPath } from 'node:url';

export async function probe(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error('Invalid monitor port');
  let response;
  try {
    response = await fetch(
      `http://127.0.0.1:${port}/health/diagnostics-retention`,
      { signal: AbortSignal.timeout(2_000), redirect: 'error' },
    );
  } catch {
    return 'unreachable';
  }
  try {
    const reader = response.body?.getReader();
    if (!reader) return 'unexpected';
    const chunks = [];
    let total = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > 1024) {
        await reader.cancel();
        return 'unexpected';
      }
      chunks.push(value);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (response.status === 200 && body?.status === 'ok') return 'healthy';
    if (response.status === 503 && body?.status === 'unavailable')
      return 'unhealthy';
    return 'unexpected';
  } catch {
    return 'unexpected';
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const value = process.argv[2];
  if (!/^\d{1,5}$/u.test(value ?? '')) throw new Error('Invalid monitor port');
  console.log(await probe(Number(value)));
}
