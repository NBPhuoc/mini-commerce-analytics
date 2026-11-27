import { randomBytes } from 'node:crypto';
import {
  open,
  link,
  lstat,
  readFile,
  readdir,
  realpath,
  unlink,
} from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  readArchive,
  writeArchive,
} from '../../tests/integration/aspire-recovery/archive.mjs';
import { syncDirectory } from './durability.mjs';
import { assertPrivateAccess } from './private-access.mjs';

const DAY = 86_400_000;
const OWNER = '.pilot-owner';
const LOCK = '.pilot-lock';
const ARCHIVE = /^daily-(\d{4}-\d{2}-\d{2})\.archive$/u;
const ATTEMPT = /^attempt-(\d{4}-\d{2}-\d{2})-([1-3])$/u;
const TEMP = /^\.pilot-tmp-(\d{4}-\d{2}-\d{2})-([1-3])-([a-f0-9]{32})$/u;
const MAX_ATTEMPTS = 3;

function dayTime(day) {
  const time = Date.parse(`${day}T00:00:00.000Z`);
  if (
    !Number.isFinite(time) ||
    new Date(time).toISOString().slice(0, 10) !== day
  )
    throw new Error('Invalid UTC day');
  return time;
}

function currentTime(clock) {
  const value = clock();
  const time = value instanceof Date ? value.getTime() : value;
  if (!Number.isFinite(time)) throw new Error('Invalid clock');
  return time;
}

async function regular(path) {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1)
    throw new Error('Invalid pilot entry');
  await assertPrivateAccess(path, { kind: 'file' });
}

async function assertLock(lock, path, owner) {
  const held = await lock.stat();
  let current;
  try {
    current = await lstat(path);
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('Pilot lock is missing');
    throw error;
  }
  if (
    !current.isFile() ||
    current.isSymbolicLink() ||
    current.nlink !== 1 ||
    held.dev !== current.dev ||
    held.ino !== current.ino
  )
    throw new Error('Pilot lock was replaced');
  await assertPrivateAccess(path, { kind: 'file' });
  if ((await readFile(path, 'utf8')) !== `${owner}\n`)
    throw new Error('Pilot lock was modified');
}

async function owned(directory, owner) {
  if (!isAbsolute(directory) || !/^[a-f0-9]{32}$/u.test(owner))
    throw new Error('Explicit pilot directory and owner required');
  const root = await lstat(directory);
  if (
    !root.isDirectory() ||
    root.isSymbolicLink() ||
    (await realpath(directory)) !== directory
  )
    throw new Error('Invalid pilot directory');
  await assertPrivateAccess(directory, { kind: 'directory' });
  const path = join(directory, OWNER);
  await regular(path);
  if ((await readFile(path, 'utf8')) !== `${owner}\n`)
    throw new Error('Foreign pilot directory');
}

// A second link is accepted only for the scheduler's journaled publication.
export async function readPilotArchiveForRestore(path, customerHmacKey) {
  const directory = dirname(path);
  await assertPrivateAccess(directory, { kind: 'directory' });
  await assertPrivateAccess(path, { kind: 'file', maxLinks: 2 });
  const info = await lstat(path);
  if (info.nlink === 1) return readArchive(path, { customerHmacKey });

  const archive = ARCHIVE.exec(basename(path));
  if (!archive) throw new Error('Invalid linked pilot archive');
  const ownerPath = join(directory, OWNER);
  await regular(ownerPath);
  const owner = await readFile(ownerPath, 'utf8');
  if (!/^[a-f0-9]{32}\n$/u.test(owner)) throw new Error('Invalid pilot owner');
  const candidates = (await readdir(directory))
    .map((name) => ({
      name,
      match: TEMP.exec(name),
    }))
    .filter(({ match }) => match && match[1] === archive[1]);
  const matching = [];
  for (const { name, match } of candidates) {
    const temporary = join(directory, name);
    const tempInfo = await lstat(temporary);
    if (tempInfo.dev !== info.dev || tempInfo.ino !== info.ino) continue;
    await assertPrivateAccess(temporary, { kind: 'file', maxLinks: 2 });
    if (tempInfo.nlink !== 2) throw new Error('Invalid linked pilot archive');
    const attempt = join(directory, `attempt-${match[1]}-${match[2]}`);
    await regular(attempt);
    if (
      (await readFile(attempt, 'utf8')) !==
      `${owner}${match[1]}\n${match[2]}\n${match[3]}\n`
    )
      throw new Error('Invalid pilot archive journal');
    matching.push(temporary);
  }
  if (matching.length !== 1)
    throw new Error('Unjournaled linked pilot archive');
  const decoded = await readArchive(path, { customerHmacKey });
  if (`${decoded.marker}\n` !== owner) throw new Error('Foreign pilot archive');
  return decoded;
}

