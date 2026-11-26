import { useEffect, useState } from 'react';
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

type Account = components['schemas']['AdminAccount'];
type Profile = components['schemas']['Profile'];
type Audit = components['schemas']['AuditEvent'];
let accessToken: string | undefined;
let refreshing: Promise<boolean> | undefined;
const csrf = () =>
  document.cookie
    .split('; ')
    .find((item) => item.startsWith('mec_admin_csrf='))
    ?.split('=')
    .slice(1)
    .join('=') ?? '';
function refresh() {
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

async function api(path: string, method = 'GET', body?: unknown) {
  if (!accessToken && !(await refresh())) {
    window.dispatchEvent(new Event('mec:admin-session-expired'));
    throw new Error('Phiên đăng nhập hết hạn.');
  }
  const idempotencyKey =
    ['POST', 'PUT'].includes(method) && path.startsWith('/admin/')
      ? crypto.randomUUID()
      : undefined;
  const send = () =>
    fetch(`/api/v1${path}`, {
      method,
      credentials: 'include',
      headers: {
        ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(['POST', 'PATCH', 'PUT', 'DELETE'].includes(method)
          ? { 'X-CSRF-Token': decodeURIComponent(csrf()) }
          : {}),
        ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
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
  return response.status === 204 ? undefined : response.json();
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
    const expire = () => setProfile(undefined);
    window.addEventListener('mec:admin-session-expired', expire);
    return () =>
      window.removeEventListener('mec:admin-session-expired', expire);
  }, []);
  async function load() {
    try {
      const me = await api('/me');
      setProfile(me);
      if (!me.roles.includes('Admin')) return;
      const result = await api(
        `/admin/accounts?page=1&pageSize=100${filter ? `&email=${encodeURIComponent(filter)}` : ''}`,
      );
      setAccounts(result.items ?? []);
    } catch (e) {
      if (!accessToken) {
        setProfile(undefined);
        return;
      }
      notice.error(e instanceof Error ? e.message : 'Không thể tải tài khoản.');
    }
  }
  useEffect(() => {
    void load();
  }, []);
  async function login(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    try {
      const r = await fetch('/api/v1/auth/login', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: form.get('email'),
          password: form.get('password'),
        }),
      });
      const data = await r.json();
      if (!r.ok) throw new Error(data.message ?? 'Đăng nhập thất bại.');
      accessToken = data.accessToken;
      await load();
    } catch (e) {
      notice.error(e instanceof Error ? e.message : 'Đăng nhập thất bại.');
    }
  }
  async function action(account: Account, command: string) {
    if (!reason.trim()) {
      notice.error('Vui lòng nhập lý do.');
      return;
    }
    if (
      !window.confirm(
        `Xác nhận ${command} tài khoản ${account.email}? Thao tác sẽ được kiểm tra quyền và ghi nhật ký.`,
      )
    )
      return;
    try {
      await api(`/admin/accounts/${account.id}/${command}`, 'POST', {
        reason: reason.trim(),
      });
      notice.success('Đã cập nhật tài khoản.');
      await load();
    } catch (e) {
      notice.error(e instanceof Error ? e.message : 'Thao tác thất bại.');
    }
  }
  async function roles(account: Account) {
    if (!reason.trim()) {
      notice.error('Vui lòng nhập lý do.');
      return;
    }
    if (
      !window.confirm(
        `Cập nhật vai trò cho ${account.email}? Thay đổi sẽ được ghi vào nhật ký.`,
      )
    )
      return;
    try {
      await api(`/admin/accounts/${account.id}/roles`, 'POST', {
        roles: selected[account.id] ?? account.roles,
        reason: reason.trim(),
      });
      notice.success('Đã cập nhật vai trò.');
      await load();
    } catch (e) {
      notice.error(
        e instanceof Error ? e.message : 'Không thể cập nhật vai trò.',
      );
    }
  }
  async function readAudit() {
    try {
      const result = await api('/admin/audit?page=1&pageSize=50');
      setAudit(result.items ?? []);
    } catch (e) {
      notice.error(e instanceof Error ? e.message : 'Không thể tải nhật ký.');
    }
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
      render: (_, a) => (
        <Space wrap>
          {a.status === 'LOCKED' ? (
            <Button onClick={() => action(a, 'unlock')}>Mở khóa</Button>
          ) : a.status === 'DISABLED' ? (
            <Button onClick={() => action(a, 'reactivate')}>Kích hoạt</Button>
          ) : (
            <Button danger onClick={() => action(a, 'lock')}>
              Khóa
            </Button>
          )}
          <Button
            danger
            disabled={a.status === 'DISABLED'}
            onClick={() => action(a, 'disable')}
          >
            Vô hiệu hóa
          </Button>
          <Select
            mode="multiple"
            aria-label={`Vai trò ${a.email}`}
            value={selected[a.id] ?? a.roles}
            onChange={(roles) =>
              setSelected((previous) => ({ ...previous, [a.id]: roles }))
            }
            options={[
              'Customer',
              'Operator',
              'Admin',
              'Analyst',
              'DataOperator',
            ].map((v) => ({ label: v, value: v }))}
          />
          <Button onClick={() => roles(a)}>Cấp vai trò</Button>
        </Space>
      ),
    },
  ];
  return (
    <ConfigProvider locale={viVN}>
      <Layout className="app-shell">
        <Layout.Header className="app-header">
          Mini Commerce · Quản trị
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
                  Đăng nhập quản trị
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
            ) : !profile.roles.includes('Admin') ? (
              <section>
                <Typography.Title level={2}>
                  Không có quyền truy cập
                </Typography.Title>
                <p role="status">
                  Tài khoản hiện tại không có quyền quản trị tài khoản.
                </p>
                <Button
                  onClick={async () => {
                    try {
                      await api('/auth/logout', 'POST');
                    } catch {}
                    accessToken = undefined;
                    setProfile(undefined);
                  }}
                >
                  Đăng xuất
                </Button>
              </section>
            ) : (
              <>
                <Typography.Title level={2}>Quản lý tài khoản</Typography.Title>
                <Space wrap>
                  <Input.Search
                    aria-label="Lọc tài khoản"
                    placeholder="Email"
                    value={filter}
                    onChange={(e) => setFilter(e.target.value)}
                    onSearch={() => void load()}
                  />
                  <Input
                    aria-label="Lý do thay đổi"
                    placeholder="Lý do bắt buộc (không chứa bí mật)"
                    maxLength={500}
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                  />
                  <Button onClick={() => void readAudit()}>
                    Xem nhật ký kiểm toán
                  </Button>
                  <Button
                    onClick={async () => {
                      try {
                        await api('/auth/logout', 'POST');
                        accessToken = undefined;
                        setProfile(undefined);
                      } catch {
                        accessToken = undefined;
                        setProfile(undefined);
                      }
                    }}
                  >
                    Đăng xuất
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
                  {audit.map((entry) => (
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
          </main>
        </Layout.Content>
      </Layout>
    </ConfigProvider>
  );
}
const root = document.getElementById('root');
if (!root) throw new Error('Missing root element');
createRoot(root).render(<App />);
