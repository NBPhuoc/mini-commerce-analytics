import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import {
  closeJourneyBrowser,
  withJourneyDiagnostics,
} from './journey-diagnostics.mjs';
import { adminKeyboardLogin } from './admin-keyboard-login.mjs';
import { expireOwnedSession, sessionClaims } from './session-expiry.mjs';

function sandboxOrigin(name) {
  const value = new URL(process.env[name]);
  assert.equal(value.href, value.origin + '/', name + ' must be an origin');
  assert(['127.0.0.1', 'localhost', '[::1]'].includes(value.hostname));
  return value.origin;
}

await withJourneyDiagnostics(async (stage) => {
  const shop = sandboxOrigin('STOREFRONT_BASE_URL');
  const admin = sandboxOrigin('ADMIN_BASE_URL');
  const mailpit = sandboxOrigin('MAILPIT_BASE_URL');
  const adminPassword = process.env.MEC_DEMO_ADMIN_PASSWORD;
  assert(
    /^[0-9a-f]{64}$/u.test(adminPassword ?? ''),
    'Expected the isolated Admin seed secret',
  );
  const suffix = randomBytes(8).toString('hex');
  const email = 'm1-' + suffix + '@example.test';
  const otherEmail = 'm1-other-' + suffix + '@example.test';
  const password = randomBytes(16).toString('hex');
  const nextPassword = randomBytes(16).toString('hex');
  const address = {
    recipientName: 'Người nhận thử nghiệm',
    phone: '+84912345678',
    locality: 'TP.HCM',
    detail: '1 Đường thử nghiệm',
  };

  function api(origin, route, options = {}) {
    const { bearer, body, method = 'GET' } = options;
    return fetch(origin + '/api/v1' + route, {
      method,
      headers: {
        Origin: origin,
        ...(bearer ? { Authorization: 'Bearer ' + bearer } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
  }

  function responseTo(page, path, method) {
    const response = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === '/api/v1' + path &&
        response.request().method() === method,
    );
    // The triggering action can fail before its response is awaited.
    response.catch(() => {});
    return response;
  }

  function accountSearchResponse(page, email) {
    const response = page.waitForResponse((candidate) => {
      const url = new URL(candidate.url());
      return (
        url.pathname === '/api/v1/admin/accounts' &&
        url.searchParams.get('email') === email &&
        candidate.request().method() === 'GET'
      );
    });
    response.catch(() => {});
    return response;
  }

  async function expectResponse(response, status, context) {
    assert.equal(response.status(), status, context);
    return status === 204 ? undefined : response.json();
  }

  async function readResetLink(recipient) {
    const endpoint = new URL('/view/latest.txt', mailpit);
    endpoint.searchParams.set('query', 'to:' + recipient);
    for (let attempts = 0; attempts < 40; attempts++) {
      const response = await fetch(endpoint, {
        signal: AbortSignal.timeout(4000),
      });
      if (response.ok) {
        const text = await response.text();
        const match = text.match(/https?:\/\/[^\s<>]+/u);
        assert(match, 'Reset email should contain a link');
        const link = new URL(match[0]);
        assert.equal(
          link.origin,
          shop,
          'Reset email uses the storefront origin',
        );
        assert.equal(
          link.searchParams.has('reset'),
          false,
          'reset token is not in the request query',
        );
        assert(
          new URLSearchParams(link.hash.slice(1)).get('reset'),
          'Reset email carries a token in the fragment',
        );
        return link;
      }
      assert.equal(response.status, 404, 'Mailpit message lookup status');
      await delay(250);
    }
    const error = new Error('Timed out waiting for Mailpit reset email');
    error.name = 'TimeoutError';
    throw error;
  }

  async function tabTo(page, control) {
    for (let attempt = 0; attempt < 80; attempt += 1) {
      await page.keyboard.press('Tab');
      if (
        await control.evaluate((element) => element === document.activeElement)
      ) {
        assert.equal(
          await control.isVisible(),
          true,
          'Focused control is visible',
        );
        assert.equal(
          await control.evaluate((element) => {
            const style = getComputedStyle(element);
            const rgb = (color) => {
              const match = color.match(
                /^rgba?\(\s*(\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\s*\)$/u,
              );
              return match && Number(match[4] ?? 1) === 1
                ? match.slice(1, 4).map(Number)
                : null;
            };
            let parent = element.parentElement;
            let background = null;
            while (parent && !background) {
              background = rgb(getComputedStyle(parent).backgroundColor);
              parent = parent.parentElement;
            }
            const outline = rgb(style.outlineColor);
            if (!outline || !background) return false;
            const luminance = (color) =>
              color
                .map((channel) => {
                  const value = channel / 255;
                  return value <= 0.04045
                    ? value / 12.92
                    : ((value + 0.055) / 1.055) ** 2.4;
                })
                .reduce(
                  (sum, value, index) =>
                    sum + value * [0.2126, 0.7152, 0.0722][index],
                  0,
                );
            const values = [luminance(outline), luminance(background)].sort(
              (a, b) => b - a,
            );
            return (
              element.matches(':focus-visible') &&
              style.outlineStyle !== 'none' &&
              Number.parseFloat(style.outlineWidth) > 0 &&
              (values[0] + 0.05) / (values[1] + 0.05) >= 3
            );
          }),
          true,
          'Computed focus outline contrasts with the nearest opaque ancestor background',
        );
        return;
      }
    }
    assert.fail('Control was not reachable by Tab');
  }

  const browser = await chromium.launch({ headless: true });
  let journeyFailed = false;
  try {
    stage('session-expiry-registration');
    const expiryShopper = await browser.newPage({
      viewport: { width: 360, height: 800 },
    });
    const expiryEmail = 'm1-expiry-' + suffix + '@example.test';
    await expiryShopper.goto(shop);
    await expiryShopper.getByRole('button', { name: 'Tạo tài khoản' }).click();
    await expiryShopper.getByLabel('Tên hiển thị').fill('Khách thử hết hạn');
    await expiryShopper.getByLabel('Email').fill(expiryEmail);
    await expiryShopper.getByLabel('Mật khẩu').fill(password);
    const expiryRegistered = responseTo(
      expiryShopper,
      '/auth/register',
      'POST',
    );
    await expiryShopper
      .getByRole('button', { name: 'Đăng ký', exact: true })
      .click();
    const expirySession = await expectResponse(
      await expiryRegistered,
      201,
      'Expiry registration',
    );
    await expiryShopper.getByRole('heading', { name: /Hồ sơ của/ }).waitFor();
    sessionClaims(expirySession);
    stage('session-expiry-mutation');
    expireOwnedSession(expirySession);
    sessionClaims(expirySession);
    stage('session-expiry-denial');
    const expiredRequest = responseTo(expiryShopper, '/me', 'PATCH').then(
      (response) => {
        sessionClaims(expirySession);
        return response;
      },
    );
    const expiredRefresh = responseTo(expiryShopper, '/auth/refresh', 'POST');
    await tabTo(
      expiryShopper,
      expiryShopper.getByRole('button', { name: 'Lưu hồ sơ' }),
    );
    const [expiredResponse] = await Promise.all([
      expiredRequest,
      expiryShopper.keyboard.press('Enter'),
    ]);
    assert.equal(expiredResponse.status(), 401, 'Expired protected request');
    assert.equal((await expiredRefresh).status(), 401, 'Expired refresh');
    await expiryShopper
      .getByRole('status')
      .filter({
        hasText: 'Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.',
      })
      .waitFor();
    await expiryShopper
      .getByRole('heading', { name: 'Đăng nhập', exact: true })
      .waitFor();
    stage('session-expiry-retry');
    await tabTo(expiryShopper, expiryShopper.getByLabel('Email'));
    await expiryShopper.keyboard.type(expiryEmail);
    await tabTo(expiryShopper, expiryShopper.getByLabel('Mật khẩu'));
    await expiryShopper.keyboard.type(password);
    await tabTo(
      expiryShopper,
      expiryShopper.getByRole('button', { name: 'Đăng nhập', exact: true }),
    );
    const retry = responseTo(expiryShopper, '/auth/login', 'POST');
    await expiryShopper.keyboard.press('Enter');
    await expectResponse(await retry, 200, 'Expiry sign-in retry');
    await expiryShopper.getByRole('heading', { name: /Hồ sơ của/ }).waitFor();
    await expiryShopper.close();
    console.log(
      'PASS Chromium keyboard: expired session denial, refresh and sign-in retry',
    );

    stage('storefront-registration');
    const shopper = await browser.newPage({
      viewport: { width: 360, height: 800 },
    });
    await shopper.goto(shop);
    const registerButton = shopper.getByRole('button', {
      name: 'Tạo tài khoản',
    });
    await registerButton.waitFor();
    await tabTo(shopper, registerButton);
    await shopper.keyboard.press('Enter');
    await shopper.getByRole('heading', { name: 'Đăng ký' }).waitFor();
    await tabTo(shopper, shopper.getByLabel('Tên hiển thị'));
    await shopper.keyboard.type('Khach hang thu nghiem');
    await shopper.keyboard.press('Tab');
    assert.equal(
      await shopper
        .getByLabel('Email')
        .evaluate((element) => element === document.activeElement),
      true,
      'Tab reaches registration email',
    );
    await shopper.keyboard.type(email);
    await shopper.keyboard.press('Tab');
    assert.equal(
      await shopper
        .getByLabel('Mật khẩu')
        .evaluate((element) => element === document.activeElement),
      true,
      'Tab reaches registration password',
    );
    await shopper.keyboard.type(password);
    const submitRegistration = shopper.getByRole('button', {
      name: 'Đăng ký',
      exact: true,
    });
    await tabTo(shopper, submitRegistration);
    const registered = responseTo(shopper, '/auth/register', 'POST');
    await shopper.keyboard.press('Enter');
    const firstSession = await expectResponse(
      await registered,
      201,
      'Storefront registration',
    );
    await shopper.getByRole('heading', { name: /Hồ sơ của/ }).waitFor();

    stage('storefront-profile-address');
    await shopper.getByLabel('Người nhận').fill(address.recipientName);
    await shopper.getByLabel('Điện thoại').fill(address.phone);
    await shopper.getByLabel('Quận, tỉnh/thành').fill(address.locality);
    await shopper.getByLabel('Địa chỉ chi tiết').fill(address.detail);
    const created = responseTo(shopper, '/me/addresses', 'POST');
    await shopper.getByRole('button', { name: 'Thêm địa chỉ' }).click();
    const ownAddress = await expectResponse(
      await created,
      201,
      'Storefront address creation',
    );
    const handleDefault = responseTo(
      shopper,
      '/me/addresses/' + ownAddress.id + '/default',
      'POST',
    );
    await shopper.getByRole('button', { name: 'Đặt mặc định' }).click();
    await expectResponse(await handleDefault, 200, 'Set the default address');
    await shopper.getByText('(Mặc định)', { exact: false }).waitFor();
    await shopper.reload();
    await shopper.getByRole('heading', { name: /Hồ sơ của/ }).waitFor();
    await shopper.getByText('(Mặc định)', { exact: false }).waitFor();
    await shopper.getByLabel('Tên hiển thị').fill('Hồ sơ đã đổi');
    const savedProfile = responseTo(shopper, '/me', 'PATCH');
    await shopper.getByRole('button', { name: 'Lưu hồ sơ' }).click();
    await expectResponse(
      await savedProfile,
      200,
      'Save owned customer profile',
    );
    await shopper
      .getByRole('heading', { name: 'Hồ sơ của Hồ sơ đã đổi' })
      .waitFor();
    const card = shopper
      .locator('article')
      .filter({ hasText: address.recipientName });
    const editedAddress = '2 Đường thử nghiệm';
    await card.getByLabel('Địa chỉ chi tiết').fill(editedAddress);
    const savedAddress = responseTo(
      shopper,
      '/me/addresses/' + ownAddress.id,
      'PATCH',
    );
    await card.getByRole('button', { name: 'Cập nhật' }).click();
    await expectResponse(await savedAddress, 200, 'Save the owned address');
    await card.getByText(editedAddress, { exact: false }).waitFor();
    assert.equal(
      await shopper.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
      true,
    );
    console.log(
      'PASS Chromium 360 px: registration, profile and address edits, default and reload',
    );

    stage('proxy-permissions');
    const other = await api(shop, '/auth/register', {
      method: 'POST',
      body: { email: otherEmail, password, displayName: 'Khách thử thứ hai' },
    });
    assert.equal(other.status, 201, 'Second synthetic Customer registration');
    const otherAccount = await other.json();
    const otherToken = otherAccount.accessToken;
    const otherAccountId = otherAccount.profile.id;
    const foreign = await api(shop, '/me/addresses/' + ownAddress.id, {
      method: 'PATCH',
      bearer: otherToken,
      body: address,
    });
    assert.equal(foreign.status, 404, 'Foreign address must be hidden');
    assert.equal((await foreign.json()).code, 'NOT_FOUND');
    assert.equal(
      (await api(admin, '/admin/accounts', { bearer: otherToken })).status,
      403,
    );
    assert.equal((await api(admin, '/admin/accounts')).status, 401);
    assert.equal(
      (await api(shop, '/mock-payment/test/scenarios/sample')).status,
      404,
    );
    console.log(
      'PASS live proxy: own scope enforced, foreign address hidden, role and private route denied',
    );

    const otherShopper = await browser.newPage({
      viewport: { width: 360, height: 800 },
    });
    await otherShopper.goto(shop);
    await otherShopper.getByLabel('Email').fill(otherEmail);
    await otherShopper.getByLabel('Mật khẩu').fill(password);
    const otherLogin = responseTo(otherShopper, '/auth/login', 'POST');
    await otherShopper
      .getByRole('button', { name: 'Đăng nhập', exact: true })
      .click();
    await expectResponse(await otherLogin, 200, 'Second customer sign-in');
    await otherShopper.getByRole('heading', { name: /Hồ sơ của/ }).waitFor();
    assert.equal(
      await otherShopper
        .getByText(address.recipientName, { exact: false })
        .count(),
      0,
      'Another customer must not see the owner address',
    );
    await otherShopper.close();

    const deniedStaff = await browser.newPage({
      viewport: { width: 1440, height: 900 },
    });
    await deniedStaff.goto(admin);
    await deniedStaff.getByLabel('Email').fill(otherEmail);
    await deniedStaff.getByLabel('Mật khẩu').fill(password);
    const deniedLogin = responseTo(deniedStaff, '/auth/login', 'POST');
    await deniedStaff
      .getByRole('button', { name: 'Đăng nhập', exact: true })
      .click();
    await expectResponse(await deniedLogin, 200, 'Customer sign-in to Admin');
    await deniedStaff
      .getByRole('heading', { name: 'Không có quyền truy cập' })
      .waitFor();
    await deniedStaff
      .getByRole('status')
      .filter({ hasText: 'không có quyền' })
      .waitFor();
    assert.equal(
      await deniedStaff
        .getByRole('heading', { name: 'Quản lý tài khoản · Admin' })
        .count(),
      0,
    );
    await deniedStaff.close();
    console.log(
      'PASS Chromium: foreign address hidden and Customer denied Admin access',
    );

    stage('address-deletion');
    const removed = responseTo(
      shopper,
      '/me/addresses/' + ownAddress.id,
      'DELETE',
    );
    await card.getByRole('button', { name: 'Xóa địa chỉ' }).click();
    await expectResponse(await removed, 204, 'Remove owned default address');
    await card.waitFor({ state: 'hidden' });
    console.log(
      'PASS Chromium: deleting the default address removes it from the account',
    );

    stage('password-reset');
    await shopper
      .getByRole('button', { name: 'Đăng xuất', exact: true })
      .click();
    await shopper.getByRole('button', { name: 'Quên mật khẩu?' }).click();
    await shopper.getByLabel('Email').fill(email);
    const requested = responseTo(
      shopper,
      '/auth/password-reset/request',
      'POST',
    );
    await shopper.getByRole('button', { name: 'Gửi hướng dẫn' }).click();
    const requestResponse = await requested;
    assert.equal(requestResponse.status(), 202, 'Reset request');
    const requestHeaders = requestResponse.headers();
    assert.equal(requestHeaders['cache-control'], 'no-store');
    assert.equal(requestHeaders['referrer-policy'], 'no-referrer');
    const reset = await readResetLink(email);
    const resetPage = await browser.newPage({
      viewport: { width: 360, height: 800 },
    });
    const resetToken = new URLSearchParams(reset.hash.slice(1)).get('reset');
    const resetNavigation = resetPage.waitForRequest(
      (request) =>
        request.isNavigationRequest() &&
        new URL(request.url()).pathname === '/',
    );
    await resetPage.goto(reset.href).catch(() => {
      throw new Error('Reset page failed to load');
    });
    const documentRequest = await resetNavigation;
    assert.equal(new URL(documentRequest.url()).hash, '');
    assert.equal(
      new URL(documentRequest.url()).searchParams.has('reset'),
      false,
    );
    assert.equal(
      await resetPage.locator('meta[name="referrer"]').getAttribute('content'),
      'no-referrer',
    );
    await resetPage.getByLabel('Mật khẩu mới').waitFor();
    assert.equal(
      new URL(resetPage.url()).hash,
      '',
      'Reset code removed from browser history',
    );
    await resetPage.getByLabel('Mật khẩu mới').fill(nextPassword);
    const confirmed = responseTo(
      resetPage,
      '/auth/password-reset/confirm',
      'POST',
    );
    const confirmationRequest = resetPage.waitForRequest(
      (request) =>
        new URL(request.url()).pathname ===
          '/api/v1/auth/password-reset/confirm' && request.method() === 'POST',
    );
    await resetPage.getByRole('button', { name: 'Cập nhật mật khẩu' }).click();
    const confirmationResponse = await confirmed;
    await expectResponse(
      confirmationResponse,
      204,
      'One-use reset confirmation',
    );
    const confirmation = await confirmationRequest;
    assert.equal(new URL(confirmation.url()).search, '');
    assert.equal(new URL(confirmation.url()).hash, '');
    assert.deepEqual(confirmation.postDataJSON(), {
      token: resetToken,
      newPassword: nextPassword,
    });
    const confirmationHeaders = confirmationResponse.headers();
    assert.equal(confirmationHeaders['cache-control'], 'no-store');
    assert.equal(confirmationHeaders['referrer-policy'], 'no-referrer');
    const replay = await api(shop, '/auth/password-reset/confirm', {
      method: 'POST',
      body: { token: resetToken, newPassword: password },
    });
    assert(
      [400, 409].includes(replay.status),
      'Used password reset code must be rejected',
    );
    assert.equal(
      (await api(shop, '/me', { bearer: firstSession.accessToken })).status,
      401,
    );
    await resetPage.getByLabel('Email').fill(email);
    await resetPage.getByLabel('Mật khẩu').fill(nextPassword);
    const login = responseTo(resetPage, '/auth/login', 'POST');
    await resetPage
      .getByRole('button', { name: 'Đăng nhập', exact: true })
      .click();
    const liveShopSession = await expectResponse(
      await login,
      200,
      'Sign in after reset',
    );
    console.log(
      'PASS Chromium and Mailpit: reset link, clean URL, one use and sign-in with new password',
    );

    stage('admin-page');
    const staff = await browser.newPage({
      viewport: { width: 1440, height: 900 },
    });
    await staff.goto(admin);
    const staffEmail = staff.getByLabel('Email');
    await staffEmail.waitFor();
    const staffSession = await adminKeyboardLogin({
      staff,
      staffEmail,
      adminPassword,
      tabTo,
      responseTo,
      expectResponse,
      stage,
    });
    stage('admin-role-filter');
    const roleFilter = staff.getByLabel('Lọc tài khoản');
    const roleRow = staff.getByRole('row').filter({ hasText: otherEmail });
    const unrelatedRow = staff
      .getByRole('row')
      .filter({ hasText: 'admin@example.test' });
    await roleRow.waitFor();
    await unrelatedRow.waitFor();
    await roleFilter.fill(otherEmail);
    const filteredAccounts = accountSearchResponse(staff, otherEmail);
    await roleFilter.press('Enter');
    stage('admin-role-filter-response');
    const filteredPage = await expectResponse(
      await filteredAccounts,
      200,
      'Filter Admin accounts',
    );
    assert.equal(filteredPage.items.length, 1);
    stage('admin-role-filter-rendered');
    await unrelatedRow.waitFor({ state: 'hidden' });
    await roleRow.waitFor();
    stage('admin-role-select');
    const roleSelector = roleRow.getByRole('combobox', {
      name: `Vai trò ${otherEmail}`,
    });
    await roleSelector.click();
    stage('admin-role-option');
    await roleSelector.fill('Analyst');
    await roleSelector.press('Enter');
    await staff
      .getByLabel('Lý do thay đổi')
      .fill('Cấp quyền phân tích trong demo');
    stage('admin-role-submit');
    staff.once('dialog', (dialog) => dialog.accept());
    const roleUpdate = responseTo(
      staff,
      '/admin/accounts/' + otherAccountId + '/roles',
      'POST',
    );
    await roleRow.getByRole('button', { name: 'Cấp vai trò' }).click();
    await expectResponse(await roleUpdate, 200, 'Admin role assignment');
    stage('admin-role-visible');
    const roleCell = roleRow.getByRole('cell').nth(3);
    await roleCell.getByText(/Analyst/u).waitFor();
    const displayedRoles = await roleCell.innerText();
    assert.deepEqual(displayedRoles.split(', ').sort(), [
      'Analyst',
      'Customer',
    ]);
    stage('admin-role-audit');
    const auditResponse = responseTo(staff, '/admin/audit', 'GET');
    await staff.getByRole('button', { name: 'Xem nhật ký kiểm toán' }).click();
    await expectResponse(await auditResponse, 200, 'Admin audit list');
    const roleAuditEntry = staff
      .locator('.audit-list li')
      .filter({ hasText: 'role.assign' })
      .filter({ hasText: otherAccountId });
    await roleAuditEntry.waitFor();
    assert.equal(
      await roleAuditEntry.locator('strong').innerText(),
      'role.assign',
    );
    assert.equal(
      await roleAuditEntry.locator('div').innerText(),
      otherAccountId,
    );
    assert.match(
      await roleAuditEntry.innerText(),
      /role\.assign\s+·\s+SUCCEEDED/u,
    );

    stage('admin-account-lock');
    await roleFilter.fill(email);
    const matchingAccountSearch = accountSearchResponse(staff, email);
    await roleFilter.press('Enter');
    const matchingAccountPage = await expectResponse(
      await matchingAccountSearch,
      200,
      'Filter account for locking',
    );
    assert.equal(matchingAccountPage.items.length, 1);
    const row = staff.getByRole('row').filter({ hasText: email });
    await row.waitFor();
    await staff.getByLabel('Lý do thay đổi').fill('Kiểm tra quyền trong demo');
    staff.once('dialog', (dialog) => dialog.accept());
    const locked = responseTo(
      staff,
      '/admin/accounts/' + firstSession.profile.id + '/lock',
      'POST',
    );
    await row.getByRole('button', { name: 'Khóa', exact: true }).click();
    const lockedAccount = await expectResponse(
      await locked,
      200,
      'Admin lock command',
    );
    assert.equal(lockedAccount.status, 'LOCKED');
    stage('admin-revocation-audit');
    assert.equal(
      (await api(shop, '/me', { bearer: liveShopSession.accessToken })).status,
      401,
    );
    await resetPage.reload();
    await resetPage
      .getByRole('heading', { name: 'Đăng nhập', exact: true })
      .waitFor();
    const audit = await api(admin, '/admin/audit?page=1&pageSize=100', {
      bearer: staffSession.accessToken,
    });
    assert.equal(audit.status, 200);
    const entries = (await audit.json()).items;
    assert(
      entries.some(
        (event) =>
          event.entityId === firstSession.profile.id &&
          event.action === 'account.lock' &&
          event.outcome === 'SUCCEEDED',
      ),
    );
    assert(
      !JSON.stringify(entries).includes(email),
      'Audit should omit the customer email',
    );
    console.log(
      'PASS Chromium desktop: Admin account lock, immediate session revocation and redacted audit',
    );
  } catch (error) {
    journeyFailed = true;
    throw error;
  } finally {
    await closeJourneyBrowser(browser, stage, journeyFailed);
  }
}).catch(() => {
  // The child exits unsuccessfully without printing Playwright's sensitive error.
  process.exitCode = 1;
});
