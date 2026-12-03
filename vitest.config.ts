import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const workspaceAliases = [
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
];

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          environment: 'node',
          include: ['packages/*/test/**/*.test.ts', 'scripts/replay/test/scoring/**/*.test.ts'],
          exclude: ['packages/*/test/**/*.integration.test.ts'],
          alias: workspaceAliases,
        },
      },
      {
        test: {
          name: 'integration',
          environment: 'node',
          include: ['packages/*/test/**/*.integration.test.ts'],
          alias: workspaceAliases,
        },
      },
    ],
  },
});
