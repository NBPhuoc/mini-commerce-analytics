import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  context,
  propagation,
  SpanKind,
  SpanStatusCode,
  trace,
} from '@opentelemetry/api';
import { NodeSDK } from '@opentelemetry/sdk-node';

export function startTelemetry(): void {
  if (!process.env.OTEL_EXPORTER_OTLP_ENDPOINT) return;
  const sdk = new NodeSDK({
    serviceName: process.env.OTEL_SERVICE_NAME || 'merchant-api',
  });
  sdk.start();
}

// Persist only the active span identity, never the incoming carrier or tracestate.
export function activeTraceparent(): string | null {
  const span = trace.getSpanContext(context.active());
  if (!span || !trace.isSpanContextValid(span)) return null;
  return `00-${span.traceId}-${span.spanId}-${(span.traceFlags & 0xff).toString(16).padStart(2, '0')}`;
}

// Only persisted, locally authorized span identities may be used as links.
export function storedSpanContext(value: unknown) {
  if (typeof value !== 'string') return undefined;
  const match = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/u.exec(value);
  if (!match) return undefined;
  const span = {
    traceId: match[1]!,
    spanId: match[2]!,
    traceFlags: parseInt(match[3]!, 16),
    isRemote: true,
  };
  return trace.isSpanContextValid(span) ? span : undefined;
}

// Do not record URLs, headers, bodies or route parameters. Their contents may be secret.
export function traceRequests(
  request: IncomingMessage,
  response: ServerResponse,
  next: () => void,
): void {
  // Callback ancestry is trusted only after webhook authentication.
  const parent = /^\/api\/v1\/integrations\/mock\/webhooks\/?$/iu.test(
    request.url?.split('?')[0] ?? '',
  )
    ? context.active()
    : propagation.extract(context.active(), {
        traceparent: request.headers.traceparent,
      });
  const method = [
    'GET',
    'POST',
    'PUT',
    'PATCH',
    'DELETE',
    'HEAD',
    'OPTIONS',
  ].includes(request.method || '')
    ? request.method!
    : '_OTHER';
  trace
    .getTracer('merchant-api')
    .startActiveSpan(
      `HTTP ${method}`,
      { kind: SpanKind.SERVER, attributes: { 'http.request.method': method } },
      parent,
      (span) => {
        let ended = false;
        const end = () => {
          if (ended) return;
          ended = true;
          span.setAttribute('http.response.status_code', response.statusCode);
          if (response.statusCode >= 500)
            span.setStatus({ code: SpanStatusCode.ERROR });
          span.end();
        };
        response.once('finish', end);
        response.once('close', end);
        next();
      },
    );
}
