import assert from 'node:assert/strict';

const baseUrl = process.env.CONTRACT_BASE_URL;
if (!baseUrl) {
  console.error('Set CONTRACT_BASE_URL to run the live health contract check.');
  process.exitCode = 2;
} else {
  const cases = [
    ['/health/live', 200, 'ok'],
    [
      '/health/ready',
      Number(process.env.HEALTH_READY_EXPECT_STATUS ?? 200),
      process.env.HEALTH_READY_EXPECT_STATUS === '503' ? 'unavailable' : 'ok',
    ],
  ];
  for (const [path, expectedStatus, expectedBody] of cases) {
    const response = await fetch(new URL(`/api/v1${path}`, baseUrl));
    assert.equal(response.status, expectedStatus, `${path} HTTP status`);
    assert.deepEqual(
      await response.json(),
      { status: expectedBody },
      `${path} response body`,
    );
    console.log(
      `PASS ${path}: HTTP ${expectedStatus} {"status":"${expectedBody}"}`,
    );
  }
}
