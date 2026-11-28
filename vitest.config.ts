import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['packages/*/test/**/*.test.ts', 'scripts/replay/test/scoring/**/*.test.ts'],
    environment: 'node',
    alias: [
      {
        find: /^@uni-watch\/core$/,
        replacement: fileURLToPath(new URL('./packages/core/src/index.ts', import.meta.url)),
      },
      {
        find: /^@uni-watch\/core\/electron$/,
        replacement: fileURLToPath(new URL('./packages/core/src/electron.ts', import.meta.url)),
      },
      {
        find: /^@uni-watch\/dela-adapter$/,
        replacement: fileURLToPath(new URL('./packages/dela-adapter/src/index.ts', import.meta.url)),
      },
    ],
  },
});
