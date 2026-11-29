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
  CancellationRequested: 'Đã gửi yêu cầu hủy',
  CancellationApproved: 'Yêu cầu hủy đã được duyệt',
  CancellationRejected: 'Yêu cầu hủy bị từ chối',
  ShipmentRetried: 'Đã yêu cầu giao lại',
  ReturnInspected: 'Đã kiểm nhận hàng trả',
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
type PaymentStatus = {
  orderId: string;
  orderStatus: string;
  paymentStatus: 'UNPAID' | 'SETTLED';
  paymentDeadline: string;
  attempt?: { id: string; status: string; checkoutUrl?: string };
};
type PaymentDraft = {
  version: string;
  key: string;
  body: { expectedVersion: string };
};
const paymentDraftKey = (id: string) => `mec-payment-attempt-v1:${id}`;
const request = <T,>(
  path: string,
  method = 'GET',
  body?: unknown,
  key?: string,
) => storefrontRequest<T>(path, method, body, key, true);

export default function OrdersClient({ orderId }: { orderId?: string }) {
  const [order, setOrder] = useState<Order>();
  const [results, setResults] = useState<OrderPage>();
  const [payment, setPayment] = useState<PaymentStatus>();
  const [page, setPage] = useState(1);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const cancellation = useRef<
    { version: string; key: string; action: string } | undefined
  >(undefined);
  const [actionReason, setActionReason] = useState('');
  const paymentDraft = useRef<PaymentDraft | undefined>(undefined);
  const path = orderId ? `/orders/${encodeURIComponent(orderId)}` : undefined;

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      if (path) {
        const [detail, status] = await Promise.all([
          request<Order>(path),
          request<PaymentStatus>(`${path}/payment-status`),
        ]);
        setOrder(detail);
        setPayment(status);
      } else setResults(await request<OrderPage>(`/orders?page=${page}`));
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

  useEffect(() => {
    if (
      !path ||
      !payment ||
      payment.paymentStatus === 'SETTLED' ||
      !['CREATED', 'PENDING', 'VERIFYING', 'SUCCEEDED'].includes(
        payment.attempt?.status ?? '',
      )
    )
      return;
    const timer = window.setInterval(() => {
      void request<PaymentStatus>(`${path}/payment-status`)
        .then((next) => {
          setPayment(next);
          if (next.paymentStatus === 'SETTLED') void load();
        })
        .catch(() => undefined);
    }, 2000);
    return () => window.clearInterval(timer);
  }, [path, payment, load]);

  async function pay() {
    if (!order || !path) return;
    setBusy(true);
    setError('');
    try {
      let draft = paymentDraft.current;
      const retryableFinal = ['FAILED', 'CANCELLED', 'EXPIRED'].includes(
        payment?.attempt?.status ?? '',
      );
      if (!draft || draft.version !== order.version || retryableFinal) {
        if (!retryableFinal) {
          try {
            const saved = sessionStorage.getItem(paymentDraftKey(order.id));
            if (saved) {
              const candidate = JSON.parse(saved) as PaymentDraft;
              if (candidate.version === order.version) draft = candidate;
            }
          } catch {
            /* Missing browser storage only affects recovery, not the request. */
          }
        }
      }
      if (!draft || draft.version !== order.version || retryableFinal) {
        draft = {
          version: order.version,
          key: crypto.randomUUID(),
          body: { expectedVersion: order.version },
        };
        sessionStorage.setItem(
          paymentDraftKey(order.id),
          JSON.stringify(draft),
        );
      }
      const result = await request<PaymentStatus>(
        `${path}/payment-attempts`,
        'POST',
        draft.body,
        draft.key,
      );
      setPayment(result);
      if (result.attempt?.checkoutUrl) {
        const url = new URL(result.attempt.checkoutUrl, window.location.origin);
        if (
          !['http:', 'https:'].includes(url.protocol) ||
          url.username ||
          url.password ||
          !url.pathname.startsWith('/api/v1/mock-payment/checkout/')
        )
          throw new Error('Đường dẫn thanh toán không hợp lệ.');
        window.location.assign(url.href);
      }
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : 'Không thể bắt đầu thanh toán.',
      );
      void load();
    } finally {
      setBusy(false);
    }
  }

  async function cancel() {
    if (!order || !path) return;
    const direct =
      order.status === 'AWAITING_PAYMENT' ||
      order.status === 'AWAITING_CONFIRMATION';
    if (!direct && !actionReason.trim()) {
      setError('Vui lòng nhập lý do.');
      return;
    }
    const action = direct ? 'cancel' : 'cancellation-requests';
    if (
      !window.confirm(
        direct
          ? `Hủy đơn ${order.orderCode}?`
          : `Gửi yêu cầu hủy đơn ${order.orderCode}?`,
      )
    )
      return;
    setBusy(true);
    setError('');
    const storageKey = `mec-order-cancel-v1:${order.id}:${order.version}:${action}`;
    let savedKey =
      cancellation.current?.version === order.version &&
      cancellation.current.action === action
        ? cancellation.current.key
        : undefined;
    if (!savedKey) {
      try {
        savedKey = sessionStorage.getItem(storageKey) ?? undefined;
      } catch {
        /* Browser storage can be unavailable; in-memory retry remains available. */
      }
    }
    const operation = {
      version: order.version,
      key: savedKey ?? crypto.randomUUID(),
      action,
    };
    cancellation.current = operation;
    try {
      sessionStorage.setItem(storageKey, operation.key);
    } catch {
      /* The in-memory key remains stable for this page. */
    }
    try {
      await request(
        path + (direct ? '/cancel' : '/cancellation-requests'),
        'POST',
        {
          expectedVersion: order.version,
          ...(actionReason.trim() ? { reason: actionReason.trim() } : {}),
        },
        operation.key,
      );
      setActionReason('');
      try {
        sessionStorage.removeItem(storageKey);
      } catch {
        /* The order reload remains authoritative. */
      }
      await load();
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : 'Không thể gửi yêu cầu hủy đơn.',
      );
    } finally {
      setBusy(false);
    }
  }

  const attemptStatus = payment?.attempt?.status;
  const verifying =
    payment?.paymentStatus !== 'SETTLED' &&
    ['CREATED', 'PENDING', 'VERIFYING', 'SUCCEEDED'].includes(
      attemptStatus ?? '',
    );
  const paymentLabel =
    payment?.paymentStatus === 'SETTLED'
      ? 'Đã xác nhận thanh toán'
      : verifying
        ? 'Đang xác minh thanh toán. Trạng thái sẽ tự cập nhật khi hệ thống xác nhận.'
        : attemptStatus === 'FAILED'
          ? 'Thanh toán bị từ chối. Bạn có thể thử lại trước hạn.'
          : attemptStatus === 'CANCELLED'
            ? 'Bạn đã hủy lần thanh toán này. Đơn vẫn chờ thanh toán.'
            : attemptStatus === 'EXPIRED'
              ? 'Lần thanh toán đã hết hạn.'
              : attemptStatus === 'CAPTURE_MISMATCH'
                ? 'Giao dịch cần được nhân viên kiểm tra; vui lòng chưa thanh toán lại.'
                : payment
                  ? 'Chưa xác nhận thanh toán'
                  : 'Đang tải trạng thái thanh toán…';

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
            <p aria-live="polite">{paymentLabel}</p>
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
              payment?.paymentStatus === 'UNPAID' &&
              !verifying &&
              attemptStatus !== 'CAPTURE_MISMATCH' && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void pay()}
                >
                  {attemptStatus === 'FAILED' ||
                  attemptStatus === 'CANCELLED' ||
                  attemptStatus === 'EXPIRED'
                    ? 'Thử thanh toán lại'
                    : 'Thanh toán trực tuyến (ONLINE_MOCK)'}
                </button>
              )}
            {(order.status === 'AWAITING_PAYMENT' ||
              order.status === 'AWAITING_CONFIRMATION') && (
              <>
                <label>
                  Lý do hủy đơn{' '}
                  <input
                    value={actionReason}
                    maxLength={500}
                    onChange={(event) => setActionReason(event.target.value)}
                  />
                </label>
                <button
                  type="button"
                  disabled={
                    busy ||
                    (order.status === 'AWAITING_PAYMENT' &&
                      (verifying || attemptStatus === 'CAPTURE_MISMATCH'))
                  }
                  onClick={() => void cancel()}
                >
                  {order.status === 'AWAITING_PAYMENT'
                    ? 'Hủy đơn chưa thanh toán'
                    : 'Hủy đơn đã thanh toán và tạo nghĩa vụ hoàn tiền'}
                </button>
              </>
            )}
            {['CONFIRMED', 'PROCESSING'].includes(order.status) && (
              <>
                <label>
                  Lý do yêu cầu hủy{' '}
                  <input
                    value={actionReason}
                    maxLength={500}
                    onChange={(event) => setActionReason(event.target.value)}
                  />
                </label>
                <button
                  type="button"
                  disabled={busy || !actionReason.trim()}
                  onClick={() => void cancel()}
                >
                  Yêu cầu hủy đơn
                </button>
              </>
            )}
          </article>
        )}
      </section>
    </main>
  );
}
