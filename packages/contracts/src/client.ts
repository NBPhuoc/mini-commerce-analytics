import createClient from 'openapi-fetch';
import type { paths } from './generated/v1.js';

/** Create the typed public API client with the caller's base URL and headers. */
export function createApiClient(baseUrl: string, headers?: HeadersInit) {
  return createClient<paths>({ baseUrl, headers });
}
