import { defineConfig } from 'vitest/config';

export default defineConfig({
  base: './', // the packaged app is loaded from a local path, not a site root
  build: { target: 'es2020', outDir: 'dist', emptyOutDir: true },
  test: { include: ['test/**/*.test.ts'], environment: 'node' },
});
