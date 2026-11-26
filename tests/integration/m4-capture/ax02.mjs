import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pg from '../../../apps/merchant-api/node_modules/pg/lib/index.js';

const captureModule =
  '../../../apps/merchant-api/dist/modules/settlement/capture.service.js';

// The child receives the disposable connection over IPC, not its command line or logs.
if (process.argv[2] === '--child') {
  process.once(
    'message',
    async ({ connectionString, action, evidence, source, ingressId }) => {
      const pool = new pg.Pool({ connectionString, statement_timeout: 10000 });
      try {
        const { CaptureService } = await import(captureModule);
        const service = new CaptureService(pool, 'merchant-test');
        if (action === 'crash') {
          // accept calls reconcile only after its synchronous ingress COMMIT returns.
          service.reconcile = () => process.exit(73);
          await service.accept(evidence, source);
          throw new Error('accept returned without reaching the crash seam');
        }
        const result = await service.reconcile(ingressId);
        process.send({ result }, () => pool.end().then(() => process.exit(0)));
      } catch (error) {
        process.send({ error: String(error) }, () =>
          pool.end().then(() => process.exit(1)),
        );
      }
    },
  );
}

function child(message, expectedCode) {
  return new Promise((resolve, reject) => {
    const proc = fork(fileURLToPath(import.meta.url), ['--child'], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    let reply;
    const timer = setTimeout(() => proc.kill(), 15000);
    proc.on('message', (value) => {
      reply = value;
    });
    proc.on('error', reject);
    proc.on('exit', (code, signal) => {
      clearTimeout(timer);
      if (code !== expectedCode)
        reject(
          new Error(
            `AX-02 child exit ${code}, signal ${signal}, ${reply?.error ?? 'no error detail'}`,
          ),
        );
      else resolve(reply?.result);
    });
    proc.send(message);
  });
}

async function waitFor(check, label) {
  const until = Date.now() + 20000;
  while (Date.now() < until) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

export async function ax02({ admin, pool, fixture, owner, connectionString }) {
  const { CaptureService } = await import(captureModule);
  const { OrderLifecycleService } =
    await import('../../../apps/merchant-api/dist/modules/orders/order-lifecycle.module.js');
  const capture = new CaptureService(pool, 'merchant-test');
  const lifecycle = new OrderLifecycleService(pool);
  await admin.query(
    "INSERT INTO merchant.account_roles(account_id,role_code) VALUES ($1,'CUSTOMER')",
    [owner],
  );
  const sessionId = (
    await admin.query(
      "INSERT INTO merchant.sessions(account_id,expires_at) VALUES ($1,clock_timestamp()+interval '1 day') RETURNING id",
      [owner],
    )
  ).rows[0].id;
  const actor = { accountId: owner, sessionId };

  async function withStock(late) {
    const evidence = await fixture(late);
    const category = randomUUID(),
      product = randomUUID(),
      sku = randomUUID();
    const line = randomUUID(),
      reservation = randomUUID();
    const code = `AX02-${randomUUID().replaceAll('-', '').toUpperCase()}`;
    await admin.query(
      "INSERT INTO merchant.categories(id,name,status) VALUES ($1,'AX02 synthetic','ACTIVE')",
      [category],
    );
    await admin.query(
      "INSERT INTO merchant.products(id,category_id,name,description,status) VALUES ($1,$2,'Synthetic','','ACTIVE')",
      [product, category],
    );
    await admin.query(
      "INSERT INTO merchant.skus(id,product_id,code,attributes,price_vnd,status) VALUES ($1,$2,$3,'{}',100,'ACTIVE')",
      [sku, product, code],
    );
    await admin.query(
      'INSERT INTO merchant.inventory_balances(sku_id,physical,reserved) VALUES ($1,10,1)',
      [sku],
    );
    await admin.query(
      "INSERT INTO merchant.order_lines(id,order_id,sku_id,product_id,category_id,product_name,category_name,sku_code,attributes,quantity,unit_price_vnd,line_total_vnd) VALUES ($1,$2,$3,$4,$5,'Synthetic','AX02 synthetic',$6,'{}',1,100,100)",
      [line, evidence.orderRef, sku, product, category, code],
    );
    await admin.query(
      'INSERT INTO merchant.reservations(id,order_line_id,quantity,expires_at) SELECT $1,$2,1,payment_deadline FROM merchant.orders WHERE id=$3',
      [reservation, line, evidence.orderRef],
    );
    return { evidence, sku, reservation };
  }

  async function state(f) {
    return (
      await admin.query(
        `SELECT o.status AS order_status,p.status AS payment_status,
      r.status AS reservation_status,b.physical,b.reserved,
      (SELECT count(*)::int FROM merchant.stock_movements WHERE effect_ref=$3 AND effect_type='RELEASE') AS releases,
      (SELECT count(*)::int FROM merchant.payment_ingress WHERE obligation_id=p.id) AS ingress,
      (SELECT count(*)::int FROM merchant.receipts WHERE obligation_id=p.id AND disposition='SETTLEMENT') AS settlements,
      (SELECT count(*)::int FROM merchant.receipts WHERE obligation_id=p.id AND disposition='LATE') AS late,
      (SELECT count(*)::int FROM merchant.refund_obligations f JOIN merchant.receipts r2 ON r2.id=f.receipt_id WHERE r2.obligation_id=p.id AND f.amount_vnd=100 AND f.reason_code='LATE' AND f.status='REQUIRED') AS refunds,
      (SELECT count(*)::int FROM merchant.confirmed_refunds f JOIN merchant.refund_obligations fo ON fo.id=f.refund_id JOIN merchant.receipts r2 ON r2.id=fo.receipt_id WHERE r2.obligation_id=p.id) AS confirmed_refunds,
      (SELECT count(*)::int FROM mock_payment.transactions WHERE id=$4) AS provider_transactions,
      (SELECT count(*)::int FROM mock_payment.receipts WHERE id=$5) AS provider_receipts
      FROM merchant.orders o JOIN merchant.payment_obligations p ON p.order_id=o.id
      JOIN merchant.reservations r ON r.id=$3 JOIN merchant.inventory_balances b ON b.sku_id=$2 WHERE o.id=$1`,
        [
          f.evidence.orderRef,
          f.sku,
          f.reservation,
          f.evidence.transactionId,
          f.evidence.receiptId,
        ],
      )
    ).rows[0];
  }

  // Expiry holds the real order lock while ingress attempts to acquire it.
  const race = await withStock(true);
  const source = { kind: 'WEBHOOK', eventId: randomUUID() };
  await admin.query(
    `CREATE FUNCTION merchant.ax02_expiry_barrier() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock(15002, 14); RETURN NEW; END $$`,
  );
  await admin.query(
    `CREATE TRIGGER ax02_expiry_barrier BEFORE UPDATE ON merchant.orders FOR EACH ROW WHEN (NEW.id = '${race.evidence.orderRef}' AND NEW.status = 'EXPIRED') EXECUTE FUNCTION merchant.ax02_expiry_barrier()`,
  );
  let expiry, accepting;
  try {
    await admin.query('SELECT pg_advisory_lock(15002, 14)');
    expiry = lifecycle.expire(race.evidence.orderRef, owner).then(
      (result) => ({ result }),
      (error) => ({ error }),
    );
    await waitFor(
      async () =>
        (
          await admin.query(
            "SELECT 1 FROM pg_stat_activity WHERE wait_event='advisory' AND pg_backend_pid() = ANY(pg_blocking_pids(pid))",
          )
        ).rowCount,
      'expiry holding the order lock',
    );
    accepting = capture.accept(race.evidence, source).then(
      (result) => ({ result }),
      (error) => ({ error }),
    );
    await waitFor(
      async () =>
        (
          await admin.query(
            "SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE 'SELECT id FROM merchant.orders WHERE id=%FOR UPDATE' AND cardinality(pg_blocking_pids(pid)) > 0",
          )
        ).rowCount,
      'ingress waiting on the order lock',
    );
    await admin.query('SELECT pg_advisory_unlock(15002, 14)');
    const expired = await expiry,
      accepted = await accepting;
    if (expired.error) throw expired.error;
    if (accepted.error) throw accepted.error;
    assert.equal(expired.result, 'EXPIRED');
    assert.equal(accepted.result.disposition, 'LATE');
    assert.deepEqual(
      await capture.accept(race.evidence, source),
      accepted.result,
    );
    assert.deepEqual(
      await capture.reconcile(accepted.result.ingressId),
      accepted.result,
    );
    assert.equal(
      await lifecycle.expire(race.evidence.orderRef, owner),
      'TERMINAL',
    );
    assert.deepEqual(await state(race), {
      order_status: 'EXPIRED',
      payment_status: 'UNPAID',
      reservation_status: 'RELEASED',
      physical: 10,
      reserved: 0,
      releases: 1,
      ingress: 1,
      settlements: 0,
      late: 1,
      refunds: 1,
      confirmed_refunds: 0,
      provider_transactions: 0,
      provider_receipts: 0,
    });
  } finally {
    await admin.query('SELECT pg_advisory_unlock_all()');
    if (expiry) await expiry;
    if (accepting) await accepting;
    await admin.query('DROP TRIGGER ax02_expiry_barrier ON merchant.orders');
    await admin.query('DROP FUNCTION merchant.ax02_expiry_barrier()');
  }

  // Cancellation owns the order lock before the verified capture can commit.
  const cancelRace = await withStock(false);
  const cancelSource = { kind: 'WEBHOOK', eventId: randomUUID() };
  const cancelKey = randomUUID();
  const cancelInput = {
    expectedVersion: '1',
    reason: 'Synthetic cancellation',
  };
  await admin.query(
    `CREATE FUNCTION merchant.t50_cancel_barrier() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock(15002, 15); RETURN NEW; END $$`,
  );
  await admin.query(
    `CREATE TRIGGER t50_cancel_barrier BEFORE UPDATE ON merchant.orders FOR EACH ROW WHEN (NEW.id = '${cancelRace.evidence.orderRef}' AND NEW.status = 'CANCELLED') EXECUTE FUNCTION merchant.t50_cancel_barrier()`,
  );
  let cancelling, capturing;
  try {
    await admin.query('SELECT pg_advisory_lock(15002, 15)');
    cancelling = lifecycle
      .cancel(
        actor,
        cancelRace.evidence.orderRef,
        cancelKey,
        cancelInput,
        false,
      )
      .then(
        (result) => ({ result }),
        (error) => ({ error }),
      );
    await waitFor(
      async () =>
        (
          await admin.query(
            "SELECT 1 FROM pg_stat_activity WHERE wait_event='advisory' AND pg_backend_pid() = ANY(pg_blocking_pids(pid))",
          )
        ).rowCount,
      'cancellation holding the order lock',
    );
    capturing = capture.accept(cancelRace.evidence, cancelSource).then(
      (result) => ({ result }),
      (error) => ({ error }),
    );
    await waitFor(
      async () =>
        (
          await admin.query(
            "SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE 'SELECT id FROM merchant.orders WHERE id=%FOR UPDATE' AND cardinality(pg_blocking_pids(pid)) > 0",
          )
        ).rowCount,
      'capture waiting on the cancelled order lock',
    );
    await admin.query('SELECT pg_advisory_unlock(15002, 15)');
    const cancelled = await cancelling;
    const accepted = await capturing;
    if (cancelled.error) throw cancelled.error;
    if (accepted.error) throw accepted.error;
    assert.equal(cancelled.result.status, 'CANCELLED');
    assert.equal(accepted.result.disposition, 'LATE');
    assert.deepEqual(
      await lifecycle.cancel(
        actor,
        cancelRace.evidence.orderRef,
        cancelKey,
        cancelInput,
        false,
      ),
      cancelled.result,
    );
    assert.deepEqual(
      await capture.accept(cancelRace.evidence, cancelSource),
      accepted.result,
    );
    assert.deepEqual(
      await capture.reconcile(accepted.result.ingressId),
      accepted.result,
    );
    assert.deepEqual(await state(cancelRace), {
      order_status: 'CANCELLED',
      payment_status: 'UNPAID',
      reservation_status: 'RELEASED',
      physical: 10,
      reserved: 0,
      releases: 1,
      ingress: 1,
      settlements: 0,
      late: 1,
      refunds: 1,
      confirmed_refunds: 0,
      provider_transactions: 0,
      provider_receipts: 0,
    });
    const totals = await admin.query(
      `SELECT
        (SELECT count(*)::int FROM merchant.receipts WHERE obligation_id=p.id) AS receipts,
        (SELECT count(*)::int FROM merchant.refund_obligations f JOIN merchant.receipts r ON r.id=f.receipt_id WHERE r.obligation_id=p.id) AS refunds,
        (SELECT count(*)::int FROM merchant.reservations r JOIN merchant.order_lines l ON l.id=r.order_line_id WHERE l.order_id=p.order_id) AS reservations,
        (SELECT count(*)::int FROM merchant.stock_movements WHERE sku_id=$2) AS movements
       FROM merchant.payment_obligations p WHERE p.order_id=$1`,
      [cancelRace.evidence.orderRef, cancelRace.sku],
    );
    assert.deepEqual(totals.rows, [
      { receipts: 1, refunds: 1, reservations: 1, movements: 1 },
    ]);
  } finally {
    await admin.query('SELECT pg_advisory_unlock_all()');
    if (cancelling) await cancelling;
    if (capturing) await capturing;
    await admin.query('DROP TRIGGER t50_cancel_barrier ON merchant.orders');
    await admin.query('DROP FUNCTION merchant.t50_cancel_barrier()');
  }

  // A real process exits at the post-COMMIT seam, before materialization.
  const recovery = await withStock(false);
  const recoverySource = { kind: 'WEBHOOK', eventId: randomUUID() };
  await admin.query(
    `UPDATE merchant.orders SET created_at=t.deadline-interval '15 minutes',payment_deadline=t.deadline FROM (SELECT clock_timestamp()+interval '12 seconds' AS deadline) t WHERE id=$1`,
    [recovery.evidence.orderRef],
  );
  await child(
    {
      connectionString,
      action: 'crash',
      evidence: recovery.evidence,
      source: recoverySource,
    },
    73,
  );
  const committed = await admin.query(
    `SELECT i.id, pg_xact_commit_timestamp(i.xmin) IS NOT NULL AS has_time,
    pg_xact_commit_timestamp(i.xmin) < o.payment_deadline AS timely,
    (SELECT count(*)::int FROM merchant.payment_ingress_commits WHERE ingress_id=i.id) AS materialized,
    (SELECT count(*)::int FROM merchant.receipts WHERE ingress_id=i.id) AS receipts
    FROM merchant.payment_ingress i JOIN merchant.payment_obligations p ON p.id=i.obligation_id
    JOIN merchant.orders o ON o.id=p.order_id WHERE i.provider_event_ref=$1`,
    [recoverySource.eventId],
  );
  assert.equal(committed.rowCount, 1);
  assert.deepEqual(
    { ...committed.rows[0], id: undefined },
    {
      id: undefined,
      has_time: true,
      timely: true,
      materialized: 0,
      receipts: 0,
    },
  );
  await assert.rejects(
    lifecycle.cancel(
      actor,
      recovery.evidence.orderRef,
      randomUUID(),
      { expectedVersion: '1', reason: 'Synthetic cancellation' },
      false,
    ),
    (error) => error.getResponse?.().code === 'PAYMENT_PENDING',
  );
  assert.deepEqual(await state(recovery), {
    order_status: 'AWAITING_PAYMENT',
    payment_status: 'UNPAID',
    reservation_status: 'ACTIVE',
    physical: 10,
    reserved: 1,
    releases: 0,
    ingress: 1,
    settlements: 0,
    late: 0,
    refunds: 0,
    confirmed_refunds: 0,
    provider_transactions: 0,
    provider_receipts: 0,
  });
  await waitFor(
    async () =>
      (
        await admin.query(
          'SELECT clock_timestamp() >= payment_deadline AS due FROM merchant.orders WHERE id=$1',
          [recovery.evidence.orderRef],
        )
      ).rows[0].due,
    'recovery deadline',
  );
  await assert.rejects(
    lifecycle.expire(recovery.evidence.orderRef, owner),
    (error) => error.getResponse?.().code === 'PAYMENT_PENDING',
  );
  assert.deepEqual(await state(recovery), {
    order_status: 'AWAITING_PAYMENT',
    payment_status: 'UNPAID',
    reservation_status: 'ACTIVE',
    physical: 10,
    reserved: 1,
    releases: 0,
    ingress: 1,
    settlements: 0,
    late: 0,
    refunds: 0,
    confirmed_refunds: 0,
    provider_transactions: 0,
    provider_receipts: 0,
  });
  const result = await child(
    { connectionString, action: 'recover', ingressId: committed.rows[0].id },
    0,
  );
  assert.equal(result.disposition, 'SETTLEMENT');
  const time = await admin.query(
    `SELECT c.committed_at = pg_xact_commit_timestamp(i.xmin) AS actual_commit,
    c.committed_at < o.payment_deadline AS timely, r.confirmed_at = c.committed_at AS receipt_commit
    FROM merchant.payment_ingress i JOIN merchant.payment_ingress_commits c ON c.ingress_id=i.id
    JOIN merchant.payment_obligations p ON p.id=i.obligation_id JOIN merchant.orders o ON o.id=p.order_id
    JOIN merchant.receipts r ON r.ingress_id=i.id WHERE i.id=$1`,
    [result.ingressId],
  );
  assert.deepEqual(time.rows, [
    { actual_commit: true, timely: true, receipt_commit: true },
  ]);
  assert.deepEqual(
    await capture.accept(recovery.evidence, recoverySource),
    result,
  );
  assert.deepEqual(await capture.reconcile(result.ingressId), result);
  assert.equal(
    await lifecycle.expire(recovery.evidence.orderRef, owner),
    'TERMINAL',
  );
  assert.deepEqual(await state(recovery), {
    order_status: 'AWAITING_CONFIRMATION',
    payment_status: 'SETTLED',
    reservation_status: 'ACTIVE',
    physical: 10,
    reserved: 1,
    releases: 0,
    ingress: 1,
    settlements: 1,
    late: 0,
    refunds: 0,
    confirmed_refunds: 0,
    provider_transactions: 0,
    provider_receipts: 0,
  });
  console.log(
    'PASS AX-02: one expiry release and one restored settlement from the original PostgreSQL commit',
  );
}
