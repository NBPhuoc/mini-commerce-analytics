import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const storefront = process.env.STOREFRONT_BASE_URL;
const admin = process.env.ADMIN_BASE_URL;
assert(storefront, 'Set STOREFRONT_BASE_URL to the running storefront');
assert(admin, 'Set ADMIN_BASE_URL to the running admin app');
const browser = await chromium.launch({ headless: true });
const errors = [];

try {
  for (const viewport of [
    { width: 360, height: 800 },
    { width: 1440, height: 900 },
  ]) {
    for (const [label, base, heading] of [
      ['storefront', storefront, 'Chào mừng bạn đến với Mini Commerce'],
      ['admin', admin, 'Chào mừng đến trang quản trị'],
    ]) {
      const page = await browser.newPage({ viewport });
      page.on('pageerror', (error) =>
        errors.push(`${label}: ${error.message}`),
      );
      await page.goto(base, { waitUntil: 'networkidle' });
      await page.getByRole('heading', { name: heading }).waitFor();
      assert.equal(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
        true,
        `${label} horizontal overflow at ${viewport.width}px`,
      );

      if (label === 'storefront') {
        await page.getByRole('heading', { name: 'Đăng nhập' }).waitFor();
        await page.getByRole('button', { name: 'Tạo tài khoản' }).focus();
        await page.keyboard.press('Enter');
        await page.getByRole('heading', { name: 'Đăng ký' }).waitFor();
        await page.getByLabel('Tên hiển thị').waitFor();
        await page
          .getByRole('button', { name: 'Đã có tài khoản? Đăng nhập' })
          .click();
        await page.getByRole('button', { name: 'Quên mật khẩu?' }).click();
        await page
          .getByRole('heading', { name: 'Yêu cầu đặt lại mật khẩu' })
          .waitFor();

        const resetUrl = new URL(`?reset=${'x'.repeat(32)}`, base).toString();
        await page.goto(resetUrl, { waitUntil: 'networkidle' });
        assert.equal(
          await page.evaluate(() => location.search),
          '',
          'reset token removed from browser history',
        );
        assert.equal(
          await page.locator('meta[name="referrer"]').getAttribute('content'),
          'no-referrer',
        );
        await page.getByRole('heading', { name: 'Đặt lại mật khẩu' }).waitFor();
      } else {
        await page
          .getByRole('heading', { name: 'Đăng nhập quản trị' })
          .waitFor();
        await page.getByLabel('Email').waitFor();
      }

      await page.close();
      console.log(
        `PASS ${label} ${viewport.width}x${viewport.height}: Vietnamese identity shell, keyboard action, labelled controls, no horizontal overflow`,
      );
    }
  }

  if (process.env.M1_SYNTHETIC_EMAIL && process.env.M1_SYNTHETIC_PASSWORD) {
    const page = await browser.newPage({
      viewport: { width: 1440, height: 900 },
    });
    const email = process.env.M1_SYNTHETIC_EMAIL;
    const password = process.env.M1_SYNTHETIC_PASSWORD;
    await page.goto(storefront);
    await page.getByRole('button', { name: 'Tạo tài khoản' }).click();
    await page.getByLabel('Tên hiển thị').fill('Khách hàng thử nghiệm');
    await page.getByLabel('Email').fill(email);
    await page.getByLabel('Mật khẩu').fill(password);
    await page.getByRole('button', { name: 'Đăng ký' }).click();
    await page
      .getByRole('heading', { name: /Hồ sơ của/ })
      .waitFor({ timeout: 15000 });
    await page.getByLabel('Tên hiển thị').fill('Khách hàng đã cập nhật');
    await page.getByRole('button', { name: 'Lưu hồ sơ' }).click();
    await page
      .getByRole('heading', { name: 'Hồ sơ của Khách hàng đã cập nhật' })
      .waitFor();
    await page.getByLabel('Người nhận').last().fill('Người nhận thử nghiệm');
    await page.getByLabel('Điện thoại').fill('+84912345678');
    await page.getByLabel('Quận, tỉnh/thành').last().fill('TP.HCM');
    await page.getByLabel('Địa chỉ chi tiết').last().fill('1 Phố thử nghiệm');
    await page.getByRole('button', { name: 'Thêm địa chỉ' }).click();
    await page.getByText('Người nhận thử nghiệm').waitFor();
    await page.getByLabel('Địa chỉ chi tiết').first().fill('2 Phố thử nghiệm');
    await page.getByRole('button', { name: 'Cập nhật' }).click();
    await page.getByText('2 Phố thử nghiệm').waitFor();
    await page.getByRole('button', { name: 'Đặt mặc định' }).click();
    await page.getByRole('button', { name: 'Xóa địa chỉ' }).click();
    await page.getByText('2 Phố thử nghiệm').waitFor({ state: 'detached' });
    await page.getByRole('button', { name: 'Đăng xuất' }).click();
    await page.getByRole('heading', { name: 'Đăng nhập' }).waitFor();
    await page.reload();
    await page.getByRole('heading', { name: 'Đăng nhập' }).waitFor();
    console.log(
      'PASS storefront registration, own profile and address create/update/default/delete with synthetic input',
    );
    console.log(
      'PENDING API acceptance: login/reset email and one-use expiry, foreign-address 404, lock/revocation, role denial, critical audit and true session expiry require isolated #30/#31 API and Mailpit.',
    );
    await page.close();
  } else {
    console.log(
      'PENDING API acceptance: set M1_SYNTHETIC_EMAIL and M1_SYNTHETIC_PASSWORD for synthetic registration/profile/address CRUD; #30/#31 API is required for auth and authorization assertions.',
    );
  }

  assert.deepEqual(errors, [], 'browser page errors');
} finally {
  await browser.close();
}
