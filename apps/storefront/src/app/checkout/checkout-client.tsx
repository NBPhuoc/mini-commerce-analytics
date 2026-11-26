'use client';

import type { components } from '@mec/contracts';
import { useCallback, useEffect, useState } from 'react';

const API = '/api/v1';
type Cart = components['schemas']['Cart'];
type Address = components['schemas']['Address'];
type Quote = components['schemas']['CheckoutQuote'];
type Order = components['schemas']['Order'];
type ApiError = Error & { status?: number; data?: { code?: string } };
let accessToken: string | undefined;
let refreshing: Promise<boolean> | undefined;
const csrf = () =>
  decodeURIComponent(
    document.cookie
      .split('; ')
      .find((part) => part.startsWith('mec_shop_csrf='))
      ?.split('=')
      .slice(1)
      .join('=') ?? '',
  );
async function refresh() {
  if (!refreshing)
    refreshing = fetch(`${API}/auth/refresh`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'X-CSRF-Token': csrf() },
    })
      .then(async (response) => {
        if (!response.ok) {
          accessToken = undefined;
          return false;
        }
        accessToken = (await response.json()).accessToken;
        return true;
      })
      .catch(() => {
        accessToken = undefined;
        return false;
      })
      .finally(() => {
        refreshing = undefined;
      });
  return refreshing;
}
async function request(
  path: string,
  method = 'GET',
  body?: unknown,
  extra: Record<string, string> = {},
) {
  if (!accessToken && !(await refresh()))
    throw new Error('Đăng nhập để tiếp tục thanh toán.');
  const send = () =>
    fetch(`${API}${path}`, {
      method,
      credentials: 'include',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(['POST', 'PATCH', 'DELETE', 'PUT'].includes(method)
          ? { 'X-CSRF-Token': csrf() }
          : {}),
        ...extra,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  let response = await send();
  if (response.status === 401 && (await refresh())) response = await send();
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    const error = new Error(data.message ?? 'Không thể hoàn tất thao tác.');
    Object.assign(error, { status: response.status, data });
    throw error;
  }
  return response.status === 204 ? undefined : response.json();
}
const money = (value: string) => `${Number(value).toLocaleString('vi-VN')} ₫`;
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

export default function CheckoutClient() {
  const [cart, setCart] = useState<Cart>();
  const [addresses, setAddresses] = useState<Address[]>([]);
  const [addressId, setAddressId] = useState('');
  const [note, setNote] = useState('');
  const [quote, setQuote] = useState<Quote>();
  const [orders, setOrders] = useState<Order[]>([]);
  const [current, setCurrent] = useState<Order>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [reconfirm, setReconfirm] = useState(false);
  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [c, a, o] = (await Promise.all([
        request('/cart'),
        request('/me/addresses'),
        request('/orders?page=1&pageSize=20'),
      ])) as [Cart, { items: Address[] }, { items: Order[] }];
      setCart(c);
      setAddresses(a.items);
      setOrders(o.items);
      setAddressId(
        (previous) =>
          previous ||
          a.items.find((item) => item.isDefault)?.id ||
          a.items[0]?.id ||
          '',
      );
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : 'Không thể tải thanh toán.',
      );
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  async function getQuote() {
    if (!cart || !addressId) return;
    const address = addresses.find((item) => item.id === addressId);
    if (!address) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const next = (await request('/checkout/quotes', 'POST', {
        cartVersion: cart.version,
        addressId: address.id,
        addressVersion: address.version,
        ...(note ? { orderNote: note } : {}),
      })) as Quote;
      setQuote(next);
      setReconfirm(false);
      setConfirmed(false);
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : 'Không thể tính báo giá.',
      );
    } finally {
      setBusy(false);
    }
  }
  async function place() {
    if (!quote) return;
    setBusy(true);
    setError('');
    setNotice('');
    let key = sessionStorage.getItem('mec-checkout-operation');
    if (!key) {
      key = crypto.randomUUID();
      sessionStorage.setItem('mec-checkout-operation', key);
    }
    const body = {
      quoteId: quote.id,
      quoteVersion: quote.version,
      confirmFingerprint: quote.fingerprint,
    };
    try {
      const order = (await request('/orders', 'POST', body, {
        'Idempotency-Key': key,
      })) as Order;
      sessionStorage.removeItem('mec-checkout-operation');
      setCurrent(order);
      setQuote(undefined);
      setNotice(
        'Đơn hàng đã được tạo. Chưa có khoản thanh toán nào được xác nhận.',
      );
      await load();
    } catch (cause) {
      const issue = cause as ApiError;
      if (
        issue.status === 409 &&
        ['QUOTE_CHANGED', 'QUOTE_EXPIRED', 'PRICE_CHANGED'].includes(
          issue.data?.code ?? '',
        )
      ) {
        setQuote(undefined);
        setReconfirm(true);
        setNotice(
          'Báo giá đã thay đổi hoặc hết hạn. Vui lòng xem lại báo giá mới trước khi xác nhận.',
        );
      } else if (!issue.status || issue.status >= 500) {
        setNotice(
          'Đang xác minh kết quả. Đang tra cứu thao tác gốc; không tạo yêu cầu mới.',
        );
        try {
          const result = (await request(`/orders/operations/${key}`)) as {
            status: string;
            order?: Order;
          };
          if (result.order) {
            sessionStorage.removeItem('mec-checkout-operation');
            setCurrent(result.order);
            setQuote(undefined);
            await load();
          } else
            setError(
              'Chưa có kết quả đã ghi nhận. Có thể thử lại cùng thao tác này.',
            );
        } catch {
          setError(
            'Chưa xác minh được kết quả. Hãy tải lại và thử lại cùng thao tác này.',
          );
        }
      } else
        setError(
          cause instanceof Error ? cause.message : 'Không thể tạo đơn hàng.',
        );
    } finally {
      setBusy(false);
    }
  }
  async function cancelOrder(order: Order) {
    if (
      !window.confirm(
        `Bạn có chắc muốn hủy đơn ${order.orderCode} chưa thanh toán?`,
      )
    )
      return;
    setBusy(true);
    setError('');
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
      setOrders((all) =>
        all.map((item) => (item.id === changed.id ? changed : item)),
      );
      if (current?.id === changed.id) setCurrent(changed);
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
          <a href="/catalog">Tiếp tục mua sắm</a>
        </nav>
      </header>
      <section className="catalog-content">
        <h1>Thanh toán</h1>
        {loading && <p role="status">Đang tải thông tin thanh toán…</p>}
        {error && (
          <p role="alert" className="catalog-message error">
            {error}{' '}
            <button type="button" onClick={() => void load()}>
              Tải lại
            </button>
          </p>
        )}
        {notice && <p role="status">{notice}</p>}
        {!loading && cart && (
          <>
            <section aria-labelledby="delivery-heading">
              <h2 id="delivery-heading">Địa chỉ nhận hàng</h2>
              {addresses.length === 0 ? (
                <p>
                  Bạn chưa có địa chỉ.{' '}
                  <a href="/account">Thêm địa chỉ trong tài khoản</a>
                </p>
              ) : (
                <label>
                  Chọn địa chỉ đã lưu
                  <select
                    value={addressId}
                    onChange={(event) => {
                      setAddressId(event.target.value);
                      setQuote(undefined);
                    }}
                    disabled={busy}
                  >
                    {addresses.map((address) => (
                      <option key={address.id} value={address.id}>
                        {address.recipientName} · {address.locality} ·{' '}
                        {address.detail}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <label>
                Ghi chú giao hàng
                <textarea
                  maxLength={500}
                  value={note}
                  onChange={(event) => {
                    setNote(event.target.value);
                    setQuote(undefined);
                  }}
                  disabled={busy}
                />
              </label>
            </section>
            <h2>Giỏ hàng · {cart.lines.length} sản phẩm</h2>
            {cart.lines.map((line) => (
              <p key={line.skuId}>
                {line.productName} × {line.quantity} ·{' '}
                {money(line.currentUnitPrice)}
              </p>
            ))}
            {cart.lines.length === 0 && (
              <p>
                Giỏ hàng đang trống. <a href="/cart">Quay lại giỏ hàng</a>
              </p>
            )}
            {cart.unresolvedMerges.length > 0 && (
              <p role="alert">
                Hãy giải quyết các lựa chọn gộp giỏ trong giỏ hàng trước khi
                thanh toán. <a href="/cart">Mở giỏ hàng</a>
              </p>
            )}
            <button
              type="button"
              disabled={
                busy ||
                cart.lines.length === 0 ||
                addresses.length === 0 ||
                cart.ownership !== 'CUSTOMER' ||
                cart.unresolvedMerges.length > 0
              }
              onClick={() => void getQuote()}
            >
              {quote ? 'Tính lại báo giá' : 'Tính báo giá chính thức'}
            </button>
            {quote && (
              <section
                className="checkout-review"
                aria-labelledby="review-heading"
              >
                <h2 id="review-heading">Xem lại đơn hàng</h2>
                <ul>
                  {quote.lines.map((line) => (
                    <li key={line.skuId}>
                      {line.productName} × {line.quantity} ·{' '}
                      {money(line.lineTotal)}
                    </li>
                  ))}
                </ul>
                <p>Tạm tính: {money(quote.subtotal)}</p>
                <p>Phí giao hàng: {money(quote.shippingFee)}</p>
                <p>
                  <strong>Tổng cộng: {money(quote.total)}</strong>
                </p>
                <p>
                  {quote.address.recipientName} · {quote.address.phone} ·{' '}
                  {quote.address.locality}, {quote.address.detail}
                </p>
                <p>Ghi chú: {quote.orderNote || 'Không có'}</p>
                <p>
                  Hạn báo giá:{' '}
                  {new Date(quote.expiresAt).toLocaleString('vi-VN')}
                </p>
                {reconfirm && (
                  <p role="alert">
                    Báo giá mới cần được bạn xem lại và xác nhận riêng.
                  </p>
                )}
                <label>
                  <input
                    type="checkbox"
                    checked={confirmed}
                    disabled={busy}
                    onChange={(event) => setConfirmed(event.target.checked)}
                  />{' '}
                  Tôi đã xem lại và xác nhận báo giá này
                </label>
                <button
                  type="button"
                  disabled={busy || !confirmed}
                  onClick={() => void place()}
                >
                  Xác nhận đặt hàng
                </button>
                <p>
                  Đơn hàng mới ở trạng thái chưa thanh toán. Thanh toán trực
                  tuyến chưa được triển khai.
                </p>
              </section>
            )}
          </>
        )}
        {current && (
          <section aria-labelledby="current-heading">
            <h2 id="current-heading">Đơn vừa đặt: {current.orderCode}</h2>
            <p>
              Trạng thái: {labels[current.status] ?? current.status} ·{' '}
              {current.paymentStatus === 'UNPAID'
                ? 'Chưa thanh toán'
                : 'Đã thanh toán theo xác nhận của hệ thống'}
            </p>
          </section>
        )}
        <section aria-labelledby="orders-heading">
          <h2 id="orders-heading">Đơn hàng của bạn</h2>
          {orders.length === 0 ? (
            <p>Chưa có đơn hàng.</p>
          ) : (
            orders.map((order) => (
              <article className="checkout-order" key={order.id}>
                <h3>{order.orderCode}</h3>
                <p>Trạng thái đơn: {labels[order.status] ?? order.status}</p>
                <p>
                  Thanh toán:{' '}
                  {order.paymentStatus === 'UNPAID'
                    ? 'Chưa thanh toán'
                    : 'Đã thanh toán theo xác nhận của hệ thống'}{' '}
                  · Tổng {money(order.total)}
                </p>
                <p>
                  Hạn thanh toán ban đầu:{' '}
                  {new Date(order.paymentDeadline).toLocaleString('vi-VN')}
                </p>
                {order.status === 'AWAITING_PAYMENT' &&
                  order.paymentStatus === 'UNPAID' && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void cancelOrder(order)}
                    >
                      Hủy đơn chưa thanh toán
                    </button>
                  )}
              </article>
            ))
          )}
        </section>
        <p>
          <a href="/orders">Xem toàn bộ lịch sử đơn hàng</a>
        </p>
      </section>
    </main>
  );
}
