// The controller is confined to one verified recovery graph. A failed stop,
// capture or resume is always an error; attempted stops are resumed in reverse.
export async function withQuiescedSource(control, capture) {
  const attempted = [];
  let captureFailure;
  try {
    await control.verifyReady();
    for (const resource of control.resources) {
      attempted.push(resource);
      await control.stop(resource);
    }
    await control.verifyStopped();
    await control.verifyNoClients();
    const result = await capture();
    await control.verifyStopped();
    await control.verifyNoClients({ immediate: true });
    return result;
  } catch (error) {
    captureFailure = error;
    throw error;
  } finally {
    const failures = [];
    for (const resource of attempted.reverse()) {
      try {
        await control.start(resource);
      } catch (error) {
        failures.push(error);
      }
    }
    if (attempted.length) {
      try {
        await control.verifyResumed();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length)
      throw new AggregateError(failures, 'Recovery source resume failed', {
        cause: captureFailure,
      });
  }
}
