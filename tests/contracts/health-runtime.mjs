import assert from 'node:assert/strict';

export async function verifyHealth(baseUrl, readyStatus = 200) {
  for (const [path, status, body] of [
    ['/health/live', 200, 'ok'],
    ['/health/ready', readyStatus, readyStatus === 503 ? 'unavailable' : 'ok'],
  ]) {
    const response = await fetch(new URL(path, baseUrl), {
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(response.status, status, `${path} HTTP status`);
    assert.deepEqual(
      await response.json(),
      { status: body },
      `${path} response body`,
    );
    console.log(`PASS ${path}: HTTP ${status} {"status":"${body}"}`);
  }
}

if (import.meta.main) {
  const baseUrl = process.env.CONTRACT_BASE_URL;
  if (!baseUrl) {
    console.error(
      'Set CONTRACT_BASE_URL to run the live health contract check.',
    );
    process.exitCode = 2;
  } else {
    await verifyHealth(
      baseUrl,
      Number(process.env.HEALTH_READY_EXPECT_STATUS ?? 200),
    );
  }
}
