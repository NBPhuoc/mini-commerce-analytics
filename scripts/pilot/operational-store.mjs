import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { assertPrivateAccess } from './private-access.mjs';

const FILE = 'operational-diagnostics.sqlite';
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const BATCH = 1000;
const SOURCES = new Set(['application', 'worker', 'provider', 'frontend', 'infrastructure', 'analytics']);
const LEVELS = new Set(['debug', 'info', 'warn', 'error']);

const TABLE_SQL = `CREATE TABLE diagnostics (
        id INTEGER PRIMARY KEY,
        recorded_at INTEGER NOT NULL,
        source TEXT NOT NULL,
        level TEXT NOT NULL,
        status_code INTEGER,
        duration_ms INTEGER
      ) STRICT`;
const INDEX_SQL = 'CREATE INDEX diagnostics_age ON diagnostics(recorded_at, id)';

function validateStore(db) {
  const objects = db.prepare("SELECT type, name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all();
  if (db.prepare('PRAGMA application_id').get().application_id !== 1296384847 ||
      objects.length !== 2 ||
      objects[0].type !== 'table' || objects[0].name !== 'diagnostics' || objects[0].sql !== TABLE_SQL ||
      objects[1].type !== 'index' || objects[1].name !== 'diagnostics_age' || objects[1].sql !== INDEX_SQL) {
    throw new Error('Foreign diagnostic store');
  }
}
function instant(clock) {
  const value = clock();
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('Invalid diagnostic clock');
  return value;
}

// Free text, nested data, URLs, headers and raw bodies are never persisted.
function sanitize(input) {
  const { source, level, statusCode, durationMs } = input ?? {};
  if (!SOURCES.has(source) || !LEVELS.has(level)) {
    throw new Error('Invalid diagnostic classification');
  }
  const status = Number.isInteger(statusCode) && statusCode >= 100 && statusCode <= 599
    ? statusCode : null;
  const duration = Number.isSafeInteger(durationMs) && durationMs >= 0 && durationMs <= 86400000
    ? durationMs : null;
  return { source, level, status, duration };
}

/** A private, single-owner pilot store. No service is connected to this API yet. */
export async function openOperationalStore({ directory, create = false, clock = Date.now }) {
  if (!isAbsolute(directory) || resolve(directory) !== await realpath(directory)) {
    throw new Error('Diagnostic directory must be absolute and canonical');
  }
  await assertPrivateAccess(directory, { kind: 'directory', protectedAcl: true });
  const path = join(directory, FILE);
  if (create) {
    const handle = await open(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
    await handle.close();
  }
  await assertPrivateAccess(path, { kind: 'file' });
  let db;
  try {
    db = new DatabaseSync(path);
    db.exec('PRAGMA busy_timeout = 0;');
    if (create) {
      db.exec(`PRAGMA application_id = 1296384847; ${TABLE_SQL}; ${INDEX_SQL};`);
    }
    validateStore(db);
    db.exec('PRAGMA journal_mode = DELETE; PRAGMA secure_delete = ON;');
  } catch {
    db?.close();
    throw new Error('Cannot open operational diagnostic store');
  }
  return {
    record(input) {
      const entry = sanitize(input);
      try {
        db.prepare('INSERT INTO diagnostics (recorded_at, source, level, status_code, duration_ms) VALUES (?, ?, ?, ?, ?)')
          .run(instant(clock), entry.source, entry.level, entry.status, entry.duration);
      } catch {
        throw new Error('Cannot record operational diagnostic');
      }
    },
    purge() {
      const cutoff = instant(clock) - RETENTION_MS;
      try {
        db.exec('BEGIN IMMEDIATE');
        validateStore(db);
        const result = db.prepare('DELETE FROM diagnostics WHERE id IN (SELECT id FROM diagnostics WHERE recorded_at < ? ORDER BY recorded_at, id LIMIT ?)').run(cutoff, BATCH);
        const remaining = db.prepare('SELECT EXISTS(SELECT 1 FROM diagnostics WHERE recorded_at < ?) AS found').get(cutoff).found === 1;
        db.exec('COMMIT');
        return { deleted: Number(result.changes), remaining };
      } catch {
        try { db.exec('ROLLBACK'); } catch { /* No transaction was acquired. */ }
        throw new Error('Operational diagnostic retention failed');
      }
    },
    read() {
      try {
        return db.prepare('SELECT recorded_at, source, level, status_code, duration_ms FROM diagnostics ORDER BY id').all().map((row) => ({ ...row }));
      } catch {
        throw new Error('Cannot read operational diagnostics');
      }
    },
    close() { db.close(); },
  };
}
