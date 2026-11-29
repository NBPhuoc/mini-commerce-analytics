const API = '/api/v1';
let accessToken: string | undefined;
let pendingRefresh: Promise<boolean> | undefined;

async function refresh() {
  const csrf = document.cookie
    .split(';')
    .map((value) => value.trim())
    .find((value) => value.startsWith('mec_shop_csrf='))
    ?.slice('mec_shop_csrf='.length);
  if (!csrf) return false;
  pendingRefresh ??= fetch(`${API}/auth/refresh`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'X-CSRF-Token': csrf },
  })
    .then(async (response) => {
      accessToken = response.ok
        ? (await response.json()).accessToken
        : undefined;
      return Boolean(accessToken);
    })
    .catch(() => false)
    .finally(() => {
      pendingRefresh = undefined;
    });
  return pendingRefresh;
}

export async function storefrontRequest<T>(
  path: string,
  method = 'GET',
  body?: unknown,
  key?: string,
  requireSession = false,
): Promise<T> {
  if (!accessToken && !(await refresh()) && requireSession) {
    throw Object.assign(new Error('Vui lòng đăng nhập để tiếp tục.'), {
      status: 401,
    });
  }
  const send = () =>
    fetch(API + path, {
      method,
      credentials: 'include',
      headers: {
        ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(key ? { 'Idempotency-Key': key } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  let response = await send();
  if (response.status === 401 && (await refresh())) response = await send();
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    const error = new Error(data.message ?? 'Không thể hoàn thành thao tác.');
    throw Object.assign(error, { status: response.status, data });
  }
  return response.json() as Promise<T>;
}
