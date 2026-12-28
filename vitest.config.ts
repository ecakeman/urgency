import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: [
      'apps/*/test/**/*.{test,spec}.ts',
      'apps/*/tests/**/*.{test,spec}.ts',
      'packages/*/test/**/*.{test,spec}.ts',
      'packages/*/tests/**/*.{test,spec}.ts',
    ],
  },
});
