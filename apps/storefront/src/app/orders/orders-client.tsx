'use client';

import type { components } from '@mec/contracts';
import { useEffect, useState } from 'react';

type Order = components['schemas']['Order'];
const API = '/api/v1';
let token: string | undefined;
let pending: Promise<boolean> | undefined;
function csrf() {
  return decodeURIComponent(
    document.cookie
      .split('; ')
      .find((part) => part.startsWith('mec_shop_csrf='))
      ?.split('=')
      .slice(1)
      .join('=') ?? '',
  );
}
async function refresh() {
  if (!pending)
    pending = fetch(`${API}/auth/refresh`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'X-CSRF-Token': csrf() },
    })
      .then(async (response) => {
        if (!response.ok) {
          token = undefined;
          return false;
        }
        token = (await response.json()).accessToken;
        return true;
      })
      .catch(() => false)
      .finally(() => {
        pending = undefined;
      });
  return pending;
}
async function request(
  path: string,
  method = 'GET',
  body?: unknown,
  extra: Record<string, string> = {},
) {
  if (!token && !(await refresh()))
    throw new Error('Đăng nhập để xem đơn hàng của bạn.');
  const send = () =>
    fetch(`${API}${path}`, {
      method,
      credentials: 'include',
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(method === 'POST' ? { 'X-CSRF-Token': csrf() } : {}),
        ...extra,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  let response = await send();
  if (response.status === 401 && (await refresh())) response = await send();
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new Error(data.message ?? 'Không thể tải đơn hàng.');
  }
  return response.json();
}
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
const money = (value: string) => `${Number(value).toLocaleString('vi-VN')} ₫`;
export default function OrdersClient() {
  const [orders, setOrders] = useState<Order[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function load() {
    setError('');
    try {
      const page = (await request('/orders?page=1&pageSize=100')) as {
        items: Order[];
      };
      setOrders(page.items);
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : 'Không thể tải đơn hàng.',
      );
    }
  }
  useEffect(() => {
    void load();
  }, []);
  async function cancel(order: Order) {
    if (
      !window.confirm(
        `Bạn có chắc muốn hủy đơn ${order.orderCode} chưa thanh toán?`,
      )
    )
      return;
    setBusy(true);
    try {
      const changed = (await request(
        `/orders/${order.id}/cancel`,
        'POST',
        {
          expectedVersion: order.version,
          reason: 'Khách yêu cầu hủy đơn chưa thanh toán',
        },
        { 'Idempotency-Key': crypto.randomUUID() },
      )) as Order;
      setOrders((current) =>
        current.map((item) => (item.id === changed.id ? changed : item)),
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
          <a href="/cart">Giỏ hàng</a>
          <a href="/checkout">Thanh toán</a>
        </nav>
      </header>
      <section className="catalog-content">
        <h1>Đơn hàng của bạn</h1>
        {error && (
          <p role="alert">
            {error}{' '}
            <button type="button" onClick={() => void load()}>
              Tải lại
            </button>
          </p>
        )}
        {orders.length === 0 && !error && (
          <p role="status">Chưa có đơn hàng.</p>
        )}
        {orders.map((order) => (
          <article className="checkout-order" key={order.id}>
            <h2>{order.orderCode}</h2>
            <p>Trạng thái đơn hàng: {labels[order.status] ?? order.status}</p>
            <p>
              Trạng thái thanh toán:{' '}
              {order.paymentStatus === 'UNPAID'
                ? 'Chưa thanh toán'
                : 'Đã thanh toán theo xác nhận của hệ thống'}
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
              Người nhận: {order.address.recipientName} · {order.address.phone}{' '}
              · {order.address.locality}, {order.address.detail}
            </p>
            <p>Ghi chú: {order.orderNote || 'Không có'}</p>
            <p>
              Ngày tạo: {new Date(order.createdAt).toLocaleString('vi-VN')} ·
              Hạn thanh toán ban đầu:{' '}
              {new Date(order.paymentDeadline).toLocaleString('vi-VN')}
            </p>
            {order.status === 'AWAITING_PAYMENT' &&
              order.paymentStatus === 'UNPAID' && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void cancel(order)}
                >
                  Hủy đơn chưa thanh toán
                </button>
              )}
          </article>
        ))}
        <p>Đơn hàng mới chưa được thanh toán tại website.</p>
      </section>
    </main>
  );
}
