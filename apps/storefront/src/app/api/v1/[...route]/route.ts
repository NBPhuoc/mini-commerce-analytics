import { proxyBrowserRequest } from '@mec/contracts/browser-proxy';

const proxyConfig = Object.freeze({
  apiInternalBaseUrl: process.env.API_INTERNAL_BASE_URL,
  browserOrigin: process.env.BROWSER_ORIGIN,
});

const proxy = (request: Request) => proxyBrowserRequest(request, proxyConfig);

export const GET = proxy;
export const POST = proxy;
export const PUT = proxy;
export const PATCH = proxy;
export const DELETE = proxy;
