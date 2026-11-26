import assert from 'node:assert/strict';

async function activateByKeyboard(page, control, key = 'Enter') {
  await control.focus();
  assert.equal(
    await control.evaluate((element) => element === document.activeElement),
    true,
    'keyboard control receives focus',
  );
  await page.keyboard.press(key);
}

export async function completeCheckout(page) {
  await activateByKeyboard(
    page,
    page.getByRole('link', { name: 'Tiếp tục đến thanh toán' }),
  );
  await page.getByLabel('Ghi chú giao hàng').fill('Ghi chú Chromium M3');
  const place = page.getByRole('button', { name: 'Xác nhận đặt hàng' });
  assert.equal(await place.count(), 0);
  await activateByKeyboard(
    page,
    page.getByRole('button', { name: 'Tính báo giá chính thức' }),
  );
  await page.getByRole('heading', { name: 'Xem lại đơn hàng' }).waitFor();
  assert.equal(await place.isEnabled(), false);
  const confirmQuote = page.getByRole('checkbox', {
    name: 'Tôi đã xem lại và xác nhận báo giá này',
  });
  await activateByKeyboard(page, confirmQuote, 'Space');

  let status;
  const dropPlacementResponse = async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    status = (await route.fetch()).status();
    await route.abort();
  };
  await page.route('**/api/v1/orders', dropPlacementResponse);
  await activateByKeyboard(page, place);
  await page.getByRole('link', { name: 'Xem chi tiết đơn vừa đặt' }).click();
  await page.unroute('**/api/v1/orders', dropPlacementResponse);
  assert.equal(status, 201);
  await page.getByRole('heading', { name: 'Chi tiết đơn hàng' }).waitFor();
  await page.getByText(/Ghi chú Chromium M3/u).waitFor();
  await page.getByText(/Đã đặt đơn/u).waitFor();
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: 'Hủy đơn chưa thanh toán' }).click();
  await page.getByText(/Đã hủy đơn/u).waitFor();
  assert.equal(
    await page.getByRole('button', { name: 'Hủy đơn chưa thanh toán' }).count(),
    0,
  );
  console.log(
    'PASS M3 Chromium quote, explicit confirmation, lost response lookup, timeline and cancel',
  );
}
