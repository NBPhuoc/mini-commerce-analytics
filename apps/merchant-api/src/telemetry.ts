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

// Do not record URLs, headers, bodies or route parameters. Their contents may be secret.
export function traceRequests(
  request: IncomingMessage,
  response: ServerResponse,
  next: () => void,
): void {
  const parent = propagation.extract(context.active(), {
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
