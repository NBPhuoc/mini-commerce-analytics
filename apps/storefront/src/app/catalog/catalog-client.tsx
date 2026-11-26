'use client';

import type { components } from '@mec/contracts';
import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';

type Category = components['schemas']['Category'];
type Product = components['schemas']['ProductCard'];
type ProductPage = components['schemas']['ProductPage'];
const money = (value: string) => `${Number(value).toLocaleString('vi-VN')} ₫`;

function imageSource(image?: components['schemas']['ProductImage']) {
  return image ? `/api/v1/catalog/images/${encodeURIComponent(image.id)}` : '';
}

export default function CatalogClient() {
  const [categories, setCategories] = useState<Category[]>([]);
  const [page, setPage] = useState<ProductPage>();
  const [pageNumber, setPageNumber] = useState(1);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [filters, setFilters] = useState({
    q: '',
    categoryId: '',
    minPrice: '',
    maxPrice: '',
    available: false,
    sort: 'newest',
  });

  async function load(nextPage = pageNumber) {
    setLoading(true);
    setError('');
    try {
      const query = new URLSearchParams({
        page: String(nextPage),
        pageSize: '20',
        sort: filters.sort,
      });
      if (filters.q.trim()) query.set('q', filters.q.trim());
      if (filters.categoryId) query.set('categoryId', filters.categoryId);
      if (filters.minPrice) query.set('minPrice', filters.minPrice);
      if (filters.maxPrice) query.set('maxPrice', filters.maxPrice);
      if (filters.available) query.set('available', 'true');
      const [productsResponse, categoriesResponse] = await Promise.all([
        fetch(`/api/v1/products?${query}`, {
          headers: { Accept: 'application/json' },
        }),
        categories.length
          ? Promise.resolve(undefined)
          : fetch('/api/v1/categories?page=1&pageSize=100', {
              headers: { Accept: 'application/json' },
            }),
      ]);
      if (!productsResponse.ok)
        throw new Error('Không thể tải danh sách sản phẩm.');
      setPage((await productsResponse.json()) as ProductPage);
      setPageNumber(nextPage);
      if (categoriesResponse) {
        if (!categoriesResponse.ok) throw new Error('Không thể tải danh mục.');
        const result =
          (await categoriesResponse.json()) as components['schemas']['CategoryPage'];
        setCategories(result.items);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Có lỗi xảy ra.');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load(1);
    // Initial request only; filters are submitted explicitly.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void load(1);
  }

  return (
    <main className="catalog-shell">
      <header className="catalog-header">
        <a href="/catalog" className="brand">
          Mini Commerce
        </a>
        <nav aria-label="Điều hướng chính">
          <a href="/catalog" aria-current="page">
            Sản phẩm
          </a>
          <a href="/">Tài khoản</a>
        </nav>
      </header>
      <section className="catalog-content">
        <h1>Khám phá sản phẩm</h1>
        <p>Tìm sản phẩm phù hợp, chọn đúng biến thể trước khi mua.</p>
        <form className="catalog-filters" onSubmit={submit}>
          <label>
            Tìm sản phẩm
            <input
              aria-label="Tìm sản phẩm"
              maxLength={200}
              value={filters.q}
              onChange={(event) =>
                setFilters({ ...filters, q: event.target.value })
              }
            />
          </label>
          <label>
            Danh mục
            <select
              aria-label="Danh mục"
              value={filters.categoryId}
              onChange={(event) =>
                setFilters({ ...filters, categoryId: event.target.value })
              }
            >
              <option value="">Tất cả danh mục</option>
              {categories.map((category) => (
                <option key={category.id} value={category.id}>
                  {category.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            Giá từ (₫)
            <input
              aria-label="Giá từ"
              type="number"
              min="0"
              max="1000000000"
              value={filters.minPrice}
              onChange={(event) =>
                setFilters({ ...filters, minPrice: event.target.value })
              }
            />
          </label>
          <label>
            Đến giá (₫)
            <input
              aria-label="Đến giá"
              type="number"
              min="0"
              max="1000000000"
              value={filters.maxPrice}
              onChange={(event) =>
                setFilters({ ...filters, maxPrice: event.target.value })
              }
            />
          </label>
          <label>
            Sắp xếp
            <select
              aria-label="Sắp xếp"
              value={filters.sort}
              onChange={(event) =>
                setFilters({ ...filters, sort: event.target.value })
              }
            >
              <option value="newest">Mới nhất</option>
              <option value="priceAsc">Giá thấp đến cao</option>
              <option value="priceDesc">Giá cao đến thấp</option>
            </select>
          </label>
          <label className="available-filter">
            <input
              type="checkbox"
              checked={filters.available}
              onChange={(event) =>
                setFilters({ ...filters, available: event.target.checked })
              }
            />{' '}
            Chỉ còn hàng
          </label>
          <button type="submit">Áp dụng bộ lọc</button>
        </form>
        {error && (
          <div className="catalog-message error" role="alert">
            <span>{error}</span>
            <button type="button" onClick={() => void load()}>
              Thử lại
            </button>
          </div>
        )}
        {loading && (
          <p role="status" aria-live="polite">
            Đang tải sản phẩm…
          </p>
        )}
        {!loading && !error && page && (
          <>
            <p className="result-count" aria-live="polite">
              {page.total} sản phẩm · Trang {page.page}
            </p>
            {page.items.length === 0 ? (
              <div className="empty-state">
                <h2>Chưa tìm thấy sản phẩm</h2>
                <p>Thử bỏ bớt bộ lọc hoặc dùng từ khóa khác.</p>
              </div>
            ) : (
              <div className="product-grid">
                {page.items.map((product: Product) => (
                  <ProductCard key={product.id} product={product} />
                ))}
              </div>
            )}
            <div className="pagination" aria-label="Phân trang">
              <button
                type="button"
                disabled={page.page <= 1}
                onClick={() => void load(page.page - 1)}
              >
                Trang trước
              </button>
              <span>
                Trang {page.page} /{' '}
                {Math.max(1, Math.ceil(page.total / page.pageSize))}
              </span>
              <button
                type="button"
                disabled={page.page * page.pageSize >= page.total}
                onClick={() => void load(page.page + 1)}
              >
                Trang sau
              </button>
            </div>
          </>
        )}
      </section>
    </main>
  );
}

function ProductCard({ product }: { product: Product }) {
  const image = product.images.toSorted((a, b) => a.position - b.position)[0];
  const [imageFailed, setImageFailed] = useState(false);
  const prices = product.skus.map((sku) => Number(sku.price));
  return (
    <article className="product-card">
      <a
        href={`/products/${encodeURIComponent(product.id)}`}
        className="product-image-link"
        aria-label={`Xem ${product.name}`}
      >
        {image && !imageFailed ? (
          <img
            src={imageSource(image)}
            alt={product.name}
            loading="lazy"
            onError={() => setImageFailed(true)}
          />
        ) : (
          <span className="image-fallback" aria-label="Chưa có ảnh">
            Ảnh sản phẩm
          </span>
        )}
      </a>
      <div className="product-card-body">
        <h2>
          <a href={`/products/${encodeURIComponent(product.id)}`}>
            {product.name}
          </a>
        </h2>
        <p className="price">
          {prices.length
            ? Math.min(...prices) === Math.max(...prices)
              ? money(String(Math.min(...prices)))
              : `${money(String(Math.min(...prices)))} – ${money(String(Math.max(...prices)))}`
            : `${money(product.minimumPrice)} – ${money(product.maximumPrice)}`}
        </p>
        <p>
          {product.skus.some((sku) => sku.availability === 'AVAILABLE')
            ? 'Còn hàng'
            : 'Tạm hết hàng'}{' '}
          · {product.skus.length} biến thể phù hợp
        </p>
        <a
          className="detail-link"
          href={`/products/${encodeURIComponent(product.id)}`}
        >
          Xem chi tiết
        </a>
      </div>
    </article>
  );
}
