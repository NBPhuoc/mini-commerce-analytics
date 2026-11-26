'use client';

import type { components } from '@mec/contracts';
import { useCallback, useEffect, useRef, useState } from 'react';
import { storefrontRequest } from '../storefront-api';

type Order = components['schemas']['Order'];
type OrderPage = components['schemas']['OrderPage'];
const labels: Record<string, string> = {
  AWAITING_PAYMENT: 'Chờ thanh toán',
  AWAITING_CONFIRMATION: 'Chờ xác nhận',
  CONFIRMED: 'Đã xác nhận',
  PROCESSING: 'Đang xử lý',
  IN_FULFILLMENT: 'Đang giao hàng',
  DELIVERY_EXCEPTION: 'Có sự cố giao hàng',
  COMPLETED: 'Hoàn tất',
  EXPIRED: 'Đã hết hạn',
  CANCELLED: 'Đã hủy',
};
const eventLabels: Record<string, string> = {
  OrderPlaced: 'Đã đặt đơn',
  OrderExpired: 'Đơn đã hết hạn',
  OrderCancelled: 'Đã hủy đơn',
  PaymentSettled: 'Đã xác nhận thanh toán',
  OrderConfirmed: 'Đã xác nhận đơn',
  OrderProcessing: 'Đang chuẩn bị',
  ShipmentPacked: 'Đã đóng gói',
  ShipmentHandedOver: 'Đã bàn giao',
  ShipmentFailed: 'Giao hàng thất bại',
  OrderCompleted: 'Đã giao hàng',
  RefundConfirmed: 'Đã xác nhận hoàn tiền',
};
const money = (value: string) => `${Number(value).toLocaleString('vi-VN')} ₫`;
const time = (value: string) =>
  new Date(value).toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' });
const request = <T,>(
  path: string,
  method = 'GET',
  body?: unknown,
  key?: string,
) => storefrontRequest<T>(path, method, body, key, true);

export default function OrdersClient({ orderId }: { orderId?: string }) {
  const [order, setOrder] = useState<Order>();
  const [results, setResults] = useState<OrderPage>();
  const [page, setPage] = useState(1);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const cancellation = useRef<{ version: string; key: string } | undefined>(
    undefined,
  );
  const path = orderId ? `/orders/${encodeURIComponent(orderId)}` : undefined;

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      if (path) setOrder(await request<Order>(path));
      else setResults(await request<OrderPage>(`/orders?page=${page}`));
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : 'Không thể tải đơn hàng.',
      );
    } finally {
      setLoading(false);
    }
  }, [path, page]);
  useEffect(() => {
    void load();
  }, [load]);

  async function cancel() {
    if (
      !order ||
      !path ||
      !window.confirm(`Hủy đơn ${order.orderCode} chưa thanh toán?`)
    )
      return;
    setBusy(true);
    setError('');
    if (cancellation.current?.version !== order.version)
      cancellation.current = {
        version: order.version,
        key: crypto.randomUUID(),
      };
    try {
      setOrder(
        await request<Order>(
          path + '/cancel',
          'POST',
          { expectedVersion: order.version },
          cancellation.current.key,
        ),
      );
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : 'Không thể hủy đơn hàng.',
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="catalog-shell checkout-page">
      <header className="catalog-header">
        <a className="brand" href="/catalog">
          Mini Commerce
        </a>
        <nav aria-label="Điều hướng chính">
          <a href="/orders">Đơn hàng</a>
          <a href="/cart">Giỏ hàng</a>
        </nav>
      </header>
      <section className="catalog-content">
        <h1>{path ? 'Chi tiết đơn hàng' : 'Đơn hàng của bạn'}</h1>
        {loading && <p role="status">Đang tải đơn hàng…</p>}
        {error && (
          <p role="alert">
            {error}{' '}
            <button type="button" onClick={() => void load()}>
              Tải lại
            </button>{' '}
            <a href="/?returnTo=%2Forders">Tài khoản</a>
          </p>
        )}
        {!path && results && (
          <>
            {results.items.length === 0 && <p>Chưa có đơn hàng.</p>}
            {results.items.map((item) => (
              <article className="checkout-order" key={item.id}>
                <h2>
                  <a href={`/orders/${encodeURIComponent(item.id)}`}>
                    {item.orderCode}
                  </a>
                </h2>
                <p>
                  {labels[item.status] ?? item.status} · {money(item.total)} ·{' '}
                  {time(item.createdAt)}
                </p>
              </article>
            ))}
            {results.total > results.pageSize && (
              <nav className="pagination" aria-label="Phân trang đơn hàng">
                <button
                  type="button"
                  disabled={page === 1 || loading}
                  onClick={() => setPage(page - 1)}
                >
                  Trang trước
                </button>
                <span>Trang {results.page}</span>
                <button
                  type="button"
                  disabled={
                    results.page * results.pageSize >= results.total || loading
                  }
                  onClick={() => setPage(page + 1)}
                >
                  Trang sau
                </button>
              </nav>
            )}
          </>
        )}
        {order && (
          <article className="checkout-order">
            <h2>{order.orderCode}</h2>
            <p>{labels[order.status] ?? order.status}</p>
            <p>
              Thanh toán{' '}
              {order.paymentStatus === 'UNPAID'
                ? 'chưa xác nhận'
                : 'đã được hệ thống xác nhận'}
            </p>
            <ul>
              {order.lines.map((line) => (
                <li key={line.skuId}>
                  {line.productName} × {line.quantity} · {money(line.lineTotal)}
                </li>
              ))}
            </ul>
            <p>
              Tạm tính {money(order.subtotal)} · Giao hàng{' '}
              {money(order.shippingFee)} · Tổng {money(order.total)}
            </p>
            <p>
              Người nhận {order.address.recipientName} · {order.address.phone} ·{' '}
              {order.address.locality}, {order.address.detail}
            </p>
            {order.orderNote && <p>Ghi chú {order.orderNote}</p>}
            <p>Hạn thanh toán {time(order.paymentDeadline)}</p>
            {order.timeline?.length ? (
              <section aria-label="Lịch sử đơn hàng">
                <h3>Lịch sử</h3>
                <ul>
                  {order.timeline.map((event) => (
                    <li key={`${event.version}:${event.type}`}>
                      {eventLabels[event.type] ?? 'Cập nhật đơn hàng'} ·{' '}
                      {time(event.occurredAt)}
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}
            {order.status === 'AWAITING_PAYMENT' &&
              order.paymentStatus === 'UNPAID' && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void cancel()}
                >
                  Hủy đơn chưa thanh toán
                </button>
              )}
          </article>
        )}
      </section>
    </main>
  );
}
