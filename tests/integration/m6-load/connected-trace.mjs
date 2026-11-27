import assert from 'node:assert/strict';

// A candidate is selected by the durable OrderPlaced event and its own journal row,
// never by a public order identifier or an untrusted request header.
export function connectedTrace(spans, candidates) {
  if (!Array.isArray(candidates) || candidates.length !== 1) return false;
  const named = (service, name) =>
    spans.filter((s) => s.service === service && s.name === name);
  const child = (s, parent) =>
    s.traceId === parent.traceId && s.parentSpanId === parent.spanId;
  const links = (s, target, revision) =>
    s.links?.some(
      (link) =>
        link.traceId === target.traceId &&
        link.spanId === target.spanId &&
        (revision === undefined || String(link.revision) === String(revision)),
    );
  for (const candidate of candidates) {
    const match = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/u.exec(
      candidate.traceparent ?? '',
    );
    if (!match || /^0+$/u.test(match[1]) || /^0+$/u.test(match[2])) continue;
    const parent = { traceId: match[1], spanId: match[2] };
    if (
      !named('merchant-api', 'HTTP POST').some(
        (s) => s.traceId === parent.traceId && s.spanId === parent.spanId,
      )
    )
      continue;
    if (
      !named('merchant-worker', 'OrderPlaced notification').some((s) =>
        child(s, parent),
      )
    )
      continue;
    if (
      !named('dagster-elt', 'dagster.operational_pipeline.extract').some((s) =>
        links(s, parent, candidate.revision),
      )
    )
      continue;
    for (const attempt of named('merchant-api', 'payment.attempt').filter((s) =>
      links(s, parent),
    )) {
      for (const outcome of named(
        'merchant-api',
        'mock-payment.hosted.outcome',
      ).filter((s) => links(s, attempt))) {
        if (
          named('merchant-api', 'mock-payment.webhook.dispatch').some(
            (dispatch) =>
              child(dispatch, outcome) &&
              named('merchant-api', 'mock-payment.webhook.receive').some(
                (receive) => child(receive, dispatch),
              ),
          )
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

export function assertConnectedTrace(spans, candidates) {
  assert(
    connectedTrace(spans, candidates),
    'No single OrderPlaced journal revision connects the API, notification, authenticated provider callback, and Dagster spans',
  );
}
