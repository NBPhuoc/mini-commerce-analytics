import { createHash, createHmac } from 'node:crypto';
import { isIP } from 'node:net';

const hash = (data) => createHash('sha256').update(data).digest('hex');
const hmac = (key, data, encoding) =>
  createHmac('sha256', key).update(data).digest(encoding);
const enc = (value) =>
  encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );

export function config(env = process.env) {
  const endpoint = new URL(env.S3_ENDPOINT);
  const host = endpoint.hostname.replace(/^\[|\]$/g, '');
  const ip = isIP(host);
  const octets = host.split('.').map(Number);
  const private4 =
    ip === 4 &&
    (octets[0] === 127 ||
      octets[0] === 10 ||
      (octets[0] === 192 && octets[1] === 168) ||
      (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31));
  const private6 = ip === 6 && (host === '::1' || /^f[cd]/i.test(host));
  if (
    !['http:', 'https:'].includes(endpoint.protocol) ||
    endpoint.username ||
    endpoint.password ||
    endpoint.pathname !== '/' ||
    endpoint.search ||
    endpoint.hash ||
    !(host === 'localhost' || private4 || private6)
  )
    throw new Error('S3_ENDPOINT must be a local IP or localhost origin');
  if (env.S3_BUCKET !== 'mec-media')
    throw new Error('S3_BUCKET must be mec-media');
  if (!env.S3_ACCESS_KEY || !env.S3_SECRET_KEY)
    throw new Error('app credentials required');
  return {
    endpoint,
    bucket: env.S3_BUCKET,
    access: env.S3_ACCESS_KEY,
    secret: env.S3_SECRET_KEY,
  };
}

export function signedUrl(c, method, path, query = {}, body = '', expires = 0) {
  const url = new URL(path, c.endpoint);
  const date = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
  const day = date.slice(0, 8);
  const scope = `${day}/us-east-1/s3/aws4_request`;
  const params = { ...query };
  if (expires)
    Object.assign(params, {
      'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
      'X-Amz-Credential': `${c.access}/${scope}`,
      'X-Amz-Date': date,
      'X-Amz-Expires': String(expires),
      'X-Amz-SignedHeaders': 'host',
    });
  const canonicalQuery = Object.entries(params)
    .map(([k, v]) => [enc(k), enc(String(v))])
    .sort(([a, av], [b, bv]) => a.localeCompare(b) || av.localeCompare(bv))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
  const payload = expires ? 'UNSIGNED-PAYLOAD' : hash(body);
  const headers = expires
    ? { host: url.host }
    : { host: url.host, 'x-amz-content-sha256': payload, 'x-amz-date': date };
  const names = Object.keys(headers).sort().join(';');
  const canonicalHeaders = Object.keys(headers)
    .sort()
    .map((k) => `${k}:${headers[k]}\n`)
    .join('');
  const request = [
    method,
    url.pathname,
    canonicalQuery,
    canonicalHeaders,
    names,
    payload,
  ].join('\n');
  const stringToSign = ['AWS4-HMAC-SHA256', date, scope, hash(request)].join(
    '\n',
  );
  const key = hmac(
    hmac(hmac(hmac(`AWS4${c.secret}`, day), 'us-east-1'), 's3'),
    'aws4_request',
  );
  const signature = hmac(key, stringToSign, 'hex');
  url.search =
    canonicalQuery + (expires ? `&X-Amz-Signature=${signature}` : '');
  if (!expires)
    headers.authorization = `AWS4-HMAC-SHA256 Credential=${c.access}/${scope}, SignedHeaders=${names}, Signature=${signature}`;
  delete headers.host;
  return { url, headers };
}

export async function request(
  c,
  method,
  path,
  { query, body = '', anonymous = false } = {},
) {
  const signed = anonymous
    ? { url: new URL(path, c.endpoint), headers: {} }
    : signedUrl(c, method, path, query, body);
  const response = await fetch(signed.url, {
    method,
    headers: signed.headers,
    ...(method === 'PUT' || method === 'POST' ? { body } : {}),
    redirect: 'error',
  });
  return response;
}
export async function expect(response, statuses, label) {
  if (!statuses.includes(response.status))
    throw new Error(
      `${label}: HTTP ${response.status}, expected ${statuses.join('/')}`,
    );
  return response;
}
export { hash };
