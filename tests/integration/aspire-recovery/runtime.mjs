import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { createGate } from './gate.mjs';
import { withQuiescedSource } from './quiescence.mjs';
import {
  assertMatchingVolumeSeal,
  assertVolumeSeal,
  captureVolumeSeal,
  requirePilotScannerImage,
} from './volume-seal.mjs';
import lock from '../../../infra/versions.lock.json' with { type: 'json' };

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

async function startupCheckpoint(signal, permit) {
  if (permit) await permit();
  else if (signal) await nextTurn();
  signal?.throwIfAborted();
}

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

export function preflightPilotScanner() {
  requirePilotScannerImage(
    (image) => execute('docker', ['image', 'inspect', image]).status === 0,
  );
}

export function preflightPilotResume() {
  const image =
    lock.images.postgres.repository + '@' + lock.images.postgres.digest;
  assert(
    execute('docker', ['image', 'inspect', image]).status === 0,
    'Pinned PostgreSQL image must be present locally before pilot resume; retained state has not been changed',
  );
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
      { cause: r.error },
    );
  }
  return options?.encoding === null ? r.stdout : r.stdout.trim();
}

const docker = (args, options) => result('docker', args, options);
const aspire = (args, env) =>
  result('aspire', [...args, ...flags], { env, timeout: 240000 });

async function until(label, action, seconds, signal) {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    const value = await action();
    signal?.throwIfAborted();
    if (value) return value;
    await delay(600, undefined, { signal });
  }
  throw new Error(label + ' timed out');
}

function inspect(id) {
  return JSON.parse(docker(['container', 'inspect', id]))[0];
}

function inspectOwnedContainer(name, runId, inspectContainer = inspect) {
  assert(/^[a-z0-9-]+$/u.test(name), 'expected an Aspire container resource');
  const container = inspectContainer(name);
  assert(/^[a-f0-9]{64}$/u.test(container.Id), 'expected Docker container ID');
  assert(
    container.Config.Labels?.[ownerLabel] === runId,
    'container belongs to a different recovery run',
  );
  return container;
}
export function assertPilotVolume(volume, name, role, owner) {
  assert(volume && volume.Name === name, 'wrong or missing pilot volume');
  assert.equal(volume.Driver, 'local', 'unexpected pilot volume driver');
  assert(
    !volume.Options || Object.keys(volume.Options).length === 0,
    'unexpected pilot volume options',
  );
  assert.equal(
    volume.Labels?.['com.mec.pilot-owner'],
    owner,
    'foreign pilot volume',
  );
  assert.equal(
    volume.Labels?.['com.mec.pilot-role'],
    role,
    'wrong pilot volume role',
  );
}

export function assertPilotGuardAttachments(attached, guard) {
  assert.deepEqual(
    attached,
    [guard],
    'pilot volume attached to another container',
  );
}

export function releasePilotGuard({
  guard,
  guardToken,
  pilotVolumes,
  writable,
  inspectGuard,
  verifyVolume,
  attachedTo,
  remove,
}) {
  const container = inspectGuard(guard);
  assert.equal(container.Config.Labels?.['com.mec.pilot-guard'], guardToken);
  assert(!container.State.Running, 'pilot guard must be stopped');
  for (const [role, name] of Object.entries(pilotVolumes)) {
    assert(
      container.Mounts.some(
        (mount) =>
          mount.Type === 'volume' &&
          mount.Name === name &&
          mount.Destination === '/guard/' + role &&
          mount.RW === writable,
      ),
      'wrong pilot guard mount',
    );
    verifyVolume(name, role);
    assertPilotGuardAttachments(attachedTo(name), guard);
  }
  remove(guard);
}

export function assertRestorablePilotSeal({
  verifiedSeal,
  cleanupSucceeded,
  launchAttempted,
  launched,
  launchUncertain,
  guard,
  scannerUncertain,
}) {
  assert(
    verifiedSeal &&
      cleanupSucceeded &&
      !launchAttempted &&
      !launched &&
      !launchUncertain &&
      !guard &&
      !scannerUncertain,
    'pilot seal cannot be restored without verified unstarted cleanup',
  );
  return verifiedSeal;
}

