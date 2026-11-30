import { defineConfig } from 'vitest/config';

// Starts the real Worker runtime locally and drives it with the real app code.
export default defineConfig({
  test: { include: ['test/e2e.test.ts'], environment: 'node', testTimeout: 180_000, hookTimeout: 120_000 },
});