async function inventory(directory, owner, today, customerHmacKey) {
  const entries = [];
  const temporaries = [];
  for (const name of await readdir(directory)) {
    if (name === OWNER || name === LOCK) continue;
    const archive = ARCHIVE.exec(name);
    const attempt = ATTEMPT.exec(name);
    const temporary = TEMP.exec(name);
    if (!archive && !attempt && !temporary)
      throw new Error('Foreign pilot entry');
    const match = archive || attempt || temporary;
    const day = dayTime(match[1]);
    if (day > today) throw new Error('Future pilot entry');
    const path = join(directory, name);
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink())
      throw new Error('Invalid pilot entry');
    await assertPrivateAccess(path, { kind: 'file', maxLinks: 2 });
    if (temporary) {
      temporaries.push({ name, path, day, match, info });
      continue;
    }
    if (attempt) {
      if (info.nlink !== 1) throw new Error('Invalid pilot entry');
      const contents = await readFile(path, 'utf8');
      const prefix = `${owner}\n${attempt[1]}\n${attempt[2]}\n`;
      const nonce = contents.slice(prefix.length);
      if (
        !contents.startsWith(prefix) ||
        (nonce && !/^[a-f0-9]{32}\n$/u.test(nonce))
      )
        throw new Error('Malformed pilot attempt');
      entries.push({ name, path, day, archive: false, nonce: nonce.trim() });
      continue;
    }
    if ((await readArchive(path, { customerHmacKey })).marker !== owner)
      throw new Error('Foreign pilot archive');
    entries.push({ name, path, day, archive: true, info });
  }
  for (const temporary of temporaries) {
    const [, date, number, nonce] = temporary.match;
    const attempt = entries.find(
      (entry) => entry.name === `attempt-${date}-${number}`,
    );
    if (!attempt || attempt.nonce !== nonce)
      throw new Error('Foreign pilot temporary');
    const archive = entries.find(
      (entry) => entry.name === `daily-${date}.archive`,
    );
    if (
      temporary.info.nlink !== 1 &&
      !(
        temporary.info.nlink === 2 &&
        archive &&
        archive.info.nlink === 2 &&
        archive.info.dev === temporary.info.dev &&
        archive.info.ino === temporary.info.ino
      )
    )
      throw new Error('Invalid pilot temporary');
    const decoded = await readArchive(temporary.path, { customerHmacKey });
    if (decoded.marker !== owner) throw new Error('Foreign pilot temporary');
    if (archive && temporary.info.nlink === 1)
      throw new Error('Conflicting pilot temporary');
  }
  const validDates = temporaries.map((item) => item.match[1]);
  if (new Set(validDates).size !== validDates.length)
    throw new Error('Conflicting pilot temporaries');
  for (const archive of entries.filter((entry) => entry.archive)) {
    if (
      archive.info.nlink !== 1 &&
      !temporaries.some(
        (temporary) =>
          temporary.info.nlink === 2 &&
          archive.info.nlink === 2 &&
          archive.info.dev === temporary.info.dev &&
          archive.info.ino === temporary.info.ino,
      )
    )
      throw new Error('Invalid pilot entry');
  }
  for (const temporary of temporaries) {
    if (temporary.info.nlink === 2) continue;
    const archivePath = join(directory, `daily-${temporary.match[1]}.archive`);
    await link(temporary.path, archivePath);
    await syncDirectory(directory);
    entries.push({
      name: `daily-${temporary.match[1]}.archive`,
      path: archivePath,
      day: temporary.day,
      archive: true,
      info: await lstat(archivePath),
    });
  }
  const removable = process.platform === 'win32' ? [] : temporaries;
  for (const temporary of removable) await unlink(temporary.path);
  if (removable.length) await syncDirectory(directory);
  return entries;
}

