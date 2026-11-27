// Restore before any best-effort diagnostics, without replacing the triggering error.
export async function withProviderRestore({
  run,
  restore,
  diagnose,
  reportRestoreFailure,
}) {
  let failed = false;
  let originalError;
  try {
    await run();
  } catch (error) {
    failed = true;
    originalError = error;
  }

  try {
    await restore(failed);
  } catch (error) {
    if (!failed) throw error;
    reportRestoreFailure(error);
  }

  if (failed) {
    try {
      await diagnose(originalError);
    } catch {
      console.error('M6_ALERT_PAYMENT_DIAGNOSTIC unavailable');
    }
    throw originalError;
  }
}
