import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createGate } from './gate.mjs';
import { withQuiescedSource } from './quiescence.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const apphost = 'infra/apphost/apphost.mts';
const flags = ['--apphost', apphost, '--non-interactive', '--nologo'];
const profile = {
  oltp: 'oltp-postgres',
  analytics: 'analytics-postgres',
  storage: 'object-storage',
  dagsterCode: 'dagster-code',
  dagsterDaemon: 'dagster-daemon',
  dagsterWeb: 'dagster-web',
  metabase: 'metabase',
  redis: 'redis',
  mailpit: 'mailpit',
};
const health = [
  ...Object.values(profile),
  'merchant-api',
  'merchant-worker',
  'storefront',
  'admin',
];
const jobs = [
  'oltp-init',
  'merchant-migrate',
  'object-storage-init',
  'analytics-init',
  'demo-admin-init',
];
const consumers = ['dagsterDaemon', 'dagsterWeb', 'dagsterCode', 'metabase'];
const token = () => randomBytes(16).toString('hex');
const ownerLabel = 'com.mec.recovery-run';

function execute(
  bin,
  args,
  { env = process.env, input, encoding = 'utf8', timeout = 90000 } = {},
) {
  return spawnSync(bin, args, {
    cwd: root,
    env,
    input,
    encoding,
    timeout,
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
}

function result(bin, args, options) {
  const r = execute(bin, args, options);
  if (r.status !== 0) {
    // Only SQL error classes can cross the fixture boundary, never statements or output.
    const dbCommand = args.find((arg) =>
      ['pg_dump', 'pg_restore', 'psql'].includes(arg),
    );
    const category = r.stderr
      ?.toString()
      .match(
        /(?:unsupported version|does not exist|already exists|permission denied|invalid archive|unrecognized configuration parameter|could not read from input file|could not open input file|unexpected end of file|cannot drop|violates .* constraint)/iu,
      )?.[0]
      ?.replace(/violates .* constraint/iu, 'constraint violation');
    throw new Error(
      bin +
        ' ' +
        (dbCommand ?? args[0]) +
        ' failed (' +
        (r.error?.code ?? r.status) +
        ')' +
        (dbCommand && category ? ': ' + category : ''),
    );
  }
  return options?.encoding === null ? r.stdout : r.stdout.trim();
}

const docker = (args, options) => result('docker', args, options);
const aspire = (args, env) =>
  result('aspire', [...args, ...flags], { env, timeout: 240000 });

async function until(label, action, seconds) {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    const value = await action();
    if (value) return value;
    await delay(600);
  }
  throw new Error(label + ' timed out');
}

function inspect(id) {
  return JSON.parse(docker(['container', 'inspect', id]))[0];
}

function ownedContainer(name, runId) {
  assert(/^[a-z0-9-]+$/u.test(name), 'expected an Aspire container resource');
  const container = inspect(name);
  assert(/^[a-f0-9]{64}$/u.test(container.Id), 'expected Docker container ID');
  assert(
    container.Config.Labels?.[ownerLabel] === runId,
    'container belongs to a different recovery run',
  );
  return container;
}

function urlFor(resources, name) {
  const value = resources
    .get(name)
    ?.urls?.find(({ url }) => url.startsWith('http://'))?.url;
  const url = new URL(value);
  assert(
    ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname),
    'expected a loopback endpoint',
  );
  assert(
    url.pathname === '/' &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash,
    'expected a local origin',
  );
  return url.origin;
}