// The directory must be private to the supervisor; the lock is deliberately not
// stolen after a crash. An operator must inspect it before removing it.
export async function runPilotDay({
  directory,
  owner,
  capture,
  customerHmacKey,
  clock = Date.now,
  triggerUtcMinute = 0,
  signal,
}) {
  if (
    typeof capture !== 'function' ||
    !Number.isInteger(triggerUtcMinute) ||
    triggerUtcMinute < 0 ||
    triggerUtcMinute >= 1440
  )
    throw new Error('Invalid pilot configuration');
  await owned(directory, owner);
  await syncDirectory(directory);
  const lockPath = join(directory, LOCK);
  const lock = await open(lockPath, 'wx', 0o600);
  let privateLock = false;
  try {
    await assertPrivateAccess(lockPath, { kind: 'file' });
    privateLock = true;
    await lock.writeFile(`${owner}\n`);
    await lock.sync();
    await syncDirectory(directory);
    await assertLock(lock, lockPath, owner);
    await owned(directory, owner);
    const now = currentTime(clock);
    const date = new Date(now).toISOString().slice(0, 10);
    const today = dayTime(date);
    if (now < today + triggerUtcMinute * 60_000)
      return { status: 'waiting', day: date };
    await assertLock(lock, lockPath, owner);
    signal?.throwIfAborted();
    let entries = await inventory(directory, owner, today, customerHmacKey);
    const archiveName = `daily-${date}.archive`;
    if (!entries.some((entry) => entry.name === archiveName)) {
      const attempts = entries.filter((entry) =>
        entry.name.startsWith(`attempt-${date}-`),
      );
      if (attempts.length >= MAX_ATTEMPTS)
        return { status: 'exhausted', day: date };
      const next = [1, 2, 3].find(
        (number) =>
          !attempts.some((entry) => entry.name === `attempt-${date}-${number}`),
      );
      const nonce = randomBytes(16).toString('hex');
      const attemptPath = join(directory, `attempt-${date}-${next}`);
      const contents = `${owner}\n${date}\n${next}\n${nonce}\n`;
      const attempt = await open(attemptPath, 'wx', 0o600);
      let attemptIdentity;
      try {
        await attempt.writeFile(contents);
        await attempt.sync();
        attemptIdentity = await attempt.stat();
      } finally {
        await attempt.close();
      }
      await syncDirectory(directory);
      let input;
      try {
        signal?.throwIfAborted();
        input = await capture({ day: date, owner, attempt: next });
        signal?.throwIfAborted();
      } catch (error) {
        if (signal?.aborted && error === signal.reason) {
          await assertLock(lock, lockPath, owner);
          const current = await lstat(attemptPath);
          if (
            !current.isFile() ||
            current.isSymbolicLink() ||
            current.nlink !== 1 ||
            current.dev !== attemptIdentity.dev ||
            current.ino !== attemptIdentity.ino
          )
            throw new Error('Pilot attempt was replaced');
          await assertPrivateAccess(attemptPath, { kind: 'file' });
          if ((await readFile(attemptPath, 'utf8')) !== contents)
            throw new Error('Pilot attempt was modified');
          await unlink(attemptPath);
          await syncDirectory(directory);
        }
        throw error;
      }
      await assertLock(lock, lockPath, owner);
      const capturedAt = currentTime(clock);
      if (capturedAt >= today + DAY || capturedAt < today)
        throw new Error('Capture crossed UTC day boundary');
      if (input?.marker !== owner) throw new Error('Foreign capture');
      const temporary = join(directory, `.pilot-tmp-${date}-${next}-${nonce}`);
      await writeArchive(temporary, input);
      await assertPrivateAccess(temporary, { kind: 'file' });
      if ((await readArchive(temporary, { customerHmacKey })).marker !== owner)
        throw new Error('Archive validation failed');
      await assertLock(lock, lockPath, owner);
      await link(temporary, join(directory, archiveName));
      await syncDirectory(directory);
      await assertPrivateAccess(temporary, { kind: 'file', maxLinks: 2 });
      if (process.platform !== 'win32') {
        await unlink(temporary);
        await syncDirectory(directory);
      }
      entries = await inventory(directory, owner, today, customerHmacKey);
      if (!entries.some((entry) => entry.name === archiveName))
        throw new Error('Archive validation failed');
    }
    // Validate the complete inventory before deleting anything. A failure leaves
    // today's archive and every not-yet-deleted file available for recovery.
    await assertLock(lock, lockPath, owner);
    const removed = [];
    for (const entry of entries.filter(
      (item) => process.platform !== 'win32' && item.day < today - 6 * DAY,
    )) {
      await assertLock(lock, lockPath, owner);
      await regular(entry.path);
      await unlink(entry.path);
      removed.push(entry.name);
    }
    if (removed.length) await syncDirectory(directory);
    return { status: 'success', day: date, removed: removed.sort() };
  } catch (error) {
    if (signal?.aborted && error === signal.reason)
      return { status: 'stopped' };
    throw error;
  } finally {
    try {
      if (privateLock) {
        await assertLock(lock, lockPath, owner);
        await unlink(lockPath);
        await syncDirectory(directory);
      }
    } finally {
      await lock.close();
    }
  }
}

