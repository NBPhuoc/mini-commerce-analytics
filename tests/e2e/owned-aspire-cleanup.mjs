export async function boundedCleanup(action, name, timeoutMs = 10_000) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(action),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(name + ' timed out')),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function hasExited(child) {
  return child.exitCode != null || child.signalCode != null;
}

export async function closeProofCollector(child, timeoutMs = 10_000) {
  if (!child || hasExited(child)) return;

  let exited = false;
  let resolveExit;
  const exit = new Promise((resolve) => {
    resolveExit = resolve;
  });
  const onExit = () => {
    exited = true;
    resolveExit();
  };
  // ChildProcess can emit an error for a failed IPC send or kill.
  const onError = () => {};
  child.once('exit', onExit);
  child.on('error', onError);

  try {
    if (hasExited(child)) return;
    if (child.connected) {
      try {
        child.send('close', () => {});
      } catch {
        // A broken IPC channel does not prove the process exited.
      }
    }
    try {
      await boundedCleanup(() => exit, 'Proof collector cleanup', timeoutMs);
      return;
    } catch {
      if (exited || hasExited(child)) return;
    }

    try {
      child.kill();
    } catch {
      // Exit, not the kill result, is the ownership cleanup proof.
    }
    if (exited || hasExited(child)) return;
    try {
      await boundedCleanup(
        () => exit,
        'Proof collector termination',
        timeoutMs,
      );
    } catch {
      if (exited || hasExited(child)) return;
    }
    try {
      child.kill('SIGKILL');
    } catch {
      // A signal alone cannot prove exit.
    }
    if (exited || hasExited(child)) return;
    try {
      await boundedCleanup(
        () => exit,
        'Proof collector forced termination',
        timeoutMs,
      );
    } catch {
      if (exited || hasExited(child)) return;
      // Do not keep the runner alive on handles belonging to an uncertain child.
      try {
        if (child.connected) child.disconnect();
      } catch {
        // Keep the lock even if the channel cannot be disconnected.
      }
      child.channel?.unref();
      for (const stream of child.stdio ?? []) {
        try {
          stream?.destroy();
        } catch {
          // Continue detaching the remaining handles.
        }
      }
      try {
        child.unref();
      } catch {
        // Exit remains unproven even if unref fails.
      }
      throw new Error('Proof collector exit could not be proven');
    }
  } finally {
    child.off('exit', onExit);
    if (exited || hasExited(child)) child.off('error', onError);
  }
}

export async function finishWithCleanup(lock, actions, primaryError, release) {
  try {
    await release(lock, actions);
  } catch (cleanupError) {
    if (primaryError !== undefined && primaryError !== null) {
      throw new AggregateError(
        [primaryError, cleanupError],
        'Aspire test and cleanup failed',
      );
    }
    throw cleanupError;
  }
  if (primaryError !== undefined && primaryError !== null) throw primaryError;
}
