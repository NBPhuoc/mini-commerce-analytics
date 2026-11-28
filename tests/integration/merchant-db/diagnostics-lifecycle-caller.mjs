import pg from '../../../packages/merchant-db/node_modules/pg/lib/index.js';

import { createDiagnosticsLifecycle } from './diagnostics-lifecycle.mjs';

// This is the same resource-owning caller used by the live proof and synthetic tests.
export function createDiagnosticsCaller(options) {
  const lifecycle = createDiagnosticsLifecycle(options);
  const { clients } = lifecycle;

  function trackedClient(client) {
    return new Proxy(client, {
      get(target, property) {
        if (property !== 'query') {
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        }
        return (...args) =>
          lifecycle.query(async () => {
            try {
              return await target.query(...args);
            } catch (error) {
              if (
                !(error instanceof pg.DatabaseError) ||
                error.severity !== 'ERROR'
              )
                lifecycle.preserve();
              throw error;
            }
          });
      },
    });
  }

  async function concurrentPurgeAndInsert(other, makeClient, insert) {
    const client = await connectClient(makeClient);
    try {
      return await Promise.all([
        other.query('SELECT merchant.purge_pilot_diagnostics() AS n'),
        insert(client, { job: 'notification' }),
      ]);
    } catch (error) {
      // The other promise may still be executing even after Promise.all rejects.
      lifecycle.preserve();
      throw error;
    }
  }

  async function closeClient(client, name = 'client shutdown') {
    await lifecycle.shutdown(() => client.end(), name);
    clients.delete(client);
  }

  async function connectClient(makeClient) {
    const client = trackedClient(makeClient());
    clients.add(client);
    await client.connect();
    return client;
  }

  async function connectAdmin(makeClient, pause, attempts = 60) {
    for (let i = 0; i < attempts; i++) {
      const client = trackedClient(makeClient());
      clients.add(client);
      try {
        await client.connect();
        return client;
      } catch (error) {
        try {
          await closeClient(client, 'admin shutdown');
        } catch (shutdownError) {
          throw new AggregateError(
            [error, shutdownError],
            'admin connection and shutdown failed',
          );
        }
        if (i === attempts - 1) throw error;
        await pause();
      }
    }
  }

  async function withChild(child, body) {
    const exit = lifecycle.trackChild(child);
    return lifecycle.withCleanup(
      () => body(exit),
      () => lifecycle.stopChild(child, exit),
    );
  }

  async function waitForChild(exit, timeout) {
    const result = await lifecycle.bounded(
      exit,
      'diagnostics child exit',
      timeout,
    );
    if (result.code !== 0) {
      lifecycle.preserve();
      throw new Error(
        `diagnostics child failed (exit ${result.code ?? 'unknown'}, signal ${result.signal ?? 'none'})`,
        { cause: result.error },
      );
    }
  }

  async function withWorker(makeWorker, body) {
    let worker;
    try {
      worker = makeWorker();
    } catch (error) {
      lifecycle.preserve();
      throw error;
    }
    return lifecycle.withCleanup(
      () => body(worker),
      () =>
        lifecycle.shutdown(
          () => worker.onApplicationShutdown(),
          'worker shutdown',
        ),
    );
  }

  const bootstrap = (env) =>
    lifecycle.cli(process.execPath, ['infra/postgres/oltp/bootstrap.mjs'], {
      env,
      name: 'bootstrap',
    });
  const dump = (args) =>
    lifecycle.cli(
      'docker',
      args.map((arg) => (arg === 'mec' ? 'postgres' : arg)),
      { name: 'database dump' },
    );
  const restoreList = async (id, input) =>
    (
      await lifecycle.cli('docker', ['exec', '-i', id, 'pg_restore', '-l'], {
        input,
        name: 'restore listing',
      })
    ).toString('utf8');

  return {
    bootstrap,
    closeClient,
    connectAdmin,
    concurrentPurgeAndInsert,
    connectClient,
    dump,
    lifecycle,
    restoreList,
    waitForChild,
    withChild,
    withWorker,
  };
}
