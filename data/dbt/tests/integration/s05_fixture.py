"""Run only against a disposable database. Reads the independent S05 JSON oracle."""
import json
import os
import subprocess
import tempfile
import shutil
from datetime import datetime, timezone
from decimal import Decimal
from pathlib import Path
from types import SimpleNamespace

import polars as pl
import psycopg

from mec_elt.pipeline import _create_raw

ROOT = Path(__file__).resolve().parents[2]
FIXTURE = ROOT.parent / 'elt/tests/fixtures/s05-prepaid.json'
DATA = json.loads(FIXTURE.read_text(encoding='utf-8'))
CONN = dict(host=os.environ['DBT_FIXTURE_HOST'], port=os.environ.get('DBT_FIXTURE_PORT', '5432'),
            user=os.environ['DBT_FIXTURE_USER'], password=os.environ['DBT_FIXTURE_PASSWORD'],
            dbname=os.environ['DBT_FIXTURE_DB'])


def dbt(*args, success=True, failure_test=None):
    with tempfile.TemporaryDirectory(prefix='mec-s05-dbt-') as directory:
        profile = Path(directory)
        shutil.copyfile(ROOT / 'tests/integration/profiles.yml', profile / 'profiles.yml')
        target = profile / 'target'
        cmd = ['dbt', *args, '--project-dir', str(ROOT), '--profiles-dir', directory,
               '--log-path', str(profile / 'logs'), '--target-path', str(target),
               '--vars', '{candidate_run_id: fixture}']
        result = subprocess.run(cmd, check=False, capture_output=True, text=True)
        if (result.returncode == 0) != success:
            raise AssertionError(f'{cmd} returned {result.returncode}\n{result.stdout}\n{result.stderr}')
        if failure_test:
            run_results = json.loads((target / 'run_results.json').read_text(encoding='utf-8'))
            failures = [item for item in run_results['results'] if item['status'] == 'fail']
            assert [(item['unique_id'].rsplit('.', 1)[-1], item['failures']) for item in failures] == [
                (failure_test, 1)
            ], (failure_test, failures)


def insert_order(cur, order):
    cur.execute('insert into analytics_candidate_raw.orders values (%s,%s,%s,%s,%s,%s,%s,%s)',
                ('fixture', order['id'], order.get('customerId'), order.get('placedAt', '2026-11-26T08:00:00Z'),
                 order.get('deliveredAt'), order['state'], 'ONLINE_MOCK', order['totalVnd']))
    for index, line in enumerate(order.get('lines', [])):
        cur.execute('insert into analytics_candidate_raw.order_lines values (%s,%s,%s,%s,%s,%s,%s,%s,%s)',
                    ('fixture', order['id'] + str(index), order['id'], line['sku'],
                     'Historical ' + line['sku'], 'old-category', 'Old category',
                     line['quantity'], line['quantity'] * line['unitPriceVnd']))


def insert_receipt(cur, receipt):
    cur.execute('insert into analytics_candidate_raw.receipts values (%s,%s,%s,%s,%s,%s)',
                ('fixture', receipt['reference'], receipt['orderId'], receipt['confirmedAt'],
                 receipt['amountVnd'], receipt['disposition']))


def insert_refund(cur, refund):
    cur.execute('insert into analytics_candidate_raw.refunds values (%s,%s,%s,%s,%s)',
                ('fixture', refund['reference'], refund['receiptRef'], refund['confirmedAt'], refund['amountVnd']))


def daily(cur, day):
    cur.execute('select placed_orders, delivered_orders, completed_orders, ordered_merchandise_vnd, '
                'delivered_merchandise_vnd, aov_vnd, collected_vnd, refunded_vnd, net_cash_vnd '
                'from fixture_candidate.mart_daily_orders_cash where business_date = %s', (DATA['businessDays'][day],))
    row = cur.fetchone()
    return dict(zip(('placed', 'delivered', 'completed', 'orderedMerchandiseVnd',
                     'deliveredMerchandiseVnd', 'aovVnd', 'collectedVnd', 'refundedVnd', 'netCashVnd'), row)) if row else {}


