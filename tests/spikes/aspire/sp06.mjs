const assert = (await import('node:assert/strict')).default;
const { spawnSync } = await import('node:child_process');
const { randomBytes } = await import('node:crypto');
const { createConnection } = await import('node:net');
const { createInterface } = await import('node:readline');
const { setTimeout: delay } = await import('node:timers/promises');
const { config, expect, request } =
  await import('../../../infra/object-storage/s3.mjs');
const profile = process.argv[2] ?? 'core';
assert(['core', 'full'].includes(profile), 'expected core or full');
const token = () => randomBytes(16).toString('hex');
const apphost = 'infra/apphost/apphost.mts';
const volume = `mec-rustfs-sp06-${token()}`;
const env = {
  ...process.env,
  APP_PROFILE: profile,
  MEC_S3_VOLUME: volume,
  MEC_S3_APP_SECRET: token(),
  MEC_RESET_DELIVERY_KEY: randomBytes(32).toString('hex'),
};
function run(bin, args, environment = env) {
  const result = spawnSync(bin, args, {
    env: environment,
    encoding: 'utf8',
    timeout: 360000,
    windowsHide: true,
  });
  assert.equal(
    result.status,
    0,
    `${bin} ${args.slice(0, 2).join(' ')} failed (${result.error?.code ?? result.status})`,
  );
  return result.stdout.trim();
}
const flags = ['--apphost', apphost, '--non-interactive', '--nologo'];
const volumes = new Set([volume]);
const aspire = (...args) => run('aspire', [...args, ...flags]);
const describe = () =>
  JSON.parse(aspire('describe', '--format', 'Json')).resources;
