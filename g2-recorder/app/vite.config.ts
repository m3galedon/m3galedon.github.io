import { defineConfig } from 'vitest/config';
import pkg from './package.json';

const version: string = pkg.version;

export default defineConfig({
  define: { __APP_VERSION__: JSON.stringify(version) },
  base: './', // the packaged app is loaded from a local path, not a site root
  build: { target: 'es2020', outDir: 'dist', emptyOutDir: true },
  test: { include: ['test/**/*.test.ts'], environment: 'node' },
});
