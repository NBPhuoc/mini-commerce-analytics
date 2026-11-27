import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { lstat, mkdtemp, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readArchive, writeArchive } from './archive.mjs';
import {
  businessSnapshot,
  catalogProductMedia,
  seedBusiness,
  replayPendingPayment,
  seedPendingPayment,
  verifyPendingPayment,
  verifyBusinessPipelineResume,
  verifyProductMedia,
} from './business.mjs';
import {
  backupPostgres,
  restorePostgres,
  seedPostgres,
  verifyFreshPostgres,
  verifyPostgres,
} from './postgres.mjs';
import { createRun } from './runtime.mjs';
import { acquireRecoveryLock, releaseRecoveryLock } from './recovery-lock.mjs';
import {
  seedServices,
  verifyFreshServices,
  verifyServices,
} from './services.mjs';
import {
  backupProductMedia,
  backupStorage,
  restoreProductMedia,
  restoreStorage,
  seedStorage,
  verifyFreshProductMedia,
  verifyFreshStorage,
  verifyOldStorageSecretDenied,
  verifyProductMediaStorage,
  verifyStorage,
} from './storage.mjs';

function archiveMedia(archive) {
  if (!Object.hasOwn(archive, 'productMedia')) return [];
  return Array.isArray(archive.productMedia)
    ? archive.productMedia
    : [archive.productMedia];
}