async function until(label, action, seconds = 30) {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    const result = await action();
    if (result) return result;
    await delay(500);
  }
  throw new Error(`${label} timed out`);
}
const core = [
  'admin',
  'mailpit',
  'merchant-api',
  'merchant-worker',
  'object-storage',
  'oltp-postgres',
  'redis',
  'storefront',
];
const full = [
  'analytics-postgres',
  'dagster-code',
  'dagster-daemon',
  'dagster-web',
  'metabase',
];
let owned = false;
async function start() {
  const begin = Date.now();
  owned = true;
  aspire('run', '--detach', '--isolated', '--no-build', '--format', 'Json');
  const health = profile === 'full' ? [...core, ...full] : core;
  const jobs =
    profile === 'full'
      ? [
          'oltp-init',
          'merchant-migrate',
          'object-storage-init',
          'analytics-init',
        ]
      : ['oltp-init', 'merchant-migrate', 'object-storage-init'];
  const list = await until(
    `${profile} readiness`,
    () => {
      const resources = describe();
      const failed = resources.find(
        (r) =>
          [...health, ...jobs].includes(r.displayName) &&
          ['Exited', 'FailedToStart', 'Failed'].includes(r.state),
      );
      if (failed) {
        const log = spawnSync('docker', ['logs', '--tail', '24', failed.name], {
          encoding: 'utf8',
          windowsHide: true,
        });
        const diagnostics = (log.stdout + log.stderr).match(
          /No space left on device|address already in use|Permission denied|ModuleNotFoundError|DagsterInvalidConfigError|Connection refused|could not translate host name|is not a valid Arg|unrecognized arguments|executable file not found/g,
        );
        throw new Error(
          failed.displayName +
            ' entered ' +
            failed.state +
            (diagnostics
              ? ' (' + [...new Set(diagnostics)].join(', ') + ')'
              : ''),
        );
      }
      const ready = health.every((name) =>
        resources.some(
          (r) =>
            r.displayName === name &&
            r.state === 'Running' &&
            (!r.healthStatus || r.healthStatus === 'Healthy'),
        ),
      );
      return ready &&
        jobs.every((name) =>
          resources.some(
            (r) => r.displayName === name && r.state === 'Finished',
          ),
        )
        ? resources
        : null;
    },
    240,
  );
  const resources = Object.fromEntries(list.map((r) => [r.displayName, r]));
  assert(
    !Object.keys(resources).some((name) => /gateway/i.test(name)),
    'unexpected gateway resource',
  );
  if (profile === 'core')
    assert(
      full.every((name) => !resources[name]),
      'full resources leaked into core',
    );
  for (const { urls, resourceType, name } of list) {
    for (const { url } of urls)
      assert(
        ['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname),
        'non-loopback resource endpoint',
      );
    if (resourceType !== 'Container') continue;
    const mounts = JSON.parse(
      run('docker', ['inspect', '--format', '{{json .Mounts}}', name]),
    );
    for (const mount of mounts) {
      if (mount.Type === 'volume' && /^[a-f0-9]{64}$/.test(mount.Name))
        volumes.add(mount.Name);
    }
    const ports = run('docker', ['port', name]);
    for (const entry of ports.split('\n').filter(Boolean))
      assert.match(entry, /-> (127\.0\.0\.1|\[::1\]):\d+$/);
  }
  console.log(
    `${profile} ready in ${((Date.now() - begin) / 1000).toFixed(1)}s; ${health.length} services and ${jobs.length} completed jobs; loopback only`,
  );
  return resources;
}
function stop() {
  aspire('stop');
  owned = false;
}
function storageEnv(resources) {
  return {
    ...env,
    S3_ENDPOINT: resources['object-storage'].urls.find(
      ({ name }) => name === 's3',
    ).url,
    S3_BUCKET: 'mec-media',
    S3_ACCESS_KEY: 'mec-media-app',
    S3_SECRET_KEY: env.MEC_S3_APP_SECRET,
  };
}
async function verifyTrace(resources) {
  const trace = token();
  const canary = `sp06-${token()}`;
  const api = resources['merchant-api'].urls[0].url;
  const response = await fetch(`${api}/health/live?probe=${canary}`, {
    headers: {
      traceparent: `00-${trace}-${token().slice(0, 16)}-01`,
      authorization: `Bearer ${canary}`,
      tracestate: `probe=${canary}`,
      cookie: `probe=${canary}`,
    },
  });
  assert.equal(response.status, 200);
  await until(
    'Aspire OTLP span',
    () => {
      const spans = aspire(
        'otel',
        'spans',
        '--trace-id',
        trace,
        '--format',
        'Json',
      );
      assert(!spans.includes(canary), 'synthetic secret leaked into telemetry');
      return spans.includes('HTTP GET');
    },
    35,
  );
  console.log(
    'Aspire OTLP received the health span; query, Authorization and cookie canary absent',
  );
}
function verifyStorage(resources) {
  const source = storageEnv(resources);
  const container = resources['object-storage'].name;
  const actual = JSON.parse(
    run('docker', ['inspect', '--format', '{{json .Config.Env}}', container]),
  );
  const rootKeys = Object.fromEntries(
    actual
      .filter((entry) => /^RUSTFS_(ACCESS|SECRET)_KEY=/.test(entry))
      .map((entry) => {
        const separator = entry.indexOf('=');
        return [entry.slice(0, separator), entry.slice(separator + 1)];
      }),
  );
  const registry = resources['merchant-api'].environment;
  for (const key of ['RUSTFS_ACCESS_KEY', 'RUSTFS_SECRET_KEY'])
    assert(
      !Object.hasOwn(registry, key),
      'bootstrap credential injected into merchant API',
    );
  assert.equal(registry.S3_ENDPOINT, source.S3_ENDPOINT);
  console.log(
    run(process.execPath, ['infra/object-storage/fixture.mjs'], {
      ...source,
      ...rootKeys,
    }),
  );
}
async function verifyMailpit({ urls }) {
  const smtp = new URL(urls.find(({ name }) => name === 'smtp').url);
  const http = urls.find(({ name }) => name === 'http').url;
  const subject = 'g3-smoke-' + token();
  const socket = createConnection({
    host: '127.0.0.1',
    port: Number(smtp.port),
  });
  socket.setTimeout(5000, () =>
    socket.destroy(new Error('Mailpit SMTP timed out')),
  );
  const replies = createInterface({ input: socket, crlfDelay: Infinity });
  const lines = replies[Symbol.asyncIterator]();
  async function reply(expected) {
    for (;;) {
      const { value, done } = await lines.next();
      assert(!done, 'Mailpit closed SMTP before replying');
      assert.equal(
        Number(value.slice(0, 3)),
        expected,
        'unexpected Mailpit SMTP status',
      );
      if (value[3] !== '-') return;
    }
  }
  try {
    await reply(220);
    for (const [command, status] of [
      ['EHLO local.invalid', 250],
      ['MAIL FROM:<sender@local.invalid>', 250],
      ['RCPT TO:<recipient@local.invalid>', 250],
      ['DATA', 354],
      ['Subject: ' + subject + '\r\n\r\nG3 synthetic smoke\r\n.', 250],
      ['QUIT', 221],
    ]) {
      socket.write(command + '\r\n');
      await reply(status);
    }
  } finally {
    replies.close();
    socket.destroy();
  }
  await until(
    'Mailpit SMTP delivery',
    async () => {
      const response = await fetch(http + '/api/v1/messages', {
        signal: AbortSignal.timeout(3000),
      });
      return (
        response.ok &&
        (await response.json()).messages.some(
          (message) => message.Subject === subject,
        )
      );
    },
    15,
  );
  console.log('Mailpit received the synthetic SMTP message');
}

async function verifyFull(resources) {
  const code = resources['dagster-code'].name;
  const daemon = resources['dagster-daemon'].name;
  const web = resources['dagster-web'].urls[0].url;
  await until(
    'Dagster gRPC location',
    async () => {
      const response = await fetch(`${web}/graphql`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          query:
            '{ repositoriesOrError { ... on RepositoryConnection { nodes { pipelines { name } } } } }',
        }),
      });
      return (
        response.ok && (await response.text()).includes('synthetic_runtime_job')
      );
    },
    85,
  );
  run('docker', [
    'exec',
    code,
    'python',
    '-c',
    'import os, psycopg; keys=("SOURCE_READONLY_DATABASE_URL","ANALYTICS_DATABASE_URL"); roles=("merchant_extractor","analytics_loader"); assert all(psycopg.connect(os.environ[k], connect_timeout=5).execute("select current_user").fetchone() == (r,) for k, r in zip(keys, roles))',
  ]);
  run('docker', [
    'exec',
    code,
    'dagster',
    'job',
    'execute',
    '-m',
    'mec_elt.definitions',
    '-j',
    'synthetic_runtime_job',
  ]);
  run('docker', [
    'exec',
    daemon,
    'python',
    '-c',
    'from dagster import DagsterInstance; assert any(r.job_name == "synthetic_runtime_job" and r.status.value == "SUCCESS" for r in DagsterInstance.get().get_runs())',
  ]);
  const bi = resources.metabase.urls[0].url;
  assert.equal((await fetch(`${bi}/api/database`)).status, 401);
  console.log(
    'Dagster located the synthetic job over gRPC, reached both restricted DB roles and shared a successful run with the daemon; anonymous Metabase metadata denied',
  );
}
const earlier = spawnSync(
  'aspire',
  ['describe', '--format', 'Json', ...flags],
  { env, encoding: 'utf8', timeout: 20000, windowsHide: true },
);
assert.match(
  earlier.stdout + earlier.stderr,
  /No AppHost is currently running/,
  'expected no existing AppHost for this checkout',
);
try {
  const resources = await start();
  verifyStorage(resources);
  await verifyTrace(resources);
  await verifyMailpit(resources.mailpit);
  if (profile === 'full') await verifyFull(resources);
  const bytes = randomBytes(1091);
  const path = `/mec-media/sp06-restart-${token()}`;
  const storage = config(storageEnv(resources));
  await expect(
    await request(storage, 'PUT', path, { body: bytes }),
    [200],
    'put before restart',
  );
  stop();
  await until(
    'old RustFS container stopped',
    () =>
      !run('docker', [
        'ps',
        '-q',
        '--filter',
        `name=${resources['object-storage'].name}`,
      ]),
  );
  env.MEC_S3_APP_SECRET = token();
  const restarted = config(storageEnv(await start()));
  await expect(
    await request({ ...restarted, secret: storage.secret }, 'GET', path),
    [403],
    'old scoped key revoked',
  );
  const restored = await expect(
    await request(restarted, 'GET', path),
    [200],
    'get after restart',
  );
  assert.deepEqual(Buffer.from(await restored.arrayBuffer()), bytes);
  await expect(
    await request(restarted, 'DELETE', path),
    [204],
    'delete restart fixture',
  );
  console.log(
    profile +
      ' stop/start preserved scoped object bytes and rotated the app secret',
  );
} finally {
  if (owned) stop();
  for (const name of volumes) {
    await until(`disposable volume cleanup (${name})`, () => {
      const remaining = run('docker', [
        'volume',
        'ls',
        '--filter',
        `name=${name}`,
        '--format',
        '{{.Name}}',
      ]);
      if (!remaining.split('\n').includes(name)) return true;
      return (
        spawnSync('docker', ['volume', 'rm', name], {
          stdio: 'ignore',
          timeout: 10000,
          windowsHide: true,
        }).status === 0
      );
    });
  }
}
