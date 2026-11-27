import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import {
  lstat,
  link,
  mkdir,
  open,
  readdir,
  realpath,
  unlink,
} from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { syncDirectory } from './durability.mjs';
import { assertPrivateAccess } from './private-access.mjs';

const CONFIG = '.pilot-config.json';
const READY = '.pilot-ready.json';
const CLEAN = '.pilot-clean.json';
const LOCK = '.pilot-ownership.lock';
const ARCHIVES = 'archives';
const OWNER = '.pilot-owner';
const CONFIG_KEYS = [
  'owner',
  'adminPassword',
  'customerHmacKey',
  'appSecret',
  'mockWriter',
  'mockReader',
  'servicePassword',
];

function validConfig(config) {
  return (
    config !== null &&
    typeof config === 'object' &&
    !Array.isArray(config) &&
    Object.keys(config).length === CONFIG_KEYS.length &&
    CONFIG_KEYS.every(
      (key) =>
        typeof config[key] === 'string' &&
        (key === 'owner' ? /^[a-f0-9]{32}$/u : /^[a-f0-9]{64}$/u).test(
          config[key],
        ),
    )
  );
}

function validEvidence(value, owner) {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).length === 3 &&
    value.marker === owner &&
    typeof value.runId === 'string' &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u.test(
      value.runId,
    ) &&
    typeof value.metabaseId === 'string' &&
    /^[1-9][0-9]{0,9}$/u.test(value.metabaseId)
  );
}

async function requirePrivateDirectory(directory, protectedAcl = false) {
  await assertPrivateAccess(directory, { kind: 'directory', protectedAcl });
}

