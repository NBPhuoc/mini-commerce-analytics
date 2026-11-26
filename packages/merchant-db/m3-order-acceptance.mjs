import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

// Called against both a fresh database and a 0007 ledger upgrade fixture.
export async function verifyM3Order(runtime, extractor, { accountId, skuId, productId, categoryId }) {
  const reject = async (sql, values, code) => assert.rejects(runtime.query(sql, values), (e) => e.code === code);
  const cart = randomUUID(), address = randomUUID(), quote = randomUUID(), order = randomUUID(), line = randomUUID(), reservation = randomUUID();
  await runtime.query("INSERT INTO merchant.carts(id,account_id) VALUES ($1,$2)", [cart, accountId]);
  await runtime.query("INSERT INTO merchant.addresses(id,account_id,recipient,phone,locality,detail) VALUES ($1,$2,'Synthetic','0123456789','Test','Synthetic')", [address, accountId]);
  await runtime.query("INSERT INTO merchant.store_settings(locality,shipping_fee_vnd,free_shipping_threshold_vnd) VALUES ('Test',20,100)");
  await reject("INSERT INTO merchant.store_settings(locality,shipping_fee_vnd) VALUES ('Other',0)", [], '23505');
  const quoteSql = `INSERT INTO merchant.checkout_quotes
    (id,account_id,cart_id,cart_version,address_id,address_version,settings_version,recipient,phone,locality,address_detail,lines,subtotal_vnd,shipping_fee_vnd,total_vnd,fingerprint,issued_at,expires_at)
    VALUES ($1,$2,$3,1,$4,1,1,'Synthetic','0123456789','Test','Synthetic','[{"quantity":1}]',100,20,$5,repeat('a',64),$6,$6::timestamptz + interval '10 minutes')`;
  const issued = '2026-01-01T00:00:00Z';
  await reject(quoteSql, [randomUUID(), accountId, cart, address, 0, issued], '23514');
  await runtime.query(quoteSql, [quote, accountId, cart, address, 120, issued]);
  await reject('UPDATE merchant.checkout_quotes SET total_vnd=121 WHERE id=$1', [quote], '42501');
  await reject(quoteSql.replace('100,20,$5', '0,0,$5'), [randomUUID(), accountId, cart, address, 0, issued], '23514');
  await reject(quoteSql.replace('fingerprint,issued_at', 'payment_method,fingerprint,issued_at').replace("repeat('a',64)", "'COD',repeat('a',64)"), [randomUUID(), accountId, cart, address, 120, issued], '23514');
  await reject(quoteSql.replace("interval '10 minutes'", "interval '11 minutes'"), [randomUUID(), accountId, cart, address, 120, issued], '23514');
  const orderSql = `INSERT INTO merchant.orders
    (id,code,account_id,quote_id,recipient,phone,locality,address_detail,subtotal_vnd,shipping_fee_vnd,total_vnd,created_at,payment_deadline)
    VALUES ($1,$2,$3,$4,'Synthetic','0123456789','Test','Synthetic',100,20,$5,$6,$6::timestamptz + interval '15 minutes')`;
  await reject(orderSql, [randomUUID(), 'BAD', accountId, quote, 0, issued], '23514');
  await runtime.query(orderSql, [order, 'TEST-ORDER', accountId, quote, 120, issued]);
  await reject(orderSql, [randomUUID(), 'OTHER', accountId, quote, 120, issued], '23505');
  await reject('UPDATE merchant.orders SET total_vnd=121 WHERE id=$1', [order], '42501');
  await runtime.query(`INSERT INTO merchant.order_lines
    (id,order_id,sku_id,product_id,category_id,product_name,category_name,sku_code,attributes,quantity,unit_price_vnd,line_total_vnd)
    VALUES ($1,$2,$3,$4,$5,'Synthetic','Synthetic','SKU_1','{"size":"m"}',1,100,100)`, [line, order, skuId, productId, categoryId]);
  await reject(orderSql.replace("interval '15 minutes'", "interval '16 minutes'"), [randomUUID(), 'BAD-DEADLINE', accountId, quote, 120, issued], '23514');
  await reject('UPDATE merchant.order_lines SET quantity=2 WHERE id=$1', [line], '42501');
  await runtime.query('INSERT INTO merchant.payment_obligations(order_id,amount_vnd) VALUES ($1,120)', [order]);
  await reject('INSERT INTO merchant.payment_obligations(order_id,amount_vnd) VALUES ($1,120)', [order], '23505');
  await reject("UPDATE merchant.payment_obligations SET status='SETTLED' WHERE order_id=$1", [order], '23514');
  await runtime.query("INSERT INTO merchant.reservations(id,order_line_id,quantity,expires_at) VALUES ($1,$2,1,$3::timestamptz + interval '15 minutes')", [reservation, line, issued]);
  await reject("UPDATE merchant.reservations SET expires_at=now() WHERE id=$1", [reservation], '42501');
  await runtime.query("UPDATE merchant.orders SET status='EXPIRED', version=version+1, expired_at=now() WHERE id=$1", [order]);
  await runtime.query("UPDATE merchant.reservations SET status='RELEASED', version=version+1 WHERE id=$1", [reservation]);
  const event = randomUUID(), notification = randomUUID(), attempt = randomUUID();
  const eventSql = `INSERT INTO merchant.business_events
    (id,event_type,event_version,order_id,aggregate_version,payload,actor_id,service_id,occurred_at,correlation_id)
    VALUES ($1,'OrderExpired',1,$2,2,$3,$4,$5,now(),$6)`;
  await reject(eventSql, [randomUUID(), order, '{}', null, null, randomUUID()], '23514');
  await reject(eventSql, [randomUUID(), order, '{"email":"test@example.invalid"}', accountId, null, randomUUID()], '23514');
  await reject(eventSql, [randomUUID(), order, '{"receiptId":"not-a-uuid"}', accountId, null, randomUUID()], '23514');
  await runtime.query(eventSql, [event, order, '{}', null, 'expiry', randomUUID()]);
  await reject(eventSql, [randomUUID(), order, '{}', accountId, null, randomUUID()], '23505');
  await reject('UPDATE merchant.business_events SET event_type=$1 WHERE id=$2', ['OrderPlaced', event], '42501');
  await runtime.query('INSERT INTO merchant.business_event_deliveries(event_id) VALUES ($1)', [event]);
  await runtime.query("UPDATE merchant.business_event_deliveries SET lease_id=$2,lease_until=now()+interval '1 minute',attempt_count=attempt_count+1 WHERE event_id=$1", [event, randomUUID()]);
  await reject('UPDATE merchant.business_event_deliveries SET event_id=$1 WHERE event_id=$1', [event], '42501');
  await runtime.query("INSERT INTO merchant.notifications(id,event_id,recipient_id,channel) VALUES ($1,$2,$3,'EMAIL')", [notification, event, accountId]);
  await reject("INSERT INTO merchant.notifications(event_id,recipient_id,channel) VALUES ($1,$2,'EMAIL')", [event, accountId], '23505');
  await runtime.query("INSERT INTO merchant.notification_attempts(id,notification_id,attempt_number) VALUES ($1,$2,1)", [attempt, notification]);
  await runtime.query("UPDATE merchant.notification_attempts SET status='UNKNOWN',finished_at=now() WHERE id=$1", [attempt]);
  await reject('INSERT INTO merchant.notification_attempts(notification_id,attempt_number) VALUES ($1,2)', [notification], '23505');
  await reject('UPDATE merchant.notification_attempts SET notification_id=$1 WHERE id=$2', [notification, attempt], '42501');
  await assert.rejects(extractor.query('SELECT * FROM merchant.business_events'), (e) => e.code === '42501');
  const changes = [{entity:'order',entity_key:order,version:2,op:'upsert'}, {entity:'order_line',entity_key:line,version:1,op:'upsert'}];
  const revision = (await runtime.query('SELECT merchant.record_changes($1::jsonb) AS revision', [JSON.stringify(changes)])).rows[0].revision;
  assert.equal((await extractor.query('SELECT * FROM merchant.change_journal_projection WHERE revision=$1', [revision])).rowCount, 2);
  const projected = (await extractor.query('SELECT * FROM merchant.order_projection WHERE id=$1', [order])).rows[0];
  assert.equal(projected.status, 'EXPIRED');
  assert.equal(projected.total_vnd, '120');
  assert.equal((await extractor.query('SELECT * FROM merchant.order_line_projection WHERE id=$1', [line])).rows[0].line_total_vnd, '100');
  for (const forbidden of ['recipient', 'phone', 'locality', 'address_detail', 'order_note', 'quote_id']) assert.ok(!(forbidden in projected));
  await assert.rejects(extractor.query('SELECT * FROM merchant.checkout_quotes'), (e) => e.code === '42501');
  await assert.rejects(extractor.query('SELECT * FROM merchant.orders'), (e) => e.code === '42501');
}