export function assertPilotVolumesDetached(pilotVolumes, attachedTo) {
  for (const name of Object.values(pilotVolumes))
    assert.equal(
      attachedTo(name).length,
      0,
      'pilot volume remains attached after cleanup',
    );
}

export function pilotVolumeMarkerCommand(
  pilotVolumes,
  owner,
  image,
  fresh,
  ready,
) {
  const roles = Object.keys(pilotVolumes);
  const checks = roles.map((role) =>
    fresh
      ? `entries=$(find /guard/${role} -mindepth 1 -print -quit) && test -z "$entries"`
      : `test -f /guard/${role}/.mec-pilot-owner && test "$(cat /guard/${role}/.mec-pilot-owner)" = "$1:${role}"`,
  );
  if (ready === 'check')
    checks.push(
      ...roles.map(
        (role) =>
          `test -f /guard/${role}/.mec-pilot-ready && test "$(cat /guard/${role}/.mec-pilot-ready)" = "$1:${role}"`,
      ),
    );
  if (ready === 'write')
    checks.push(
      ...roles.map((role) => `test ! -e /guard/${role}/.mec-pilot-ready`),
    );
  const writes = fresh
    ? // RustFS 1.0.7's pinned image owns its /data directory as 10001:10001, mode 750.
      roles.flatMap((role) => [
        `printf '%s:%s\\n' "$1" '${role}' > /guard/${role}/.mec-pilot-owner`,
        ...(role === 'storage'
          ? ['chown 10001:10001 /guard/storage', 'chmod 750 /guard/storage']
          : []),
      ])
    : ready === 'write'
      ? roles.map(
          (role) =>
            `printf '%s:%s\\n' "$1" '${role}' > /guard/${role}/.mec-pilot-ready`,
        )
      : [];
  return [
    'run',
    '--pull=never',
    '--rm',
    '--network',
    'none',
    '--entrypoint',
    'sh',
    ...Object.entries(pilotVolumes).flatMap(([role, name]) => [
      '--mount',
      `type=volume,src=${name},dst=/guard/${role},volume-nocopy${fresh || ready === 'write' ? '' : ',readonly'}`,
    ]),
    image,
    '-c',
    [...checks, ...writes].join(' && '),
    'sh',
    owner,
  ];
}

export function destroyPresentPilotVolumes(
  pilotVolumes,
  existing,
  verify,
  attachedTo,
  verifyContents,
  remove,
) {
  const present = Object.entries(pilotVolumes).filter(([, name]) =>
    existing.has(name),
  );
  for (const [role, name] of present) {
    verify(name, role);
    assert.equal(attachedTo(name).length, 0, 'pilot volume is attached');
  }
  if (present.length) verifyContents(Object.fromEntries(present));
  for (const [role, name] of present) {
    verify(name, role);
    assert.equal(attachedTo(name).length, 0, 'pilot volume is attached');
    remove(name);
  }
}
export function assertPilotContentTrusted(
  pilot,
  action,
  present = [],
  verified = false,
) {
  if (action === 'start' && pilot?.fresh === false && !verified)
    throw new Error(
      'Pilot resume disabled: retained volume contents cannot be authenticated safely; preserve the volumes for forensic recovery',
    );
  if (action === 'destroy' && present.length > 0)
    throw new Error(
      'Pilot destruction disabled: retained volume contents cannot be authenticated safely; preserve the volumes for forensic recovery',
    );
}

export function assertPilotCleanupSafe(pilot, graceful) {
  assert(
    !pilot || graceful,
    'pilot graph did not stop gracefully; preserve the volumes and retain the pilot lock for recovery',
  );
}

