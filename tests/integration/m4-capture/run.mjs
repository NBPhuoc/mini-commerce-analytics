import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pins from '../../../infra/versions.lock.json' with { type: 'json' };
import pg from '../../../apps/merchant-api/node_modules/pg/lib/index.js';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const passwords = Object.fromEntries(
  [
    'postgres',
    'merchant_migrator',
    'merchant_runtime',
    'merchant_extractor',
    'mock_migrator',
    'mock_runtime',
  ].map((x) => [x, randomBytes(24).toString('hex')]),
);
const container = `mec-m4-capture-${randomBytes(8).toString('hex')}`;
function docker(...args) {
  const r = spawnSync('docker', args, {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, POSTGRES_PASSWORD: passwords.postgres },
  });
  if (r.status !== 0) throw new Error(`docker ${args[0]}: ${r.stderr}`);
  return r.stdout.trim();
}
function run(file, env) {
  const r = spawnSync(process.execPath, [file], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  if (r.status !== 0) throw new Error(`${file}: ${r.stderr}`);
}
const url = (role, port) =>
  `postgresql://${role}:${passwords[role]}@127.0.0.1:${port}/postgres`;
let started = false,
  admin,
  pool;
try {
  const image = pins.images.postgres;
  docker(
    'run',
    '-d',
    '--name',
    container,
    '--tmpfs',
    '/var/lib/postgresql/data',
    '-e',
    'POSTGRES_PASSWORD',
    '-p',
    '127.0.0.1::5432',
    `${image.repository}:${image.tag}@${image.digest}`,
    '-c',
    'track_commit_timestamp=on',
  );
  started = true;
  const port = docker('port', container, '5432/tcp').split(':').at(-1);
  for (let i = 0; i < 60; i++) {
    admin = new pg.Client({ connectionString: url('postgres', port) });
    try {
      await admin.connect();
      break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  const env = {
    APP_ENV: 'test',
    BOOTSTRAP_ADMIN_DATABASE_URL: url('postgres', port),
    MERCHANT_MIGRATOR_PASSWORD: passwords.merchant_migrator,
    MERCHANT_RUNTIME_PASSWORD: passwords.merchant_runtime,
    MERCHANT_EXTRACTOR_PASSWORD: passwords.merchant_extractor,
    MOCK_MIGRATOR_PASSWORD: passwords.mock_migrator,
    MOCK_RUNTIME_PASSWORD: passwords.mock_runtime,
  };
  run('infra/postgres/oltp/bootstrap.mjs', env);
  run('scripts/migrate.mjs', {
    ...env,
    MERCHANT_MIGRATOR_DATABASE_URL: url('merchant_migrator', port),
    MOCK_MIGRATOR_DATABASE_URL: url('mock_migrator', port),
  });
  pool = new pg.Pool({
    connectionString: url('merchant_runtime', port),
    statement_timeout: 25000,
  });
  const { CaptureService } =
    await import('../../../apps/merchant-api/dist/modules/settlement/capture.service.js');
  const service = new CaptureService(pool, 'merchant-test');
  const owner = randomUUID(),
    address = randomUUID(),
    cart = randomUUID();
  await admin.query(
    "INSERT INTO merchant.accounts(id,email_normalized,password_hash,display_name) VALUES ($1,'capture@example.invalid','synthetic','Synthetic')",
    [owner],
  );
  await admin.query(
    "INSERT INTO merchant.addresses(id,account_id,recipient,phone,locality,detail) VALUES ($1,$2,'Synthetic','12345678','Local','Synthetic')",
    [address, owner],
  );
  await admin.query(
    'INSERT INTO merchant.carts(id,account_id) VALUES ($1,$2)',
    [cart, owner],
  );
  async function fixture(late = false) {
    const quote = randomUUID(),
      order = randomUUID(),
      attempt = randomUUID(),
      tx = randomUUID();
    await admin.query(
      `INSERT INTO merchant.checkout_quotes(id,account_id,cart_id,cart_version,address_id,address_version,settings_version,recipient,phone,locality,address_detail,lines,subtotal_vnd,shipping_fee_vnd,total_vnd,fingerprint,issued_at,expires_at) SELECT $1,$2,$3,1,$4,1,1,'Synthetic','12345678','Local','Synthetic','[{}]',100,0,100,$5,t,t+interval '10 minutes' FROM (SELECT clock_timestamp() t) c`,
      [quote, owner, cart, address, 'a'.repeat(64)],
    );
    await admin.query(
      `INSERT INTO merchant.orders(id,code,account_id,quote_id,recipient,phone,locality,address_detail,subtotal_vnd,shipping_fee_vnd,total_vnd,created_at,updated_at,payment_deadline) SELECT $1,$2,$3,$4,'Synthetic','12345678','Local','Synthetic',100,0,100,t,t,t+interval '15 minutes' FROM (SELECT clock_timestamp()-($5::int * interval '20 minutes') t) c`,
      [order, randomUUID(), owner, quote, late ? 1 : 0],
    );
    const obligation = (
      await admin.query(
        'INSERT INTO merchant.payment_obligations(order_id,amount_vnd) VALUES ($1,100) RETURNING id',
        [order],
      )
    ).rows[0].id;
    await admin.query(
      'INSERT INTO merchant.payment_attempts(obligation_id,attempt_ref,idempotency_key,provider_transaction_ref) VALUES ($1,$2,$3,$4)',
      [obligation, attempt, randomUUID(), tx],
    );
    return {
      merchantId: 'merchant-test',
      orderRef: order,
      attemptRef: attempt,
      transactionId: tx,
      receiptId: randomUUID(),
      amount: '100',
      currency: 'VND',
      providerEventAt: new Date().toISOString(),
    };
  }
  const first = await fixture(),
    source = { kind: 'WEBHOOK', eventId: randomUUID() };
  const [a, b] = await Promise.all([
    service.accept(first, source),
    service.accept(first, source),
  ]);
  assert.equal(a.disposition, 'SETTLEMENT');
  assert.deepEqual(a, b);
  assert.deepEqual(await service.reconcile(a.ingressId), a);
  const state = await admin.query(
    'SELECT o.status,p.status AS payment FROM merchant.orders o JOIN merchant.payment_obligations p ON p.order_id=o.id WHERE o.id=$1',
    [first.orderRef],
  );
  assert.deepEqual(state.rows[0], {
    status: 'AWAITING_CONFIRMATION',
    payment: 'SETTLED',
  });
  const captureAudit = await admin.query(
    `SELECT before_state,after_state FROM merchant.audit_events
     WHERE action='payment.capture' AND entity_type='receipt' AND entity_id=$1`,
    [a.receiptId],
  );
  assert.deepEqual(
    captureAudit.rows.map((row) => ({
      before_state: row.before_state && JSON.parse(row.before_state),
      after_state: JSON.parse(row.after_state),
    })),
    [
      {
        before_state: {
          orderStatus: 'AWAITING_PAYMENT',
          paymentStatus: 'UNPAID',
          paymentAttemptStatus: 'CREATED',
        },
        after_state: {
          disposition: 'SETTLEMENT',
          orderStatus: 'AWAITING_CONFIRMATION',
          paymentStatus: 'SETTLED',
          paymentAttemptStatus: 'SUCCEEDED',
        },
      },
    ],
  );
  assert.equal(
    (await service.accept({ ...first, amount: '99' }, source)).reason,
    'EVENT_CONFLICT',
  );
  const excessCapture = await service.accept(
    { ...first, receiptId: randomUUID(), amount: '99' },
    { kind: 'QUERY' },
  );
  assert.equal(excessCapture.disposition, 'EXCESS');
  const excessAudit = await admin.query(
    `SELECT after_state FROM merchant.audit_events
     WHERE action='payment.capture' AND entity_type='receipt' AND entity_id=$1`,
    [excessCapture.receiptId],
  );
  assert.equal(
    JSON.parse(excessAudit.rows[0].after_state).paymentAttemptStatus,
    'SUCCEEDED',
  );
  const duplicate = await service.accept(first, { kind: 'QUERY' });
  assert.equal(duplicate.receiptId, a.receiptId);
  // PG-31: retain a real settled receipt and a nonempty stock ledger while
  // the same provider receipt is queried with contradictory evidence.
  const conflictCategory = randomUUID(),
    conflictProduct = randomUUID(),
    conflictSku = randomUUID(),
    conflictLine = randomUUID(),
    conflictReservation = randomUUID();
  await admin.query(
    "INSERT INTO merchant.categories(id,name,status) VALUES ($1,'Receipt conflict','ACTIVE')",
    [conflictCategory],
  );
  await admin.query(
    "INSERT INTO merchant.products(id,category_id,name,description,status) VALUES ($1,$2,'Synthetic','','ACTIVE')",
    [conflictProduct, conflictCategory],
  );
  await admin.query(
    "INSERT INTO merchant.skus(id,product_id,code,attributes,price_vnd,status) VALUES ($1,$2,'RECEIPT-CONFLICT','{}',100,'ACTIVE')",
    [conflictSku, conflictProduct],
  );
  await admin.query(
    'INSERT INTO merchant.inventory_balances(sku_id,physical,reserved) VALUES ($1,10,1)',
    [conflictSku],
  );
  await admin.query(
    "INSERT INTO merchant.order_lines(id,order_id,sku_id,product_id,category_id,product_name,category_name,sku_code,attributes,quantity,unit_price_vnd,line_total_vnd) VALUES ($1,$2,$3,$4,$5,'Synthetic','Receipt conflict','RECEIPT-CONFLICT','{}',1,100,100)",
    [
      conflictLine,
      first.orderRef,
      conflictSku,
      conflictProduct,
      conflictCategory,
    ],
  );
  await admin.query(
    "INSERT INTO merchant.reservations(id,order_line_id,quantity,status,expires_at) SELECT $1,$2,1,'ACTIVE',payment_deadline FROM merchant.orders WHERE id=$3",
    [conflictReservation, conflictLine, first.orderRef],
  );
  await admin.query(
    "INSERT INTO merchant.stock_movements(sku_id,effect_type,effect_ref,delta_physical,delta_reserved,physical_after,reserved_after,balance_version,actor_id,reason,correlation_id) VALUES ($1,'RESERVE',$2,0,1,10,1,1,$3,'Synthetic reservation',$4)",
    [conflictSku, conflictReservation, owner, randomUUID()],
  );
  async function conflictLedger() {
    return (
      await admin.query(
        `SELECT
        (SELECT jsonb_agg(to_jsonb(r) ORDER BY r.id) FROM merchant.receipts r
         JOIN merchant.payment_obligations p ON p.id=r.obligation_id WHERE p.order_id=$1) AS receipts,
        (SELECT to_jsonb(p) FROM merchant.payment_obligations p WHERE p.order_id=$1) AS obligation,
        (SELECT to_jsonb(o) FROM merchant.orders o WHERE o.id=$1) AS ordering,
        (SELECT jsonb_agg(to_jsonb(f) ORDER BY f.id) FROM merchant.refund_obligations f
         JOIN merchant.receipts r ON r.id=f.receipt_id JOIN merchant.payment_obligations p ON p.id=r.obligation_id
         WHERE p.order_id=$1) AS refunds,
        (SELECT to_jsonb(b) FROM merchant.inventory_balances b WHERE b.sku_id=$2) AS balance,
        (SELECT to_jsonb(rs) FROM merchant.reservations rs WHERE rs.id=$3) AS reservation,
        (SELECT jsonb_agg(to_jsonb(m) ORDER BY m.id) FROM merchant.stock_movements m WHERE m.sku_id=$2) AS movements`,
        [first.orderRef, conflictSku, conflictReservation],
      )
    ).rows[0];
  }
  const beforeConflict = await conflictLedger();
  assert.equal(beforeConflict.receipts.length, 2);
  assert.equal(
    beforeConflict.receipts.find((r) => r.id === a.receiptId).disposition,
    'SETTLEMENT',
  );
  assert.equal(beforeConflict.obligation.settling_receipt_id, a.receiptId);
  assert.equal(beforeConflict.movements.length, 1);
  const contradictory = { ...first, amount: '99' };
  for (let retry = 0; retry < 2; retry++) {
    const result = await service.accept(contradictory, { kind: 'QUERY' });
    assert.equal(result.kind, 'QUARANTINED');
    assert.equal(result.reason, 'RECEIPT_CONFLICT');
    // PG-31: the complete original receipt, settlement, refunds and stock
    // state remain unchanged, including after the repeated query.
    assert.deepEqual(await conflictLedger(), beforeConflict);
    const quarantine = await admin.query(
      `SELECT id,source,provider_event_ref,provider_receipt_ref,fingerprint,reason
       FROM merchant.payment_evidence_quarantine
       WHERE provider_receipt_ref=$1 AND reason='RECEIPT_CONFLICT'`,
      [first.receiptId],
    );
    assert.equal(quarantine.rowCount, 1);
    const q = quarantine.rows[0];
    assert.equal(q.source, 'QUERY');
    assert.equal(q.provider_event_ref, null);
    assert.match(q.fingerprint, /^[0-9a-f]{64}$/u);
    // PG-31: exactly one audit is linked to the durable quarantine and
    // contains only the reason, service identity and correlation identifier.
    const audit = await admin.query(
      `SELECT actor_id,service_id,action,entity_type,entity_id,outcome,reason,
              before_state,after_state,correlation_id
       FROM merchant.audit_events WHERE entity_type='payment_evidence_quarantine' AND entity_id=$1`,
      [q.id],
    );
    assert.equal(audit.rowCount, 1);
    assert.deepEqual(
      { ...audit.rows[0], correlation_id: null },
      {
        actor_id: null,
        service_id: 'payment-capture',
        action: 'payment.quarantine',
        entity_type: 'payment_evidence_quarantine',
        entity_id: q.id,
        outcome: 'REJECTED',
        reason: 'RECEIPT_CONFLICT',
        before_state: null,
        after_state: null,
        correlation_id: null,
      },
    );
    assert.match(audit.rows[0].correlation_id, /^[0-9a-f-]{36}$/u);
  }
  const boundary = await fixture();
  const ingress = randomUUID();
  await admin.query(
    `INSERT INTO merchant.payment_ingress(id,obligation_id,attempt_id,source,provider_receipt_ref,amount_vnd,currency,provider_effective_at,fingerprint)
    SELECT $1,p.id,a.id,'QUERY',$2,100,'VND',$3,$4 FROM merchant.payment_obligations p JOIN merchant.payment_attempts a ON a.obligation_id=p.id WHERE p.order_id=$5`,
    [
      ingress,
      boundary.receiptId,
      boundary.providerEventAt,
      'b'.repeat(64),
      boundary.orderRef,
    ],
  );
  await admin.query('SELECT merchant.materialize_payment_ingress($1)', [
    ingress,
  ]);
  await admin.query(
    `UPDATE merchant.orders SET payment_deadline=c.committed_at,created_at=c.committed_at-interval '15 minutes' FROM merchant.payment_ingress_commits c WHERE orders.id=$1 AND c.ingress_id=$2`,
    [boundary.orderRef, ingress],
  );
  assert.equal((await service.reconcile(ingress)).disposition, 'LATE');
  const lost = await fixture(),
    lostIngress = randomUUID();
  await admin.query(
    `INSERT INTO merchant.payment_ingress(id,obligation_id,attempt_id,source,provider_receipt_ref,amount_vnd,currency,provider_effective_at,fingerprint,acceptance_xid)
    SELECT $1,p.id,a.id,'QUERY',$2,100,'VND',$3,$4,'4294967296' FROM merchant.payment_obligations p JOIN merchant.payment_attempts a ON a.obligation_id=p.id WHERE p.order_id=$5`,
    [
      lostIngress,
      lost.receiptId,
      lost.providerEventAt,
      'c'.repeat(64),
      lost.orderRef,
    ],
  );
  assert.equal(
    (await service.reconcile(lostIngress)).reason,
    'COMMIT_TIMESTAMP_UNAVAILABLE',
  );
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (message) => warnings.push(message);
  const late = await fixture(true);
  const lateResult = await service.accept(late, { kind: 'QUERY' });
  assert.equal(lateResult.disposition, 'LATE');
  assert.deepEqual(await service.reconcile(lateResult.ingressId), lateResult);
  console.warn = originalWarn;
  const attemptId = (
    await admin.query(
      `SELECT a.id FROM merchant.payment_attempts a
     JOIN merchant.payment_obligations p ON p.id=a.obligation_id WHERE p.order_id=$1`,
      [late.orderRef],
    )
  ).rows[0].id;
  assert.deepEqual(
    warnings.map((message) => JSON.parse(message)),
    [
      {
        event: 'payment.capture_late',
        orderId: late.orderRef,
        attemptId,
      },
    ],
  );
  // AX-02: the ingress transaction starts before the original deadline but
  // commits after it. The trigger gates only this synthetic receipt.
  const crossing = await fixture();
  const category = randomUUID(),
    product = randomUUID(),
    sku = randomUUID(),
    line = randomUUID(),
    reservation = randomUUID();
  await admin.query(
    "INSERT INTO merchant.categories(id,name,status) VALUES ($1,'Capture boundary','ACTIVE')",
    [category],
  );
  await admin.query(
    "INSERT INTO merchant.products(id,category_id,name,description,status) VALUES ($1,$2,'Synthetic','','ACTIVE')",
    [product, category],
  );
  await admin.query(
    "INSERT INTO merchant.skus(id,product_id,code,attributes,price_vnd,status) VALUES ($1,$2,'CAPTURE-BOUNDARY','{}',100,'ACTIVE')",
    [sku, product],
  );
  await admin.query(
    'INSERT INTO merchant.inventory_balances(sku_id,physical,reserved) VALUES ($1,10,0)',
    [sku],
  );
  await admin.query(
    "INSERT INTO merchant.order_lines(id,order_id,sku_id,product_id,category_id,product_name,category_name,sku_code,attributes,quantity,unit_price_vnd,line_total_vnd) VALUES ($1,$2,$3,$4,$5,'Synthetic','Capture boundary','CAPTURE-BOUNDARY','{}',1,100,100)",
    [line, crossing.orderRef, sku, product, category],
  );
  await admin.query(
    "INSERT INTO merchant.reservations(id,order_line_id,quantity,status,expires_at) SELECT $1,$2,1,'RELEASED',payment_deadline FROM merchant.orders WHERE id=$3",
    [reservation, line, crossing.orderRef],
  );
  await admin.query(`
    CREATE FUNCTION merchant.capture_boundary_barrier() RETURNS trigger
    LANGUAGE plpgsql AS $$ BEGIN
      PERFORM pg_advisory_xact_lock(15002, 13);
      RETURN NEW;
    END $$`);
  await admin.query(`
    CREATE TRIGGER capture_boundary_barrier BEFORE INSERT ON merchant.payment_ingress
    FOR EACH ROW WHEN (NEW.provider_receipt_ref = '${crossing.receiptId}')
    EXECUTE FUNCTION merchant.capture_boundary_barrier()`);
  let pending;
  let crossingResult;
  try {
    await admin.query('SELECT pg_advisory_lock(15002, 13)');
    // Preserve the 15-minute invariant while putting the physical deadline
    // three seconds away; do not change it after acceptance starts.
    await admin.query(
      `UPDATE merchant.orders SET created_at=t.deadline-interval '15 minutes',payment_deadline=t.deadline
       FROM (SELECT clock_timestamp()+interval '3 seconds' AS deadline) t WHERE id=$1`,
      [crossing.orderRef],
    );
    const crossingSource = { kind: 'WEBHOOK', eventId: randomUUID() };
    pending = service.accept(crossing, crossingSource).then(
      (result) => ({ result }),
      (error) => ({ error }),
    );
    const until = Date.now() + 8000;
    let observed = false;
    while (Date.now() < until) {
      const check = await admin.query(
        `SELECT a.xact_start < o.payment_deadline AS began_before,
                clock_timestamp() < o.payment_deadline AS still_before
         FROM pg_stat_activity a CROSS JOIN merchant.orders o
         WHERE o.id=$1 AND a.wait_event_type='Lock' AND a.wait_event='advisory'
           AND a.query LIKE 'INSERT INTO merchant.payment_ingress%'
           AND pg_backend_pid() = ANY(pg_blocking_pids(a.pid))`,
        [crossing.orderRef],
      );
      if (check.rowCount) {
        assert.deepEqual(check.rows[0], {
          began_before: true,
          still_before: true,
        });
        observed = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(observed, 'ingress INSERT must wait before the deadline');
    let crossed = false;
    while (Date.now() < until) {
      const check = await admin.query(
        'SELECT clock_timestamp() >= payment_deadline AS crossed FROM merchant.orders WHERE id=$1',
        [crossing.orderRef],
      );
      if (check.rows[0].crossed) {
        crossed = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(crossed, 'database clock must cross the deadline before release');
    await admin.query('SELECT pg_advisory_unlock(15002, 13)');
    const outcome = await pending;
    if (outcome.error) throw outcome.error;
    crossingResult = outcome.result;
    assert.equal(crossingResult.disposition, 'LATE');
    assert.deepEqual(
      await service.accept(crossing, crossingSource),
      crossingResult,
    );
    assert.deepEqual(
      await service.reconcile(crossingResult.ingressId),
      crossingResult,
    );
    const evidence = await admin.query(
      `SELECT pg_xact_commit_timestamp(i.xmin) IS NOT NULL AS has_commit,
              pg_xact_commit_timestamp(i.xmin) = c.committed_at AS persisted_commit,
              c.committed_at >= o.payment_deadline AS committed_late,
              r.confirmed_at = c.committed_at AS receipt_commit,
              o.status AS order_status, p.status AS payment_status,
              p.settling_receipt_id IS NULL AS unpaid,
              r.disposition, r.amount_vnd::text AS amount,
              f.reason_code, f.amount_vnd::text AS refund_amount, f.currency, f.status AS refund_status,
              (SELECT count(*)::int FROM merchant.payment_ingress WHERE provider_receipt_ref=$2) AS ingress_count,
              (SELECT count(*)::int FROM merchant.receipts WHERE obligation_id=p.id) AS receipt_count,
              (SELECT count(*)::int FROM merchant.refund_obligations f2 JOIN merchant.receipts r2 ON r2.id=f2.receipt_id WHERE r2.obligation_id=p.id) AS refund_count,
              (SELECT count(*)::int FROM merchant.reservations rs JOIN merchant.order_lines l ON l.id=rs.order_line_id WHERE l.order_id=o.id) AS reservation_count,
              rs.status AS reservation_status, b.physical, b.reserved
       FROM merchant.payment_ingress i JOIN merchant.payment_ingress_commits c ON c.ingress_id=i.id
       JOIN merchant.payment_obligations p ON p.id=i.obligation_id JOIN merchant.orders o ON o.id=p.order_id
       JOIN merchant.receipts r ON r.ingress_id=i.id JOIN merchant.refund_obligations f ON f.receipt_id=r.id
       JOIN merchant.reservations rs ON rs.id=$3 JOIN merchant.inventory_balances b ON b.sku_id=$4
       WHERE i.id=$1`,
      [crossingResult.ingressId, crossing.receiptId, reservation, sku],
    );
    assert.deepEqual(evidence.rows, [
      {
        has_commit: true,
        persisted_commit: true,
        committed_late: true,
        receipt_commit: true,
        order_status: 'AWAITING_PAYMENT',
        payment_status: 'UNPAID',
        unpaid: true,
        disposition: 'LATE',
        amount: '100',
        reason_code: 'LATE',
        refund_amount: '100',
        currency: 'VND',
        refund_status: 'REQUIRED',
        ingress_count: 1,
        receipt_count: 1,
        refund_count: 1,
        reservation_count: 1,
        reservation_status: 'RELEASED',
        physical: 10,
        reserved: 0,
      },
    ]);
  } finally {
    await admin.query('SELECT pg_advisory_unlock_all()');
    if (pending) await pending;
    await admin.query(
      'DROP TRIGGER capture_boundary_barrier ON merchant.payment_ingress',
    );
    await admin.query('DROP FUNCTION merchant.capture_boundary_barrier()');
  }
  const mismatch = await fixture();
  const untouched = async () =>
    (
      await admin.query(
        `SELECT o.status,p.status AS payment,p.settling_receipt_id,
         (SELECT count(*)::int FROM merchant.receipts) AS receipts,
         (SELECT count(*)::int FROM merchant.refund_obligations) AS refunds,
         (SELECT count(*)::int FROM merchant.stock_movements) AS movements,
         (SELECT jsonb_agg(to_jsonb(b) ORDER BY b.sku_id) FROM merchant.inventory_balances b) AS balances,
         (SELECT jsonb_agg(to_jsonb(r) ORDER BY r.id) FROM merchant.reservations r) AS reservations
        FROM merchant.orders o JOIN merchant.payment_obligations p ON p.order_id=o.id
        WHERE o.id=$1`,
        [mismatch.orderRef],
      )
    ).rows[0];
  const beforeMismatch = await untouched();
  for (const [wrong, reason] of [
    [{ currency: 'USD' }, 'INVALID_CURRENCY'],
    [{ orderRef: first.orderRef }, 'INVALID_IDENTITY'],
    [{ attemptRef: first.attemptRef }, 'INVALID_IDENTITY'],
    [{ transactionId: randomUUID() }, 'INVALID_IDENTITY'],
  ]) {
    const rejected = { ...mismatch, ...wrong, receiptId: randomUUID() };
    assert.deepEqual(await service.accept(rejected, { kind: 'QUERY' }), {
      kind: 'QUARANTINED',
      reason,
    });
    const { rows } = await admin.query(
      `SELECT q.reason,a.outcome,
        a.before_state IS NULL AND a.after_state IS NULL AS safe,
        (SELECT count(*)::int FROM merchant.payment_ingress WHERE provider_receipt_ref=$1) AS ingress
       FROM merchant.payment_evidence_quarantine q JOIN merchant.audit_events a ON a.entity_id=q.id
       WHERE q.provider_receipt_ref=$1 AND a.entity_type='payment_evidence_quarantine'`,
      [rejected.receiptId],
    );
    assert.deepEqual(rows, [
      { reason, outcome: 'REJECTED', safe: true, ingress: 0 },
    ]);
    assert.deepEqual(await untouched(), beforeMismatch);
  }
  const mismatchSource = { kind: 'WEBHOOK', eventId: randomUUID() };
  const incorrectAmount = { ...mismatch, amount: '99' };
  const recorded = await service.accept(incorrectAmount, mismatchSource);
  assert.equal(recorded.disposition, 'MISMATCH');
  assert.deepEqual(
    await service.accept(incorrectAmount, mismatchSource),
    recorded,
  );
  assert.deepEqual(await untouched(), {
    ...beforeMismatch,
    status: 'AWAITING_PAYMENT',
    payment: 'UNPAID',
    settling_receipt_id: null,
    receipts: beforeMismatch.receipts + 1,
    refunds: beforeMismatch.refunds + 1,
  });
  const { rows } = await admin.query(
    `SELECT r.amount_vnd::text,r.disposition,f.amount_vnd::text AS refund_amount,f.status,f.reason_code
       FROM merchant.receipts r JOIN merchant.refund_obligations f ON f.receipt_id=r.id
       WHERE r.id=$1`,
    [recorded.receiptId],
  );
  assert.deepEqual(rows, [
    {
      amount_vnd: '99',
      disposition: 'MISMATCH',
      refund_amount: '99',
      status: 'REQUIRED',
      reason_code: 'MISMATCH',
    },
  ]);
  console.log(
    'PASS PG-11/32: rejected receipt identity and retained one mismatched capture with full refund',
  );
  const counts = await admin.query(
    `SELECT (SELECT count(*)::int FROM merchant.receipts) receipts,(SELECT count(*)::int FROM merchant.refund_obligations) refunds,(SELECT count(*)::int FROM merchant.business_event_deliveries) deliveries`,
  );
  assert.deepEqual(counts.rows[0], { receipts: 6, refunds: 5, deliveries: 17 });
  const { ax02 } = await import('./ax02.mjs');
  await ax02({
    admin,
    pool,
    fixture,
    owner,
    connectionString: url('merchant_runtime', port),
  });
  console.log('M4 capture PostgreSQL integration passed');
} finally {
  if (pool) await pool.end();
  if (admin) await admin.end();
  if (started) docker('rm', '-f', '-v', container);
}