async function validateDirectory(directory) {
  // Privacy is verified from the native ACL on Windows, not mode bits.
  if (typeof directory !== 'string' || !isAbsolute(directory))
    throw new Error('An absolute pilot directory is required');
  if (
    resolve(directory) !== directory ||
    (await realpath(directory)) !== directory
  )
    throw new Error('Pilot directory must be canonical and contain no symlink');
  await requirePrivateDirectory(directory, true);
  await syncDirectory(directory);
  for (let current = directory; ; current = dirname(current)) {
    try {
      await lstat(join(current, '.git'));
      throw new Error('Pilot directory must be outside every Git repository');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (dirname(current) === current) break;
  }
}

async function writeNew(path, contents) {
  const handle = await open(path, 'wx', 0o600);
  try {
    await handle.writeFile(contents, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function readPrivateFile(path) {
  await assertPrivateAccess(path, { kind: 'file' });
  const handle = await open(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
  );
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > 8192)
      throw new Error('Invalid private pilot state file');
    return await handle.readFile('utf8');
  } finally {
    await handle.close();
  }
}

async function readState(path, name) {
  try {
    return JSON.parse(await readPrivateFile(path));
  } catch (error) {
    throw new Error(`Invalid or missing pilot ${name} state`, { cause: error });
  }
}

function generateConfig() {
  return Object.freeze(
    Object.fromEntries(
      CONFIG_KEYS.map((key) => [
        key,
        randomBytes(key === 'owner' ? 16 : 32).toString('hex'),
      ]),
    ),
  );
}

async function initialize(directory, archiveDirectory) {
  const entries = await readdir(directory);
  if (entries.length !== 1 || entries[0] !== LOCK)
    throw new Error(
      'Initialization requires an empty directory; existing targets are not adopted',
    );
  const config = generateConfig();
  await writeNew(join(directory, CONFIG), `${JSON.stringify(config)}\n`);
  await mkdir(archiveDirectory, { mode: 0o700 });
  await writeNew(join(archiveDirectory, OWNER), `${config.owner}\n`);
  await syncDirectory(archiveDirectory);
  await syncDirectory(directory);
  return config;
}

async function resume(directory, archiveDirectory, allowMissingReady) {
  const entries = await readdir(directory);
  const allowed = new Set([CONFIG, READY, CLEAN, LOCK, ARCHIVES]);
  if (entries.some((name) => !allowed.has(name)))
    throw new Error('Foreign entry in pilot directory');
  const config = await readState(join(directory, CONFIG), 'config');
  if (!validConfig(config)) throw new Error('Invalid pilot config state');
  const serviceEvidence =
    allowMissingReady && !entries.includes(READY)
      ? undefined
      : await readState(join(directory, READY), 'ready');
  if (
    serviceEvidence !== undefined &&
    !validEvidence(serviceEvidence, config.owner)
  )
    throw new Error('Invalid pilot service evidence state');
  await requirePrivateDirectory(archiveDirectory);
  if (
    (await readPrivateFile(join(archiveDirectory, OWNER))) !==
    `${config.owner}\n`
  )
    throw new Error('Foreign pilot archive directory');
  return {
    config: Object.freeze(config),
    serviceEvidence:
      serviceEvidence === undefined
        ? undefined
        : Object.freeze(serviceEvidence),
  };
}

// The caller owns the lock until release. A crash deliberately leaves it in
// place for operator inspection; never automatically steal a stale lock.
export async function openPilot({ directory, mode }) {
  if (mode !== 'init' && mode !== 'resume' && mode !== 'destroy')
    throw new Error('Explicit pilot mode must be init, resume, or destroy');
  await validateDirectory(directory);
  const lockPath = join(directory, LOCK);
  let lock;
  try {
    lock = await open(lockPath, 'wx', 0o600);
  } catch (error) {
    if (error.code === 'EEXIST')
      throw new Error(
        'Pilot ownership lock already exists. Stop all pilot processes and inspect their containers and locks before manually removing a confirmed stale lock; never remove a lock owned by a running process.',
        { cause: error },
      );
    throw error;
  }
  const identity = await lock.stat();
  let released = false;
  async function release() {
    if (released) return;
    const current = await lstat(lockPath);
    if (
      !current.isFile() ||
      current.isSymbolicLink() ||
      current.dev !== identity.dev ||
      current.ino !== identity.ino
    )
      throw new Error('Pilot ownership lock changed; refusing to remove it');
    await unlink(lockPath);
    await syncDirectory(directory);
    await lock.close();
    released = true;
  }
  try {
    await assertPrivateAccess(lockPath, { kind: 'file' });
    await lock.sync();
    await syncDirectory(directory);
    const archiveDirectory = join(directory, ARCHIVES);
    const state =
      mode === 'init'
        ? {
            config: await initialize(directory, archiveDirectory),
            serviceEvidence: undefined,
          }
        : await resume(directory, archiveDirectory, mode === 'destroy');
    let volumeManifest;
    if (mode === 'resume') {
      const clean = await readState(join(directory, CLEAN), 'clean');
      if (
        clean === null ||
        typeof clean !== 'object' ||
        Array.isArray(clean) ||
        Object.keys(clean).length !== 2 ||
        clean.owner !== state.config.owner ||
        clean.manifest === null ||
        typeof clean.manifest !== 'object' ||
        Array.isArray(clean.manifest)
      )
        throw new Error('Invalid pilot clean state');
      volumeManifest = clean.manifest;
      await unlink(join(directory, CLEAN));
      await syncDirectory(directory);
    }
    let marked = mode !== 'init';
    let cleanPublished = false;
    async function markReady(serviceEvidence) {
      if (released || marked)
        throw new Error('Pilot initialization cannot be marked ready');
      if (!validEvidence(serviceEvidence, state.config.owner))
        throw new Error('Invalid pilot service evidence');
      await writeNew(
        join(directory, READY),
        `${JSON.stringify(serviceEvidence)}\n`,
      );
      await syncDirectory(directory);
      marked = true;
    }
    async function markClean(manifest) {
      if (released || mode === 'destroy' || !marked || cleanPublished)
        throw new Error('Pilot clean state cannot be marked');
      if (
        manifest === null ||
        typeof manifest !== 'object' ||
        Array.isArray(manifest)
      )
        throw new Error('Invalid pilot volume manifest');
      const contents = `${JSON.stringify({ owner: state.config.owner, manifest })}\n`;
      if (Buffer.byteLength(contents, 'utf8') > 8192)
        throw new Error('Pilot volume manifest is too large');
      const temporary = join(
        directory,
        `.pilot-clean-tmp-${randomBytes(16).toString('hex')}`,
      );
      await writeNew(temporary, contents);
      await assertPrivateAccess(temporary, { kind: 'file' });
      await link(temporary, join(directory, CLEAN));
      await syncDirectory(directory);
      await unlink(temporary);
      await syncDirectory(directory);
      cleanPublished = true;
    }
    async function destroyVolumes(destroy) {
      if (released || mode !== 'destroy' || typeof destroy !== 'function')
        throw new Error('Pilot volumes cannot be destroyed');
      await destroy();
      try {
        await unlink(join(directory, CLEAN));
        await syncDirectory(directory);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    return {
      directory,
      archiveDirectory,
      ...state,
      volumeManifest,
      markReady,
      markClean,
      destroyVolumes,
      release,
    };
  } catch (error) {
    await release();
    throw error;
  }
}
