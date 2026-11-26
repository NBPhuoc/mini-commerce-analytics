import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readArchive, writeArchive } from '../aspire-recovery/archive.mjs';

const OWNER_FILE = '.retention-fixture-owner';
const OWNER_VALUE = 'm6-27-synthetic-retention-fixture-v1\n';
const MARKER = '0123456789abcdef0123456789abcdef';
const ARCHIVE_NAME = /^daily-(\d{4}-\d{2}-\d{2})\.archive$/u;
const DAY_MS = 86_400_000;
const FILE_NAMES = ['oltp', 'analytics', 'dagster', 'metabase', 'object'];

function utcDay(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(value))
    throw new Error('Invalid virtual UTC day');
  const time = Date.parse(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== value)
    throw new Error('Invalid virtual UTC day');
  return time;
}

function syntheticArchive() {
  return {
    marker: MARKER,
    files: Object.fromEntries(FILE_NAMES.map((name) => [name, Buffer.from(`synthetic-${name}\n`)])),
    serviceEvidence: {
      runId: randomUUID(),
      marker: MARKER,
      metabaseId: '42',
    },
  };
}

async function assertOwnedDirectory(directory) {
  const root = await lstat(directory);
  if (!root.isDirectory() || root.isSymbolicLink()) throw new Error('Invalid fixture directory');
  const owner = await lstat(join(directory, OWNER_FILE)).catch(() => null);
  if (!owner?.isFile() || owner.isSymbolicLink()) throw new Error('Unowned retention fixture');
  if ((await readFile(join(directory, OWNER_FILE), 'utf8')) !== OWNER_VALUE)
    throw new Error('Unowned retention fixture');
}

async function validateArchiveDirectory(directory, today) {
  const names = await readdir(directory);
  const archives = [];
  for (const name of names) {
    if (name === OWNER_FILE) continue;
    const match = ARCHIVE_NAME.exec(name);
    if (!match) throw new Error('Foreign retention fixture entry');
    const file = join(directory, name);
    const info = await lstat(file);
    if (!info.isFile() || info.isSymbolicLink()) throw new Error('Invalid retention fixture entry');
    const archive = await readArchive(file);
    if (archive.marker !== MARKER) throw new Error('Foreign retention archive');
    const day = utcDay(match[1]);
    if (day > today) throw new Error('Future retention archive');
    archives.push({ file, day });
  }
  return archives;
}

export async function runDailyRetention(directory, day) {
  const today = utcDay(day);
  await assertOwnedDirectory(directory);
  const existing = await validateArchiveDirectory(directory, today);
  const path = join(directory, `daily-${day}.archive`);
  if (existing.some(({ file }) => file === path)) throw new Error('Daily archive already exists');

  await writeArchive(path, syntheticArchive());
  const archives = await validateArchiveDirectory(directory, today);
  const cutoff = today - 6 * DAY_MS;
  const removed = [];
  for (const archive of archives) {
    if (archive.day < cutoff) {
      await rm(archive.file);
      removed.push(archive.file.split(/[\\/]/u).at(-1));
    }
  }
  return { day, created: `daily-${day}.archive`, removed: removed.sort() };
}

export async function createRetentionFixture() {
  const directory = await mkdtemp(join(tmpdir(), 'm6-27-retention-'));
  await writeFile(join(directory, OWNER_FILE), OWNER_VALUE, { flag: 'wx', mode: 0o600 });
  return directory;
}

async function main() {
  const directory = await createRetentionFixture();
  try {
    const start = Date.parse('2026-11-01T00:00:00.000Z');
    const runs = [];
    for (let offset = 0; offset < 10; offset += 1) {
      const day = new Date(start + offset * DAY_MS).toISOString().slice(0, 10);
      runs.push(await runDailyRetention(directory, day));
    }
    const remaining = (await readdir(directory)).filter((name) => ARCHIVE_NAME.test(name)).sort();
    console.log(JSON.stringify({ fixture: 'synthetic-only', runs: runs.length, remaining }, null, 2));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();
