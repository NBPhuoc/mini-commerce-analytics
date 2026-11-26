import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { cpus, totalmem } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import pins from '../../../../infra/versions.lock.json' with { type: 'json' };
import pg from '../../../../packages/merchant-db/node_modules/pg/lib/index.js';

const suffix = randomBytes(8).toString('hex');
const container = `mec-sp02-${suffix}`;
const password = randomBytes(24).toString('hex');
const docker = (...args) => {
  const result = spawnSync('docker', args, {
    encoding: 'utf8',
    timeout: 120000,
    env: { ...process.env, POSTGRES_PASSWORD: password },
  });
  if (result.status !== 0)
    throw new Error(`docker ${args[0]} failed: ${result.stderr}`);
  return result.stdout.trim();
};
const percentile = (values, fraction) =>
  [...values].sort((a, b) => a - b)[Math.ceil(values.length * fraction) - 1];
const wait = (ms) => delay(ms);
let started = false;
let pool;
let sampler;
const borrowed = new Set();
try {
  docker(
    'run',
    '-d',
    '--name',
    container,
    '--cpus=2',
    '--memory=1g',
    '--tmpfs',
    '/var/lib/postgresql/data:size=512m,mode=1777',
    '-e',
    'POSTGRES_PASSWORD',
    '-p',
    '127.0.0.1::5432',
    `${pins.images.postgres.repository}:${pins.images.postgres.tag}@${pins.images.postgres.digest}`,
  );
  started = true;
  const port = docker('port', container, '5432/tcp').split(':').at(-1);
  const connectionString = `postgresql://postgres:${password}@127.0.0.1:${port}/postgres`;
  for (let attempt = 0; attempt < 60; attempt++) {
    pool = new pg.Pool({
      connectionString,
      max: 16,
      connectionTimeoutMillis: 2000,
      statement_timeout: 10000,
    });
    pool.on('acquire', (client) => borrowed.add(client));
    pool.on('release', (_error, client) => borrowed.delete(client));
    try {
      await pool.query('SELECT 1');
      break;
    } catch (error) {
      await pool.end();
      pool = undefined;
      if (attempt === 59) throw error;
      await wait(500);
    }
  }
  await pool.query(`
    CREATE TABLE revision_counter (singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton), revision bigint NOT NULL);
    INSERT INTO revision_counter (revision) VALUES (0);
    CREATE TABLE business_row (id text PRIMARY KEY, value integer NOT NULL, business_at timestamptz NOT NULL);
    CREATE TABLE change_journal (revision bigint NOT NULL, entity text NOT NULL, entity_key text NOT NULL, version integer NOT NULL, op text NOT NULL, business_at timestamptz NOT NULL, PRIMARY KEY (revision, entity, entity_key, version));
  `);
  const mutate = async (connection, id, value, businessAt, pauseAfter) => {
    const ownsClient = typeof connection.totalCount === 'number';
    const client = ownsClient ? await connection.connect() : connection;
    try {
      await client.query('BEGIN');
      await client.query(
        `
        INSERT INTO business_row(id, value, business_at) VALUES ($1, $2, $3)
        ON CONFLICT (id) DO UPDATE SET value = EXCLUDED.value, business_at = EXCLUDED.business_at
      `,
        [id, value, businessAt],
      );
      const revision = await client.query(
        `
        WITH next_revision AS (
          UPDATE revision_counter SET revision = revision + 1 WHERE singleton RETURNING revision
        )
        INSERT INTO change_journal(revision, entity, entity_key, version, op, business_at)
        SELECT revision, 'synthetic', $1, $2, 'upsert', $3 FROM next_revision
        RETURNING revision
      `,
        [id, value, businessAt],
      );
      if (pauseAfter) await pauseAfter();
      await client.query('COMMIT');
      return Number(revision.rows[0].revision);
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      if (ownsClient) client.release();
    }
  };
  const mutateBulk = async (connection, changes, rollback = false) => {
    const ownsClient = typeof connection.totalCount === 'number';
    const client = ownsClient ? await connection.connect() : connection;
    try {
      await client.query('BEGIN');
      for (const change of changes) {
        if (change.op === 'tombstone') {
          await client.query('DELETE FROM business_row WHERE id = $1', [
            change.id,
          ]);
        } else {
          await client.query(
            `
            INSERT INTO business_row(id, value, business_at) VALUES ($1, $2, $3)
            ON CONFLICT (id) DO UPDATE SET value = EXCLUDED.value, business_at = EXCLUDED.business_at
          `,
            [change.id, change.value, change.businessAt],
          );
        }
      }
      const revision = Number(
        (
          await client.query(
            'UPDATE revision_counter SET revision = revision + 1 WHERE singleton RETURNING revision',
          )
        ).rows[0].revision,
      );
      for (const change of changes) {
        await client.query(
          `
          INSERT INTO change_journal(revision, entity, entity_key, version, op, business_at)
          VALUES ($1, 'synthetic', $2, $3, $4, $5)
        `,
          [
            revision,
            change.id,
            change.version,
            change.op,
            change.businessAt,
          ],
        );
      }
      await client.query(rollback ? 'ROLLBACK' : 'COMMIT');
      return revision;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      if (ownsClient) client.release();
    }
  };

  const beforeBulkRollback = Number(
    (await pool.query('SELECT revision FROM revision_counter')).rows[0]
      .revision,
  );
  await mutateBulk(
    pool,
    [
      {
        id: 'rolled-back-bulk',
        value: 99,
        version: 1,
        op: 'upsert',
        businessAt: '2026-02-01T12:00:00Z',
      },
    ],
    true,
  );
  assert.equal(
    Number(
      (await pool.query('SELECT revision FROM revision_counter')).rows[0]
        .revision,
    ),
    beforeBulkRollback,
  );
  assert.equal(
    (
      await pool.query(
        "SELECT count(*) FROM business_row WHERE id = 'rolled-back-bulk'",
      )
    ).rows[0].count,
    '0',
  );
  assert.equal(
    (
      await pool.query(
        "SELECT count(*) FROM change_journal WHERE entity_key = 'rolled-back-bulk'",
      )
    ).rows[0].count,
    '0',
  );

  // Rollback leaves neither the business mutation nor a consumed tail revision.
  const rolledBack = await pool.connect();
  await rolledBack.query('BEGIN');
  await rolledBack.query(
    "INSERT INTO business_row VALUES ('rollback', 1, '2026-01-01T00:00:00Z')",
  );
  await rolledBack.query(
    `WITH next_revision AS (UPDATE revision_counter SET revision = revision + 1 WHERE singleton RETURNING revision) INSERT INTO change_journal SELECT revision, 'synthetic', 'rollback', 1, 'upsert', '2026-01-01T00:00:00Z' FROM next_revision`,
  );
  await rolledBack.query('ROLLBACK');
  rolledBack.release();
  assert.equal(
    (await pool.query('SELECT revision FROM revision_counter')).rows[0]
      .revision,
    '0',
  );
  assert.equal(
    (
      await pool.query(
        "SELECT count(*) FROM change_journal WHERE entity_key = 'rollback'",
      )
    ).rows[0].count,
    '0',
  );

  // Deliberately hold the tail lock to prove the second revision waits until first commit.
  const c1 = await pool.connect();
  const c2 = await pool.connect();
  const tailHeld = Promise.withResolvers();
  const releaseTail = Promise.withResolvers();
  let write1;
  let write2;
  let r1;
  let r2;
  let firstWasUncommitted;
  let waitingSessions;
  try {
    write1 = mutate(c1, 'same-time-a', 1, '2026-02-01T12:00:00Z', () => {
      tailHeld.resolve();
      return releaseTail.promise;
    });
    await Promise.race([tailHeld.promise, write1]);
    write2 = mutate(c2, 'same-time-b', 1, '2026-02-01T12:00:00Z');
    for (let attempt = 0; attempt < 100; attempt++) {
      const result = await pool.query(
        'SELECT $2::integer = ANY(pg_blocking_pids($1)) AS blocked',
        [c2.processID, c1.processID],
      );
      if (result.rows[0].blocked) {
        waitingSessions = 1;
        break;
      }
      await wait(10);
    }
    firstWasUncommitted =
      (await pool.query('SELECT count(*) FROM change_journal')).rows[0]
        .count === '0';
    releaseTail.resolve();
    [r1, r2] = await Promise.all([write1, write2]);
  } finally {
    releaseTail.resolve();
    await Promise.allSettled([write1, write2].filter(Boolean));
    c1.release();
    c2.release();
  }
  assert.equal(firstWasUncommitted, true);
  assert.equal(waitingSessions, 1);
  assert.ok(r2 > r1, 'revision order follows commit order');
  assert.equal(
    (
      await pool.query(
        "SELECT count(DISTINCT business_at) FROM business_row WHERE id LIKE 'same-time-%'",
      )
    ).rows[0].count,
    '1',
  );

  // Late update to an old business timestamp is included by revision, not event time.
  const oldRevision = await mutate(
    pool,
    'old-order',
    1,
    '2020-01-01T00:00:00Z',
  );
  const updatedOldRevision = await mutate(
    pool,
    'old-order',
    2,
    '2020-01-01T00:00:00Z',
  );
  assert.ok(updatedOldRevision > oldRevision);
  const countJournal = async (client, lower, upper) =>
    Number(
      (
        await client.query(
          'SELECT count(*) FROM change_journal WHERE revision > $1 AND revision <= $2',
          [lower, upper],
        )
      ).rows[0].count,
    );
  const previous = Number(
    (await pool.query('SELECT revision FROM revision_counter')).rows[0]
      .revision,
  );
  const bulkChanges = [
    {
      id: 'bulk-a',
      value: 11,
      version: 1,
      op: 'upsert',
      businessAt: '2026-02-02T00:00:00Z',
    },
    {
      id: 'bulk-b',
      value: 13,
      version: 1,
      op: 'upsert',
      businessAt: '2026-02-02T00:00:00Z',
    },
    {
      id: 'old-order',
      value: 5,
      version: 3,
      op: 'upsert',
      businessAt: '2020-01-01T00:00:00Z',
    },
    {
      id: 'same-time-a',
      version: 2,
      op: 'tombstone',
      businessAt: '2026-02-01T12:00:00Z',
    },
  ];
  const bulkRevision = await mutateBulk(pool, bulkChanges);
  const snapshot = await pool.connect();
  await snapshot.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
  const cutoff = Number(
    (
      await snapshot.query(
        'SELECT coalesce(max(revision), 0) AS cutoff FROM change_journal',
      )
    ).rows[0].cutoff,
  );
  assert.ok(bulkRevision > previous);
  assert.ok(bulkRevision <= cutoff);
  const sourceCount = Number(
    (await snapshot.query('SELECT count(*) FROM business_row')).rows[0].count,
  );
  const sourceSum = Number(
    (await snapshot.query('SELECT coalesce(sum(value), 0) FROM business_row'))
      .rows[0].coalesce,
  );
  const replay = await snapshot.query(
    `
    SELECT revision, entity, entity_key, version
    FROM change_journal
    WHERE revision > $1 AND revision <= $2
    ORDER BY revision, entity, entity_key, version
  `,
    [previous, cutoff],
  );
  const changed = await snapshot.query(
    `
    SELECT c.entity_key, latest.op, b.value, b.business_at
    FROM (
      SELECT DISTINCT entity_key
      FROM change_journal
      WHERE entity = 'synthetic' AND revision > $1 AND revision <= $2
    ) c
    JOIN LATERAL (
      SELECT op
      FROM change_journal
      WHERE entity = 'synthetic' AND entity_key = c.entity_key
        AND revision > $1 AND revision <= $2
      ORDER BY revision DESC, version DESC
      LIMIT 1
    ) latest ON true
    LEFT JOIN business_row b ON b.id = c.entity_key
    ORDER BY c.entity_key
  `,
    [previous, cutoff],
  );
  const changedKeys = changed.rows.map((row) => row.entity_key);
  assert.deepEqual(changedKeys, bulkChanges.map((change) => change.id).sort());
  assert.equal(replay.rowCount, bulkChanges.length);
  assert.equal(
    new Set(replay.rows.map((row) => row.entity_key)).size,
    bulkChanges.length,
  );
  const tombstone = changed.rows.find((row) => row.entity_key === 'same-time-a');
  assert.equal(tombstone.op, 'tombstone');
  assert.equal(tombstone.value, null);
  const deltaRows = changed.rows.filter((row) => row.value !== null);
  const independent = await snapshot.query(
    `
    SELECT count(*) AS rows, coalesce(sum(value), 0) AS value_sum
    FROM business_row
    WHERE id = ANY($1::text[])
  `,
    [changedKeys],
  );
  assert.equal(Number(independent.rows[0].rows), deltaRows.length);
  assert.equal(
    Number(independent.rows[0].value_sum),
    deltaRows.reduce((sum, row) => sum + row.value, 0),
  );
  assert.equal(deltaRows.length, 3);
  assert.equal(Number(independent.rows[0].value_sum), 29);

  await snapshot.query(
    'CREATE TEMP TABLE rebuild_candidate (id text PRIMARY KEY, value integer NOT NULL, business_at timestamptz NOT NULL) ON COMMIT DROP',
  );
  const rebuild = async () => {
    await snapshot.query('DELETE FROM rebuild_candidate');
    await snapshot.query(
      `
      INSERT INTO rebuild_candidate(id, value, business_at)
      SELECT b.id, b.value, b.business_at
      FROM business_row b
      JOIN (
        SELECT DISTINCT entity_key
        FROM change_journal
        WHERE entity = 'synthetic' AND revision > $1 AND revision <= $2
      ) changed ON changed.entity_key = b.id
      ORDER BY b.id
    `,
      [previous, cutoff],
    );
    return (
      await snapshot.query(
        'SELECT id, value, business_at FROM rebuild_candidate ORDER BY id',
      )
    ).rows;
  };
  const firstRebuild = await rebuild();
  const secondRebuild = await rebuild();
  assert.deepEqual(secondRebuild, firstRebuild);
  assert.equal(secondRebuild.length, 3);

  // A real concurrent old-row update commits after this snapshot's cutoff.
  const concurrentOldRevision = await mutate(
    pool,
    'old-order',
    6,
    '2020-01-01T00:00:00Z',
  );
  assert.ok(concurrentOldRevision > cutoff);
  assert.equal(
    Number(
      (await snapshot.query('SELECT max(revision) FROM change_journal')).rows[0]
        .max,
    ),
    cutoff,
  );
  assert.equal(
    Number(
      (await snapshot.query("SELECT value FROM business_row WHERE id = 'old-order'"))
        .rows[0].value,
    ),
    5,
  );
  assert.equal(
    Number(
      (
        await pool.query(
          "SELECT value FROM business_row WHERE id = 'old-order'",
        )
      ).rows[0].value,
    ),
    6,
  );
  const afterSnapshot = await mutate(
    pool,
    'after-cutoff',
    7,
    '2026-02-01T12:00:00Z',
  );
  assert.ok(afterSnapshot > cutoff);
  assert.equal(
    Number(
      (
        await snapshot.query(
          "SELECT count(*) FROM business_row WHERE id = 'after-cutoff'",
        )
      ).rows[0].count,
    ),
    0,
  );
  assert.equal(
    Number(
      (
        await snapshot.query(
          "SELECT count(*) FROM change_journal WHERE entity_key = 'after-cutoff'",
        )
      ).rows[0].count,
    ),
    0,
  );
  assert.equal(
    Number(
      (await snapshot.query('SELECT count(*) FROM business_row')).rows[0].count,
    ),
    sourceCount,
  );
  assert.equal(
    Number(
      (await snapshot.query('SELECT coalesce(sum(value), 0) FROM business_row'))
        .rows[0].coalesce,
    ),
    sourceSum,
  );
  assert.equal(
    (await countJournal(snapshot, previous, cutoff)),
    replay.rowCount,
  );
  assert.equal(
    replay.rows.filter((row) => row.entity_key === 'old-order').length,
    1,
  );
  await snapshot.query('COMMIT');
  snapshot.release();
  console.log(
    `PASS correctness: rollback incl. bulk transaction, commit-ordered revisions ${r1}<${r2}, identical timestamps, late update ${oldRevision}->${updatedOldRevision}, bulk revision=${bulkRevision} range=(${previous},${cutoff}] journal_rows=${replay.rowCount} distinct_keys=${changedKeys.length} live_rows=${deltaRows.length} sum=${independent.rows[0].value_sum} tombstone=same-time-a deterministic_rebuild=2x${secondRebuild.length} concurrent_old_update=${concurrentOldRevision} later_write=${afterSnapshot} excluded`,
  );

  // Compare an uncontended single-writer baseline with the serialized tail under competition.
  const baselineLatencies = [];
  for (let i = 0; i < 40; i++) {
    const start = performance.now();
    await mutate(pool, `baseline-${i}`, i, '2026-03-01T00:00:00Z');
    baselineLatencies.push(performance.now() - start);
  }
  let lockWaitSamples = 0;
  sampler = setInterval(async () => {
    try {
      const result = await pool.query(
        "SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query ILIKE '%next_revision%'",
      );
      lockWaitSamples += result.rows[0].n;
    } catch {
      // Sampling may overlap pool shutdown.
    }
  }, 5);
  const workerCount = 8;
  const writesPerWorker = 100;
  const latencies = [];
  const startedAt = performance.now();
  await Promise.all(
    Array.from({ length: workerCount }, async (_, worker) => {
      for (let i = 0; i < writesPerWorker; i++) {
        const start = performance.now();
        await mutate(pool, `bench-${worker}-${i}`, i, '2026-03-01T00:00:00Z');
        latencies.push(performance.now() - start);
      }
    }),
  );
  clearInterval(sampler);
  sampler = undefined;
  const elapsedMs = performance.now() - startedAt;
  const resourceStats = docker(
    'stats',
    '--no-stream',
    '--format',
    '{{.CPUPerc}}|{{.MemUsage}}',
    container,
  ).split('|');
  const pgVersion = (await pool.query('SHOW server_version')).rows[0]
    .server_version;
  assert.equal(
    await pool
      .query(
        "SELECT count(*) FROM change_journal WHERE entity_key LIKE 'bench-%'",
      )
      .then((result) => Number(result.rows[0].count)),
    workerCount * writesPerWorker,
  );
  console.log(
    `BENCH PostgreSQL=${pgVersion} Node=${process.version} host_cpu=${cpus()[0].model} host_logical_cpus=${cpus().length} host_memory_GiB=${(totalmem() / 2 ** 30).toFixed(1)} limits=2_CPU/1GiB container_cpu=${resourceStats[0]} container_memory=${resourceStats[1]} baseline_commits=${baselineLatencies.length} baseline_p95_ms=${percentile(baselineLatencies, 0.95).toFixed(2)} contended_commits=${workerCount * writesPerWorker} workers=${workerCount} elapsed_ms=${elapsedMs.toFixed(1)} throughput_tps=${((workerCount * writesPerWorker * 1000) / elapsedMs).toFixed(1)} contended_p50_ms=${percentile(latencies, 0.5).toFixed(2)} contended_p95_ms=${percentile(latencies, 0.95).toFixed(2)} contended_max_ms=${Math.max(...latencies).toFixed(2)} sampled_lock_wait_sessions=${lockWaitSamples} sample_interval_ms=5`,
  );
  console.log(
    'LIMIT: local synthetic fixture only; sampled pg_stat_activity wait sessions are approximate, not accumulated lock-wait duration or an NFR pass.',
  );
} finally {
  clearInterval(sampler);
  for (const client of [...borrowed])
    client.release(new Error('Ending disposable spike connection'));
  if (pool) await pool.end();
  if (started) docker('rm', '-f', '-v', container);
}