export function createRun({
  customerHmacKey,
  pendingReplay = false,
  adminPassword = randomBytes(32).toString('hex'),
} = {}) {
  assert(/^[0-9a-f]{64}$/u.test(adminPassword), 'invalid pilot Admin password');
  const id = token();
  const volume = 'mec-rustfs-recovery-' + id;
  const appSecret = token();
  const env = {
    ...process.env,
    APP_PROFILE: 'full',
    MEC_S3_VOLUME: volume,
    MEC_S3_APP_SECRET: appSecret,
    MEC_DEMO_ADMIN_PASSWORD: adminPassword,
    MEC_DEMO_MOCK_SESSION_WRITER: randomBytes(32).toString('hex'),
    MEC_DEMO_MOCK_TRANSACTION_READER: randomBytes(32).toString('hex'),
    MEC_RECOVERY_RUN_ID: id,
    ...(customerHmacKey ? { MEC_CUSTOMER_HMAC_KEY: customerHmacKey } : {}),
  };
  const preexisting = new Set(
    docker(['volume', 'ls', '--format', '{{.Name}}']).split(/\r?\n/u),
  );
  assert(!preexisting.has(volume), 'recovery volume already exists');
  const volumes = new Set();
  const describe = () =>
    new Map(
      JSON.parse(aspire(['describe', '--format', 'Json'], env)).resources.map(
        (r) => [r.displayName, r],
      ),
    );
  let launched = false;
  let session;
  let gate;
  const sessions = () =>
    JSON.parse(
      result(
        'aspire',
        ['ps', '--format', 'Json', '--non-interactive', '--nologo'],
        { env },
      ),
    ).filter(
      ({ appHostPath }) =>
        typeof appHostPath === 'string' &&
        relative(resolve(root, apphost), appHostPath) === '',
    );

  function verifySession(current) {
    assert(
      launched &&
        session &&
        current.length === 1 &&
        current[0].appHostPid === session.appHostPid &&
        current[0].cliPid === session.cliPid,
      'refusing to control an unverified Aspire session',
    );
  }

  function record(container) {
    for (const mount of container.Mounts) {
      if (mount.Type !== 'volume') continue;
      assert(
        mount.Name === volume || /^[a-f0-9]{64}$/u.test(mount.Name),
        'unexpected volume name',
      );
      assert(!preexisting.has(mount.Name), 'refusing a pre-existing volume');
      volumes.add(mount.Name);
    }
  }

  function ownedIds() {
    return docker([
      'container',
      'ls',
      '-aq',
      '--no-trunc',
      '--filter',
      'label=' + ownerLabel + '=' + id,
    ])
      .split(/\r?\n/u)
      .filter(Boolean);
  }

  function capture(resources) {
    const ids = {};
    for (const [key, name] of Object.entries(profile)) {
      const container = ownedContainer(resources.get(name)?.name ?? '', id);
      assert(container.State.Running, 'recovery container must be running');
      ids[key] = container.Id;
      record(container);
      if (key === 'storage') {
        assert(
          container.Mounts.some(
            (mount) =>
              mount.Type === 'volume' &&
              mount.Name === volume &&
              mount.Destination === '/data',
          ),
          'wrong RustFS volume',
        );
      }
      for (const mapping of Object.values(container.NetworkSettings.Ports ?? {})
        .flat()
        .filter(Boolean)) {
        assert(
          ['127.0.0.1', '::1'].includes(mapping.HostIp),
          'unexpected non-loopback container port',
        );
      }
    }
    return ids;
  }

  return {
    id,
    get launchAttempted() {
      return launched;
    },
    async start() {
      if (pendingReplay) {
        gate = await createGate();
        env.MEC_RECOVERY_GATE_ORIGIN = gate.origin;
      }
      const preflight = execute(
        'aspire',
        ['describe', '--format', 'Json', ...flags],
        { env },
      );
      assert(
        /No AppHost is currently running/u.test(
          preflight.stdout + preflight.stderr,
        ),
        'refusing to take over an existing AppHost',
      );
      assert.equal(
        sessions().length,
        0,
        'refusing to take over an existing AppHost session',
      );
      launched = true;
      const start = Date.now();
      const detached = JSON.parse(
        aspire(
          ['run', '--detach', '--isolated', '--no-build', '--format', 'Json'],
          env,
        ),
      );
      assert(
        typeof detached.appHostPath === 'string' &&
          relative(resolve(root, apphost), detached.appHostPath) === '' &&
          Number.isSafeInteger(detached.appHostPid) &&
          Number.isSafeInteger(detached.cliPid),
        'run did not return a dedicated Aspire session',
      );
      session = detached;
      const resources = await until(
        'full profile',
        () => {
          const current = describe();
          for (const name of [...health, ...jobs]) {
            const resource = current.get(name);
            if (['Failed', 'FailedToStart', 'Exited'].includes(resource?.state))
              throw new Error(name + ' entered ' + resource.state);
          }
          return health.every((name) => {
            const r = current.get(name);
            return (
              r?.state === 'Running' &&
              (!r.healthStatus || r.healthStatus === 'Healthy')
            );
          }) && jobs.every((name) => current.get(name)?.state === 'Finished')
            ? current
            : null;
        },
        270,
      );
      assert(
        ![...resources.keys()].some((name) => /gateway/i.test(name)),
        'unexpected gateway resource',
      );
      const containers = capture(resources);
      const urls = {
        storefront: urlFor(resources, 'storefront'),
        admin: urlFor(resources, 'admin'),
        api: urlFor(resources, 'merchant-api'),
        storage: urlFor(resources, 'object-storage'),
        dagster: urlFor(resources, 'dagster-web'),
        metabase: urlFor(resources, 'metabase'),
      };
      gate?.upstream(urls.api);
      function authorize(containerId) {
        assert(
          Object.values(containers).includes(containerId),
          'operation requires an owned container ID',
        );
        ownedContainer(containerId, id);
      }
      console.log(
        'Aspire full ready in ' +
          ((Date.now() - start) / 1000).toFixed(1) +
          ' s',
      );
      return {
        session: { appHostPid: session.appHostPid, cliPid: session.cliPid },
        adminPassword,
        gate,
        containers,
        urls,
        s3: {
          endpoint: new URL(urls.storage),
          bucket: 'mec-media',
          access: 'mec-media-app',
          secret: appSecret,
        },
        docker(args, options) {
          verifySession(sessions());
          const index = args.findIndex((value) =>
            Object.values(containers).includes(value),
          );
          assert(
            args[0] === 'exec' &&
              index > 0 &&
              args
                .slice(1, index)
                .every((flag) => flag === '-i' || flag === '--interactive'),
            'restricted fixture Docker exec required',
          );
          authorize(args[index]);
          if (!options?.captureOutput) return docker(args, options);
          const captured = execute('docker', args, options);
          assert.equal(captured.status, 0, 'Docker exec failed');
          return {
            stdout: captured.stdout ?? '',
            stderr: captured.stderr ?? '',
          };
        },
        async withAnalyticsPaused(action) {
          const containerId = containers.analytics;
          verifySession(sessions());
          authorize(containerId);
          assert(!inspect(containerId).State.Paused);
          docker(['pause', containerId]);
          try {
            assert(inspect(containerId).State.Paused);
            const result = await action();
            assert(inspect(containerId).State.Paused);
            return result;
          } finally {
            verifySession(sessions());
            authorize(containerId);
            docker(['unpause', containerId]);
            assert(!inspect(containerId).State.Paused);
          }
        },
        async captureWithWritersStopped(action) {
          const processes = ['merchant-worker', 'merchant-api'];
          const services = [
            'dagsterDaemon',
            'dagsterWeb',
            'dagsterCode',
            'metabase',
          ];
          const resourcesToStop = [...processes, ...services];
          const verifyOwnership = () => {
            verifySession(sessions());
            const current = describe();
            for (const [key, name] of Object.entries(profile)) {
              assert.equal(
                ownedContainer(current.get(name)?.name ?? '', id).Id,
                containers[key],
                'recovery container changed',
              );
            }
            assert.deepEqual(
              ownedIds().sort(),
              Object.values(containers).sort(),
              'unexpected recovery containers',
            );
            for (const name of jobs)
              assert.equal(
                current.get(name)?.state,
                'Finished',
                'bootstrap job not finished',
              );
            return current;
          };
          const stopped = (state) =>
            ['Stopped', 'Exited', 'Finished'].includes(state);
          const verifyStopped = () => {
            const current = verifyOwnership();
            for (const name of processes)
              assert(
                stopped(current.get(name)?.state),
                name + ' is not stopped',
              );
            for (const key of services)
              assert(
                !inspect(containers[key]).State.Running,
                key + ' is not stopped',
              );
            for (const key of ['oltp', 'analytics', 'storage'])
              assert(
                inspect(containers[key]).State.Running,
                key + ' is not running',
              );
          };
          const noClients = () => {
            for (const key of ['oltp', 'analytics']) {
              authorize(containers[key]);
              const count = docker(
                [
                  'exec',
                  '-i',
                  containers[key],
                  'psql',
                  '-U',
                  'postgres',
                  '-d',
                  'postgres',
                  '-At',
                  '-v',
                  'ON_ERROR_STOP=1',
                ],
                {
                  input:
                    "SELECT count(*) FROM pg_stat_activity WHERE backend_type = 'client backend' AND pid <> pg_backend_pid();",
                },
              );
              if (count !== '0') return false;
            }
            return true;
          };
          return withQuiescedSource(
            {
              resources: resourcesToStop,
              async verifyReady() {
                const current = verifyOwnership();
                for (const name of health) {
                  const resource = current.get(name);
                  assert(
                    resource?.state === 'Running' &&
                      (!resource.healthStatus ||
                        resource.healthStatus === 'Healthy'),
                    name + ' is not ready',
                  );
                }
                for (const [key, name] of Object.entries(profile))
                  assert(
                    inspect(containers[key]).State.Running,
                    name + ' is not running',
                  );
              },
              async stop(resource) {
                verifyOwnership();
                if (processes.includes(resource)) {
                  aspire(['resource', resource, 'stop'], env);
                  await until(
                    resource + ' stopped',
                    () => stopped(describe().get(resource)?.state),
                    30,
                  );
                } else {
                  authorize(containers[resource]);
                  docker(['stop', '-t', '12', containers[resource]]);
                  assert(
                    !inspect(containers[resource]).State.Running,
                    resource + ' did not stop',
                  );
                }
              },
              verifyStopped,
              async verifyNoClients({ immediate = false } = {}) {
                if (immediate)
                  assert(noClients(), 'unexpected source database client');
                else
                  await until('source database clients drained', noClients, 30);
              },
              async start(resource) {
                verifyOwnership();
                if (processes.includes(resource)) {
                  if (stopped(describe().get(resource)?.state))
                    aspire(['resource', resource, 'start'], env);
                } else {
                  authorize(containers[resource]);
                  if (!inspect(containers[resource]).State.Running)
                    docker(['start', containers[resource]]);
                }
              },
              async verifyResumed() {
                await until(
                  'source services resumed',
                  async () => {
                    const current = verifyOwnership();
                    if (
                      !health.every((name) => {
                        const r = current.get(name);
                        return (
                          r?.state === 'Running' &&
                          (!r.healthStatus || r.healthStatus === 'Healthy')
                        );
                      }) ||
                      !Object.values(containers).every(
                        (containerId) => inspect(containerId).State.Running,
                      ) ||
                      urlFor(current, 'merchant-api') !== urls.api
                    )
                      return false;
                    for (const url of [
                      urls.api + '/health/ready',
                      urlFor(current, 'merchant-worker') + '/health/ready',
                      urls.dagster + '/server_info',
                      urls.metabase + '/api/health',
                    ]) {
                      try {
                        if (
                          !(
                            await fetch(url, {
                              signal: AbortSignal.timeout(2500),
                            })
                          ).ok
                        )
                          return false;
                      } catch {
                        return false;
                      }
                    }
                    return true;
                  },
                  120,
                );
              },
            },
            action,
          );
        },
        async restartApi() {
          assert(
            pendingReplay && gate,
            'restart requires the isolated relay fixture',
          );
          assert(
            (await lstat(resolve(root, '.git'))).isFile(),
            'dedicated worktree required',
          );
          const authorizeSession = () => {
            verifySession(sessions());
            authorize(containers.oltp);
            assert.equal(
              ownedContainer(describe().get('oltp-postgres')?.name ?? '', id)
                .Id,
              containers.oltp,
              'fixture PostgreSQL changed',
            );
          };
          authorizeSession();
          assert.equal(describe().get('merchant-api')?.state, 'Running');
          aspire(['resource', 'merchant-api', 'stop'], env);
          await until(
            'merchant API stopped',
            () =>
              ['Stopped', 'Exited', 'Finished'].includes(
                describe().get('merchant-api')?.state,
              ),
            30,
          );
          authorizeSession();
          aspire(['resource', 'merchant-api', 'start'], env);
          await until(
            'merchant API restarted',
            () => {
              const resources = describe();
              const api = resources.get('merchant-api');
              return (
                api?.state === 'Running' &&
                (!api.healthStatus || api.healthStatus === 'Healthy') &&
                urlFor(resources, 'merchant-api') === urls.api
              );
            },
            90,
          );
          authorizeSession();
        },
        async restoreWithServicesStopped(action) {
          const scoped = consumers.map((name) => containers[name]);
          for (const containerId of scoped) authorize(containerId);
          docker(['stop', '-t', '12', ...scoped]);
          assert(
            scoped.every((containerId) => !inspect(containerId).State.Running),
            'metadata consumers did not stop',
          );
          try {
            await action();
          } finally {
            for (const key of [
              'dagsterCode',
              'dagsterDaemon',
              'dagsterWeb',
              'metabase',
            ]) {
              authorize(containers[key]);
              docker(['start', containers[key]]);
            }
          }
          await until(
            'restored service health',
            async () => {
              for (const url of [
                urls.api + '/health/ready',
                urls.dagster + '/server_info',
                urls.metabase + '/api/health',
              ]) {
                try {
                  if (
                    !(await fetch(url, { signal: AbortSignal.timeout(2500) }))
                      .ok
                  )
                    return false;
                } catch {
                  return false;
                }
              }
              return true;
            },
            100,
          );
        },
      };
    },
    async reset(confirmation) {
      assert(
        confirmation === id && launched,
        'refusing reset without the owned run confirmation',
      );
      await this.cleanup();
    },
    async cleanup() {
      try {
        if (launched) {
          for (const containerId of ownedIds()) {
            try {
              record(ownedContainer(containerId, id));
            } catch (error) {
              if (ownedIds().includes(containerId)) throw error;
            }
          }
          const current = sessions();
          if (current.length) {
            verifySession(current);
            aspire(['stop'], env);
            await until(
              'owned AppHost stopped',
              () => sessions().length === 0,
              30,
            );
          }
          try {
            await until(
              'owned Docker containers removed',
              () => ownedIds().length === 0,
              25,
            );
          } catch {
            for (const containerId of ownedIds()) {
              try {
                record(ownedContainer(containerId, id));
                docker(['container', 'rm', '--force', containerId]);
              } catch (error) {
                if (ownedIds().includes(containerId)) throw error;
              }
            }
          }
          assert.equal(
            ownedIds().length,
            0,
            'owned containers remain after reset',
          );
          launched = false;
        }
        for (const name of volumes) {
          await until(
            'owned volume cleanup',
            () => {
              const existing = docker([
                'volume',
                'ls',
                '--filter',
                'name=' + name,
                '--format',
                '{{.Name}}',
              ]).split(/\r?\n/u);
              return (
                !existing.includes(name) ||
                (execute('docker', ['volume', 'rm', name], { timeout: 12000 })
                  .status === 0 &&
                  !docker([
                    'volume',
                    'ls',
                    '--filter',
                    'name=' + name,
                    '--format',
                    '{{.Name}}',
                  ])
                    .split(/\r?\n/u)
                    .includes(name))
              );
            },
            40,
          );
        }
      } finally {
        await gate?.close();
        gate = undefined;
      }
    },
  };
}
