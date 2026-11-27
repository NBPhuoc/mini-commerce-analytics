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
    reportRestoreFailure(error);
    if (!failed) throw error;
  }

  if (failed) {
    try {
      await diagnose(originalError);
    } catch {
      // Diagnostics are best effort; preserve the triggering error.
    }
    throw originalError;
  }
}
