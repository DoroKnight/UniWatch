import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['packages/*/test/**/*.test.ts', 'scripts/replay/test/scoring/**/*.test.ts'],
    environment: 'node',
    alias: {
      '@uni-watch/core': fileURLToPath(new URL('./packages/core/src/index.ts', import.meta.url)),
      '@uni-watch/dela-adapter': fileURLToPath(new URL('./packages/dela-adapter/src/index.ts', import.meta.url)),
    },
  },
});
