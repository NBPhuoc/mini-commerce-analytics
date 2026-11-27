import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  constants,
  closeSync,
  fstatSync,
  lstatSync,
  copyFileSync,
  openSync,
  readFileSync,
  readSync,
  mkdirSync,
  realpathSync,
  writeFileSync,
  rmdirSync,
  unlinkSync,
} from 'node:fs';
import type { Stats } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  isMainThread,
  parentPort,
  Worker,
  workerData,
} from 'node:worker_threads';

type PaymentEvent =
  | 'payment.outcome_unknown'
  | 'payment.capture_late'
  | 'payment.webhook_signature_rejected';
type WorkerEvent =
  'worker.job.started' | 'worker.job.completed' | 'worker.job.failed';
type ProviderEvent =
  'provider.webhook.delivery_succeeded' | 'provider.webhook.delivery_failed';
type Metrics = { attempt?: number; durationMs?: number; statusCode?: number };

export type PilotDiagnostic =
  | {
      source: 'application';
      event: PaymentEvent;
      orderId?: string;
      attemptId?: string;
      traceId?: string;
    }
  | ({
      source: 'worker';
      event: WorkerEvent;
      job?: 'expiry' | 'reconciliation' | 'notification' | 'webhook_delivery';
    } & Metrics)
  | ({ source: 'provider'; event: ProviderEvent } & Metrics);

const RETENTION_MS = 30 * 86_400_000;
const APPLICATION_ID = 0x4d454344;
const SCHEMA_VERSION = 1;
const TABLE_SQL =
  'CREATE TABLE pilot_diagnostics (timestamp INTEGER NOT NULL, source TEXT NOT NULL, event TEXT NOT NULL, fields TEXT NOT NULL)';
const OWNER_SQL = 'CREATE TABLE pilot_diagnostics_owner (token TEXT NOT NULL)';
const INDEX_SQL =
  'CREATE INDEX pilot_diagnostics_timestamp ON pilot_diagnostics (timestamp)';
const EVENTS: Readonly<
  Record<string, Readonly<Record<string, readonly string[]>>>
> = Object.freeze({
  application: Object.freeze({
    'payment.outcome_unknown': Object.freeze([
      'orderId',
      'attemptId',
      'traceId',
    ]),
    'payment.capture_late': Object.freeze(['orderId', 'attemptId', 'traceId']),
    'payment.webhook_signature_rejected': Object.freeze([
      'orderId',
      'attemptId',
      'traceId',
    ]),
  }),
  worker: Object.freeze({
    'worker.job.started': Object.freeze(['job', 'attempt']),
    'worker.job.completed': Object.freeze(['job', 'attempt', 'durationMs']),
    'worker.job.failed': Object.freeze([
      'job',
      'attempt',
      'durationMs',
      'statusCode',
    ]),
  }),
  provider: Object.freeze({
    'provider.webhook.delivery_succeeded': Object.freeze([
      'attempt',
      'durationMs',
      'statusCode',
    ]),
    'provider.webhook.delivery_failed': Object.freeze([
      'attempt',
      'durationMs',
      'statusCode',
    ]),
  }),
});
const JOBS = Object.freeze([
  'expiry',
  'reconciliation',
  'notification',
  'webhook_delivery',
]);
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const TRACE_ID = /^(?!0{32})[0-9a-f]{32}$/iu;

function invalid(): never {
  throw new Error('Invalid pilot diagnostics store or event');
}

type ValidatedRecord = { source: string; event: string; fields: string };

