import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import type { components } from '@mec/contracts';
import {
  Button,
  ConfigProvider,
  Input,
  Layout,
  Select,
  Space,
  Table,
  Typography,
  message,
} from 'antd';
import type { ColumnsType } from 'antd/es/table';
import viVN from 'antd/locale/vi_VN';
import { createRoot } from 'react-dom/client';
import './style.css';

type Profile = components['schemas']['Profile'];
type Account = components['schemas']['AdminAccount'];
type Category = components['schemas']['Category'];
type Product = components['schemas']['AdminProduct'];
type Sku = components['schemas']['Sku'];
type Balance = components['schemas']['InventoryBalance'];
type Movement = components['schemas']['StockMovement'];
type Audit = components['schemas']['AuditEvent'];
type Order = components['schemas']['Order'];
type OrderPage = components['schemas']['OrderPage'];
let accessToken: string | undefined;
let refreshing: Promise<boolean> | undefined;
const pendingKeys = new Map<string, string>();
const fileCommandIds = new WeakMap<File, string>();
const invalidSkuAttributes = 'Nhập thuộc tính theo dạng màu=đen, cỡ=M.';

function csrf() {
  return (
    document.cookie
      .split('; ')
      .find((part) => part.startsWith('mec_admin_csrf='))
      ?.split('=')
      .slice(1)
      .join('=') ?? ''
  );
}

async function refresh() {
  if (!refreshing) {
    refreshing = fetch('/api/v1/auth/refresh', {
      method: 'POST',
      credentials: 'include',
      headers: { 'X-CSRF-Token': decodeURIComponent(csrf()) },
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
  }
  return refreshing;
}

async function api(
  path: string,
  method = 'GET',
  body?: unknown,
  identity?: string,
) {
  if (!accessToken && !(await refresh())) {
    window.dispatchEvent(new Event('mec:admin-session-expired'));
    throw new Error('Phiên đăng nhập hết hạn.');
  }
  const operation =
    identity ??
    (path.startsWith('/admin/') &&
    ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)
      ? `${method}:${path}:${body instanceof FormData ? 'multipart' : JSON.stringify(body)}`
      : undefined);
  let key: string | undefined;
  if (operation) {
    key = pendingKeys.get(operation);
    if (!key) {
      key = crypto.randomUUID();
      pendingKeys.set(operation, key);
    }
  }
  const multipart = body instanceof FormData;
  const send = () =>
    fetch(`/api/v1${path}`, {
      method,
      credentials: 'include',
      headers: {
        ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
        ...(body && !multipart ? { 'Content-Type': 'application/json' } : {}),
        ...(['POST', 'PATCH', 'PUT', 'DELETE'].includes(method)
          ? { 'X-CSRF-Token': decodeURIComponent(csrf()) }
          : {}),
        ...(key ? { 'Idempotency-Key': key } : {}),
      },
      body: body ? (multipart ? body : JSON.stringify(body)) : undefined,
    });
  let response = await send();
  if (response.status === 401) {
    if (await refresh()) response = await send();
    if (response.status === 401) {
      accessToken = undefined;
      window.dispatchEvent(new Event('mec:admin-session-expired'));
    }
  }
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(error.message ?? 'Không thể thực hiện thao tác.');
  }
  if (operation) pendingKeys.delete(operation);
  return response.status === 204 ? undefined : response.json();
}

