const stages = new Set([
  'authorization',
  'graph startup',
  'cart and order',
  'initial pipeline publication',
  'payment order identifier',
  'payment order version query',
  'payment provider login check',
  'payment provider disable',
  'payment attempt request',
  'payment attempt response',
  'payment alert log inspection',
  'payment provider login restore',
  'payment provider login restore verification',
  'pipeline failure',
  'pipeline command output redaction',
  'pipeline run identifier',
  'pipeline alert log inspection',
  'pipeline alert deadline',
  'inventory invariant',
  'inventory identifier',
  'inventory baseline',
  'inventory adjustment response',
  'inventory alert log inspection',
  'inventory alert deadline',
  'inventory rollback',
  'freshness baseline',
  'freshness database identifier',
  'freshness sensor query',
  'freshness sensor response',
  'freshness sensor state',
  'freshness sensor count',
  'freshness baseline deadline',
  'freshness publication run',
  'freshness signal baseline',
  'freshness stale flag',
  'stale publication',
  'publisher outage',
  'cleanup',
]);

function transportCategory(error) {
  if (!(error instanceof TypeError)) return undefined;
  switch (error.cause?.code) {
    case 'ECONNREFUSED':
      return 'transport connection refused';
    case 'ECONNRESET':
      return 'transport connection reset';
    case 'UND_ERR_SOCKET':
      return 'transport socket error';
    case 'UND_ERR_CONNECT_TIMEOUT':
      return 'transport connect timeout';
    default:
      return undefined;
  }
}

// Never serialize arbitrary exception text, assertion values, causes or paths.
export function failureDiagnostic(stage, error) {
  const message = typeof error?.message === 'string' ? error.message : '';
  const commandFailure =
    /^docker (exec|psql) failed \((\d{1,10}|ETIMEDOUT|ENOBUFS|null)\)(?:: (?:unsupported version|does not exist|already exists|permission denied|invalid archive|unrecognized configuration parameter|could not read from input file|could not open input file|unexpected end of file|cannot drop|constraint violation))?$/iu.exec(
      message,
    );
  let category = 'error details withheld';
  if (commandFailure) category = `docker ${commandFailure[1]} failed`;
  else if (error?.code === 'ERR_ASSERTION') category = 'assertion failed';
  else if (error instanceof DOMException && error.name === 'TimeoutError')
    category = 'operation timed out';
  else if (error?.name === 'AbortError') category = 'operation cancelled';
  else if (error instanceof SyntaxError) category = 'syntax error';
  else if (error instanceof TypeError)
    category = transportCategory(error) ?? 'type error';
  return {
    type: 'failure',
    stage: stages.has(stage) ? stage : 'unknown',
    category,
  };
}

export function freshnessBaselineDiagnostic(state, publicationCompletedAt) {
  return {
    type: 'freshness-baseline',
    current: state?.cursor === 'current',
    skipped: state?.tick?.status === 'SKIPPED',
    timestampValid: Number.isFinite(state?.tick?.timestamp),
    afterPublication:
      Number.isFinite(state?.tick?.timestamp) &&
      state.tick.timestamp * 1000 >= publicationCompletedAt,
  };
}