function validateEvent(input: PilotDiagnostic): ValidatedRecord {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    return invalid();
  const prototype: unknown = Object.getPrototypeOf(input);
  if (prototype !== Object.prototype && prototype !== null) return invalid();
  const value = input as unknown as Record<string, unknown>;
  if (
    !Object.hasOwn(value, 'source') ||
    !Object.hasOwn(value, 'event') ||
    typeof value.source !== 'string' ||
    typeof value.event !== 'string' ||
    !Object.hasOwn(EVENTS, value.source)
  )
    return invalid();
  const sourceEvents = EVENTS[value.source];
  if (!sourceEvents || !Object.hasOwn(sourceEvents, value.event))
    return invalid();
  const allowed = sourceEvents[value.event];
  if (!allowed) return invalid();
  const fields: Record<string, string | number> = Object.create(null) as Record<
    string,
    string | number
  >;
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string') return invalid();
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !('value' in descriptor) || !descriptor.enumerable)
      return invalid();
    if (key === 'source' || key === 'event') continue;
    if (!allowed.includes(key)) return invalid();
    const field: unknown = descriptor.value;
    if (key === 'orderId' || key === 'attemptId') {
      if (typeof field !== 'string' || !UUID.test(field)) return invalid();
    } else if (key === 'traceId') {
      if (typeof field !== 'string' || !TRACE_ID.test(field)) return invalid();
    } else if (key === 'job') {
      if (typeof field !== 'string' || !JOBS.includes(field)) return invalid();
    } else {
      const min = key === 'attempt' ? 1 : key === 'statusCode' ? 100 : 0;
      const max =
        key === 'attempt' ? 10_000 : key === 'statusCode' ? 599 : 86_400_000;
      if (
        typeof field !== 'number' ||
        !Number.isSafeInteger(field) ||
        field < min ||
        field > max
      )
        return invalid();
      if (
        key === 'statusCode' &&
        value.event === 'provider.webhook.delivery_succeeded' &&
        (field < 200 || field >= 300)
      )
        return invalid();
    }
    fields[key] = field as string | number;
  }
  return {
    source: value.source,
    event: value.event,
    fields: JSON.stringify(fields),
  };
}

function samePath(a: string, b: string): boolean {
  return process.platform === 'win32'
    ? a.toLowerCase() === b.toLowerCase()
    : a === b;
}
// Only the current account and OS administrators may control the private store.
// Node's mode bits do not describe Windows DACLs, so fail closed if they cannot
// be inspected. Paths are passed through the environment, never interpolated.
function checkWindowsAcl(paths: string[]): void {
  if (process.platform !== 'win32') return;
  const script = `
    $ErrorActionPreference = 'Stop'
    $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
    $trusted = @($identity.Value, 'S-1-5-18', 'S-1-5-32-544')
    for ($i = 0; $i -lt [int]$env:MEC_DIAGNOSTICS_ACL_COUNT; $i++) {
      $path = [System.Environment]::GetEnvironmentVariable("MEC_DIAGNOSTICS_ACL_PATH_$i")
      if ([System.IO.Directory]::Exists($path)) {
        $acl = [System.IO.Directory]::GetAccessControl($path)
      } else {
        $acl = [System.IO.File]::GetAccessControl($path)
      }
      $owner = $acl.GetOwner([System.Security.Principal.SecurityIdentifier])
      if ($owner.Value -ne $identity.Value) { exit 1 }
      foreach ($rule in $acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])) {
        if ($rule.AccessControlType -eq [System.Security.AccessControl.AccessControlType]::Allow -and
            $rule.IdentityReference.Value -notin $trusted) { exit 1 }
      }
    }
  `;
  const aclPaths: NodeJS.ProcessEnv = {
    MEC_DIAGNOSTICS_ACL_COUNT: String(paths.length),
  };
  for (let i = 0; i < paths.length; i += 1) {
    aclPaths[`MEC_DIAGNOSTICS_ACL_PATH_${i}`] = paths[i];
  }
  try {
    execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      {
        env: { ...process.env, ...aclPaths },
        stdio: 'ignore',
        windowsHide: true,
      },
    );
  } catch {
    return invalid();
  }
}

function checkedPath(path: string): string {
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0'))
    return invalid();
  const target = resolve(path);
  const parent = dirname(target);
  const info = lstatSync(parent);
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    !samePath(realpathSync(parent), parent)
  )
    return invalid();
  // A private or non-writable-by-others parent prevents replacement of the database and its journals.
  if (
    process.platform !== 'win32' &&
    ((info.mode & 0o022) !== 0 ||
      (typeof process.getuid === 'function' && info.uid !== process.getuid()))
  )
    return invalid();
  return target;
}

