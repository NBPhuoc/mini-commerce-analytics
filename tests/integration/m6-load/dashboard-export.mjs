import { assertConnectedTrace } from './connected-trace.mjs';

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
const traceIdLength = 32;
const spanIdLength = 16;

function isValidId(value, length) {
  return (
    typeof value === 'string' &&
    value.length === length &&
    /^[0-9a-f]+$/u.test(value) &&
    !/^0+$/u.test(value)
  );
}

function assertArray(value, label) {
  if (!Array.isArray(value))
    throw new TypeError(`Invalid OTLP trace export: ${label}`);
  return value;
}

function attributeValue(attributes, key) {
  const entry = assertArray(attributes, 'attributes').find(
    (attribute) => isRecord(attribute) && attribute.key === key,
  );
  const value = entry?.value;
  if (!isRecord(value)) return undefined;
  return value.stringValue ?? value.intValue ?? value.doubleValue;
}

export function dashboardExportSpans(exported) {
  const spans = [];
  for (const group of assertArray(exported?.resourceSpans, 'resourceSpans')) {
    if (!isRecord(group))
      throw new TypeError('Invalid OTLP trace export: resource span group');
    const scopes = assertArray(group.scopeSpans, 'scopeSpans');
    const resource = group.resource;
    const service = isRecord(resource)
      ? attributeValue(resource.attributes, 'service.name')
      : undefined;
    for (const scope of scopes) {
      if (!isRecord(scope))
        throw new TypeError('Invalid OTLP trace export: scope span group');
      assertArray(scope.spans, 'spans');
    }
    if (typeof service !== 'string') continue;
    for (const scope of scopes) {
      for (const span of assertArray(scope.spans, 'spans')) {
        if (!isRecord(span))
          throw new TypeError('Invalid OTLP trace export: span');
        if (
          typeof span.name !== 'string' ||
          !isValidId(span.traceId, traceIdLength) ||
          !isValidId(span.spanId, spanIdLength) ||
          (span.parentSpanId !== undefined &&
            !isValidId(span.parentSpanId, spanIdLength))
        )
          throw new TypeError('Invalid OTLP trace export: span fields');
        const links = assertArray(span.links ?? [], 'links');
        spans.push({
          service,
          name: span.name,
          traceId: span.traceId,
          spanId: span.spanId,
          ...(typeof span.parentSpanId === 'string' && span.parentSpanId
            ? { parentSpanId: span.parentSpanId }
            : {}),
          links: links.map((link) => {
            if (
              !isRecord(link) ||
              !isValidId(link.traceId, traceIdLength) ||
              !isValidId(link.spanId, spanIdLength)
            )
              throw new TypeError('Invalid OTLP trace export: span link');
            return {
              traceId: link.traceId,
              spanId: link.spanId,
              revision: attributeValue(
                link.attributes ?? [],
                'merchant.journal.revision',
              ),
            };
          }),
        });
      }
    }
  }
  return spans;
}

export function assertDashboardConnectedTrace(exported, candidates) {
  assertConnectedTrace(dashboardExportSpans(exported), candidates);
}