// Integration contract: provision an absolute, canonical, private directory
// with a regular .pilot-owner containing the 32-hex owner plus newline. Run one
// monitored supervisor with an AbortSignal and an onError that alerts its owner.
// Supply capture({day, owner, attempt}) returning the actual archive input:
// {marker: owner, files: {oltp, analytics, dagster, metabase, object},
// serviceEvidence: {marker: owner, runId, metabaseId}, productMedia?}.
// Capture must stop and resume all source writers, including on failure; adapt
// createRun().start().captureWithWritersStopped and the recovery backup helpers
// to the explicitly owned synthetic graph. This module never starts a graph.
// Inspect a stale .pilot-lock and any partial archive before manual recovery.
// A pruning I/O failure can leave a partially pruned inventory; it is reported.
export async function supervisePilot({
  directory,
  owner,
  customerHmacKey,
  capture,
  clock = Date.now,
  sleep = delay,
  triggerUtcMinute = 0,
  retryMs = 900_000,
  signal,
  onError,
}) {
  if (
    typeof onError !== 'function' ||
    !Number.isFinite(retryMs) ||
    retryMs <= 0 ||
    !signal
  )
    throw new Error(
      'Supervisor requires error reporting, retry interval and abort signal',
    );
  let unresolvedError = false;
  while (!signal.aborted) {
    let result;
    try {
      result = await runPilotDay({
        directory,
        owner,
        customerHmacKey,
        capture,
        clock,
        triggerUtcMinute,
        signal,
      });
      if (result.status === 'success') unresolvedError = false;
    } catch (error) {
      unresolvedError = true;
      await onError(error);
    }
    if (result?.status === 'exhausted') {
      unresolvedError = true;
      await onError(
        new Error(`Pilot backup attempts exhausted for ${result.day}`),
      );
    }
    if (signal.aborted) break;
    const now = currentTime(clock);
    const today = dayTime(new Date(now).toISOString().slice(0, 10));
    const trigger = today + triggerUtcMinute * 60_000;
    const next =
      now < trigger
        ? trigger
        : result?.status === 'success' || result?.status === 'exhausted'
          ? trigger + DAY
          : Math.min(now + retryMs, trigger + DAY);
    try {
      await sleep(Math.max(1, next - now), undefined, { signal });
    } catch (error) {
      if (!signal.aborted) throw error;
    }
  }
  return { unresolvedError };
}
