'use client';

import type { components } from '@mec/contracts';
import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';

type Profile = components['schemas']['Profile'];
type Address = components['schemas']['Address'];
const API = '/api/v1';
let accessToken: string | undefined;
let refreshing: Promise<boolean> | undefined;
const csrf = () =>
  document.cookie
    .split('; ')
    .find((item) => item.startsWith('mec_shop_csrf='))
    ?.split('=')
    .slice(1)
    .join('=') ?? '';
async function refresh() {
  if (!refreshing)
    refreshing = fetch(`${API}/auth/refresh`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'X-CSRF-Token': decodeURIComponent(csrf()) },
    })
      .then(async (r) => {
        if (!r.ok) {
          accessToken = undefined;
          return false;
        }
        accessToken = (await r.json()).accessToken;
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
async function request(path: string, method = 'GET', body?: unknown) {
  if (!accessToken && !(await refresh())) {
    window.dispatchEvent(new Event('mec:session-expired'));
    throw new Error('Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.');
  }
  const send = () =>
    fetch(`${API}${path}`, {
      method,
      credentials: 'include',
      headers: {
        ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(['POST', 'PATCH', 'DELETE'].includes(method)
          ? { 'X-CSRF-Token': decodeURIComponent(csrf()) }
          : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  let response = await send();
  if (response.status === 401) {
    if (await refresh()) response = await send();
    if (response.status === 401) {
      accessToken = undefined;
      window.dispatchEvent(new Event('mec:session-expired'));
      throw new Error('Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.');
    }
  }
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new Error(data.message ?? 'Có lỗi xảy ra. Vui lòng thử lại.');
  }
  return response.status === 204 ? undefined : response.json();
}
const input = (name: string, type = 'text') => (
  <label>
    {name === 'email' ? 'Email' : name === 'password' ? 'Mật khẩu' : name}
    <input name={name} type={type} required />
  </label>
);

export default function AccountClient() {
  const [profile, setProfile] = useState<Profile>();
  const [addresses, setAddresses] = useState<Address[]>([]);
  const [notice, setNotice] = useState('');
  const [mode, setMode] = useState<'login' | 'register' | 'reset' | 'account'>(
    'login',
  );
  const [token, setToken] = useState('');
  useEffect(() => {
    const reset = new URLSearchParams(location.hash.slice(1)).get('reset');
    if (reset) {
      history.replaceState(
        history.state,
        '',
        location.pathname + location.search,
      );
      setToken(reset);
      setMode('reset');
    } else if (csrf()) {
      void loadAccount().catch((error: unknown) => {
        setNotice(
          error instanceof Error ? error.message : 'Không thể tải tài khoản.',
        );
      });
    }
  }, []);
  useEffect(() => {
    if (notice) document.querySelector<HTMLElement>('[role="status"]')?.focus();
  }, [notice]);
  useEffect(() => {
    const expire = () => {
      setProfile(undefined);
      setAddresses([]);
      setMode('login');
      setNotice('Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.');
    };
    window.addEventListener('mec:session-expired', expire);
    return () => window.removeEventListener('mec:session-expired', expire);
  }, []);
  async function submit(event: FormEvent<HTMLFormElement>, action: string) {
    event.preventDefault();
    setNotice('');
    const data = Object.fromEntries(new FormData(event.currentTarget));
    try {
      if (action === 'login' || action === 'register') {
        const res = await fetch(`${API}/auth/${action}`, {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(
            action === 'register'
              ? {
                  email: data.email,
                  password: data.password,
                  displayName: data.displayName,
                }
              : { email: data.email, password: data.password },
          ),
        });
        const result = await res.json();
        if (!res.ok) throw new Error(result.message ?? 'Không thể đăng nhập.');
        accessToken = result.accessToken;
        const returnTo = new URLSearchParams(location.search).get('returnTo');
        if (
          returnTo === '/cart' ||
          returnTo === '/checkout' ||
          returnTo === '/orders'
        ) {
          location.assign(returnTo);
          return;
        }
        await loadAccount();
      } else if (action === 'request-reset') {
        const res = await fetch(`${API}/auth/password-reset/request`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: data.email }),
        });
        if (!res.ok) throw new Error('Không thể gửi yêu cầu.');
        setNotice(
          'Nếu tài khoản tồn tại, hướng dẫn đặt lại mật khẩu sẽ được gửi.',
        );
      } else if (action === 'confirm-reset') {
        const res = await fetch(`${API}/auth/password-reset/confirm`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token, newPassword: data.password }),
        });
        if (!res.ok) throw new Error('Liên kết không hợp lệ hoặc đã hết hạn.');
        setToken('');
        setMode('login');
        setNotice('Mật khẩu đã được cập nhật.');
      }
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'Có lỗi xảy ra.');
    }
  }
  async function loadAccount() {
    const p = (await request('/me')) as Profile;
    setProfile(p);
    const a = (await request('/me/addresses')) as { items: Address[] };
    setAddresses(a.items);
    setMode('account');
  }
  async function mutateAddress(event: FormEvent<HTMLFormElement>, id?: string) {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(event.currentTarget));
    try {
      await request(
        id ? `/me/addresses/${id}` : '/me/addresses',
        id ? 'PATCH' : 'POST',
        data,
      );
      await loadAccount();
      setNotice('Địa chỉ đã được lưu.');
    } catch (e) {
      setNotice(e instanceof Error ? e.message : 'Không thể lưu địa chỉ.');
    }
  }
  async function logout() {
    try {
      await request('/auth/logout', 'POST');
      accessToken = undefined;
      setProfile(undefined);
      setAddresses([]);
      setMode('login');
    } catch (error) {
      setNotice(
        error instanceof Error ? error.message : 'Không thể đăng xuất.',
      );
    }
  }
  return (
    <main className="account-shell">
      <header>
        <a href="/catalog">Mini Commerce</a>
        <nav aria-label="Điều hướng chính">
          <a href="/catalog">Khám phá sản phẩm</a>
          <a href="/">Tài khoản</a>
        </nav>
      </header>
      <section>
        <h1>Chào mừng bạn đến với Mini Commerce</h1>
        <p>Quản lý tài khoản và thông tin giao hàng của bạn.</p>
        {notice && (
          <p role="status" tabIndex={-1}>
            {notice}
          </p>
        )}
        {mode === 'login' && (
          <>
            <h2>Đăng nhập</h2>
            <form onSubmit={(event) => submit(event, 'login')}>
              {input('email', 'email')}
              {input('password', 'password')}
              <button>Đăng nhập</button>
            </form>
            <button className="link" onClick={() => setMode('register')}>
              Tạo tài khoản
            </button>
            <button className="link" onClick={() => setMode('reset')}>
              Quên mật khẩu?
            </button>
          </>
        )}
        {mode === 'register' && (
          <>
            <h2>Đăng ký</h2>
            <form onSubmit={(event) => submit(event, 'register')}>
              <label>
                Tên hiển thị
                <input name="displayName" maxLength={120} required />
              </label>
              <label>
                Email
                <input name="email" type="email" maxLength={254} required />
              </label>
              <label>
                Mật khẩu
                <input
                  name="password"
                  type="password"
                  minLength={12}
                  maxLength={128}
                  required
                />
              </label>
              <button>Đăng ký</button>
            </form>
            <button className="link" onClick={() => setMode('login')}>
              Đã có tài khoản? Đăng nhập
            </button>
          </>
        )}
        {mode === 'reset' && (
          <>
            <h2>{token ? 'Đặt lại mật khẩu' : 'Yêu cầu đặt lại mật khẩu'}</h2>
            {token ? (
              <form onSubmit={(event) => submit(event, 'confirm-reset')}>
                <label>
                  Mật khẩu mới
                  <input
                    name="password"
                    type="password"
                    minLength={12}
                    maxLength={128}
                    required
                  />
                </label>
                <button>Cập nhật mật khẩu</button>
              </form>
            ) : (
              <form onSubmit={(event) => submit(event, 'request-reset')}>
                <label>
                  Email
                  <input name="email" type="email" maxLength={254} required />
                </label>
                <button>Gửi hướng dẫn</button>
              </form>
            )}
            <button className="link" onClick={() => setMode('login')}>
              Quay lại đăng nhập
            </button>
          </>
        )}
        {mode === 'account' && profile && (
          <>
            <h2>Hồ sơ của {profile.displayName}</h2>
            <form
              onSubmit={async (event) => {
                event.preventDefault();
                const data = Object.fromEntries(
                  new FormData(event.currentTarget),
                );
                try {
                  await request('/me', 'PATCH', {
                    displayName: data.displayName,
                  });
                  await loadAccount();
                  setNotice('Hồ sơ đã được cập nhật.');
                } catch (error) {
                  setNotice(
                    error instanceof Error ? error.message : 'Lỗi cập nhật.',
                  );
                }
              }}
            >
              <label>
                Tên hiển thị
                <input
                  name="displayName"
                  defaultValue={profile.displayName}
                  maxLength={120}
                  required
                />
              </label>
              <label>
                Email
                <input value={profile.email} readOnly />
              </label>
              <button>Lưu hồ sơ</button>
            </form>
            <h2>Địa chỉ giao hàng</h2>
            {addresses.map((address) => (
              <article key={address.id}>
                <strong>
                  {address.recipientName} {address.isDefault && '(Mặc định)'}
                </strong>
                <p>
                  {address.phone} · {address.locality} · {address.detail}
                </p>
                <form onSubmit={(event) => mutateAddress(event, address.id)}>
                  <label>
                    Người nhận
                    <input
                      name="recipientName"
                      defaultValue={address.recipientName}
                      required
                    />
                  </label>
                  <label>
                    Điện thoại
                    <input name="phone" defaultValue={address.phone} required />
                  </label>
                  <label>
                    Quận, tỉnh/thành
                    <input
                      name="locality"
                      defaultValue={address.locality}
                      required
                    />
                  </label>
                  <label>
                    Địa chỉ chi tiết
                    <input
                      name="detail"
                      defaultValue={address.detail}
                      required
                    />
                  </label>
                  <button>Cập nhật</button>
                </form>
                <button
                  onClick={async () => {
                    try {
                      await request(
                        `/me/addresses/${address.id}/default`,
                        'POST',
                      );
                      await loadAccount();
                    } catch (error) {
                      setNotice(String(error));
                    }
                  }}
                >
                  Đặt mặc định
                </button>
                <button
                  onClick={async () => {
                    try {
                      await request(`/me/addresses/${address.id}`, 'DELETE');
                      await loadAccount();
                    } catch (error) {
                      setNotice(String(error));
                    }
                  }}
                >
                  Xóa địa chỉ
                </button>
              </article>
            ))}
            <h3>Thêm địa chỉ</h3>
            <form onSubmit={(event) => mutateAddress(event)}>
              <label>
                Người nhận
                <input name="recipientName" maxLength={120} required />
              </label>
              <label>
                Điện thoại
                <input name="phone" required />
              </label>
              <label>
                Quận, tỉnh/thành
                <input name="locality" maxLength={120} required />
              </label>
              <label>
                Địa chỉ chi tiết
                <input name="detail" maxLength={500} required />
              </label>
              <button>Thêm địa chỉ</button>
            </form>
            <button onClick={logout}>Đăng xuất</button>
          </>
        )}
      </section>
    </main>
  );
}
