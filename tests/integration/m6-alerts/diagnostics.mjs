const frameFiles = [
  'tests/integration/m6-alerts/run.mjs',
  'tests/integration/m6-alerts/signals.mjs',
  'tests/integration/m6-alerts/ownership.mjs',
  'tests/integration/aspire-recovery/runtime.mjs',
  'tests/integration/m3-live/cart-quote.mjs',
];

// Never serialize arbitrary exception text, assertion values, causes or paths.
export function failureDiagnostic(stage, error) {
  const message = typeof error?.message === 'string' ? error.message : '';
  const commandFailure =
    /^docker (exec|psql) failed \((\d+|ETIMEDOUT|ENOBUFS|null)\)$/u.exec(
      message,
    );
  const category = commandFailure
    ? `docker ${commandFailure[1]} failed (${commandFailure[2]})`
    : error?.code === 'ERR_ASSERTION'
      ? 'assertion failed'
      : error instanceof DOMException && error.name === 'TimeoutError'
        ? 'operation timed out'
        : error instanceof SyntaxError
          ? 'syntax error'
          : error instanceof TypeError
            ? 'type error'
            : 'error details withheld';
  const stack = typeof error?.stack === 'string' ? error.stack : '';
  const frames = stack.split('\n').flatMap((line) => {
    for (const file of frameFiles) {
      const escaped = file.replaceAll('.', '\\.');
      const match = new RegExp(
        `(?:^|[/\\\\])${escaped}:(\\d+):(\\d+)(?:\\)?$)`,
        'u',
      ).exec(line.trim());
      if (match) return [`${file}:${match[1]}:${match[2]}`];
    }
    return [];
  });
  return `M6_ALERT_FAILURE ${JSON.stringify({ stage, category, frames })}`;
}
