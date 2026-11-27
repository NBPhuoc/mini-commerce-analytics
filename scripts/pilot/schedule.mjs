import {
  open,
  lstat,
  readFile,
  readdir,
  realpath,
  unlink,
} from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  readArchive,
  writeArchive,
} from '../../tests/integration/aspire-recovery/archive.mjs';

const DAY = 86_400_000;
const OWNER = '.pilot-owner';
const LOCK = '.pilot-lock';
const ARCHIVE = /^daily-(\d{4}-\d{2}-\d{2})\.archive$/u;
const ATTEMPT = /^attempt-(\d{4}-\d{2}-\d{2})-([1-3])$/u;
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
  const path = join(directory, OWNER);
  await regular(path);
  if ((await readFile(path, 'utf8')) !== `${owner}\n`)
    throw new Error('Foreign pilot directory');
}

async function inventory(directory, owner, today) {
  const entries = [];
  for (const name of await readdir(directory)) {
    if (name === OWNER || name === LOCK) continue;
    const archive = ARCHIVE.exec(name);
    const attempt = ATTEMPT.exec(name);
    if (!archive && !attempt) throw new Error('Foreign pilot entry');
    const day = dayTime((archive || attempt)[1]);
    if (day > today) throw new Error('Future pilot entry');
    const path = join(directory, name);
    await regular(path);
    if (archive) {
      if ((await readArchive(path)).marker !== owner)
        throw new Error('Foreign pilot archive');
    } else if (
      (await readFile(path, 'utf8')) !==
      `${owner}\n${attempt[1]}\n${attempt[2]}\n`
    ) {
      throw new Error('Malformed pilot attempt');
    }
    entries.push({ name, path, day, archive: Boolean(archive) });
  }
  return entries;
}

// The directory must be private to the supervisor; the lock is deliberately not
// stolen after a crash. An operator must inspect it before removing it.
export async function runPilotDay({
  directory,
  owner,
  capture,
  clock = Date.now,
  triggerUtcMinute = 0,
}) {
  if (
    typeof capture !== 'function' ||
    !Number.isInteger(triggerUtcMinute) ||
    triggerUtcMinute < 0 ||
    triggerUtcMinute >= 1440
  )
    throw new Error('Invalid pilot configuration');
  await owned(directory, owner);
  const lockPath = join(directory, LOCK);
  const lock = await open(lockPath, 'wx', 0o600);
  try {
    await lock.writeFile(`${owner}\n`);
    await lock.sync();
    await owned(directory, owner);
    const now = currentTime(clock);
    const date = new Date(now).toISOString().slice(0, 10);
    const today = dayTime(date);
    if (now < today + triggerUtcMinute * 60_000)
      return { status: 'waiting', day: date };
    let entries = await inventory(directory, owner, today);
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
      const attempt = await open(
        join(directory, `attempt-${date}-${next}`),
        'wx',
        0o600,
      );
      try {
        await attempt.writeFile(`${owner}\n${date}\n${next}\n`);
        await attempt.sync();
      } finally {
        await attempt.close();
      }
      const input = await capture({ day: date, owner, attempt: next });
      const capturedAt = currentTime(clock);
      if (capturedAt >= today + DAY || capturedAt < today)
        throw new Error('Capture crossed UTC day boundary');
      if (input?.marker !== owner) throw new Error('Foreign capture');
      await writeArchive(join(directory, archiveName), input);
      entries = await inventory(directory, owner, today);
      if (!entries.some((entry) => entry.name === archiveName))
        throw new Error('Archive validation failed');
    }
    // Validate the complete inventory before deleting anything. A failure leaves
    // today's archive and every not-yet-deleted file available for recovery.
    const removed = [];
    for (const entry of entries.filter((item) => item.day < today - 6 * DAY)) {
      await regular(entry.path);
      await unlink(entry.path);
      removed.push(entry.name);
    }
    return { status: 'success', day: date, removed: removed.sort() };
  } finally {
    await lock.close();
    await unlink(lockPath);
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
  while (!signal.aborted) {
    let result;
    try {
      result = await runPilotDay({
        directory,
        owner,
        capture,
        clock,
        triggerUtcMinute,
      });
    } catch (error) {
      await onError(error);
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
}