function CatalogInventory() {
  const [categories, setCategories] = useState<Category[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [inventory, setInventory] = useState<Balance[]>([]);
  const [history, setHistory] = useState<Movement[]>([]);
  const [product, setProduct] = useState<Product>();
  const [tab, setTab] = useState<'catalog' | 'inventory'>('catalog');
  const [error, setError] = useState('');
  const [inventoryError, setInventoryError] = useState('');
  const [status, setStatus] = useState('');
  const [loading, setLoading] = useState(false);
  const [pending, setPending] = useState(false);

  async function loadCatalog() {
    setLoading(true);
    setError('');
    try {
      const [categoryPage, productPage] = await Promise.all([
        api('/admin/categories?page=1&pageSize=100'),
        api('/admin/products?page=1&pageSize=100'),
      ]);
      setCategories(categoryPage.items);
      setProducts(productPage.items);
      if (product)
        setProduct(
          productPage.items.find((item: Product) => item.id === product.id),
        );
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : 'Không thể tải danh mục.',
      );
    } finally {
      setLoading(false);
    }
  }

  async function loadInventory() {
    setInventoryError('');
    try {
      const page = await api('/admin/inventory?page=1&pageSize=100');
      setInventory(page.items);
    } catch (cause) {
      setInventoryError(
        cause instanceof Error ? cause.message : 'Không thể tải tồn kho.',
      );
    }
  }

  useEffect(() => {
    void loadCatalog();
    void loadInventory();
  }, []);

  async function command(action: () => Promise<unknown>, success: string) {
    setError('');
    setStatus('');
    setPending(true);
    try {
      await action();
      setStatus(success);
      await loadCatalog();
      return true;
    } catch (cause) {
      const message =
        cause instanceof Error ? cause.message : 'Thao tác thất bại.';
      setError(
        cause instanceof TypeError
          ? `${message} Có thể thử lại cùng thao tác.`
          : message,
      );
      return false;
    } finally {
      setPending(false);
    }
  }

  async function createCategory(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const name = String(new FormData(form).get('name')).trim();
    if (
      await command(
        () => api('/admin/categories', 'POST', { name }),
        'Đã tạo danh mục.',
      )
    )
      form.reset();
  }

  async function categoryAction(
    category: Category,
    action: 'rename' | 'toggle',
  ) {
    if (action === 'rename') {
      const name = window.prompt('Tên danh mục mới', category.name)?.trim();
      if (!name || name === category.name) return;
      await command(
        () =>
          api(`/admin/categories/${category.id}`, 'PATCH', {
            name,
            expectedVersion: category.version,
          }),
        'Đã đổi tên danh mục.',
      );
      return;
    }
    const next = category.status === 'ACTIVE' ? 'INACTIVE' : 'ACTIVE';
    if (
      !window.confirm(
        `${next === 'ACTIVE' ? 'Kích hoạt' : 'Ngừng hoạt động'} danh mục “${category.name}”?`,
      )
    )
      return;
    await command(
      () =>
        api(`/admin/categories/${category.id}/activation`, 'PUT', {
          status: next,
          expectedVersion: category.version,
        }),
      'Đã cập nhật danh mục.',
    );
  }

  async function saveProduct(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const body = {
      name: String(data.get('name')).trim(),
      description: String(data.get('description') ?? ''),
      categoryId: String(data.get('categoryId')),
      ...(product ? { expectedVersion: product.version } : {}),
    };
    const path = product ? `/admin/products/${product.id}` : '/admin/products';
    const saved = await command(
      () => api(path, product ? 'PATCH' : 'POST', body),
      product ? 'Đã cập nhật sản phẩm.' : 'Đã tạo bản nháp.',
    );
    if (saved && !product) form.reset();
  }

  async function productAction(item: Product, action: 'toggle' | 'archive') {
    if (action === 'archive') {
      const reason = window
        .prompt('Lý do lưu trữ sản phẩm (1–500 ký tự)')
        ?.trim();
      if (!reason) return;
      await command(
        () =>
          api(`/admin/products/${item.id}/archive`, 'POST', {
            expectedVersion: item.version,
            reason,
          }),
        'Đã lưu trữ sản phẩm.',
      );
      return;
    }
    const next = item.status === 'ACTIVE' ? 'INACTIVE' : 'ACTIVE';
    if (
      !window.confirm(
        `${next === 'ACTIVE' ? 'Kích hoạt' : 'Ngừng bán'} sản phẩm “${item.name}”?`,
      )
    )
      return;
    await command(
      () =>
        api(`/admin/products/${item.id}/activation`, 'PUT', {
          status: next,
          expectedVersion: item.version,
        }),
      'Đã cập nhật trạng thái sản phẩm.',
    );
  }

  async function saveSku(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!product) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    let attributes: { name: string; value: string }[];
    try {
      attributes = String(data.get('attributes') ?? '')
        .split(',')
        .filter(Boolean)
        .map((entry) => {
          const [name, ...values] = entry.split('=');
          if (!name?.trim() || !values.join('=').trim())
            throw new Error(invalidSkuAttributes);
          return { name: name.trim(), value: values.join('=').trim() };
        });
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : 'Thuộc tính không hợp lệ.',
      );
      return;
    }
    const skuId = String(data.get('skuId') ?? '');
    const current = product.skus.find((sku) => sku.id === skuId);
    const body = {
      code: String(data.get('code')).trim(),
      attributes,
      price: String(data.get('price')),
      status: String(
        data.get('skuStatus'),
      ) as components['schemas']['SkuStatus'],
      ...(current ? { expectedVersion: current.version } : {}),
    };
    const path = current
      ? `/admin/skus/${current.id}`
      : `/admin/products/${product.id}/skus`;
    const saved = await command(
      () => api(path, current ? 'PATCH' : 'POST', body),
      current ? 'Đã cập nhật SKU.' : 'Đã thêm SKU.',
    );
    if (saved) form.reset();
  }

  async function archiveSku(sku: Sku) {
    const reason = window.prompt('Lý do lưu trữ SKU (1–500 ký tự)')?.trim();
    if (!reason) return;
    await command(
      () =>
        api(`/admin/skus/${sku.id}/archive`, 'POST', {
          expectedVersion: sku.version,
          reason,
        }),
      'Đã lưu trữ SKU.',
    );
  }

  async function uploadImage(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!product) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    const file = fields.get('file');
    if (!(file instanceof File) || !file.size) {
      setError('Chọn ảnh JPG, PNG hoặc WebP, tối đa 5 MiB.');
      return;
    }
    const position = String(fields.get('position'));
    const data = new FormData();
    data.append('file', file);
    data.append('position', position);
    let fileId = fileCommandIds.get(file);
    if (!fileId) {
      fileId = crypto.randomUUID();
      fileCommandIds.set(file, fileId);
    }
    const identity = `POST:/admin/products/${product.id}/images:${fileId}:${position}`;
    const uploaded = await command(
      () => api(`/admin/products/${product.id}/images`, 'POST', data, identity),
      'Đã tải ảnh lên.',
    );
    if (uploaded) form.reset();
  }

  async function removeImage(image: Product['images'][number]) {
    if (!product || !window.confirm(`Gỡ ảnh vị trí ${image.position + 1}?`))
      return;
    await command(
      () =>
        api(
          `/admin/products/${product.id}/images/${image.id}`,
          'DELETE',
          undefined,
          `DELETE:/admin/products/${product.id}/images/${image.id}`,
        ),
      'Đã gỡ ảnh.',
    );
  }

  async function adjust(balance: Balance, event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const body = {
      deltaPhysical: Number(data.get('deltaPhysical')),
      reason: String(data.get('reason')).trim(),
      expectedVersion: balance.version,
    };
    if (!body.deltaPhysical || !body.reason) {
      setInventoryError('Nhập số điều chỉnh khác 0 và lý do bắt buộc.');
      return;
    }
    setInventoryError('');
    setPending(true);
    try {
      await api(`/admin/inventory/${balance.skuId}/adjustments`, 'POST', body);
      setStatus('Đã điều chỉnh tồn và ghi lịch sử.');
      form.reset();
      await loadInventory();
    } catch (cause) {
      const message =
        cause instanceof Error ? cause.message : 'Không thể điều chỉnh tồn.';
      setInventoryError(
        cause instanceof TypeError
          ? `${message} Có thể thử lại cùng thao tác.`
          : message,
      );
    } finally {
      setPending(false);
    }
  }

  async function readHistory(balance: Balance) {
    setInventoryError('');
    try {
      const page = await api(
        `/admin/inventory/${balance.skuId}/movements?page=1&pageSize=100`,
      );
      setHistory(page.items);
    } catch (cause) {
      setInventoryError(
        cause instanceof Error ? cause.message : 'Không thể tải lịch sử tồn.',
      );
    }
  }

  return (
    <section className="operations-panel" aria-busy={pending}>
      <Typography.Title level={2}>Danh mục và tồn kho</Typography.Title>
      <Space wrap>
        <Button
          type={tab === 'catalog' ? 'primary' : 'default'}
          onClick={() => setTab('catalog')}
        >
          Danh mục sản phẩm
        </Button>
        <Button
          type={tab === 'inventory' ? 'primary' : 'default'}
          onClick={() => {
            setTab('inventory');
            void loadInventory();
          }}
        >
          Tồn kho
        </Button>
        <Button
          onClick={() => {
            if (tab === 'catalog') void loadCatalog();
            else void loadInventory();
          }}
        >
          Tải lại
        </Button>
      </Space>
      {status && (
        <p role="status" tabIndex={-1}>
          {status}
        </p>
      )}
      {pending && (
        <p role="status" aria-live="polite">
          Đang xử lý thao tác…
        </p>
      )}
      {error && (
        <p
          id={
            error === invalidSkuAttributes ? 'sku-attributes-error' : undefined
          }
          className="operation-error"
          role="alert"
        >
          {error}
        </p>
      )}
      {loading && <p role="status">Đang tải dữ liệu…</p>}
      {tab === 'catalog' ? (
        <>
          <Typography.Title level={3}>Danh mục</Typography.Title>
          <form className="operation-form" onSubmit={createCategory}>
            <label>
              Tên danh mục
              <Input name="name" maxLength={120} required />
            </label>
            <Button htmlType="submit" type="primary" loading={pending}>
              Tạo danh mục
            </Button>
          </form>
          <div className="management-list">
            {categories.map((category) => (
              <article key={category.id}>
                <strong>{category.name}</strong>
                <span>
                  {category.status === 'ACTIVE'
                    ? 'Đang hoạt động'
                    : 'Ngừng hoạt động'}
                </span>
                <Button onClick={() => void categoryAction(category, 'rename')}>
                  Đổi tên
                </Button>
                <Button onClick={() => void categoryAction(category, 'toggle')}>
                  {category.status === 'ACTIVE'
                    ? 'Ngừng hoạt động'
                    : 'Kích hoạt'}
                </Button>
              </article>
            ))}
          </div>
          <Typography.Title level={3}>Sản phẩm</Typography.Title>
          <div className="management-list">
            {products.map((item) => (
              <article key={item.id}>
                <button
                  className="text-action"
                  type="button"
                  onClick={() => {
                    setProduct(item);
                    document
                      .querySelector<HTMLFormElement>('#sku-form')
                      ?.reset();
                  }}
                >
                  {item.name}
                </button>
                <span>{item.status}</span>
                <Button
                  disabled={item.status === 'ARCHIVED'}
                  onClick={() => void productAction(item, 'toggle')}
                >
                  {item.status === 'ACTIVE' ? 'Ngừng bán' : 'Kích hoạt'}
                </Button>
                <Button
                  danger
                  disabled={item.status === 'ARCHIVED'}
                  onClick={() => void productAction(item, 'archive')}
                >
                  Lưu trữ
                </Button>
              </article>
            ))}
          </div>
          <form className="operation-form" onSubmit={saveProduct}>
            <Typography.Title level={4}>
              {product ? `Sửa sản phẩm: ${product.name}` : 'Tạo sản phẩm nháp'}
            </Typography.Title>
            <label>
              Tên sản phẩm
              <Input
                name="name"
                key={`name-${product?.id ?? 'new'}`}
                defaultValue={product?.name}
                maxLength={200}
                required
              />
            </label>
            <label>
              Mô tả
              <Input.TextArea
                name="description"
                key={`description-${product?.id ?? 'new'}`}
                defaultValue={product?.description}
                maxLength={5000}
                rows={4}
              />
            </label>
            <label>
              Danh mục
              <select
                name="categoryId"
                key={`category-${product?.id ?? 'new'}`}
                defaultValue={product?.categoryId ?? ''}
                required
              >
                <option value="">Chọn danh mục</option>
                {categories
                  .filter((category) => category.status === 'ACTIVE')
                  .map((category) => (
                    <option key={category.id} value={category.id}>
                      {category.name}
                    </option>
                  ))}
              </select>
            </label>
            <Space wrap>
              <Button type="primary" htmlType="submit" loading={pending}>
                {product ? 'Lưu sản phẩm' : 'Tạo bản nháp'}
              </Button>
              {product && (
                <Button onClick={() => setProduct(undefined)}>
                  Tạo sản phẩm mới
                </Button>
              )}
            </Space>
          </form>
          {product && (
            <>
              <Typography.Title level={4}>Biến thể (SKU)</Typography.Title>
              <div className="management-list">
                {product.skus.map((sku) => (
                  <article key={sku.id}>
                    <span>
                      {sku.code} ·{' '}
                      {sku.attributes
                        .map(
                          (attribute) =>
                            `${attribute.name}: ${attribute.value}`,
                        )
                        .join(', ') || 'Không có thuộc tính'}{' '}
                      · {Number(sku.price).toLocaleString('vi-VN')} ₫ ·{' '}
                      {sku.status}
                    </span>
                    <Button
                      disabled={sku.status === 'ARCHIVED'}
                      onClick={() => {
                        const form =
                          document.querySelector<HTMLFormElement>('#sku-form');
                        if (!form) return;
                        (
                          form.elements.namedItem('skuId') as HTMLInputElement
                        ).value = sku.id;
                        (
                          form.elements.namedItem('code') as HTMLInputElement
                        ).value = sku.code;
                        (
                          form.elements.namedItem(
                            'attributes',
                          ) as HTMLInputElement
                        ).value = sku.attributes
                          .map(
                            (attribute) =>
                              `${attribute.name}=${attribute.value}`,
                          )
                          .join(', ');
                        (
                          form.elements.namedItem('price') as HTMLInputElement
                        ).value = sku.price;
                        (
                          form.elements.namedItem(
                            'skuStatus',
                          ) as HTMLSelectElement
                        ).value = sku.status;
                      }}
                    >
                      Sửa SKU
                    </Button>
                    <Button
                      danger
                      disabled={sku.status === 'ARCHIVED'}
                      onClick={() => void archiveSku(sku)}
                    >
                      Lưu trữ
                    </Button>
                  </article>
                ))}
              </div>
              <form id="sku-form" className="operation-form" onSubmit={saveSku}>
                <input type="hidden" name="skuId" />
                <Typography.Title level={5}>
                  Thêm hoặc cập nhật SKU
                </Typography.Title>
                <label>
                  Mã SKU
                  <Input name="code" maxLength={64} required />
                </label>
                <label>
                  Thuộc tính (ví dụ màu=đen, cỡ=M)
                  <Input
                    name="attributes"
                    maxLength={700}
                    aria-invalid={error === invalidSkuAttributes || undefined}
                    aria-describedby={
                      error === invalidSkuAttributes
                        ? 'sku-attributes-error'
                        : undefined
                    }
                  />
                </label>
                <label>
                  Giá (VND)
                  <Input
                    name="price"
                    type="number"
                    min={0}
                    max={1000000000}
                    required
                  />
                </label>
                <label>
                  Trạng thái
                  <select name="skuStatus" defaultValue="ACTIVE">
                    {['ACTIVE', 'INACTIVE'].map((value) => (
                      <option key={value}>{value}</option>
                    ))}
                  </select>
                </label>
                <Button type="primary" htmlType="submit" loading={pending}>
                  Lưu SKU
                </Button>
              </form>
              <Typography.Title level={4}>Ảnh sản phẩm</Typography.Title>
              <div className="management-list">
                {product.images.map((image) => (
                  <article key={image.id}>
                    <img
                      className="admin-image"
                      src={`/api/v1/catalog/images/${encodeURIComponent(image.id)}`}
                      alt={`Ảnh vị trí ${image.position + 1}`}
                    />
                    <span>
                      Vị trí {image.position + 1} · {image.mediaType}
                    </span>
                    <Button danger onClick={() => void removeImage(image)}>
                      Gỡ ảnh
                    </Button>
                  </article>
                ))}
              </div>
              <form className="operation-form" onSubmit={uploadImage}>
                <label>
                  Chọn ảnh
                  <input
                    name="file"
                    type="file"
                    accept="image/jpeg,image/png,image/webp"
                    required
                  />
                </label>
                <label>
                  Vị trí (0–7)
                  <Input
                    name="position"
                    type="number"
                    min={0}
                    max={7}
                    defaultValue={product.images.length}
                    required
                  />
                </label>
                <Button type="primary" htmlType="submit" loading={pending}>
                  Tải ảnh lên
                </Button>
                <small>
                  JPG, PNG hoặc WebP; tối đa 5 MiB. Ảnh cũ được giữ nếu tải ảnh
                  mới thất bại.
                </small>
              </form>
            </>
          )}
        </>
      ) : (
        <>
          <Typography.Title level={3}>Số dư tồn kho</Typography.Title>
          {inventoryError && (
            <p role="alert" className="operation-error">
              {inventoryError}
            </p>
          )}
          <Table
            rowKey="skuId"
            dataSource={inventory}
            pagination={{ pageSize: 8 }}
            scroll={{ x: 720 }}
            columns={[
              { title: 'Mã SKU', dataIndex: 'skuCode' },
              { title: 'Vật lý', dataIndex: 'physical' },
              { title: 'Đang giữ', dataIndex: 'reserved' },
              { title: 'Khả dụng', dataIndex: 'available' },
              { title: 'Ngưỡng thấp', dataIndex: 'lowStockThreshold' },
              {
                title: 'Trạng thái',
                dataIndex: 'lowStock',
                render: (low: boolean) => (low ? 'Sắp hết' : 'Đủ hàng'),
              },
              {
                title: 'Thao tác',
                render: (_, balance: Balance) => (
                  <Space wrap>
                    <form
                      className="adjustment-form"
                      onSubmit={(event) => void adjust(balance, event)}
                    >
                      <Input
                        aria-label={`Điều chỉnh vật lý ${balance.skuCode}`}
                        type="number"
                        min={-2147483647}
                        max={2147483647}
                        step={1}
                        required
                        name="deltaPhysical"
                        placeholder="+/- số lượng"
                      />
                      <Input
                        aria-label={`Lý do điều chỉnh ${balance.skuCode}`}
                        maxLength={500}
                        required
                        name="reason"
                        placeholder="Lý do bắt buộc"
                      />
                      <Button htmlType="submit">Điều chỉnh tồn</Button>
                    </form>
                    <Button onClick={() => void readHistory(balance)}>
                      Xem lịch sử
                    </Button>
                  </Space>
                ),
              },
            ]}
          />
          {history.length > 0 && (
            <>
              <Typography.Title level={4}>
                Lịch sử biến động (chỉ đọc)
              </Typography.Title>
              <ul className="audit-list">
                {history.map((movement) => (
                  <li key={movement.id}>
                    Δ vật lý {movement.deltaPhysical} · Δ đang giữ{' '}
                    {movement.deltaReserved} · {movement.effectType} ·{' '}
                    {movement.reason} ·{' '}
                    {new Date(movement.occurredAt).toLocaleString('vi-VN')}
                    <div>
                      Sau điều chỉnh: {movement.balanceAfter.physical} vật lý /{' '}
                      {movement.balanceAfter.reserved} đang giữ /{' '}
                      {movement.balanceAfter.available} khả dụng
                    </div>
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      )}
    </section>
  );
}
function AdminOrders({ canApprove }: { canApprove: boolean }) {
  type PendingCancellation = {
    id: string;
    orderId: string;
    reason: string;
    orderVersion: string;
    createdAt: string;
  };
  type ReturnRead = {
    orderId: string;
    status: string;
    version: string;
    shipment: { id: string; status: string } | null;
    lines: {
      orderLineId: string;
      productName: string;
      quantity: number;
      sellableQuantity: number;
      unsellableQuantity: number;
    }[];
  };
  type Refund = {
    id: string;
    orderId: string;
    receiptId: string;
    amount: string;
    currency: string;
    reasonCode: string;
    status: string;
    version: string;
    createdAt: string;
  };
  const [orders, setOrders] = useState<OrderPage>();
  const [order, setOrder] = useState<Order>();
  const [pending, setPending] = useState<PendingCancellation[]>([]);
  const [refunds, setRefunds] = useState<Refund[]>([]);
  const [returnRead, setReturnRead] = useState<ReturnRead>();
  const [page, setPage] = useState(1);
  const [filter, setFilter] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [inspection, setInspection] = useState<
    Record<string, { sellable: string; unsellable: string; reason: string }>
  >({});
  const load = async () => {
    setError('');
    try {
      const result = await api(
        `/admin/orders?page=${page}&pageSize=20${filter ? `&q=${encodeURIComponent(filter)}` : ''}`,
      );
      setOrders(result);
      if (order)
        setOrder(await api(`/admin/orders/${encodeURIComponent(order.id)}`));
      if (!canApprove) return;
      const [cancellations, refundList] = await Promise.all([
        api('/admin/orders/cancellation-requests/pending'),
        api('/admin/refunds'),
      ]);
      setPending(cancellations);
      setRefunds(refundList.items);
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : 'Không thể tải hàng đợi vận hành.',
      );
    }
  };
  useEffect(() => {
    void load();
  }, [page]);
  async function perform(
    command:
      | 'confirm'
      | 'prepare'
      | 'pack'
      | 'handover'
      | 'deliver'
      | 'fail'
      | 'retry'
      | 'inspect'
      | 'close',
    body: Record<string, unknown> = {},
  ) {
    if (!order) return;
    if (
      ['fail', 'retry', 'close'].includes(command) &&
      !String(body.reason ?? '').trim()
    ) {
      setError('Vui lòng nhập lý do thao tác.');
      return;
    }
    if (!window.confirm(`Xác nhận ${command} đơn ${order.orderCode}?`)) return;
    setBusy(true);
    setError('');
    try {
      const current =
        command === 'inspect' ||
        command === 'retry' ||
        command === 'close' ||
        command === 'fail'
          ? (returnRead ??
            (await api(`/admin/orders/${encodeURIComponent(order.id)}/return`)))
          : undefined;
      if (current) setReturnRead(current);
      const updated = await api(
        `/admin/orders/${encodeURIComponent(order.id)}/actions/${command}`,
        'POST',
        { expectedVersion: current?.version ?? order.version, ...body },
      );
      setOrder(updated);
      await load();
      if (command !== 'close')
        setReturnRead(
          await api(`/admin/orders/${encodeURIComponent(order.id)}/return`),
        );
      else setReturnRead(undefined);
      message.success('Đã cập nhật đơn hàng.');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Thao tác bị từ chối.');
      try {
        setOrder(await api(`/admin/orders/${encodeURIComponent(order.id)}`));
      } catch {
        /* Keep the last known detail visible. */
      }
    } finally {
      setBusy(false);
    }
  }
  async function decideCancellation(
    item: PendingCancellation,
    decision: 'approve' | 'reject',
  ) {
    if (!reason.trim()) {
      setError('Nhập lý do quyết định hủy.');
      return;
    }
    if (
      !window.confirm(
        `${decision === 'approve' ? 'Duyệt' : 'Từ chối'} yêu cầu hủy đơn?`,
      )
    )
      return;
    setBusy(true);
    setError('');
    try {
      await api(
        `/admin/orders/${encodeURIComponent(item.orderId)}/cancellation-requests/${encodeURIComponent(item.id)}/${decision}`,
        'POST',
        { expectedVersion: item.orderVersion, reason: reason.trim() },
      );
      setReason('');
      if (order?.id === item.orderId)
        setOrder(
          await api(`/admin/orders/${encodeURIComponent(item.orderId)}`),
        );
      await load();
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : 'Không thể quyết định yêu cầu hủy.',
      );
    } finally {
      setBusy(false);
    }
  }
  async function refundAction(item: Refund, action: 'approve' | 'retry') {
    if (!reason.trim()) {
      setError('Nhập lý do duyệt hoặc thử lại hoàn tiền.');
      return;
    }
    if (
      !window.confirm(
        `${action === 'approve' ? 'Duyệt' : 'Thử lại'} hoàn toàn bộ ${Number(item.amount).toLocaleString('vi-VN')} ₫?`,
      )
    )
      return;
    setBusy(true);
    setError('');
    try {
      await api(
        `/admin/refunds/${encodeURIComponent(item.id)}/actions/${action}`,
        'POST',
        { expectedVersion: item.version, reason: reason.trim() },
      );
      setReason('');
      await load();
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : 'Không thể xử lý hoàn tiền.',
      );
    } finally {
      setBusy(false);
    }
  }
  const packed = Boolean(
    order?.timeline?.some((event) => event.type === 'ShipmentPacked'),
  );
  const actions: Array<{
    command: 'confirm' | 'prepare' | 'pack' | 'handover' | 'deliver';
    label: string;
    enabled: boolean;
  }> = order
    ? [
        {
          command: 'confirm',
          label: 'Xác nhận đơn đã thanh toán',
          enabled:
            order.status === 'AWAITING_CONFIRMATION' &&
            order.paymentStatus === 'SETTLED',
        },
        {
          command: 'prepare',
          label: 'Bắt đầu chuẩn bị',
          enabled:
            order.status === 'CONFIRMED' && order.paymentStatus === 'SETTLED',
        },
        {
          command: 'pack',
          label: 'Xác nhận đóng gói',
          enabled:
            order.status === 'PROCESSING' &&
            !packed &&
            order.paymentStatus === 'SETTLED',
        },
        {
          command: 'handover',
          label: 'Bàn giao vận chuyển',
          enabled:
            order.status === 'PROCESSING' &&
            packed &&
            order.paymentStatus === 'SETTLED',
        },
        {
          command: 'deliver',
          label: 'Xác nhận giao thành công',
          enabled:
            order.status === 'IN_FULFILLMENT' &&
            order.paymentStatus === 'SETTLED',
        },
      ]
    : [];
  return (
    <section className="operations-panel" aria-labelledby="orders-heading">
      <Typography.Title id="orders-heading" level={2}>
        {canApprove
          ? 'Đơn hàng, ngoại lệ và hoàn tiền'
          : 'Đơn hàng và ngoại lệ'}
      </Typography.Title>
      <Space wrap>
        <Input.Search
          aria-label="Tìm đơn hàng"
          placeholder="Mã đơn hàng"
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
          onSearch={() => {
            if (page === 1) void load();
            else setPage(1);
          }}
        />
        <Button onClick={() => void load()}>Tải lại danh sách</Button>
        <Input
          aria-label="Lý do thao tác"
          placeholder="Lý do (1–500 ký tự, không chứa bí mật/PII)"
          maxLength={500}
          value={reason}
          onChange={(event) => setReason(event.target.value)}
        />
      </Space>
      {error && <p role="alert">{error}</p>}
      {canApprove && (
        <>
          <Typography.Title level={3}>Yêu cầu hủy đang chờ</Typography.Title>
          {pending.length === 0 && (
            <p role="status">Không có yêu cầu hủy đang chờ.</p>
          )}
          <ul>
            {pending.map((item) => (
              <li key={item.id}>
                Đơn {item.orderId} · phiên bản {item.orderVersion} ·{' '}
                {item.reason} ·{' '}
                {new Date(item.createdAt).toLocaleString('vi-VN')}
                <Space>
                  <Button
                    disabled={busy || !reason.trim()}
                    onClick={() => void decideCancellation(item, 'approve')}
                  >
                    Duyệt hủy
                  </Button>
                  <Button
                    disabled={busy || !reason.trim()}
                    onClick={() => void decideCancellation(item, 'reject')}
                  >
                    Từ chối
                  </Button>
                </Space>
              </li>
            ))}
          </ul>
        </>
      )}
      <Table<OrderPage['items'][number]>
        rowKey="id"
        dataSource={orders?.items ?? []}
        pagination={false}
        scroll={{ x: 700 }}
        columns={[
          { title: 'Mã đơn', dataIndex: 'orderCode' },
          { title: 'Trạng thái', dataIndex: 'status' },
          {
            title: 'Thanh toán',
            dataIndex: 'paymentStatus',
            render: (value: string) =>
              value === 'SETTLED' ? 'Đã thanh toán' : 'Chưa xác nhận',
          },
          {
            title: 'Tổng tiền',
            dataIndex: 'total',
            render: (value: string) =>
              `${Number(value).toLocaleString('vi-VN')} ₫`,
          },
          {
            title: 'Thao tác',
            render: (_, item) => (
              <Button
                onClick={() => {
                  setReturnRead(undefined);
                  void api(`/admin/orders/${encodeURIComponent(item.id)}`)
                    .then(setOrder)
                    .catch((cause) => setError(cause.message));
                }}
              >
                Chi tiết
              </Button>
            ),
          },
        ]}
      />
      <Space>
        <Button disabled={page <= 1} onClick={() => setPage(page - 1)}>
          Trang trước
        </Button>
        <span>Trang {orders?.page ?? page}</span>
        <Button
          disabled={!orders || page * orders.pageSize >= orders.total}
          onClick={() => setPage(page + 1)}
        >
          Trang sau
        </Button>
      </Space>
      {order && (
        <article className="management-list">
          <Typography.Title level={3}>Đơn {order.orderCode}</Typography.Title>
          <p>
            Phiên bản {order.version} · {order.status} · Thanh toán:{' '}
            {order.paymentStatus === 'SETTLED'
              ? 'Đã xác nhận'
              : 'Chưa xác nhận'}
          </p>
          <p>
            {order.address.recipientName} · {order.address.phone} ·{' '}
            {order.address.locality}, {order.address.detail}
          </p>
          <ul>
            {order.lines.map((line) => (
              <li key={line.skuId}>
                {line.productName} × {line.quantity}
              </li>
            ))}
          </ul>
          <ol>
            {order.timeline?.map((event) => (
              <li key={`${event.version}:${event.type}`}>
                Phiên bản {event.version} · {event.type} ·{' '}
                {new Date(event.occurredAt).toLocaleString('vi-VN')}
              </li>
            ))}
          </ol>
          <Space wrap>
            {actions.map(({ command, label, enabled }) => (
              <Button
                key={command}
                disabled={!enabled || busy}
                onClick={() => void perform(command)}
              >
                {label}
              </Button>
            ))}
          </Space>
          {order.status === 'IN_FULFILLMENT' && (
            <Button
              disabled={busy || !reason.trim()}
              onClick={() => void perform('fail', { reason: reason.trim() })}
            >
              Ghi nhận giao thất bại
            </Button>
          )}
          {order.status === 'DELIVERY_EXCEPTION' && (
            <>
              <Button
                disabled={busy}
                onClick={() =>
                  void api(
                    `/admin/orders/${encodeURIComponent(order.id)}/return`,
                  )
                    .then(setReturnRead)
                    .catch((cause) => setError(cause.message))
                }
              >
                Tải thông tin kiểm nhận hàng trả
              </Button>
              {returnRead && (
                <>
                  <p>
                    Vận đơn {returnRead.shipment?.status} · phiên bản{' '}
                    {returnRead.version}. Chưa kiểm nhận không được nhập lại
                    tồn.
                  </p>
                  <ul>
                    {returnRead.lines.map((line) => {
                      const remaining =
                        line.quantity -
                        line.sellableQuantity -
                        line.unsellableQuantity;
                      const draft = inspection[line.orderLineId] ?? {
                        sellable: '',
                        unsellable: '',
                        reason: '',
                      };
                      return (
                        <li key={line.orderLineId}>
                          {line.productName}: tổng {line.quantity}, còn{' '}
                          {remaining}; đã kiểm nhận {line.sellableQuantity} bán
                          lại / {line.unsellableQuantity} không bán lại.
                          {remaining > 0 && (
                            <Space wrap>
                              <Input
                                aria-label={`Số lượng bán lại ${line.productName}`}
                                type="number"
                                min={0}
                                max={remaining}
                                step={1}
                                value={draft.sellable}
                                onChange={(event) =>
                                  setInspection({
                                    ...inspection,
                                    [line.orderLineId]: {
                                      ...draft,
                                      sellable: event.target.value,
                                    },
                                  })
                                }
                              />
                              <Input
                                aria-label={`Số lượng không bán lại ${line.productName}`}
                                type="number"
                                min={0}
                                max={remaining}
                                step={1}
                                value={draft.unsellable}
                                onChange={(event) =>
                                  setInspection({
                                    ...inspection,
                                    [line.orderLineId]: {
                                      ...draft,
                                      unsellable: event.target.value,
                                    },
                                  })
                                }
                              />
                              <Input
                                aria-label={`Lý do kiểm nhận ${line.productName}`}
                                maxLength={500}
                                value={draft.reason}
                                onChange={(event) =>
                                  setInspection({
                                    ...inspection,
                                    [line.orderLineId]: {
                                      ...draft,
                                      reason: event.target.value,
                                    },
                                  })
                                }
                              />
                              <Button
                                disabled={
                                  busy ||
                                  !draft.reason.trim() ||
                                  !Number.isInteger(Number(draft.sellable)) ||
                                  !Number.isInteger(Number(draft.unsellable)) ||
                                  Number(draft.sellable) +
                                    Number(draft.unsellable) <=
                                    0 ||
                                  Number(draft.sellable) +
                                    Number(draft.unsellable) >
                                    remaining
                                }
                                onClick={() =>
                                  void perform('inspect', {
                                    lines: [
                                      {
                                        orderLineId: line.orderLineId,
                                        sellableQuantity: Number(
                                          draft.sellable,
                                        ),
                                        unsellableQuantity: Number(
                                          draft.unsellable,
                                        ),
                                        reason: draft.reason.trim(),
                                      },
                                    ],
                                  })
                                }
                              >
                                Lưu kiểm nhận
                              </Button>
                            </Space>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                  {returnRead.shipment?.status === 'FAILED' &&
                    returnRead.lines.every(
                      (line) =>
                        line.sellableQuantity + line.unsellableQuantity === 0,
                    ) && (
                      <Button
                        disabled={busy || !reason.trim()}
                        onClick={() =>
                          void perform('retry', { reason: reason.trim() })
                        }
                      >
                        Thử giao lại
                      </Button>
                    )}
                  {canApprove &&
                    returnRead.lines.length > 0 &&
                    returnRead.lines.every(
                      (line) =>
                        line.sellableQuantity + line.unsellableQuantity ===
                        line.quantity,
                    ) && (
                      <Button
                        disabled={busy || !reason.trim()}
                        onClick={() =>
                          void perform('close', { reason: reason.trim() })
                        }
                      >
                        Đóng ngoại lệ và tạo nghĩa vụ hoàn toàn bộ
                      </Button>
                    )}
                </>
              )}
            </>
          )}
        </article>
      )}
      {canApprove && (
        <>
          <Typography.Title level={3}>Nghĩa vụ hoàn tiền</Typography.Title>
          {refunds.length === 0 && (
            <p role="status">Không có nghĩa vụ hoàn tiền.</p>
          )}
          <ul>
            {refunds.map((item) => (
              <li key={item.id}>
                Đơn {item.orderId} ·{' '}
                {Number(item.amount).toLocaleString('vi-VN')} {item.currency} ·{' '}
                {item.reasonCode} · {item.status} · phiên bản {item.version}
                {item.status === 'REQUIRED' && (
                  <Button
                    disabled={busy || !reason.trim()}
                    onClick={() => void refundAction(item, 'approve')}
                  >
                    Duyệt hoàn tiền toàn bộ
                  </Button>
                )}
                {item.status === 'FAILED' && (
                  <Button
                    disabled={busy || !reason.trim()}
                    onClick={() => void refundAction(item, 'retry')}
                  >
                    Duyệt thử lại hoàn tiền
                  </Button>
                )}
                {['PROCESSING', 'VERIFYING'].includes(item.status) && (
                  <span role="status">
                    Đang xử lý/xác minh; không gửi lại lệnh hoàn.
                  </span>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
      <p>Không có thao tác thu tiền hoặc đánh dấu đã thanh toán thủ công.</p>
    </section>
  );
}

type AnalyticsRow = Record<string, string | boolean | null>;
type AnalyticsResult = {
  state: 'current' | 'stale' | 'no-data';
  publication: {
    version: string;
    cutoffRevision: string;
    cutoffAt: string;
    lastSuccessAt: string;
    stale: boolean;
  } | null;
  dataState?: 'available' | 'no-data';
  items?: AnalyticsRow[];
};

const analyticsTabs = [
  { id: 'overview', label: 'Tổng quan', export: 'overview' },
  { id: 'orders', label: 'Đơn hàng', export: 'orders' },
  { id: 'products', label: 'Sản phẩm', export: 'products' },
  { id: 'customers', label: 'Khách hàng', export: 'customers' },
  { id: 'inventory', label: 'Tồn kho', export: 'inventory' },
] as const;

function formatAnalyticsValue(key: string, value: string | boolean | null) {
  if (value === null) return 'N/A';
  if (typeof value === 'boolean') return value ? 'Có' : 'Không';
  if (key.endsWith('_vnd')) {
    const [whole = '0', fraction] = value.split('.');
    const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/gu, '.');
    return `${grouped}${fraction ? `,${fraction}` : ''} ₫`;
  }
  if (key === 'business_date' || key === 'cutoff_at')
    return value.replace('T', ' ').replace('Z', ' UTC');
  return value;
}

function AnalyticsReports() {
  const today = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
  }).format(new Date());
  const tomorrow = new Date(`${today}T00:00:00Z`);
  tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
  const [tab, setTab] =
    useState<(typeof analyticsTabs)[number]['id']>('overview');
  const [from, setFrom] = useState(today);
  const [to, setTo] = useState(tomorrow.toISOString().slice(0, 10));
  const [skuId, setSkuId] = useState('');
  const [categoryId, setCategoryId] = useState('');
  const [result, setResult] = useState<AnalyticsResult>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const selected = analyticsTabs.find((item) => item.id === tab)!;
  const query = new URLSearchParams({ from, to });
  if (tab === 'products' && skuId) query.set('skuId', skuId);
  if (tab === 'products' && categoryId) query.set('categoryId', categoryId);

  async function load() {
    setBusy(true);
    setResult(undefined);
    setError('');
    try {
      setResult(await api(`/analytics/${tab}?${query.toString()}`));
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : 'Không thể tải báo cáo.',
      );
      setResult(undefined);
    } finally {
      setBusy(false);
    }
  }

  async function exportReport() {
    setBusy(true);
    setError('');
    try {
      if (!accessToken && !(await refresh()))
        throw new Error('Phiên đăng nhập hết hạn.');
      const params = new URLSearchParams({
        ...Object.fromEntries(query),
        dataset: selected.export,
      });
      const request = () =>
        fetch(`/api/v1/analytics/export?${params.toString()}`, {
          credentials: 'include',
          headers: { Authorization: `Bearer ${accessToken}` },
        });
      let response = await request();
      if (response.status === 401 && (await refresh()))
        response = await request();
      if (!response.ok) throw new Error('Không thể xuất báo cáo.');
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement('a');
      link.href = url;
      link.download = 'analytics.csv';
      link.click();
      URL.revokeObjectURL(url);
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : 'Không thể xuất báo cáo.',
      );
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    void load();
  }, [tab]);
  const rows = result?.items ?? [];
  const columns = rows.length
    ? Object.keys(rows[0] ?? {}).map((key) => ({
        title: key,
        dataIndex: key,
        key,
        render: (value: string | boolean | null) =>
          formatAnalyticsValue(key, value),
      }))
    : [];

  return (
    <section className="analytics-panel" aria-labelledby="analytics-heading">
      <Typography.Title level={2} id="analytics-heading">
        Phân tích kinh doanh
      </Typography.Title>
      <p role="note">
        Dữ liệu thử nghiệm (demo), không phản ánh giao dịch thực tế.
      </p>
      <div
        className="analytics-tabs"
        role="tablist"
        aria-label="Báo cáo phân tích"
      >
        {analyticsTabs.map((item) => (
          <button
            key={item.id}
            id={`analytics-tab-${item.id}`}
            type="button"
            role="tab"
            aria-selected={tab === item.id}
            aria-controls="analytics-report"
            disabled={busy}
            onClick={() => {
              setResult(undefined);
              setTab(item.id);
            }}
          >
            {item.label}
          </button>
        ))}
      </div>
      <div className="analytics-filters">
        <label>
          Từ ngày (bao gồm)
          <Input
            type="date"
            disabled={busy}
            value={from}
            onChange={(event) => {
              setFrom(event.target.value);
              setResult(undefined);
            }}
          />
        </label>
        <label>
          Đến ngày (không bao gồm)
          <Input
            type="date"
            value={to}
            disabled={busy}
            onChange={(event) => {
              setTo(event.target.value);
              setResult(undefined);
            }}
          />
        </label>
        {tab === 'products' && (
          <>
            <label>
              SKU ID
              <Input
                disabled={busy}
                value={skuId}
                onChange={(event) => {
                  setSkuId(event.target.value);
                  setResult(undefined);
                }}
              />
            </label>
            <label>
              Danh mục ID
              <Input
                disabled={busy}
                value={categoryId}
                onChange={(event) => {
                  setCategoryId(event.target.value);
                  setResult(undefined);
                }}
              />
            </label>
          </>
        )}
        <Button
          type="primary"
          disabled={busy || !from || !to || from >= to}
          onClick={() => void load()}
        >
          Áp dụng
        </Button>
        <Button
          disabled={busy || !from || !to || from >= to}
          onClick={() => void exportReport()}
        >
          Xuất CSV đã lọc
        </Button>
      </div>
      {error && <p role="alert">{error}</p>}
      {busy && <p role="status">Đang tải báo cáo…</p>}
      <div
        id="analytics-report"
        role="tabpanel"
        aria-labelledby={`analytics-tab-${tab}`}
      >
        {result && (
          <>
            <p role="status">
              {result.state === 'stale' || result.publication?.stale
                ? 'Dữ liệu cũ — đang hiển thị bản công bố gần nhất.'
                : result.state === 'no-data' || result.dataState === 'no-data'
                  ? 'Không có dữ liệu cho kỳ đã chọn.'
                  : 'Dữ liệu theo bản công bố hiện tại.'}
              {result.publication && (
                <>
                  {' '}
                  · Bản {result.publication.version} · cutoff{' '}
                  {result.publication.cutoffRevision} · dữ liệu đến{' '}
                  {new Date(result.publication.cutoffAt).toLocaleString(
                    'vi-VN',
                    { timeZone: 'Asia/Ho_Chi_Minh' },
                  )}{' '}
                  · công bố{' '}
                  {new Date(result.publication.lastSuccessAt).toLocaleString(
                    'vi-VN',
                  )}
                </>
              )}
            </p>
            {result.dataState === 'no-data' || !rows.length ? (
              <p role="status">Không có dữ liệu cho kỳ đã chọn.</p>
            ) : (
              <Table
                rowKey={(row) =>
                  String(row.business_date ?? row.sku_id ?? JSON.stringify(row))
                }
                columns={columns}
                dataSource={rows}
                pagination={false}
                scroll={{ x: true }}
              />
            )}
          </>
        )}
      </div>
    </section>
  );
}

function App() {
  const [profile, setProfile] = useState<Profile>();
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [audit, setAudit] = useState<Audit[]>([]);
  const [filter, setFilter] = useState('');
  const [reason, setReason] = useState('');
  const [selected, setSelected] = useState<Record<string, string[]>>({});
  const [notice, contextHolder] = message.useMessage();
  useEffect(() => {
    const expire = () => {
      accessToken = undefined;
      pendingKeys.clear();
      setProfile(undefined);
    };
    window.addEventListener('mec:admin-session-expired', expire);
    return () =>
      window.removeEventListener('mec:admin-session-expired', expire);
  }, []);

  async function load() {
    try {
      const me = await api('/me');
      setProfile(me);
      if (!me.roles.includes('Admin')) return;
      const page = await api(
        `/admin/accounts?page=1&pageSize=100${filter ? `&email=${encodeURIComponent(filter)}` : ''}`,
      );
      setAccounts(page.items ?? []);
    } catch (cause) {
      if (!accessToken) setProfile(undefined);
      else
        notice.error(
          cause instanceof Error ? cause.message : 'Không thể tải tài khoản.',
        );
    }
  }
  useEffect(() => {
    void load();
  }, []);

  async function login(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    try {
      const response = await fetch('/api/v1/auth/login', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: data.get('email'),
          password: data.get('password'),
        }),
      });
      const result = await response.json();
      if (!response.ok)
        throw new Error(result.message ?? 'Đăng nhập thất bại.');
      accessToken = result.accessToken;
      await load();
    } catch (cause) {
      notice.error(
        cause instanceof Error ? cause.message : 'Đăng nhập thất bại.',
      );
    }
  }

  async function accountAction(account: Account, action: string) {
    if (
      !reason.trim() ||
      !window.confirm(`Xác nhận ${action} tài khoản ${account.email}?`)
    )
      return;
    try {
      await api(`/admin/accounts/${account.id}/${action}`, 'POST', {
        reason: reason.trim(),
      });
      notice.success('Đã cập nhật tài khoản.');
      await load();
    } catch (cause) {
      notice.error(
        cause instanceof Error ? cause.message : 'Thao tác thất bại.',
      );
    }
  }

  async function updateRoles(account: Account) {
    if (
      !reason.trim() ||
      !window.confirm(`Cập nhật vai trò cho ${account.email}?`)
    )
      return;
    try {
      await api(`/admin/accounts/${account.id}/roles`, 'POST', {
        roles: selected[account.id] ?? account.roles,
        reason: reason.trim(),
      });
      notice.success('Đã cập nhật vai trò.');
      await load();
    } catch (cause) {
      notice.error(
        cause instanceof Error ? cause.message : 'Không thể cập nhật vai trò.',
      );
    }
  }

  async function readAudit() {
    try {
      const page = await api('/admin/audit?page=1&pageSize=50');
      setAudit(page.items ?? []);
    } catch (cause) {
      notice.error(
        cause instanceof Error ? cause.message : 'Không thể tải nhật ký.',
      );
    }
  }

  async function logout() {
    try {
      await api('/auth/logout', 'POST');
    } catch {}
    accessToken = undefined;
    pendingKeys.clear();
    setProfile(undefined);
  }

  const columns: ColumnsType<Account> = [
    { title: 'Email', dataIndex: 'email' },
    { title: 'Tên hiển thị', dataIndex: 'displayName' },
    { title: 'Trạng thái', dataIndex: 'status' },
    {
      title: 'Vai trò',
      dataIndex: 'roles',
      render: (roles: string[]) => roles.join(', '),
    },
    {
      title: 'Thao tác',
      render: (_, account) => (
        <Space wrap>
          {account.status === 'LOCKED' ? (
            <Button onClick={() => void accountAction(account, 'unlock')}>
              Mở khóa
            </Button>
          ) : account.status === 'DISABLED' ? (
            <Button onClick={() => void accountAction(account, 'reactivate')}>
              Kích hoạt
            </Button>
          ) : (
            <Button danger onClick={() => void accountAction(account, 'lock')}>
              Khóa
            </Button>
          )}
          <Button
            danger
            disabled={account.status === 'DISABLED'}
            onClick={() => void accountAction(account, 'disable')}
          >
            Vô hiệu hóa
          </Button>
          <Select
            mode="multiple"
            aria-label={`Vai trò ${account.email}`}
            value={selected[account.id] ?? account.roles}
            onChange={(roles) =>
              setSelected((current) => ({ ...current, [account.id]: roles }))
            }
            options={[
              'Customer',
              'Operator',
              'Admin',
              'Analyst',
              'DataOperator',
            ].map((value) => ({ label: value, value }))}
          />
          <Button onClick={() => void updateRoles(account)}>Cấp vai trò</Button>
        </Space>
      ),
    },
  ];

  return (
    <ConfigProvider locale={viVN}>
      <Layout className="app-shell">
        <Layout.Header className="app-header">
          Mini Commerce · Quản trị và phân tích
        </Layout.Header>
        <Layout.Content className="app-content">
          <main>
            <Typography.Title level={1}>
              Chào mừng đến trang quản trị
            </Typography.Title>
            {contextHolder}
            {!profile ? (
              <section>
                <Typography.Title level={2}>
                  Đăng nhập Admin hoặc Analyst
                </Typography.Title>
                <form onSubmit={login}>
                  <label>
                    Email
                    <Input
                      name="email"
                      type="email"
                      required
                      autoComplete="username"
                    />
                  </label>
                  <label>
                    Mật khẩu
                    <Input.Password
                      name="password"
                      required
                      autoComplete="current-password"
                    />
                  </label>
                  <Button htmlType="submit" type="primary">
                    Đăng nhập
                  </Button>
                </form>
              </section>
            ) : !profile.roles.some((role) =>
                ['Admin', 'Operator', 'Analyst'].includes(role),
              ) ? (
              <section>
                <Typography.Title level={2}>
                  Không có quyền truy cập
                </Typography.Title>
                <p role="status">
                  Tài khoản hiện tại không có quyền quản trị hoặc xem phân tích.
                </p>
                <Button onClick={() => void logout()}>Đăng xuất</Button>
              </section>
            ) : (
              <>
                {profile.roles.includes('Admin') && (
                  <>
                    <Typography.Title level={2}>
                      Quản lý tài khoản · Admin
                    </Typography.Title>
                    <Space wrap>
                      <Input.Search
                        aria-label="Lọc tài khoản"
                        placeholder="Email"
                        value={filter}
                        onChange={(event) => setFilter(event.target.value)}
                        onSearch={() => void load()}
                      />
                      <Input
                        aria-label="Lý do thay đổi"
                        placeholder="Lý do bắt buộc (không chứa bí mật)"
                        maxLength={500}
                        value={reason}
                        onChange={(event) => setReason(event.target.value)}
                      />
                      <Button onClick={() => void readAudit()}>
                        Xem nhật ký kiểm toán
                      </Button>
                    </Space>
                    <Table
                      rowKey="id"
                      columns={columns}
                      dataSource={accounts}
                      pagination={{ pageSize: 10 }}
                      scroll={{ x: 900 }}
                    />
                    <Typography.Title level={2}>
                      Nhật ký kiểm toán (chỉ đọc)
                    </Typography.Title>
                    <ul className="audit-list">
                      {audit.map((entry: Audit) => (
                        <li key={entry.id}>
                          <strong>{entry.action}</strong> · {entry.outcome}
                          <div>{entry.entityId}</div>
                          <time dateTime={entry.occurredAt}>
                            {new Date(entry.occurredAt).toLocaleString('vi-VN')}
                          </time>
                        </li>
                      ))}
                    </ul>
                  </>
                )}
                {(profile.roles.includes('Admin') ||
                  profile.roles.includes('Analyst')) && <AnalyticsReports />}
                {profile.roles.some((role) =>
                  ['Admin', 'Operator'].includes(role),
                ) && (
                  <>
                    <CatalogInventory />
                    <AdminOrders canApprove={profile.roles.includes('Admin')} />
                  </>
                )}

                <Button onClick={() => void logout()}>Đăng xuất</Button>
              </>
            )}
          </main>
        </Layout.Content>
      </Layout>
    </ConfigProvider>
  );
}

const root = document.getElementById('root');
if (!root) throw new Error('Missing root element');
createRoot(root).render(<App />);
