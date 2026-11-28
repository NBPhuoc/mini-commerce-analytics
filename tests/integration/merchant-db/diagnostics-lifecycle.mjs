import { spawn } from 'node:child_process';

export function createDiagnosticsLifecycle({
  operationTimeout = 30000,
  childTimeout = 5000,
  spawnProcess = spawn,
} = {}) {
  const clients = new Set();
  const children = new Map();
  const queries = new Set();
  const clientErrors = [];
  const clientListeners = new Map();
  let unsafe = false;
  const preserve = () => {
    unsafe = true;
  };

  function query(action) {
    const pending = Promise.resolve().then(action);
    queries.add(pending);
    return pending.finally(() => queries.delete(pending));
  }

  async function bounded(promise, name, timeout = operationTimeout) {
    let timer;
    try {
      return await Promise.race([
        promise,
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            preserve();
            reject(new Error(`${name} timed out`));
          }, timeout);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function shutdown(action, name) {
    try {
      await bounded(Promise.resolve().then(action), name);
    } catch (error) {
      preserve();
      throw error;
    }
  }

  function trackClient(client) {
    if (typeof client.on === 'function') {
      const onError = (error) => {
        preserve();
        clientErrors.push(
          new Error('diagnostics client error', { cause: error }),
        );
      };
      client.on('error', onError);
      clientListeners.set(client, onError);
    }
    clients.add(client);
  }

  async function closeClient(client, name = 'client shutdown') {
    try {
      await shutdown(() => client.end(), name);
    } catch (error) {
      try {
        client.connection?.stream?.unref();
      } catch (detachError) {
        throw new AggregateError(
          [error, detachError],
          'client shutdown and socket detachment failed',
        );
      }
      throw error;
    }
    clients.delete(client);
    const listener = clientListeners.get(client);
    if (listener) {
      client.removeListener('error', listener);
      clientListeners.delete(client);
    }
  }

  async function withCleanup(body, cleanup) {
    let result;
    let failure;
    let failed = false;
    try {
      result = await body();
    } catch (error) {
      failure = error;
      failed = true;
    }
    try {
      await cleanup();
    } catch (error) {
      if (failed)
        throw new AggregateError(
          [failure, error],
          'diagnostics operation and cleanup failed',
        );
      throw error;
    }
    if (failed) throw failure;
    return result;
  }

  function trackChild(child) {
    const exit = new Promise((resolve) => {
      child.once('error', (error) => resolve({ error }));
      child.once('exit', (code, signal) => resolve({ code, signal }));
    });
    children.set(child, exit);
    return exit;
  }
  function detachChild(child) {
    const errors = [];
    const actions = [
      ...[
        ...new Set(
          [
            ...(child.stdio ?? []),
            child.stdin,
            child.stdout,
            child.stderr,
          ].filter(Boolean),
        ),
      ].map((stream) => () => stream.destroy()),
      () => {
        if (child.connected) child.disconnect();
      },
      () => child.unref(),
    ];
    for (const action of actions) {
      try {
        action();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length)
      throw new AggregateError(errors, 'child handle detachment failed');
  }

  async function stopChild(child, exit) {
    try {
      if (child.exitCode === null && child.signalCode === null)
        child.kill('SIGKILL');
      const result = await bounded(
        exit,
        'diagnostics child termination',
        childTimeout,
      );
      if (child.exitCode === null && child.signalCode === null)
        throw new Error('diagnostics child termination was not confirmed', {
          cause: result.error,
        });
      children.delete(child);
    } catch (error) {
      preserve();
      try {
        detachChild(child);
      } catch (detachError) {
        throw new AggregateError(
          [error, detachError],
          'child termination and detachment failed',
        );
      }
      throw error;
    }
  }

  async function cli(
    command,
    args,
    { input, env, name = 'diagnostics command' } = {},
  ) {
    let child;
    try {
      child = spawnProcess(command, args, {
        env,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (cause) {
      preserve();
      throw new Error(`${name} failed to start`, { cause });
    }
    const chunks = [];
    const stderr = [];
    let stderrBytes = 0;
    let streamError;
    child.stderr.on('data', (chunk) => {
      const remaining = 4096 - stderrBytes;
      if (remaining > 0) {
        const bounded = Buffer.from(chunk).subarray(0, remaining);
        stderr.push(bounded);
        stderrBytes += bounded.length;
      }
    });
    child.stderr.on('error', (error) => {
      streamError = error;
    });
    child.stdout.on('data', (chunk) => chunks.push(chunk));
    child.stdout.on('error', (error) => {
      streamError = error;
    });
    child.stdin.on('error', (error) => {
      streamError = error;
    });
    const exit = trackChild(child);
    const close = new Promise((resolve) => {
      child.once('error', (error) => resolve({ error }));
      child.once('close', (code, signal) => resolve({ code, signal }));
    });
    try {
      child.stdin.end(input);
      const result = await bounded(close, name);
      if (
        streamError ||
        result.error ||
        result.code !== 0 ||
        child.exitCode === null
      ) {
        preserve();
        const diagnostic = Buffer.concat(stderr).toString('utf8');
        const codes = [
          'ENOENT',
          'EACCES',
          'ECONNREFUSED',
          'ECONNRESET',
          'ETIMEDOUT',
          'ENOTFOUND',
        ].filter((code) => new RegExp(`\\b${code}\\b`, 'u').test(diagnostic));
        throw new Error(
          `${name} failed (exit ${result.code ?? 'unknown'}, signal ${result.signal ?? 'none'}${codes.length ? `, stderr codes ${codes.join(', ')}` : ''})`,
          { cause: streamError ?? result.error },
        );
      }
      children.delete(child);
      return Buffer.concat(chunks);
    } catch (error) {
      preserve();
      const errors = [error];
      try {
        await stopChild(child, exit);
      } catch (stopError) {
        errors.push(stopError);
      }
      try {
        detachChild(child);
      } catch (detachError) {
        errors.push(detachError);
      }
      if (errors.length > 1)
        throw new AggregateError(errors, `${name} and termination failed`);
      throw error;
    }
  }

  async function run(createContainer, body) {
    let container;
    return withCleanup(
      async () => {
        container = await createContainer();
        return body(container);
      },
      async () => {
        if (queries.size) preserve();
        const errors = [];
        for (const [child, exit] of children) {
          try {
            await stopChild(child, exit);
          } catch (error) {
            errors.push(error);
          }
        }
        for (const client of clients) {
          try {
            await closeClient(client);
          } catch (error) {
            errors.push(error);
          }
        }
        errors.push(...clientErrors);
        if (container && !unsafe && children.size === 0) {
          try {
            await container.cleanup();
          } catch (error) {
            const identity = [container.name, container.id, container.runId]
              .filter(Boolean)
              .join(' / ');
            errors.push(
              new Error(
                `diagnostics container cleanup failed; investigate ${identity}`,
                { cause: error },
              ),
            );
          }
        } else if (container) {
          const identity = [container.name, container.id, container.runId]
            .filter(Boolean)
            .join(' / ');
          errors.push(
            new Error(
              `diagnostics shutdown or operation unconfirmed; preserve container ${identity}`,
            ),
          );
        }
        if (errors.length)
          throw new AggregateError(errors, 'diagnostics cleanup failed');
      },
    );
  }

  return {
    bounded,
    closeClient,
    cli,
    clients,
    query,
    preserve,
    run,
    shutdown,
    stopChild,
    trackClient,
    trackChild,
    withCleanup,
  };
}

export function redactDiagnosticsError(error, secrets) {
  const redact = (value) =>
    secrets.reduce(
      (text, secret) => text.split(secret).join('[REDACTED]'),
      String(value),
    );
  const copy =
    error instanceof AggregateError
      ? new AggregateError(
          error.errors.map((item) => redactDiagnosticsError(item, secrets)),
          redact(error.message),
        )
      : new Error(redact(error?.message ?? error));
  if (error?.stack) copy.stack = redact(error.stack);
  if (error?.cause) copy.cause = redactDiagnosticsError(error.cause, secrets);
  return copy;
}