async function drill(path, business, runs) {
  const fixture = business
    ? { customerHmacKey: randomBytes(32).toString('hex'), pendingReplay: true }
    : {};
  const source = createRun(fixture);
  runs.push(source);
  const marker = randomBytes(16).toString('hex');
  const operatorPassword = 'Aa1!' + randomBytes(24).toString('hex');
  let target;
  let rollback;
  {
    const from = await source.start();
    await seedPostgres(from, marker);
    await verifyPostgres(from, marker);
    await seedStorage(from, marker);
    let fixtureMedia;
    let productMedia = [];
    if (business) {
      from.gate.allow({ webhook: true, jobs: true });
      fixtureMedia = await seedBusiness(from);
    }
    const serviceEvidence = await seedServices(from, marker, operatorPassword);
    let pending;
    if (business) {
      await from.gate.hold();
      pending = await seedPendingPayment(from);
    }
    const recoveryPoint = business ? new Date() : undefined;
    const { expectedBusiness } = await from.captureWithWritersStopped(
      async () => {
        const expectedBusiness = business
          ? await businessSnapshot(from)
          : undefined;
        if (business) await verifyPendingPayment(from, pending);
        const postgres = await backupPostgres(from);
        const object = await backupStorage(from, marker);
        if (business) {
          const metadata = await catalogProductMedia(from);
          assert(
            fixtureMedia.every((expected) =>
              metadata.some((media) => media.objectKey === expected.objectKey),
            ),
            'both checkout images are present in merchant catalog metadata',
          );
          for (const media of metadata)
            productMedia.push(await backupProductMedia(from, media));
        }
        await verifyStorage(from, marker, object);
        await writeArchive(path, {
          marker,
          serviceEvidence,
          files: { ...postgres, object },
          ...(business
            ? { productMedia, customerHmacKey: fixture.customerHmacKey }
            : {}),
        });
        const checked = await readArchive(path, {
          customerHmacKey: fixture.customerHmacKey,
        });
        assert.equal(checked.marker, marker);
        assert.deepEqual(checked.serviceEvidence, serviceEvidence);
        if (business) assert.deepEqual(checked.productMedia, productMedia);
        return { expectedBusiness };
      },
    );
    console.log(
      'Captured and verified source archive with fixture writers stopped and resumed',
    );

    const incident = business ? new Date() : undefined;
    const incidentClock = business ? performance.now() : undefined;
    await assert.rejects(source.reset('wrong-run'), /refusing reset/u);
    await source.reset(source.id);
    console.log(
      'Rejected a mismatched reset and removed source-owned containers and volumes',
    );

    const backup = await readArchive(path, {
      customerHmacKey: fixture.customerHmacKey,
    });
    target = createRun(fixture);
    runs.push(target);
    assert.notEqual(target.id, source.id);
    const to = await target.start();
    assert.notEqual(to.s3.secret, from.s3.secret);
    await verifyFreshPostgres(to, backup.marker);
    await verifyFreshStorage(to, backup.marker);
    const archivedMedia = archiveMedia(backup);
    for (const media of archivedMedia) await verifyFreshProductMedia(to, media);
    const checkoutMedia = business
      ? fixtureMedia.map((expected) => {
          const archived = archivedMedia.find(
            (media) => media.objectKey === expected.objectKey,
          );
          assert(archived, 'archive retains each checkout image');
          return archived;
        })
      : [];
    await verifyFreshServices(to, backup.serviceEvidence);
    await to.restoreWithServicesStopped(() =>
      restorePostgres(to, backup.files),
    );
    await restoreStorage(to, backup.marker, backup.files.object);
    for (const media of archivedMedia) await restoreProductMedia(to, media);
    await verifyPostgres(to, backup.marker);
    await verifyStorage(to, backup.marker, backup.files.object);
    for (const media of archivedMedia)
      await verifyProductMediaStorage(to, media);
    if (business) {
      for (const media of checkoutMedia) await verifyProductMedia(to, media);
      console.log(
        'PASS restored both private and public product images byte for byte',
      );
    }
    await verifyOldStorageSecretDenied(to, backup.marker, from.s3.secret);
    await verifyServices(to, backup.serviceEvidence, operatorPassword);
    if (business) {
      assert.deepEqual(await businessSnapshot(to), expectedBusiness);
      await verifyPendingPayment(to, pending);
      await replayPendingPayment(to, pending);
      await verifyBusinessPipelineResume(to, await businessSnapshot(to));
      console.log(
        'PASS restored Dagster pipeline republishes exact post-replay cash and repeats without duplication',
      );
      const ready = new Date();
      const elapsed = performance.now() - incidentClock;
      const rpoUpperBound = incident - recoveryPoint;
      assert(rpoUpperBound >= 0, 'wall clock moved backwards during backup');
      console.log(
        `Fixture recovery point lower bound UTC: ${recoveryPoint.toISOString()}`,
      );
      console.log(`Fixture incident UTC: ${incident.toISOString()}`);
      console.log(`Fixture verified readiness UTC: ${ready.toISOString()}`);
      console.log(
        `Fixture RPO upper bound: ${rpoUpperBound} ms; restore wall clock: ${elapsed.toFixed(0)} ms`,
      );
      assert(
        rpoUpperBound <= 24 * 60 * 60 * 1000,
        'fixture RPO exceeds 24 hours',
      );
      assert(elapsed <= 4 * 60 * 60 * 1000, 'fixture RTO exceeds 4 hours');

      // Restore the same verified pre-change archive into another fresh graph;
      // never roll back a graph with unknown writers or pre-existing resources.
      await target.reset(target.id);
      rollback = createRun(fixture);
      runs.push(rollback);
      const reverted = await rollback.start();
      await verifyFreshPostgres(reverted, backup.marker);
      await verifyFreshStorage(reverted, backup.marker);
      for (const media of archivedMedia)
        await verifyFreshProductMedia(reverted, media);
      await verifyFreshServices(reverted, backup.serviceEvidence);
      await reverted.restoreWithServicesStopped(() =>
        restorePostgres(reverted, backup.files),
      );
      await restoreStorage(reverted, backup.marker, backup.files.object);
      for (const media of archivedMedia)
        await restoreProductMedia(reverted, media);
      await verifyPostgres(reverted, backup.marker);
      await verifyStorage(reverted, backup.marker, backup.files.object);
      for (const media of archivedMedia)
        await verifyProductMediaStorage(reverted, media);
      for (const media of checkoutMedia)
        await verifyProductMedia(reverted, media);
      await verifyServices(reverted, backup.serviceEvidence, operatorPassword);
      assert.deepEqual(await businessSnapshot(reverted), expectedBusiness);
      await verifyPendingPayment(reverted, pending);
      console.log(
        'Safe rollback by independent restore matched the captured business snapshot and product media',
      );
      console.log(
        'Not verified: scheduled retention, production writer coordination and owner signoff.',
      );
    }
    console.log(
      'Recovered database owners and grants, private object bytes, successful Dagster run and Metabase collection',
    );
  }
}

const args = process.argv.slice(2);
assert(
  args.length === 1 &&
    ['--isolated-fixture', '--business-recovery'].includes(args[0]),
  'explicit --isolated-fixture or --business-recovery required',
);
const business = args[0] === '--business-recovery';
const root = fileURLToPath(new URL('../../../', import.meta.url));
assert(
  (await lstat(join(root, '.git'))).isFile(),
  'run from a dedicated Git worktree',
);
const lock = await acquireRecoveryLock(
  join(root, 'infra', 'apphost', '.aspire', 'mec-recovery.lock'),
);
const runs = [];
const start = performance.now();
try {
  const folder = await mkdtemp(join(tmpdir(), 'mec-aspire-recovery-'));
  const archive = join(folder, 'fixture.json');
  try {
    await drill(archive, business, runs);
  } finally {
    await rm(archive, { force: true });
    await rmdir(folder);
  }
} finally {
  await releaseRecoveryLock(
    lock,
    runs.reverse().map((run) => () => run.cleanup()),
  );
}
console.log(
  'Isolated backup, reset, restore and cleanup passed in ' +
    ((performance.now() - start) / 1000).toFixed(1) +
    ' s',
);