export function assertReconciledPilotSession(current, owned, described) {
  assert(
    current.length === 1 &&
      Number.isSafeInteger(current[0].appHostPid) &&
      current[0].appHostPid > 0 &&
      Number.isSafeInteger(current[0].cliPid) &&
      current[0].cliPid > 0,
    'cannot reconcile an unverified detached Aspire session',
  );
  assert(
    described.length > 0 && described.every((id) => owned.includes(id)),
    'cannot reconcile an Aspire session without owned graph evidence',
  );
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
  diagnostics,
  pilot,
  commandExecute = execute,
  commandDocker = docker,
  commandAspire = aspire,
  commandResult = result,
} = {}) {
  const execute = commandExecute;
  const docker = commandDocker;
  const aspire = commandAspire;
  const result = commandResult;
  const inspect = (id) => JSON.parse(docker(['container', 'inspect', id]))[0];
  const ownedContainer = (name, runId) =>
    inspectOwnedContainer(name, runId, inspect);
  if (pilot !== undefined) {
    assert(pilot && typeof pilot === 'object', 'invalid pilot configuration');
    assert(typeof pilot.fresh === 'boolean', 'pilot fresh must be explicit');
    assert(/^[0-9a-f]{32}$/u.test(pilot.owner), 'invalid pilot owner');
    for (const key of [
      'adminPassword',
      'customerHmacKey',
      'appSecret',
      'mockWriter',
      'mockReader',
    ])
      assert(/^[0-9a-f]{64}$/u.test(pilot[key]), 'invalid pilot ' + key);
    assert(!pendingReplay, 'pilot cannot use the recovery relay');
  }
  adminPassword = pilot?.adminPassword ?? adminPassword;
  assert(/^[0-9a-f]{64}$/u.test(adminPassword), 'invalid pilot Admin password');
  const id = pilot?.owner ?? token();
  const volume = pilot ? 'mec-rustfs-pilot-' + id : 'mec-rustfs-recovery-' + id;
  const pilotVolumes = pilot
    ? {
        storage: volume,
        oltp: 'mec-postgres-pilot-' + id,
        analytics: 'mec-analytics-pilot-' + id,
      }
    : {};
  const appSecret = pilot?.appSecret ?? token();
  const env = {
    ...process.env,
    APP_PROFILE: 'full',
    MEC_S3_VOLUME: volume,
    MEC_S3_APP_SECRET: appSecret,
    MEC_RESET_DELIVERY_KEY: randomBytes(32).toString('hex'),
    MEC_DEMO_ADMIN_PASSWORD: adminPassword,
    MEC_DEMO_MOCK_SESSION_WRITER:
      pilot?.mockWriter ?? randomBytes(32).toString('hex'),
    MEC_DEMO_MOCK_TRANSACTION_READER:
      pilot?.mockReader ?? randomBytes(32).toString('hex'),
    MEC_RECOVERY_RUN_ID: id,
    ...(diagnostics ? { MEC_PILOT_DIAGNOSTICS_ENABLED: '1' } : {}),
    MEC_PILOT_OWNER: pilot?.owner,
    MEC_PILOT_RESUME: pilot ? (pilot.fresh ? '0' : '1') : undefined,
    MEC_PILOT_SECRET: pilot?.appSecret,
    ...(pilot ? { MEC_RECOVERY_GATE_ORIGIN: undefined } : {}),
    ...((pilot?.customerHmacKey ?? customerHmacKey)
      ? { MEC_CUSTOMER_HMAC_KEY: pilot?.customerHmacKey ?? customerHmacKey }
      : {}),
  };
  const preexisting = new Set(
    docker(['volume', 'ls', '--format', '{{.Name}}']).split(/\r?\n/u),
  );
  if (!pilot)
    assert(!preexisting.has(volume), 'recovery volume already exists');
  const volumes = new Set();
  let guard;
  let guardWritable = false;
  let guardCreateUncertain = false;
  let markerUncertain = false;
  let verifiedSeal;
  let cleanupSucceeded = false;
  let scannerUncertain = false;
  const onScannerUncertain = () => {
    scannerUncertain = true;
  };
  let startSucceeded = false;
  let launchAttempted = false;
  const guardToken = token();
  function verifyPilotVolume(name, role) {
    const inspected = JSON.parse(docker(['volume', 'inspect', name]))[0];
    assertPilotVolume(inspected, name, role, id);
    return inspected;
  }
  function attachedTo(name) {
    return docker([
      'container',
      'ls',
      '-aq',
      '--no-trunc',
      '--filter',
      'volume=' + name,
    ])
      .split(/\r?\n/u)
      .filter(Boolean);
  }
  function writePilotMarkers(targets, image, fresh, ready) {
    const markerToken = token();
    const name = 'mec-pilot-marker-' + markerToken;
    const args = pilotVolumeMarkerCommand(targets, id, image, fresh, ready);
    args.splice(
      1,
      0,
      '--name',
      name,
      '--label',
      'com.mec.pilot-owner=' + id,
      '--label',
      'com.mec.pilot-marker=' + markerToken,
    );
    markerUncertain = true;
    try {
      docker(args);
      assert.equal(
        docker([
          'container',
          'ls',
          '-aq',
          '--no-trunc',
          '--filter',
          'name=^/' + name + '$',
        ]),
        '',
        'pilot marker container remains attached',
      );
      markerUncertain = false;
    } catch (cause) {
      throw new Error(
        `Pilot marker write uncertain; preserve all volumes, guards and locks for forensic recovery; marker name ${name}`,
        { cause },
      );
    }
  }

  async function preparePilotVolumes(signal, permit) {
    if (!pilot) return;
    const image =
      lock.images.postgres.repository + '@' + lock.images.postgres.digest;
    if (execute('docker', ['image', 'inspect', image]).status !== 0) {
      if (!pilot.fresh)
        throw new Error(
          'Pinned PostgreSQL image must be present locally for pilot resume',
        );
      await startupCheckpoint(signal, permit);
      docker(['pull', image], { timeout: 240000 });
    }
    for (const [role, name] of Object.entries(pilotVolumes)) {
      assert.equal(
        preexisting.has(name),
        !pilot.fresh,
        pilot.fresh
          ? 'refusing pre-existing pilot volume; preserve all volumes and consult the recovery runbook forensic procedure'
          : 'missing pilot volume; preserve all volumes and consult the recovery runbook forensic procedure',
      );
      await startupCheckpoint(signal, permit);
      if (pilot.fresh)
        docker([
          'volume',
          'create',
          '--label',
          'com.mec.pilot-owner=' + id,
          '--label',
          'com.mec.pilot-role=' + role,
          name,
        ]);
      verifyPilotVolume(name, role);
      assert.equal(
        attachedTo(name).length,
        0,
        'pilot volume already attached to a container',
      );
      if (pilot.fresh) {
        await startupCheckpoint(signal, permit);
        writePilotMarkers({ [role]: name }, image, true);
      }
    }
    await makePilotGuard(image, signal, permit);
  }

  async function makePilotGuard(image, signal, permit) {
    const name = 'mec-pilot-guard-' + guardToken;
    await startupCheckpoint(signal, permit);
    guardWritable = pilot.fresh && !startSucceeded;
    guardCreateUncertain = true;
    try {
      guard = docker([
        'container',
        'create',
        '--name',
        name,
        '--pull=never',
        '--label',
        'com.mec.pilot-guard=' + guardToken,
        '--mount',
        'type=tmpfs,dst=/var/lib/postgresql/data',
        ...Object.entries(pilotVolumes).flatMap(([role, volumeName]) => [
          '--mount',
          `type=volume,src=${volumeName},dst=/guard/${role},volume-nocopy${guardWritable ? '' : ',readonly'}`,
        ]),
        image,
      ]);
      assert(/^[a-f0-9]{64}$/u.test(guard), 'invalid pilot guard container');
    } catch (cause) {
      let observed = 'unavailable';
      try {
        const candidate = inspect(name);
        observed =
          candidate.Config.Labels?.['com.mec.pilot-guard'] === guardToken
            ? 'owned guard observed'
            : 'foreign guard observed';
      } catch {
        // Absence is not proof: the daemon may still complete the create.
      }
      throw new Error(
        `Pilot guard creation uncertain (${observed}); preserve all volumes and locks for forensic recovery; guard name ${name}`,
        { cause },
      );
    }
    const container = inspect(guard);
    assert.equal(container.Config.Labels?.['com.mec.pilot-guard'], guardToken);
    assert(!container.State.Running, 'pilot guard must be stopped');
    for (const [role, name] of Object.entries(pilotVolumes)) {
      assert(
        container.Mounts.some(
          (mount) =>
            mount.Type === 'volume' &&
            mount.Name === name &&
            mount.Destination === '/guard/' + role &&
            mount.RW === guardWritable,
        ),
        'wrong pilot guard mount',
      );
      verifyPilotVolume(name, role);
      assertPilotGuardAttachments(attachedTo(name), guard);
    }
    guardCreateUncertain = false;
    await startupCheckpoint(signal, permit);
    try {
      docker(
        pilotVolumeMarkerCommand(
          pilotVolumes,
          id,
          image,
          false,
          pilot.fresh ? undefined : 'check',
        ),
      );
    } catch (cause) {
      throw new Error(
        'Pilot volume ownership or readiness cannot be proven. Preserve all volumes and the pilot directory; consult the recovery runbook forensic procedure. Do not add markers or adopt volumes.',
        { cause },
      );
    }
    for (const name of Object.values(pilotVolumes))
      assertPilotGuardAttachments(attachedTo(name), guard);
  }

  function removePilotGuard() {
    releasePilotGuard({
      guard,
      guardToken,
      pilotVolumes,
      writable: guardWritable,
      inspectGuard: inspect,
      verifyVolume: verifyPilotVolume,
      attachedTo,
      remove: (id) => docker(['container', 'rm', id]),
    });
    guard = undefined;
  }

  const describe = () =>
    new Map(
      JSON.parse(aspire(['describe', '--format', 'Json'], env)).resources.map(
        (r) => [r.displayName, r],
      ),
    );
  let launched = false;
  let launchUncertain = false;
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
        mount.Name === volume ||
          Object.values(pilotVolumes).includes(mount.Name) ||
          /^[a-f0-9]{64}$/u.test(mount.Name),
        'unexpected volume name',
      );
      if (!Object.values(pilotVolumes).includes(mount.Name))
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
      if (pilot && Object.hasOwn(pilotVolumes, key)) {
        const destination =
          key === 'storage' ? '/data' : '/var/lib/postgresql/data';
        const mounts = container.Mounts.filter(
          (mount) => mount.Destination === destination,
        );
        assert.equal(mounts.length, 1, 'wrong pilot mount count');
        assert(
          mounts[0].Type === 'volume' && mounts[0].Name === pilotVolumes[key],
          'wrong pilot volume mount',
        );
        verifyPilotVolume(pilotVolumes[key], key);
      }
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

  function reconcileLaunch() {
    const current = sessions();
    const owned = ownedIds();
    if (current.length !== 1) {
      assertReconciledPilotSession(current, owned, []);
    }
    const resources = describe();
    const described = Object.values(profile)
      .map((name) => resources.get(name))
      .filter((resource) => resource?.state === 'Running')
      .map((resource) => ownedContainer(resource.name, id).Id);
    assertReconciledPilotSession(current, owned, described);
    session = current[0];
    verifySession(sessions());
    launchUncertain = false;
  }

  return {
    id,
    get launchAttempted() {
      return launched;
    },
    async start({ signal, permit } = {}) {
      signal?.throwIfAborted();
      assert(
        !scannerUncertain,
        'pilot scanner termination or detachment is uncertain; retain all guards and locks for forensic recovery',
      );
      assert(
        !guardCreateUncertain,
        'pilot guard creation is uncertain; retain all guards and locks for forensic recovery',
      );
      assert(
        !markerUncertain,
        'pilot marker creation or termination is uncertain; retain all guards and locks for forensic recovery',
      );
      cleanupSucceeded = false;
      startSucceeded = false;
      assertPilotContentTrusted(pilot, 'start', [], Boolean(verifiedSeal));
      if (pilot)
        requirePilotScannerImage(
          (image) =>
            execute('docker', ['image', 'inspect', image]).status === 0,
        );
      if (pendingReplay) {
        await startupCheckpoint(signal, permit);
        gate = await createGate();
        env.MEC_RECOVERY_GATE_ORIGIN = gate.origin;
        signal?.throwIfAborted();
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
      signal?.throwIfAborted();
      await startupCheckpoint(signal, permit);
      if (!guard) await preparePilotVolumes(signal, permit);
      await startupCheckpoint(signal, permit);
      if (pilot && !pilot.fresh) {
        const expectedSeal = verifiedSeal;
        verifiedSeal = undefined;
        assertMatchingVolumeSeal(
          expectedSeal,
          await captureVolumeSeal({
            volumes: pilotVolumes,
            verifyIdentity: verifyPilotVolume,
            attachedTo,
            guard,
            key: pilot.customerHmacKey,
            owner: id,
            onScannerUncertain,
          }),
        );
        verifiedSeal = expectedSeal;
      }
      await startupCheckpoint(signal, permit);
      launched = true;
      launchUncertain = true;
      launchAttempted = true;
      const start = Date.now();
      let detached;
      try {
        detached = JSON.parse(
          aspire(
            ['run', '--detach', '--isolated', '--no-build', '--format', 'Json'],
            env,
          ),
        );
      } catch (error) {
        if (error.cause?.code === 'ENOENT') {
          launched = false;
          launchUncertain = false;
        }
        throw error;
      }
      assert(
        typeof detached.appHostPath === 'string' &&
          relative(resolve(root, apphost), detached.appHostPath) === '' &&
          Number.isSafeInteger(detached.appHostPid) &&
          Number.isSafeInteger(detached.cliPid),
        'run did not return a dedicated Aspire session',
      );
      session = detached;
      launchUncertain = false;
      signal?.throwIfAborted();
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
        signal,
      );
      signal?.throwIfAborted();
      assert(
        ![...resources.keys()].some((name) => /gateway/i.test(name)),
        'unexpected gateway resource',
      );
      const containers = capture(resources);
      await startupCheckpoint(signal, permit);
      if (pilot?.fresh) {
        const image =
          lock.images.postgres.repository + '@' + lock.images.postgres.digest;
        writePilotMarkers(pilotVolumes, image, false, 'write');
      }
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
      function validateDockerExec(args) {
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
      }
      function dispatchDockerExec(args, options) {
        if (!options?.captureOutput) return docker(args, options);
        const captured = execute('docker', args, options);
        assert.equal(captured.status, 0, 'Docker exec failed');
        return {
          stdout: captured.stdout ?? '',
          stderr: captured.stderr ?? '',
        };
      }
      startSucceeded = true;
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
          validateDockerExec(args);
          return dispatchDockerExec(args, options);
        },
        async dockerForward(
          args,
          options,
          { signal, permit, beforeDispatch } = {},
        ) {
          validateDockerExec(args);
          await startupCheckpoint(signal, permit);
          beforeDispatch?.();
          return dispatchDockerExec(args, options);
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
    async verifyPilotSeal(manifest, key) {
      verifiedSeal = undefined;
      assert(
        pilot && !pilot.fresh && !launched && !launchUncertain,
        'seal verification requires a stopped pilot resume',
      );
      assert(
        !scannerUncertain,
        'pilot scanner termination or detachment is uncertain; retain all guards and locks for forensic recovery',
      );
      assert(
        !guardCreateUncertain,
        'pilot guard creation is uncertain; retain all guards and locks for forensic recovery',
      );
      assert(
        !markerUncertain,
        'pilot marker creation or termination is uncertain; retain all guards and locks for forensic recovery',
      );
      assert(key === pilot.customerHmacKey, 'invalid pilot seal key');
      assertVolumeSeal(manifest);
      preflightPilotScanner();
      assert.equal(
        sessions().length,
        0,
        'pilot graph must be stopped before verification',
      );
      assert.equal(
        ownedIds().length,
        0,
        'pilot containers remain before verification',
      );
      verifiedSeal = undefined;
      if (!guard) await preparePilotVolumes();
      const actual = await captureVolumeSeal({
        volumes: pilotVolumes,
        verifyIdentity: verifyPilotVolume,
        attachedTo,
        guard,
        key,
        owner: id,
        onScannerUncertain,
      });
      assertMatchingVolumeSeal(manifest, actual);
      verifiedSeal = actual;
    },
    restoreUnstartedPilotSeal(key) {
      assert(
        pilot && !pilot.fresh && key === pilot.customerHmacKey,
        'invalid pilot seal restoration',
      );
      return assertRestorablePilotSeal({
        verifiedSeal,
        cleanupSucceeded,
        launchAttempted,
        launched,
        launchUncertain,
        guard,
        scannerUncertain,
      });
    },
    async sealPilotVolumes(key) {
      assert(
        pilot &&
          startSucceeded &&
          cleanupSucceeded &&
          !launched &&
          !launchUncertain &&
          !guard,
        'pilot graph must be successfully cleaned up before sealing',
      );
      assert(
        !scannerUncertain,
        'pilot scanner termination or detachment is uncertain; retain all guards and locks for forensic recovery',
      );
      assert(key === pilot.customerHmacKey, 'invalid pilot seal key');
      preflightPilotScanner();
      assert.equal(
        sessions().length,
        0,
        'pilot graph must be stopped before sealing',
      );
      assert.equal(
        ownedIds().length,
        0,
        'pilot containers remain before sealing',
      );
      for (const [role, name] of Object.entries(pilotVolumes)) {
        verifyPilotVolume(name, role);
        assert.equal(attachedTo(name).length, 0, 'pilot volume is attached');
      }
      const image =
        lock.images.postgres.repository + '@' + lock.images.postgres.digest;
      assert.equal(
        execute('docker', ['image', 'inspect', image]).status,
        0,
        'Pinned PostgreSQL image must be present locally for pilot sealing',
      );
      try {
        await makePilotGuard(image);
        return await captureVolumeSeal({
          volumes: pilotVolumes,
          verifyIdentity: verifyPilotVolume,
          attachedTo,
          guard,
          key,
          owner: id,
          onScannerUncertain,
        });
      } finally {
        if (
          guard &&
          !scannerUncertain &&
          !guardCreateUncertain &&
          !markerUncertain
        )
          removePilotGuard();
      }
    },
    async destroyPilot(confirmation) {
      assert(
        pilot && confirmation === id,
        'refusing pilot destruction without owner confirmation',
      );
      assert(
        !launched &&
          !guard &&
          !guardCreateUncertain &&
          !markerUncertain &&
          sessions().length === 0 &&
          ownedIds().length === 0,
        'pilot graph must be stopped before destruction',
      );
      const existing = new Set(
        docker(['volume', 'ls', '--format', '{{.Name}}'])
          .split(/\r?\n/u)
          .filter(Boolean),
      );
      assertPilotContentTrusted(
        pilot,
        'destroy',
        Object.values(pilotVolumes).filter((name) => existing.has(name)),
      );
      destroyPresentPilotVolumes(
        pilotVolumes,
        existing,
        verifyPilotVolume,
        attachedTo,
        (present) => {
          const image =
            lock.images.postgres.repository + '@' + lock.images.postgres.digest;
          if (execute('docker', ['image', 'inspect', image]).status !== 0)
            docker(['pull', image], { timeout: 240000 });
          docker(pilotVolumeMarkerCommand(present, id, image, false));
        },
        (name) => docker(['volume', 'rm', name]),
      );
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
        cleanupSucceeded = false;
        assert(
          !scannerUncertain,
          'pilot scanner termination or detachment is uncertain; retain all guards and locks for forensic recovery',
        );
        assert(
          !guardCreateUncertain,
          'pilot guard creation is uncertain; retain all guards and locks for forensic recovery',
        );
        assert(
          !markerUncertain,
          'pilot marker creation or termination is uncertain; retain all guards and locks for forensic recovery',
        );
        if (launchUncertain) reconcileLaunch();
        if (launched) {
          for (const containerId of ownedIds()) {
            try {
              record(ownedContainer(containerId, id));
            } catch (error) {
              if (ownedIds().includes(containerId)) throw error;
            }
          }
          const current = sessions();
          assertPilotCleanupSafe(pilot, current.length > 0);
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
            assertPilotCleanupSafe(pilot, false);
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
          if (Object.values(pilotVolumes).includes(name)) continue;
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
        if (pilot) {
          assert.equal(
            sessions().length,
            0,
            'pilot graph remains after cleanup',
          );
          assert.equal(
            ownedIds().length,
            0,
            'owned containers remain after cleanup',
          );
          // The guard release verifies every attachment before removing it.
          // A later query could fail after the guard was already lost.
          if (guard) removePilotGuard();
          else assertPilotVolumesDetached(pilotVolumes, attachedTo);
        }
        cleanupSucceeded = true;
      } finally {
        await gate?.close();
        gate = undefined;
      }
    },
  };
}
