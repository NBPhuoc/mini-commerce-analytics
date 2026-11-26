import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';

const MAX_BYTES = 5 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;
type ImageMime = (typeof MIME_TYPES)[number];
type StorageConfig = {
  endpoint: URL;
  bucket: string;
  access: string;
  secret: string;
};
type SignedRequest = { url: URL; headers: Record<string, string> };
type Signer = {
  config(env?: NodeJS.ProcessEnv): StorageConfig;
  signedUrl(
    config: StorageConfig,
    method: string,
    path: string,
    query?: Record<string, string>,
    body?: string | Buffer,
  ): SignedRequest;
};

const require = createRequire(import.meta.url);
const signer = require('../../../../../infra/object-storage/s3.mjs') as Signer;

export class MediaStorageError extends Error {
  constructor(readonly code: 'INVALID_INPUT' | 'UNAVAILABLE') {
    super(
      code === 'INVALID_INPUT'
        ? 'Invalid media input.'
        : 'Media storage unavailable.',
    );
    this.name = 'MediaStorageError';
  }
}

export type StoredMedia = {
  productId: string;
  objectId: string;
  key: string;
  contentType: ImageMime;
};

function validUuid(value: string): boolean {
  return UUID.test(value);
}

function mediaType(bytes: Buffer): ImageMime | undefined {
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  )
    return 'image/jpeg';
  if (
    bytes.length >= 8 &&
    bytes
      .subarray(0, 8)
      .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  )
    return 'image/png';
  if (
    bytes.length >= 12 &&
    bytes.toString('ascii', 0, 4) === 'RIFF' &&
    bytes.toString('ascii', 8, 12) === 'WEBP'
  )
    return 'image/webp';
  return undefined;
}

export class MediaStorage {
  constructor(
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  async put(
    productId: string,
    contentType: string,
    bytes: Buffer,
  ): Promise<StoredMedia> {
    if (
      !validUuid(productId) ||
      !Buffer.isBuffer(bytes) ||
      bytes.length === 0 ||
      bytes.length > MAX_BYTES ||
      !MIME_TYPES.includes(contentType as ImageMime) ||
      mediaType(bytes) !== contentType
    )
      throw new MediaStorageError('INVALID_INPUT');

    const objectId = randomUUID();
    const key = `${productId}/${objectId}`;
    await this.request('PUT', key, bytes);
    return { productId, objectId, key, contentType: contentType as ImageMime };
  }

  async read(productId: string, objectId: string): Promise<Buffer> {
    const key = this.key(productId, objectId);
    const response = await this.request('GET', key);
    try {
      const declaredLength = response.headers.get('content-length');
      if (
        declaredLength !== null &&
        (!/^\d+$/.test(declaredLength) || Number(declaredLength) > MAX_BYTES)
      ) {
        await response.body?.cancel();
        throw new MediaStorageError('UNAVAILABLE');
      }
      if (!response.body) throw new MediaStorageError('UNAVAILABLE');
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_BYTES) {
          await reader.cancel();
          throw new MediaStorageError('UNAVAILABLE');
        }
        chunks.push(value);
      }
      return Buffer.concat(chunks, size);
    } catch {
      await response.body?.cancel().catch(() => {});
      throw new MediaStorageError('UNAVAILABLE');
    }
  }

  async delete(productId: string, objectId: string): Promise<void> {
    await this.request(
      'DELETE',
      this.key(productId, objectId),
      undefined,
      [200, 204, 404],
    );
  }

  private key(productId: string, objectId: string): string {
    if (!validUuid(productId) || !validUuid(objectId))
      throw new MediaStorageError('INVALID_INPUT');
    return `${productId}/${objectId}`;
  }

  private async request(
    method: 'PUT' | 'GET' | 'DELETE',
    key: string,
    body?: Buffer,
    statuses: number[] = [200],
  ): Promise<Response> {
    let response: Response | undefined;
    try {
      const config = signer.config(this.env);
      const signed = signer.signedUrl(
        config,
        method,
        `/${config.bucket}/${key}`,
        {},
        body,
      );
      response = await this.fetcher(signed.url, {
        method,
        headers: signed.headers,
        ...(body ? { body: body as unknown as BodyInit } : {}),
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!statuses.includes(response.status)) {
        await response.body?.cancel();
        throw new MediaStorageError('UNAVAILABLE');
      }
      return response;
    } catch {
      await response?.body?.cancel().catch(() => {});
      throw new MediaStorageError('UNAVAILABLE');
    }
  }
}

export const mediaStorage = new MediaStorage();
