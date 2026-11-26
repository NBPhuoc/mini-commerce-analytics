'use client';

import { useParams } from 'next/navigation';
import { useEffect, useState } from 'react';
import type { components } from '@mec/contracts';
import { storefrontRequest as cartRequest } from '../../storefront-api';

type Detail = components['schemas']['PublicProductDetail'];
type PublicSku = components['schemas']['PublicSku'];
const money = (value: string) => `${Number(value).toLocaleString('vi-VN')} ₫`;

export default function ProductDetailPage() {
  const params = useParams<{ productId: string }>();
  const [product, setProduct] = useState<Detail>();
  const [selected, setSelected] = useState<PublicSku>();
  const [imageIndex, setImageIndex] = useState(0);
  const [imageFailed, setImageFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState('');
  const [quantity, setQuantity] = useState(1);
  const [cartMessage, setCartMessage] = useState('');

  async function load() {
    setLoading(true);
    setError('');
    try {
      const response = await fetch(
        `/api/v1/products/${encodeURIComponent(params.productId)}`,
        { headers: { Accept: 'application/json' } },
      );
      if (response.status === 404)
        throw new Error('Không tìm thấy sản phẩm này.');
      if (!response.ok) throw new Error('Không thể tải sản phẩm.');
      const detail = (await response.json()) as Detail;
      setProduct(detail);
      if (detail.availability === 'ACTIVE') setSelected(detail.skus[0]);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Có lỗi xảy ra.');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
  }, [params.productId]);
  const active = product?.availability === 'ACTIVE' ? product : undefined;
  const image = active?.images[imageIndex];

  return (
    <main className="catalog-shell">
      <header className="catalog-header">
        <a href="/catalog" className="brand">
          Mini Commerce
        </a>
        <nav aria-label="Điều hướng chính">
          <a href="/catalog">Sản phẩm</a>
          <a href="/">Tài khoản</a>
        </nav>
      </header>
      <section className="catalog-content product-detail">
        <a href="/catalog">← Tiếp tục khám phá</a>
        {loading && (
          <p role="status" aria-live="polite">
            Đang tải sản phẩm…
          </p>
        )}
        {error && (
          <div className="catalog-message error" role="alert">
            <span>{error}</span>
            <button type="button" onClick={() => void load()}>
              Thử lại
            </button>
          </div>
        )}
        {!loading && product?.availability === 'INACTIVE' && (
          <div className="empty-state">
            <h1>Sản phẩm hiện không khả dụng</h1>
            <p>{product.message ?? 'Sản phẩm này đã ngừng kinh doanh.'}</p>
          </div>
        )}
        {active && (
          <>
            <div className="detail-layout">
              <div>
                <div className="detail-image">
                  {image && !imageFailed ? (
                    <img
                      src={`/api/v1/catalog/images/${encodeURIComponent(image.id)}`}
                      alt={active.name}
                      onError={() => setImageFailed(true)}
                    />
                  ) : (
                    <span className="image-fallback">
                      Ảnh sản phẩm chưa khả dụng
                    </span>
                  )}
                </div>
                {active.images.length > 1 && (
                  <div className="image-thumbnails" aria-label="Ảnh sản phẩm">
                    {active.images.map((item, index) => (
                      <button
                        type="button"
                        key={item.id}
                        aria-label={`Ảnh ${index + 1}`}
                        aria-pressed={index === imageIndex}
                        onClick={() => {
                          setImageIndex(index);
                          setImageFailed(false);
                        }}
                      >
                        {index + 1}
                      </button>
                    ))}
                  </div>
                )}
              </div>
              <div>
                <h1>{active.name}</h1>
                <p className="description">{active.description}</p>
                <label>
                  Chọn biến thể
                  <select
                    aria-label="Chọn biến thể"
                    value={selected?.id ?? ''}
                    onChange={(event) =>
                      setSelected(
                        active.skus.find(
                          (sku) => sku.id === event.target.value,
                        ),
                      )
                    }
                  >
                    {active.skus.map((sku) => (
                      <option key={sku.id} value={sku.id}>
                        {sku.attributes
                          .map(
                            (attribute) =>
                              `${attribute.name}: ${attribute.value}`,
                          )
                          .join(' · ') || sku.code}{' '}
                        — {money(sku.price)} —{' '}
                        {sku.availability === 'AVAILABLE'
                          ? `Còn ${sku.availableQuantity}`
                          : sku.availability === 'OUT_OF_STOCK'
                            ? 'Hết hàng'
                            : 'Ngừng bán'}
                      </option>
                    ))}
                  </select>
                </label>
                {selected && (
                  <div className="selected-variant" aria-live="polite">
                    <strong className="price">{money(selected.price)}</strong>
                    <p>
                      {selected.availability === 'AVAILABLE'
                        ? `Còn ${selected.availableQuantity} sản phẩm`
                        : selected.availability === 'OUT_OF_STOCK'
                          ? 'Biến thể này hiện đã hết hàng'
                          : 'Biến thể này không còn được bán'}
                    </p>
                  </div>
                )}
                {selected && (
                  <div>
                    <label>
                      Số lượng
                      <input
                        aria-label="Số lượng"
                        type="number"
                        min="1"
                        max="99"
                        value={quantity}
                        onChange={(event) =>
                          setQuantity(Number(event.target.value))
                        }
                      />
                    </label>
                    <button
                      type="button"
                      disabled={
                        selected.availability !== 'AVAILABLE' ||
                        adding ||
                        !Number.isInteger(quantity) ||
                        quantity < 1 ||
                        quantity > 99
                      }
                      onClick={async () => {
                        setCartMessage('');
                        setAdding(true);
                        try {
                          const cart =
                            await cartRequest<components['schemas']['Cart']>(
                              '/cart',
                            );
                          await cartRequest(
                            `/cart/lines/${encodeURIComponent(selected.id)}`,
                            'PUT',
                            {
                              quantity:
                                (cart.lines.find(
                                  (line) => line.skuId === selected.id,
                                )?.quantity ?? 0) + quantity,
                              expectedVersion: cart.version,
                            },
                          );
                          setCartMessage('Đã thêm vào giỏ hàng.');
                        } catch (cause) {
                          setCartMessage(
                            cause instanceof Error
                              ? cause.message
                              : 'Không thể thêm vào giỏ hàng.',
                          );
                        } finally {
                          setAdding(false);
                        }
                      }}
                    >
                      Thêm vào giỏ hàng
                    </button>
                    {cartMessage && (
                      <p role="status">
                        {cartMessage} <a href="/cart">Xem giỏ hàng</a>
                      </p>
                    )}
                  </div>
                )}
                <p className="availability-note">
                  Số lượng còn hàng chỉ mang tính tham khảo, chưa giữ chỗ.
                </p>
              </div>
            </div>
          </>
        )}
      </section>
    </main>
  );
}