def raw_history_fixture(conn):
    def frame(rows):
        return pl.DataFrame(rows, infer_schema_length=None)

    cutoff = datetime(2026, 11, 26, 0, 0, tzinfo=timezone.utc)
    customer = {"source_id": "pseudonym", "source_version": 1, "source_revision": 1,
                "is_deleted": False, "registered_at": cutoff, "status": "ACTIVE"}
    balance = {"source_id": "sku", "source_version": 1, "source_revision": 1,
               "is_deleted": False, "physical": 10, "reserved": 4, "available": 6,
               "low_stock_threshold": 6}
    first = SimpleNamespace(tables={"customer": frame([customer]), "inventory_balance": frame([balance])},
                            cutoff_revision=1, snapshot_at=cutoff)
    _create_raw(conn, "history_one", None, first)
    removed = {**customer, "is_deleted": True, "source_version": 2, "source_revision": 2}
    changed = {**balance, "source_version": 2, "source_revision": 2,
               "physical": 7, "reserved": 2, "available": 5}
    second = SimpleNamespace(tables={"customer": frame([removed]), "inventory_balance": frame([changed])}, cutoff_revision=2,
                             snapshot_at=datetime(2026, 11, 26, 0, 15, tzinfo=timezone.utc))
    _create_raw(conn, "history_two", "history_one", second, "history_one")
    third = SimpleNamespace(tables={}, cutoff_revision=2,
                            snapshot_at=datetime(2026, 11, 26, 0, 30, tzinfo=timezone.utc))
    _create_raw(conn, "history_three", "history_two", third, "history_two")
    assert conn.execute("select count(*) from history_three.customers").fetchone() == (0,)
    assert conn.execute("select count(*) from history_three.inventory_cutoffs").fetchone() == (3,)
    assert conn.execute("""select cutoff_revision, physical, reserved, available, run_id
                        from history_three.inventory_snapshots order by cutoff_at""").fetchall() == [
        (1, 10, 4, 6, 'history_three'), (2, 7, 2, 5, 'history_three'), (2, 7, 2, 5, 'history_three'),
    ]