function checkedFile(path: string): Stats {
  const info = lstatSync(path);
  if (
    !info.isFile() ||
    info.isSymbolicLink() ||
    info.nlink !== 1 ||
    (process.platform !== 'win32' &&
      ((info.mode & 0o077) !== 0 ||
        (typeof process.getuid === 'function' &&
          info.uid !== process.getuid())))
  )
    return invalid();
  return info;
}

function checkSidecars(path: string, allowJournal = true): string[] {
  const sidecars: string[] = [];
  for (const suffix of ['-journal', '-wal', '-shm']) {
    try {
      checkedFile(path + suffix);
      // A new store must not adopt any existing sidecar. Existing stores use rollback journals only.
      if (suffix !== '-journal' || !allowJournal) return invalid();
      sidecars.push(path + suffix);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return sidecars;
}

function sameFile(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function validateDatabase(
  db: DatabaseSync,
  token: string,
  checkIntegrity: boolean,
): void {
  const application = db.prepare('PRAGMA application_id').get();
  const version = db.prepare('PRAGMA user_version').get();
  if (
    application?.application_id !== APPLICATION_ID ||
    version?.user_version !== SCHEMA_VERSION
  )
    return invalid();
  if (checkIntegrity) {
    const integrity = db.prepare('PRAGMA quick_check').all();
    if (integrity.length !== 1 || integrity[0]?.quick_check !== 'ok')
      return invalid();
  }
  const schema = db
    .prepare(
      'SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY name',
    )
    .all();
  if (
    schema.length !== 3 ||
    schema[0]?.type !== 'table' ||
    schema[0]?.name !== 'pilot_diagnostics' ||
    schema[0]?.tbl_name !== 'pilot_diagnostics' ||
    schema[0]?.sql !== TABLE_SQL ||
    schema[1]?.type !== 'table' ||
    schema[1]?.name !== 'pilot_diagnostics_owner' ||
    schema[1]?.tbl_name !== 'pilot_diagnostics_owner' ||
    schema[1]?.sql !== OWNER_SQL ||
    schema[2]?.type !== 'index' ||
    schema[2]?.name !== 'pilot_diagnostics_timestamp' ||
    schema[2]?.tbl_name !== 'pilot_diagnostics' ||
    schema[2]?.sql !== INDEX_SQL
  )
    return invalid();
  const owners = db.prepare('SELECT token FROM pilot_diagnostics_owner').all();
  if (owners.length !== 1 || owners[0]?.token !== token) return invalid();
  const journal = db.prepare('PRAGMA journal_mode').get();
  if (journal?.journal_mode !== 'delete') return invalid();
}

function fingerprint(path: string): string {
  const before = checkedFile(path);
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    if (!sameFile(before, fstatSync(fd))) return invalid();
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let size: number;
    while ((size = readSync(fd, buffer, 0, buffer.length, null)) !== 0)
      hash.update(buffer.subarray(0, size));
    const after = fstatSync(fd);
    if (
      !sameFile(before, after) ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs ||
      !sameFile(before, checkedFile(path))
    )
      return invalid();
    return hash.digest('hex');
  } finally {
    closeSync(fd);
  }
}

// A read-only SQLite connection cannot recover a hot rollback journal. Recover
// a private copy first and authenticate the recovered contents before allowing
// SQLite to open the original read-write. Never copy or recover WAL sidecars.
function authenticateRecovery(target: string, token: string): void {
  const journal = `${target}-journal`;
  const journalBefore = checkedFile(journal);
  const databaseHash = fingerprint(target);
  const journalHash = fingerprint(journal);
  const directory = `${target}.recovery-${randomBytes(16).toString('hex')}`;
  mkdirSync(directory, { mode: 0o700 });
  try {
    const copy = resolve(directory, 'store.sqlite');
    copyFileSync(target, copy, constants.COPYFILE_EXCL);
    copyFileSync(journal, `${copy}-journal`, constants.COPYFILE_EXCL);
    if (
      fingerprint(copy) !== databaseHash ||
      fingerprint(`${copy}-journal`) !== journalHash ||
      fingerprint(target) !== databaseHash ||
      fingerprint(journal) !== journalHash
    )
      return invalid();
    const db = new DatabaseSync(copy);
    try {
      validateDatabase(db, token, true);
    } finally {
      db.close();
    }
    if (!sameFile(journalBefore, checkedFile(journal))) return invalid();
    if (
      fingerprint(target) !== databaseHash ||
      fingerprint(journal) !== journalHash
    )
      return invalid();
  } finally {
    for (const file of ['store.sqlite-journal', 'store.sqlite']) {
      try {
        unlinkSync(resolve(directory, file));
      } catch (error) {
        if (
          !error ||
          typeof error !== 'object' ||
          !('code' in error) ||
          error.code !== 'ENOENT'
        )
          throw error;
      }
    }
    rmdirSync(directory);
  }
}

function withStore<T>(
  path: string,
  action: (db: DatabaseSync) => T,
  producer = false,
): T {
  const target = checkedPath(path);
  const before = checkedFile(target);
  const ownerPath = `${target}.owner`;
  const owner = checkedFile(ownerPath);
  if (owner.size > 256) return invalid();
  const marker = readFileSync(ownerPath, 'utf8');
  const prefix = `${before.dev}:${before.ino}:`;
  if (
    !marker.startsWith(prefix) ||
    !/^[0-9a-f]{64}\n$/u.test(marker.slice(prefix.length))
  )
    return invalid();
  const token = marker.slice(prefix.length, -1);
  const sidecars = checkSidecars(target);
  checkWindowsAcl([dirname(target), target, ownerPath, ...sidecars]);
  // Authenticate the format before a writable connection can recover or change anything.
  try {
    const probe = new DatabaseSync(target, { readOnly: true });
    try {
      probe.exec('PRAGMA busy_timeout = 5000');
      if (!sameFile(before, checkedFile(target))) return invalid();
      validateDatabase(probe, token, !producer);
    } finally {
      probe.close();
    }
  } catch (error) {
    // SQLITE_READONLY_ROLLBACK specifically identifies a hot journal. A
    // lock/busy error must never trigger a copy of an active transaction.
    if (
      !error ||
      typeof error !== 'object' ||
      !('errcode' in error) ||
      error.errcode !== 776
    )
      throw error;
    authenticateRecovery(target, token);
    if (
      !sameFile(before, checkedFile(target)) ||
      !sameFile(owner, checkedFile(ownerPath))
    )
      return invalid();
  }
  const db = new DatabaseSync(target);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    if (!sameFile(before, checkedFile(target))) return invalid();
    db.exec('BEGIN IMMEDIATE');
    try {
      if (!sameFile(before, checkedFile(target))) return invalid();
      if (!sameFile(owner, checkedFile(ownerPath))) return invalid();
      validateDatabase(db, token, !producer);
      const result = action(db);
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  } finally {
    db.close();
  }
}

/** Exclusively provision a new dedicated diagnostics database; existing files are never adopted. */
export function createPilotDiagnostics(path: string): void {
  const target = checkedPath(path);
  checkWindowsAcl([dirname(target)]);
  checkSidecars(target, false);
  const fd = openSync(
    target,
    constants.O_CREAT |
      constants.O_EXCL |
      constants.O_WRONLY |
      (constants.O_NOFOLLOW ?? 0),
    0o600,
  );
  closeSync(fd);
  const before = checkedFile(target);
  const token = randomBytes(32).toString('hex');
  const ownerFd = openSync(
    `${target}.owner`,
    constants.O_CREAT |
      constants.O_EXCL |
      constants.O_WRONLY |
      (constants.O_NOFOLLOW ?? 0),
    0o600,
  );
  try {
    writeFileSync(ownerFd, `${before.dev}:${before.ino}:${token}\n`, 'utf8');
  } finally {
    closeSync(ownerFd);
  }
  checkWindowsAcl([dirname(target), target, `${target}.owner`]);
  const db = new DatabaseSync(target);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    if (!sameFile(before, checkedFile(target))) return invalid();
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(
        `PRAGMA application_id = ${APPLICATION_ID}; PRAGMA user_version = ${SCHEMA_VERSION}; ${TABLE_SQL}; ${OWNER_SQL}; ${INDEX_SQL};`,
      );
      db.prepare('INSERT INTO pilot_diagnostics_owner (token) VALUES (?)').run(
        token,
      );
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  } finally {
    db.close();
  }
}

/** Validate an explicitly provisioned store without changing its records. */
export function openPilotDiagnostics(path: string): void {
  withStore(path, () => undefined);
}

type QueuedDiagnostic = {
  path: string;
  timestamp: number;
  record: ValidatedRecord;
};

const WORKER_MARKER = 'mec-pilot-diagnostics-writer-v1';
const MAX_PENDING = 1024;
let writer: Worker | undefined;
let pending = 0;
let queued: QueuedDiagnostic[] = [];
let scheduled = false;
let warned = false;

function warnDropped(): void {
  if (warned) return;
  warned = true;
  console.error('Pilot diagnostics event dropped');
}

if (!isMainThread && workerData === WORKER_MARKER && parentPort) {
  const port = parentPort;
  port.on('message', (items: QueuedDiagnostic[]) => {
    let start = 0;
    while (start < items.length) {
      const first = items[start];
      if (!first) break;
      let end = start + 1;
      while (end < items.length && items[end]?.path === first.path) end += 1;
      let ok = false;
      try {
        withStore(
          first.path,
          (db) => {
            const insert = db.prepare(
              'INSERT INTO pilot_diagnostics (timestamp, source, event, fields) VALUES (?, ?, ?, ?)',
            );
            for (let i = start; i < end; i += 1) {
              const item = items[i];
              if (!item) return invalid();
              insert.run(
                item.timestamp,
                item.record.source,
                item.record.event,
                item.record.fields,
              );
            }
          },
          true,
        );
        ok = true;
      } catch {
        // The parent emits a fixed, data-free loss signal.
      }
      for (let i = start; i < end; i += 1) port.postMessage(ok);
      start = end;
    }
  });
}

/** Best-effort producer: no diagnostics failure may affect application behavior. */
export function recordPilotDiagnostic(event: PilotDiagnostic): void {
  try {
    const path = process.env.MEC_PILOT_DIAGNOSTICS_DB;
    if (!path) return;
    const record = validateEvent(event);
    if (pending >= MAX_PENDING) {
      warnDropped();
      return;
    }
    if (!writer) {
      const thread = new Worker(new URL(import.meta.url), {
        workerData: WORKER_MARKER,
      });
      writer = thread;
      thread.on('message', (ok: boolean) => {
        if (writer !== thread) return;
        if (!ok) warnDropped();
        pending -= 1;
        if (pending === 0) thread.unref();
      });
      thread.on('error', () => {
        if (writer === thread) {
          warnDropped();
          pending = 0;
          queued = [];
          scheduled = false;
          writer = undefined;
        }
      });
      thread.on('exit', (code) => {
        if (writer === thread) {
          if (pending > 0 || code !== 0) warnDropped();
          pending = 0;
          queued = [];
          scheduled = false;
          writer = undefined;
        }
      });
    }
    const thread = writer;
    thread.ref();
    queued.push({ path, timestamp: Date.now(), record });
    pending += 1;
    if (!scheduled) {
      scheduled = true;
      const batch = queued;
      setImmediate(() => {
        if (writer !== thread || queued !== batch) return;
        scheduled = false;
        queued = [];
        try {
          thread.postMessage(batch);
        } catch {
          pending -= batch.length;
          if (pending === 0) thread.unref();
          warnDropped();
        }
      });
    }
  } catch {
    warnDropped();
  }
}

/** Delete only records strictly older than 30 exact days; configuration and storage errors propagate. */
export function purgePilotDiagnostics(
  path: string,
  now: Date = new Date(),
): number {
  if (!(now instanceof Date) || !Number.isFinite(now.getTime()))
    return invalid();
  const cutoff = now.getTime() - RETENTION_MS;
  if (!Number.isSafeInteger(cutoff)) return invalid();
  return withStore(path, (db) => {
    // DELETE-mode rollback journals are transient and SQLite removes them on commit.
    // secure_delete overwrites deleted content in the database; it is not a backup erasure mechanism.
    db.exec('PRAGMA secure_delete = ON');
    return Number(
      db
        .prepare('DELETE FROM pilot_diagnostics WHERE timestamp < ?')
        .run(cutoff).changes,
    );
  });
}
