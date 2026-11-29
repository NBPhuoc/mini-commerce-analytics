'use client';

import type { components } from '@mec/contracts';
import { useCallback, useEffect, useState } from 'react';
import { storefrontRequest as cartRequest } from '../storefront-api';

type Cart = components['schemas']['Cart'];
type Line = components['schemas']['CartLine'];
type Conflict = components['schemas']['CartMergeConflict'];
const money = (value: string) => `${Number(value).toLocaleString('vi-VN')} ₫`;
const idempotency = () => globalThis.crypto.randomUUID();
const mergeStorage = 'mec-cart-merge';
type MergeDraft = {
  key: string;
  guestCartVersion: string;
  customerCartVersion?: string;
};

export default function CartClient() {
  const [cart, setCart] = useState<Cart>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [mergeDraft, setMergeDraft] = useState<MergeDraft>();
  const [mergeDecisions, setMergeDecisions] = useState<
    Record<string, 'KEEP_CUSTOMER' | 'KEEP_GUEST' | 'DISCARD_GUEST'>
  >({});
  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      setCart(await cartRequest<Cart>('/cart'));
      const saved = sessionStorage.getItem(mergeStorage);
      setMergeDraft(saved ? (JSON.parse(saved) as MergeDraft) : undefined);
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : 'Không thể tải giỏ hàng.',
      );
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  async function mutate(action: () => Promise<Cart>) {
    setBusy(true);
    setError('');
    try {
      setCart(await action());
    } catch (cause) {
      const conflict = cause as Error & { data?: { currentCart?: Cart } };
      if (conflict.data?.currentCart) setCart(conflict.data.currentCart);
      setError(
        cause instanceof Error ? cause.message : 'Thao tác chưa thành công.',
      );
    } finally {
      setBusy(false);
    }
  }
  function setQuantity(
    line: Line,
    quantity: number,
    acknowledgeWarnings = false,
  ) {
    if (!cart || !Number.isInteger(quantity) || quantity < 1 || quantity > 99)
      return;
    return mutate(() =>
      cartRequest<Cart>(
        `/cart/lines/${encodeURIComponent(line.skuId)}`,
        'PUT',
        {
          quantity,
          expectedVersion: cart.version,
          acknowledgeWarnings,
        },
      ),
    );
  }
  function remove(line: Line) {
    if (!cart) return;
    return mutate(() =>
      cartRequest<Cart>(
        `/cart/lines/${encodeURIComponent(line.skuId)}?expectedVersion=${encodeURIComponent(cart.version)}`,
        'DELETE',
      ),
    );
  }
  async function merge() {
    if (!cart || cart.ownership !== 'CUSTOMER' || !mergeDraft) return;
    const draft = {
      ...mergeDraft,
      customerCartVersion: mergeDraft.customerCartVersion ?? cart.version,
    };
    sessionStorage.setItem(mergeStorage, JSON.stringify(draft));
    setMergeDraft(draft);
    await mutate(async () => {
      const result = await cartRequest<{ cart: Cart }>(
        '/cart/merge',
        'POST',
        {
          guestCartVersion: draft.guestCartVersion,
          customerCartVersion: draft.customerCartVersion,
        },
        draft.key,
      );
      sessionStorage.removeItem(mergeStorage);
      setMergeDraft(undefined);
      return result.cart;
    });
  }
  async function resolve(mergeId: string, conflicts: Conflict[]) {
    if (!cart) return;
    const decisions = conflicts.map((conflict) => ({
      skuId: conflict.skuId,
      action: mergeDecisions[`${mergeId}:${conflict.skuId}`] ?? 'KEEP_CUSTOMER',
    }));
    await mutate(() =>
      cartRequest<Cart>(
        `/cart/merge/${encodeURIComponent(mergeId)}/resolution`,
        'PUT',
        { expectedVersion: cart.version, decisions },
        idempotency(),
      ),
    );
  }
  const conflicts = cart?.unresolvedMerges ?? [];
  const subtotal =
    cart?.lines
      .reduce(
        (total, line) =>
          total + BigInt(line.currentUnitPrice) * BigInt(line.quantity),
        0n,
      )
      .toString() ?? '0';
  return (
    <main className="catalog-shell cart-page">
      <header className="catalog-header">
        <a className="brand" href="/catalog">
          Mini Commerce
        </a>
        <nav aria-label="Điều hướng chính">
          <a href="/catalog">Tiếp tục mua sắm</a>
          <a href="/">Tài khoản</a>
        </nav>
      </header>
      <section className="catalog-content">
        <h1>Giỏ hàng</h1>
        {loading && <p role="status">Đang tải giỏ hàng…</p>}
        {error && (
          <p role="alert" className="catalog-message error">
            {error}{' '}
            <button type="button" onClick={() => void load()}>
              Tải lại
            </button>
          </p>
        )}
        {!loading && cart && (
          <>
            <p role="status">
              {cart.ownership === 'GUEST'
                ? 'Giỏ hàng khách'
                : 'Giỏ hàng của bạn'}{' '}
              · {cart.lines.length} sản phẩm
            </p>
            {cart.ownership === 'CUSTOMER' &&
              cart.lines.length > 0 &&
              !mergeDraft &&
              conflicts.length === 0 &&
              cart.lines.every((line) => !line.warnings.length) && (
                <p>
                  <a href="/checkout">Tiếp tục đến thanh toán</a>
                </p>
              )}
            {cart.lines.length === 0 && (
              <div className="empty-state">
                <h2>Giỏ hàng đang trống</h2>
                <a href="/catalog">Khám phá sản phẩm</a>
              </div>
            )}
            <div className="cart-lines">
              {cart.lines.map((line) => (
                <article className="cart-line" key={line.skuId}>
                  <div>
                    <h2>{line.productName}</h2>
                    <p>Mã biến thể: {line.skuCode}</p>
                    <p>{money(line.currentUnitPrice)} / sản phẩm</p>
                    <p>
                      Thành tiền:{' '}
                      {money(
                        (
                          BigInt(line.currentUnitPrice) * BigInt(line.quantity)
                        ).toString(),
                      )}
                    </p>
                    {line.warnings.map((warning) => (
                      <p role="status" className="cart-warning" key={warning}>
                        {warning === 'INACTIVE'
                          ? 'Sản phẩm đã ngừng bán'
                          : warning === 'OUT_OF_STOCK'
                            ? 'Biến thể hiện hết hàng'
                            : 'Giá đã thay đổi — xác nhận giá mới trước khi tiếp tục'}
                      </p>
                    ))}
                  </div>
                  <label>
                    Số lượng
                    <input
                      aria-label={`Số lượng ${line.productName}`}
                      type="number"
                      min="1"
                      max="99"
                      value={line.quantity}
                      onChange={(event) => {
                        const value = Number(event.target.value);
                        if (value >= 1 && value <= 99)
                          void setQuantity(line, value, false);
                      }}
                    />
                  </label>
                  {line.warnings.includes('PRICE_CHANGED') && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        void setQuantity(line, line.quantity, true)
                      }
                    >
                      Xác nhận giá mới
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void remove(line)}
                  >
                    Xóa
                  </button>
                </article>
              ))}
              {cart.lines.length > 0 && (
                <p>
                  <strong>Tạm tính: {money(subtotal)}</strong>
                </p>
              )}
            </div>
            {conflicts.map((merge) => (
              <section className="cart-merge" key={merge.mergeId}>
                <h2>Cần chọn cách xử lý sản phẩm đã gộp</h2>
                {merge.conflicts.map((conflict) => (
                  <fieldset key={conflict.skuId}>
                    <legend>
                      {conflict.reason === 'PRICE_CHANGED'
                        ? 'Giá thay đổi'
                        : conflict.reason === 'UNAVAILABLE'
                          ? 'Sản phẩm không khả dụng'
                          : conflict.reason === 'LINE_LIMIT'
                            ? 'Giới hạn số dòng'
                            : 'Vượt giới hạn số lượng'}{' '}
                      · khách {conflict.guestQuantity}, tài khoản{' '}
                      {conflict.customerQuantity}
                    </legend>
                    {(
                      ['KEEP_CUSTOMER', 'KEEP_GUEST', 'DISCARD_GUEST'] as const
                    ).map((action) => (
                      <label key={action}>
                        <input
                          type="radio"
                          name={`${merge.mergeId}:${conflict.skuId}`}
                          checked={
                            mergeDecisions[
                              `${merge.mergeId}:${conflict.skuId}`
                            ] === action
                          }
                          onChange={() =>
                            setMergeDecisions({
                              ...mergeDecisions,
                              [`${merge.mergeId}:${conflict.skuId}`]: action,
                            })
                          }
                        />
                        {action === 'KEEP_CUSTOMER'
                          ? 'Giữ số lượng tài khoản'
                          : action === 'KEEP_GUEST'
                            ? 'Dùng số lượng giỏ khách'
                            : 'Bỏ số lượng giỏ khách'}
                      </label>
                    ))}
                  </fieldset>
                ))}
                <button
                  type="button"
                  disabled={
                    busy ||
                    merge.conflicts.some(
                      (c) => !mergeDecisions[`${merge.mergeId}:${c.skuId}`],
                    )
                  }
                  onClick={() => void resolve(merge.mergeId, merge.conflicts)}
                >
                  Lưu lựa chọn
                </button>
              </section>
            ))}
            {cart.ownership === 'GUEST' && cart.lines.length > 0 && (
              <p>
                <a
                  href="/?returnTo=%2Fcart"
                  onClick={() => {
                    sessionStorage.setItem(
                      mergeStorage,
                      JSON.stringify({
                        key: idempotency(),
                        guestCartVersion: cart.version,
                      }),
                    );
                  }}
                >
                  Đăng nhập để gộp giỏ hàng
                </a>
              </p>
            )}
            {cart.ownership === 'CUSTOMER' && mergeDraft && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void merge()}
              >
                Gộp giỏ hàng khách
              </button>
            )}
          </>
        )}
      </section>
    </main>
  );
}
