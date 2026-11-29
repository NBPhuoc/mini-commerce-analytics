import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

// Called against both a fresh database and a 0008 ledger upgrade fixture.
export async function verifyM3Order(
  runtime,
  extractor,
  { accountId, skuId, productId, categoryId, mock },
) {
  const reject = async (sql, values, code) =>
    assert.rejects(runtime.query(sql, values), (e) => e.code === code);
  const cart = randomUUID(),
    address = randomUUID(),
    quote = randomUUID(),
    order = randomUUID(),
    line = randomUUID(),
    reservation = randomUUID();
  await runtime.query(
    'INSERT INTO merchant.carts(id,account_id) VALUES ($1,$2)',
    [cart, accountId],
  );
  await runtime.query(
    "INSERT INTO merchant.addresses(id,account_id,recipient,phone,locality,detail) VALUES ($1,$2,'Synthetic','0123456789','Test','Synthetic')",
    [address, accountId],
  );
  await runtime.query(
    "INSERT INTO merchant.store_settings(locality,shipping_fee_vnd,free_shipping_threshold_vnd) VALUES ('Test',20,100)",
  );
  await reject(
    "INSERT INTO merchant.store_settings(locality,shipping_fee_vnd) VALUES ('Other',0)",
    [],
    '23505',
  );
  const quoteSql = `INSERT INTO merchant.checkout_quotes
    (id,account_id,cart_id,cart_version,address_id,address_version,settings_version,recipient,phone,locality,address_detail,lines,subtotal_vnd,shipping_fee_vnd,total_vnd,fingerprint,issued_at,expires_at)
    VALUES ($1,$2,$3,1,$4,1,1,'Synthetic','0123456789','Test','Synthetic','[{"quantity":1}]',100,20,$5,repeat('a',64),$6,$6::timestamptz + interval '10 minutes')`;
  const issued = '2026-01-01T00:00:00Z';
  await reject(
    quoteSql,
    [randomUUID(), accountId, cart, address, 0, issued],
    '23514',
  );
  await runtime.query(quoteSql, [quote, accountId, cart, address, 120, issued]);
  await reject(
    'UPDATE merchant.checkout_quotes SET total_vnd=121 WHERE id=$1',
    [quote],
    '42501',
  );
  await reject(
    quoteSql.replace('100,20,$5', '0,0,$5'),
    [randomUUID(), accountId, cart, address, 0, issued],
    '23514',
  );
  await reject(
    quoteSql
      .replace('fingerprint,issued_at', 'payment_method,fingerprint,issued_at')
      .replace("repeat('a',64)", "'COD',repeat('a',64)"),
    [randomUUID(), accountId, cart, address, 120, issued],
    '23514',
  );
  await reject(
    quoteSql.replace("interval '10 minutes'", "interval '11 minutes'"),
    [randomUUID(), accountId, cart, address, 120, issued],
    '23514',
  );
  const orderSql = `INSERT INTO merchant.orders
    (id,code,account_id,quote_id,recipient,phone,locality,address_detail,subtotal_vnd,shipping_fee_vnd,total_vnd,created_at,payment_deadline)
    VALUES ($1,$2,$3,$4,'Synthetic','0123456789','Test','Synthetic',100,20,$5,$6,$6::timestamptz + interval '15 minutes')`;
  await reject(
    orderSql,
    [randomUUID(), 'BAD', accountId, quote, 0, issued],
    '23514',
  );
  await runtime.query(orderSql, [
    order,
    'TEST-ORDER',
    accountId,
    quote,
    120,
    issued,
  ]);
  await reject(
    orderSql,
    [randomUUID(), 'OTHER', accountId, quote, 120, issued],
    '23505',
  );
  await reject(
    'UPDATE merchant.orders SET total_vnd=121 WHERE id=$1',
    [order],
    '42501',
  );
  await runtime.query(
    `INSERT INTO merchant.order_lines
    (id,order_id,sku_id,product_id,category_id,product_name,category_name,sku_code,attributes,quantity,unit_price_vnd,line_total_vnd)
    VALUES ($1,$2,$3,$4,$5,'Synthetic','Synthetic','SKU_1','{"size":"m"}',1,100,100)`,
    [line, order, skuId, productId, categoryId],
  );
  await reject(
    orderSql.replace("interval '15 minutes'", "interval '16 minutes'"),
    [randomUUID(), 'BAD-DEADLINE', accountId, quote, 120, issued],
    '23514',
  );
  await reject(
    'UPDATE merchant.order_lines SET quantity=2 WHERE id=$1',
    [line],
    '42501',
  );
  await runtime.query(
    'INSERT INTO merchant.payment_obligations(order_id,amount_vnd) VALUES ($1,120)',
    [order],
  );
  await reject(
    'INSERT INTO merchant.payment_obligations(order_id,amount_vnd) VALUES ($1,120)',
    [order],
    '23505',
  );
  await reject(
    "UPDATE merchant.payment_obligations SET status='SETTLED' WHERE order_id=$1",
    [order],
    'P0001',
  );
  await runtime.query(
    "INSERT INTO merchant.reservations(id,order_line_id,quantity,expires_at) VALUES ($1,$2,1,$3::timestamptz + interval '15 minutes')",
    [reservation, line, issued],
  );
  await reject(
    'UPDATE merchant.reservations SET expires_at=now() WHERE id=$1',
    [reservation],
    '42501',
  );
  await runtime.query(
    "UPDATE merchant.orders SET status='EXPIRED', version=version+1, expired_at=now() WHERE id=$1",
    [order],
  );
  await runtime.query(
    "UPDATE merchant.reservations SET status='RELEASED', version=version+1 WHERE id=$1",
    [reservation],
  );
  const event = randomUUID(),
    notification = randomUUID(),
    attempt = randomUUID();
  const eventSql = `INSERT INTO merchant.business_events
    (id,event_type,event_version,order_id,aggregate_version,payload,actor_id,service_id,occurred_at,correlation_id)
    VALUES ($1,'OrderExpired',1,$2,2,$3,$4,$5,now(),$6)`;
  await reject(
    eventSql,
    [randomUUID(), order, '{}', null, null, randomUUID()],
    '23514',
  );
  await reject(
    eventSql,
    [
      randomUUID(),
      order,
      '{"email":"test@example.invalid"}',
      accountId,
      null,
      randomUUID(),
    ],
    '23514',
  );
  await reject(
    eventSql,
    [
      randomUUID(),
      order,
      '{"receiptId":"not-a-uuid"}',
      accountId,
      null,
      randomUUID(),
    ],
    '23514',
  );
  await runtime.query(eventSql, [
    event,
    order,
    '{}',
    null,
    'expiry',
    randomUUID(),
  ]);
  await reject(
    eventSql,
    [randomUUID(), order, '{}', accountId, null, randomUUID()],
    '23505',
  );
  await reject(
    'UPDATE merchant.business_events SET event_type=$1 WHERE id=$2',
    ['OrderPlaced', event],
    '42501',
  );
  await runtime.query(
    'INSERT INTO merchant.business_event_deliveries(event_id) VALUES ($1)',
    [event],
  );
  await runtime.query(
    "UPDATE merchant.business_event_deliveries SET lease_id=$2,lease_until=now()+interval '1 minute',attempt_count=attempt_count+1 WHERE event_id=$1",
    [event, randomUUID()],
  );
  await reject(
    'UPDATE merchant.business_event_deliveries SET event_id=$1 WHERE event_id=$1',
    [event],
    '42501',
  );
  await runtime.query(
    "INSERT INTO merchant.notifications(id,event_id,recipient_id,channel) VALUES ($1,$2,$3,'EMAIL')",
    [notification, event, accountId],
  );
  await reject(
    "INSERT INTO merchant.notifications(event_id,recipient_id,channel) VALUES ($1,$2,'EMAIL')",
    [event, accountId],
    '23505',
  );
  await runtime.query(
    'INSERT INTO merchant.notification_attempts(id,notification_id,attempt_number) VALUES ($1,$2,1)',
    [attempt, notification],
  );
  await runtime.query(
    "UPDATE merchant.notification_attempts SET status='UNKNOWN',finished_at=now() WHERE id=$1",
    [attempt],
  );
  await reject(
    'INSERT INTO merchant.notification_attempts(notification_id,attempt_number) VALUES ($1,2)',
    [notification],
    '23505',
  );
  await reject(
    'UPDATE merchant.notification_attempts SET notification_id=$1 WHERE id=$2',
    [notification, attempt],
    '42501',
  );
  await assert.rejects(
    extractor.query('SELECT * FROM merchant.business_events'),
    (e) => e.code === '42501',
  );
  const changes = [
    { entity: 'order', entity_key: order, version: 2, op: 'upsert' },
    { entity: 'order_line', entity_key: line, version: 1, op: 'upsert' },
  ];
  const revision = (
    await runtime.query(
      'SELECT merchant.record_changes($1::jsonb) AS revision',
      [JSON.stringify(changes)],
    )
  ).rows[0].revision;
  assert.equal(
    (
      await extractor.query(
        'SELECT * FROM merchant.change_journal_projection WHERE revision=$1',
        [revision],
      )
    ).rowCount,
    2,
  );
  const projected = (
    await extractor.query(
      'SELECT * FROM merchant.order_projection WHERE id=$1',
      [order],
    )
  ).rows[0];
  assert.equal(projected.status, 'EXPIRED');
  assert.equal(projected.total_vnd, '120');
  assert.equal(
    (
      await extractor.query(
        'SELECT * FROM merchant.order_line_projection WHERE id=$1',
        [line],
      )
    ).rows[0].line_total_vnd,
    '100',
  );
  for (const forbidden of [
    'recipient',
    'phone',
    'locality',
    'address_detail',
    'order_note',
    'quote_id',
  ])
    assert.ok(!(forbidden in projected));
  await assert.rejects(
    extractor.query('SELECT * FROM merchant.checkout_quotes'),
    (e) => e.code === '42501',
  );
  await assert.rejects(
    extractor.query('SELECT * FROM merchant.orders'),
    (e) => e.code === '42501',
  );

  // New, unexpired order exercises the settlement persistence boundary.
  const quote2 = randomUUID(),
    order2 = randomUUID(),
    attempt2 = randomUUID(),
    ingress = randomUUID(),
    receipt = randomUUID();
  const now = new Date().toISOString();
  await runtime.query(quoteSql, [quote2, accountId, cart, address, 120, now]);
  await runtime.query(orderSql, [
    order2,
    'TEST-SETTLEMENT',
    accountId,
    quote2,
    120,
    now,
  ]);
  const obligation = (
    await runtime.query(
      'INSERT INTO merchant.payment_obligations(order_id,amount_vnd) VALUES ($1,120) RETURNING id',
      [order2],
    )
  ).rows[0].id;
  const attemptSql = `INSERT INTO merchant.payment_attempts(id,obligation_id,attempt_ref,idempotency_key) VALUES ($1,$2,$3,$4)`;
  await runtime.query(attemptSql, [
    attempt2,
    obligation,
    randomUUID(),
    randomUUID(),
  ]);
  await reject(
    attemptSql,
    [randomUUID(), obligation, randomUUID(), randomUUID()],
    '23505',
  );
  await runtime.query(
    "UPDATE merchant.payment_attempts SET status='VERIFYING' WHERE id=$1",
    [attempt2],
  );
  await reject(
    attemptSql,
    [randomUUID(), obligation, randomUUID(), randomUUID()],
    '23505',
  );
  const ingressSql = `INSERT INTO merchant.payment_ingress
    (id,obligation_id,attempt_id,source,provider_event_ref,provider_receipt_ref,amount_vnd,currency,provider_effective_at,fingerprint)
    VALUES ($1,$2,$3,'WEBHOOK',$4,$5,120,'VND',now(),repeat('a',64))`;
  await runtime.query('BEGIN');
  await runtime.query(ingressSql, [
    ingress,
    obligation,
    attempt2,
    'event-1',
    'receipt-1',
  ]);
  assert.equal(
    (
      await runtime.query(
        'SELECT merchant.materialize_payment_ingress($1) AS at',
        [ingress],
      )
    ).rows[0].at,
    null,
  );
  await runtime.query('COMMIT');
  await reject(
    ingressSql,
    [randomUUID(), obligation, attempt2, 'event-1', 'receipt-1'],
    '23505',
  );
  await reject(
    "UPDATE merchant.payment_ingress SET acceptance_xid='1' WHERE id=$1",
    [ingress],
    '42501',
  );
  await reject(
    'INSERT INTO merchant.payment_ingress_commits VALUES ($1,now())',
    [ingress],
    '42501',
  );
  const receiptSql = `INSERT INTO merchant.receipts(id,obligation_id,ingress_id,provider_receipt_ref,amount_vnd,currency,disposition,provider_effective_at,confirmed_at)
    SELECT $1,obligation_id,id,provider_receipt_ref,amount_vnd,currency,'SETTLEMENT',provider_effective_at,now()
    FROM merchant.payment_ingress WHERE id=$2`;
  await reject(receiptSql, [receipt, ingress], 'P0001');
  assert.ok(
    (
      await runtime.query(
        'SELECT merchant.materialize_payment_ingress($1) AS at',
        [ingress],
      )
    ).rows[0].at,
  );
  await runtime.query(
    `INSERT INTO merchant.receipts(id,obligation_id,ingress_id,provider_receipt_ref,amount_vnd,currency,disposition,provider_effective_at,confirmed_at)
    SELECT $1,i.obligation_id,i.id,i.provider_receipt_ref,i.amount_vnd,i.currency,'SETTLEMENT',i.provider_effective_at,c.committed_at
    FROM merchant.payment_ingress i JOIN merchant.payment_ingress_commits c ON c.ingress_id=i.id WHERE i.id=$2`,
    [receipt, ingress],
  );
  await reject(
    'UPDATE merchant.receipts SET amount_vnd=1 WHERE id=$1',
    [receipt],
    '42501',
  );
  await reject(
    "UPDATE merchant.payment_obligations SET status='SETTLED',settling_receipt_id=$1 WHERE order_id=$2",
    [receipt, order],
    'P0001',
  );
  await runtime.query(
    "UPDATE merchant.payment_obligations SET status='SETTLED',settling_receipt_id=$1 WHERE id=$2",
    [receipt, obligation],
  );
  await reject(
    "UPDATE merchant.payment_obligations SET status='UNPAID',settling_receipt_id=NULL WHERE id=$1",
    [obligation],
    'P0001',
  );
  const receiptChange = [
    { entity: 'receipt', entity_key: receipt, version: 1, op: 'upsert' },
  ];
  await runtime.query('SELECT merchant.record_changes($1::jsonb)', [
    JSON.stringify(receiptChange),
  ]);
  const projectedReceipt = (
    await extractor.query(
      'SELECT * FROM merchant.receipt_projection WHERE id=$1',
      [receipt],
    )
  ).rows[0];
  assert.equal(projectedReceipt.amount_vnd, '120');
  assert.equal(projectedReceipt.disposition, 'SETTLEMENT');
  assert.ok(!('provider_receipt_ref' in projectedReceipt));
  await assert.rejects(
    extractor.query('SELECT * FROM merchant.payment_ingress'),
    (e) => e.code === '42501',
  );
  await assert.rejects(
    extractor.query('SELECT * FROM merchant.receipts'),
    (e) => e.code === '42501',
  );
  await assert.rejects(
    mock.query('SELECT * FROM merchant.payment_ingress'),
    (e) => e.code === '42501',
  );
  await assert.rejects(
    mock.query('SELECT * FROM merchant.receipts'),
    (e) => e.code === '42501',
  );
  const lateObligation = (
    await runtime.query(
      'SELECT id FROM merchant.payment_obligations WHERE order_id=$1',
      [order],
    )
  ).rows[0].id;
  const lateAttempt = randomUUID(),
    lateIngress = randomUUID(),
    lateReceipt = randomUUID();
  await runtime.query(attemptSql, [
    lateAttempt,
    lateObligation,
    randomUUID(),
    randomUUID(),
  ]);
  await reject(
    ingressSql.replace("'VND'", "'USD'"),
    [randomUUID(), lateObligation, lateAttempt, 'event-usd', 'receipt-usd'],
    '23514',
  );
  await runtime.query(ingressSql, [
    lateIngress,
    lateObligation,
    lateAttempt,
    'event-late',
    'receipt-late',
  ]);
  await runtime.query('SELECT merchant.materialize_payment_ingress($1)', [
    lateIngress,
  ]);
  const classifiedSql = `INSERT INTO merchant.receipts(id,obligation_id,ingress_id,provider_receipt_ref,amount_vnd,currency,disposition,provider_effective_at,confirmed_at)
    SELECT $1,i.obligation_id,i.id,i.provider_receipt_ref,i.amount_vnd,i.currency,$3,i.provider_effective_at,c.committed_at
    FROM merchant.payment_ingress i JOIN merchant.payment_ingress_commits c ON c.ingress_id=i.id WHERE i.id=$2`;
  await reject(
    classifiedSql,
    [lateReceipt, lateIngress, 'SETTLEMENT'],
    'P0001',
  );
  await runtime.query(classifiedSql, [lateReceipt, lateIngress, 'LATE']);
  await reject(
    'DELETE FROM merchant.receipts WHERE id=$1',
    [lateReceipt],
    '42501',
  );
  await reject(classifiedSql, [randomUUID(), lateIngress, 'LATE'], '23505');
  // Refund evidence, active-attempt exclusion, projection privacy and request uniqueness.
  const refund = randomUUID(),
    refundAttempt = randomUUID(),
    confirmation = randomUUID();
  const refundSql = `INSERT INTO merchant.refund_obligations(id,receipt_id,amount_vnd,reason_code) VALUES ($1,$2,$3,$4)`;
  await reject(refundSql, [randomUUID(), lateReceipt, 119, 'LATE'], 'P0001');
  await reject(
    refundSql,
    [randomUUID(), receipt, 120, 'PAID_CANCELLATION'],
    'P0001',
  );
  await runtime.query(refundSql, [refund, lateReceipt, 120, 'LATE']);
  await reject(refundSql, [randomUUID(), lateReceipt, 120, 'LATE'], '23505');
  await runtime.query(
    "UPDATE merchant.refund_obligations SET status='APPROVED',approved_by=$2,approved_at=now(),approval_reason='Synthetic' WHERE id=$1",
    [refund, accountId],
  );
  await reject(
    "UPDATE merchant.refund_obligations SET status='CONFIRMED' WHERE id=$1",
    [refund],
    'P0001',
  );
  const refundAttemptSql =
    'INSERT INTO merchant.refund_attempts(id,refund_id,attempt_ref,idempotency_key) VALUES ($1,$2,$3,$4)';
  await runtime.query(refundAttemptSql, [
    refundAttempt,
    refund,
    randomUUID(),
    randomUUID(),
  ]);
  await runtime.query(
    "UPDATE merchant.refund_attempts SET status='VERIFYING' WHERE id=$1",
    [refundAttempt],
  );
  await reject(
    refundAttemptSql,
    [randomUUID(), refund, randomUUID(), randomUUID()],
    '23505',
  );
  await runtime.query(
    "UPDATE merchant.refund_attempts SET status='SUCCEEDED',provider_ref='refund-1',evidence_source='QUERY',evidence_ref='event-refund',evidence_fingerprint=repeat('b',64),finished_at=now() WHERE id=$1",
    [refundAttempt],
  );
  const confirmedSql = `INSERT INTO merchant.confirmed_refunds(id,refund_id,attempt_id,provider_refund_ref,amount_vnd,provider_effective_at,confirmed_at) VALUES ($1,$2,$3,'refund-1',$4,now(),now())`;
  await reject(
    confirmedSql,
    [confirmation, refund, refundAttempt, 119],
    'P0001',
  );
  await runtime.query(confirmedSql, [confirmation, refund, refundAttempt, 120]);
  await runtime.query(
    "UPDATE merchant.refund_obligations SET status='CONFIRMED' WHERE id=$1",
    [refund],
  );
  await reject(
    'UPDATE merchant.confirmed_refunds SET amount_vnd=1 WHERE id=$1',
    [confirmation],
    '42501',
  );
  await reject(
    "UPDATE merchant.refund_attempts SET status='FAILED' WHERE id=$1",
    [refundAttempt],
    'P0001',
  );
  const shipment = randomUUID(),
    request = randomUUID();
  await runtime.query(
    'INSERT INTO merchant.shipments(id,order_id) VALUES ($1,$2)',
    [shipment, order2],
  );
  await runtime.query(
    "INSERT INTO merchant.cancellation_requests(id,order_id,requested_by,request_reason) VALUES ($1,$2,$3,'Synthetic')",
    [request, order2, accountId],
  );
  await reject(
    "INSERT INTO merchant.cancellation_requests(order_id,requested_by,request_reason) VALUES ($1,$2,'Synthetic')",
    [order2, accountId],
    '23505',
  );
  await runtime.query(
    "UPDATE merchant.cancellation_requests SET status='REJECTED',decided_by=$2,decision_reason='Synthetic',decided_at=now() WHERE id=$1",
    [request, accountId],
  );
  await reject(
    "UPDATE merchant.cancellation_requests SET status='PENDING',decided_by=NULL,decision_reason=NULL,decided_at=NULL WHERE id=$1",
    [request],
    'P0001',
  );
  const returnedLine = randomUUID(),
    inspection = randomUUID();
  await runtime.query(
    `INSERT INTO merchant.order_lines
    (id,order_id,sku_id,product_id,category_id,product_name,category_name,sku_code,attributes,quantity,unit_price_vnd,line_total_vnd)
    VALUES ($1,$2,$3,$4,$5,'Synthetic','Synthetic','SKU_1','{"size":"m"}',1,100,100)`,
    [returnedLine, order2, skuId, productId, categoryId],
  );
  await runtime.query(
    "INSERT INTO merchant.reservations(order_line_id,quantity,status,expires_at) VALUES ($1,1,'CONSUMED',now())",
    [returnedLine],
  );
  await runtime.query(
    "UPDATE merchant.shipments SET status='FAILED',handed_over_at=now() WHERE id=$1",
    [shipment],
  );
  await runtime.query(
    'INSERT INTO merchant.return_inspections(id,shipment_id,effect_ref,actor_id,inspected_at) VALUES ($1,$2,$3,$4,now())',
    [inspection, shipment, randomUUID(), accountId],
  );
  const inspectSql =
    "INSERT INTO merchant.return_inspection_lines(inspection_id,order_line_id,sellable_quantity,unsellable_quantity,reason) VALUES ($1,$2,$3,$4,'Synthetic')";
  await reject(inspectSql, [inspection, returnedLine, 2, 0], 'P0001');
  await runtime.query(inspectSql, [inspection, returnedLine, 1, 0]);
  await reject(inspectSql, [inspection, returnedLine, 0, 1], 'P0001');
  await runtime.query('SELECT merchant.record_changes($1::jsonb)', [
    JSON.stringify([
      { entity: 'refund', entity_key: confirmation, version: 1, op: 'upsert' },
      { entity: 'shipment', entity_key: shipment, version: 1, op: 'upsert' },
    ]),
  ]);
  const projectedRefund = (
    await extractor.query(
      'SELECT * FROM merchant.refund_projection WHERE id=$1',
      [confirmation],
    )
  ).rows[0];
  assert.equal(projectedRefund.receipt_id, lateReceipt);
  assert.equal(projectedRefund.amount_vnd, '120');
  assert.ok(!('provider_refund_ref' in projectedRefund));
  const projectedShipment = (
    await extractor.query(
      'SELECT * FROM merchant.shipment_projection WHERE id=$1',
      [shipment],
    )
  ).rows[0];
  assert.ok(!('tracking_ref' in projectedShipment));
  await assert.rejects(
    extractor.query('SELECT * FROM merchant.refund_obligations'),
    (e) => e.code === '42501',
  );
}
