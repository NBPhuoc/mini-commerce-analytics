import assert from 'node:assert/strict';

export async function adminKeyboardLogin({
  staff,
  staffEmail,
  adminPassword,
  tabTo,
  responseTo,
  expectResponse,
  stage,
}) {
  stage('admin-email-focus');
  await tabTo(staff, staffEmail);
  await staff.keyboard.type('admin@example.test');
  stage('admin-password-focus');
  await staff.keyboard.press('Tab');
  assert.equal(
    await staff
      .getByLabel('Mật khẩu')
      .evaluate((element) => element === document.activeElement),
    true,
    'Tab reaches Admin password',
  );
  await staff.keyboard.type(adminPassword);
  const staffLogin = responseTo(staff, '/auth/login', 'POST');
  const staffLoginButton = staff.getByRole('button', {
    name: 'Đăng nhập',
    exact: true,
  });
  stage('admin-login-button-focus');
  await tabTo(staff, staffLoginButton);
  await staff.keyboard.press('Enter');
  stage('admin-login-response');
  const staffSession = await expectResponse(
    await staffLogin,
    200,
    'Admin sign-in',
  );
  stage('admin-login-heading');
  await staff.getByRole('heading', { name: 'Quản lý tài khoản' }).waitFor();
  return staffSession;
}
