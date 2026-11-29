import { AssertionError } from 'node:assert';

const stages = new Set([
  'setup',
  'session-expiry-registration',
  'session-expiry-mutation',
  'session-expiry-denial',
  'session-expiry-retry',
  'storefront-registration',
  'storefront-profile-address',
  'proxy-permissions',
  'address-deletion',
  'password-reset',
  'admin-page',
  'admin-keyboard-login',
  'admin-email-focus',
  'admin-password-focus',
  'admin-login-button-focus',
  'admin-login-response',
  'admin-login-heading',
  'admin-role-filter',
  'admin-role-filter-response',
  'admin-role-filter-rendered',
  'admin-role-select',
  'admin-role-option',
  'admin-role-submit',
  'admin-role-visible',
  'admin-role-audit',
  'admin-account-lock',
  'admin-revocation-audit',
  'browser-cleanup',
]);

export async function closeJourneyBrowser(
  browser,
  stage,
  journeyFailed,
  reportCleanupFailure = console.error,
) {
  try {
    if (!journeyFailed) stage('browser-cleanup');
    await browser.close();
  } catch (error) {
    if (!journeyFailed) throw error;
    try {
      await reportCleanupFailure('M1 browser cleanup failure: category=other');
    } catch {
      // Preserve the original journey failure if diagnostics are unavailable.
    }
  }
}

export async function withJourneyDiagnostics(journey, report = console.error) {
  let stage = 'setup';
  try {
    return await journey((next) => {
      stage = stages.has(next) ? next : 'unknown';
    });
  } catch (error) {
    let category = 'other';
    try {
      if (error instanceof AssertionError) category = 'assertion';
      else if (error?.name === 'TimeoutError') category = 'timeout';
      report(`M1 browser failure: stage=${stage} category=${category}`);
    } finally {
      throw error;
    }
  }
}
