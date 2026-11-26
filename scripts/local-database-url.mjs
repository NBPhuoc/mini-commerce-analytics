export function localDatabaseUrl(name) {
  if (!['development', 'test'].includes(process.env.APP_ENV)) {
    throw new Error(
      'Scaffold database writes require APP_ENV=development or test.',
    );
  }

  let url;
  try {
    url = new URL(process.env[name]);
  } catch {
    throw new Error(`${name} must be a valid loopback PostgreSQL URL.`);
  }
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname) ||
    url.search
  ) {
    throw new Error(
      `${name} must use a loopback PostgreSQL host and no query parameters.`,
    );
  }
  return url.href;
}