def main():
    with psycopg.connect(**CONN, autocommit=True) as conn, conn.cursor() as cur:
        raw_history_fixture(conn)
        cur.execute('create schema analytics_candidate_raw')
        cur.execute('create table analytics_candidate_raw.orders (run_id text, order_id text, customer_id text, placed_at timestamptz, delivered_at timestamptz, state text, payment_method text, total_vnd bigint)')
        cur.execute('create table analytics_candidate_raw.order_lines (run_id text, line_id text, order_id text, sku_id text, sku_name text, category_id text, category_name text, quantity bigint, line_subtotal_vnd bigint)')
        cur.execute('create table analytics_candidate_raw.receipts (run_id text, receipt_id text, order_id text, confirmed_at timestamptz, amount_vnd bigint, disposition text)')
        cur.execute('create table analytics_candidate_raw.refunds (run_id text, refund_id text, receipt_id text, confirmed_at timestamptz, amount_vnd bigint)')
        cur.execute('create table analytics_candidate_raw.customers (run_id text, customer_id text, registered_at timestamptz, status text)')
        cur.execute('create table analytics_candidate_raw.shipments (run_id text, shipment_id text, order_id text, state text, created_at timestamptz, delivered_at timestamptz)')
        cur.execute('create table analytics_candidate_raw.inventory_cutoffs (run_id text, cutoff_revision bigint, cutoff_at timestamptz)')
        cur.execute('create table analytics_candidate_raw.inventory_snapshots (run_id text, cutoff_revision bigint, cutoff_at timestamptz, sku_id text, physical bigint, reserved bigint, available bigint, low_stock_threshold bigint)')
        cur.execute("""insert into analytics_candidate_raw.inventory_cutoffs values
            ('fixture', 5, '2026-11-26T00:00:00Z'),
            ('fixture', 5, '2026-11-26T00:15:00Z'),
            ('fixture', 6, '2026-11-26T00:30:00Z')""")
        cur.execute("""insert into analytics_candidate_raw.inventory_snapshots values
            ('fixture', 5, '2026-11-26T00:00:00Z', 'sku', 10, 4, 6, 6),
            ('fixture', 5, '2026-11-26T00:15:00Z', 'sku', 10, 4, 6, 6)""")
        for order in DATA['baselineOrders']:
            insert_order(cur, order)
        for receipt in DATA['baselineReceipts']:
            insert_receipt(cur, receipt)
        for refund in DATA['baselineRefunds']:
            insert_refund(cur, refund)
        # Same identity in another run must not enter the selected candidate.
        cur.execute("insert into analytics_candidate_raw.receipts select 'other', receipt_id, order_id, confirmed_at, amount_vnd, disposition from analytics_candidate_raw.receipts where receipt_id = 'capture-B'")
        dbt('build')
        cur.execute("""select cutoff_revision, valid_until, is_low_stock, age_seconds_at_publication
            from fixture_candidate.mart_inventory order by cutoff_at""")
        inventory = cur.fetchall()
        assert len(inventory) == 2
        assert inventory[0][0] == inventory[1][0] == 5
        assert inventory[0][1].isoformat() == '2026-11-26T00:15:00+00:00'
        assert inventory[1][1].isoformat() == '2026-11-26T00:30:00+00:00'
        assert [r[2:] for r in inventory] == [(True, 1800), (True, 900)]
        # Equal first-delivery timestamps are not prior to each other.
        cur.execute("""insert into analytics_candidate_raw.customers values
            ('fixture', 'c', '2026-11-25T18:00:00Z', 'ACTIVE')""")
        cur.execute("""insert into analytics_candidate_raw.orders values
            ('fixture', 'tie1', 'c', '2026-11-26T00:00:00Z', '2026-11-26T01:00:00Z', 'COMPLETED', 'ONLINE_MOCK', 1),
            ('fixture', 'tie2', 'c', '2026-11-26T00:00:00Z', '2026-11-26T01:00:00Z', 'COMPLETED', 'ONLINE_MOCK', 1)""")
        cur.execute("select new_customers, repeat_customers from fixture_candidate.mart_customers_daily where business_date = '2026-11-26'")
        assert cur.fetchone() == (1, 0)
        cur.execute("""insert into analytics_candidate_raw.orders values
            ('fixture', 'later', 'c', '2026-11-26T00:00:00Z', '2026-11-26T02:00:00Z', 'COMPLETED', 'ONLINE_MOCK', 1)""")
        cur.execute("select repeat_customers from fixture_candidate.mart_customers_daily where business_date = '2026-11-26'")
        assert cur.fetchone() == (1,)
        cur.execute("delete from analytics_candidate_raw.orders where order_id in ('tie1', 'tie2', 'later')")
        cur.execute("delete from analytics_candidate_raw.customers where customer_id = 'c'")
        for day, expected in DATA['expected'].items():
            actual = daily(cur, day)
            for key, value in expected.items():
                if key not in ('cancelled', 'placedCohortCancelRate'):
                    assert actual[key] == value, (day, key, actual[key], value)
            cur.execute('select cancelled_orders, cancellation_rate from fixture_candidate.mart_daily_cancellation_cohort where business_date = %s', (DATA['businessDays'][day],))
            cohort = cur.fetchone()
            if expected['placed']:
                assert cohort == (expected['cancelled'], Decimal(expected['placedCohortCancelRate']))
            else:
                assert cohort is None
        cur.execute('select sku_id, sku_name, category_id, category_name, delivered_quantity, delivered_merchandise_vnd from fixture_candidate.mart_daily_delivered_sku')
        assert cur.fetchall() == [('A-1', 'Historical A-1', 'old-category', 'Old category', 2, 200000)]
        # Every case starts from the baseline, so deltas are independent.
        for case in DATA['independentCases']:
            if case['id'] in ('duplicate', 'zero-total'):
                continue
            before = {d: daily(cur, d) for d in ('D', 'D1', 'D2')}
            if 'order' in case:
                insert_order(cur, case['order'])
            insert_receipt(cur, case['receipt'])
            insert_refund(cur, case['refund'])
            for day, metrics in case['expected'].items():
                if day not in before:
                    continue
                actual = daily(cur, day)
                for key, value in metrics.items():
                    metric = key.replace('DeltaVnd', 'Vnd').replace('deliveredSales', 'deliveredMerchandise').replace('refundVnd', 'refundedVnd')
                    if key.endswith('DeltaVnd'):
                        assert actual.get(metric, 0) - before[day].get(metric, 0) == value, (case['id'], day, key, actual)
                    else:
                        assert actual[metric] == value, (case['id'], day, key, actual)
            cur.execute('delete from analytics_candidate_raw.refunds where run_id = %s and refund_id = %s', ('fixture', case['refund']['reference']))
            cur.execute('delete from analytics_candidate_raw.receipts where run_id = %s and receipt_id = %s', ('fixture', case['receipt']['reference']))
            if 'order' in case:
                cur.execute('delete from analytics_candidate_raw.orders where run_id = %s and order_id = %s', ('fixture', case['order']['id']))
        # Each malformed candidate must fail its precise critical quality test.
        insert_receipt(cur, {
            'reference': 'capture-missing-order', 'orderId': 'missing-order',
            'confirmedAt': '2026-11-26T11:00:00Z', 'amountVnd': 1, 'disposition': 'ELIGIBLE',
        })
        dbt('test', '--select', 'candidate_foreign_keys', success=False,
            failure_test='candidate_foreign_keys')
        cur.execute("delete from analytics_candidate_raw.receipts where receipt_id = 'capture-missing-order'")

        insert_receipt(cur, {
            'reference': 'capture-zero-amount', 'orderId': 'A',
            'confirmedAt': '2026-11-26T11:00:00Z', 'amountVnd': 0, 'disposition': 'ELIGIBLE',
        })
        dbt('test', '--select', 'candidate_invalid_amounts', success=False,
            failure_test='candidate_invalid_amounts')
        cur.execute("delete from analytics_candidate_raw.receipts where receipt_id = 'capture-zero-amount'")

        cur.execute("insert into analytics_candidate_raw.receipts select * from analytics_candidate_raw.receipts where run_id = 'fixture' and receipt_id = 'capture-B'")
        dbt('test', '--select', 'candidate_duplicate_receipts', success=False,
            failure_test='candidate_duplicate_receipts')
        cur.execute("delete from analytics_candidate_raw.receipts where run_id = 'fixture' and receipt_id = 'capture-B'")

        # Existing source contract also rejects a zero-total order.
        insert_receipt(cur, DATA['baselineReceipts'][1])
        cur.execute("update analytics_candidate_raw.orders set total_vnd = 0 where order_id = 'A'")
        dbt('test', '--select', 'candidate_invariants', success=False,
            failure_test='candidate_invariants')
        print('S05 baseline, excess, late, mismatch, run isolation, historical SKU and inventory, FK/amount/duplicate and zero-total rejection: PASS', flush=True)


if __name__ == '__main__':
    main()
