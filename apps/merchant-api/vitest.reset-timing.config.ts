import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: { include: ['test/identity-reset-timing.probe.ts'], testTimeout: 5000 },
});
