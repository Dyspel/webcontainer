import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: [
      'tests/**/*.test.ts',
      'worker/__tests__/**/*.spec.ts',
    ],
  },
});
