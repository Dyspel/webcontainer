import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: [
      'tests/**/*.test.ts',
      'worker/__tests__/**/*.spec.ts',
    ],
    coverage: {
      provider: 'v8',
      include: ['worker/**', 'src/**'],
      exclude: [
        'tests/**',
        '**/__tests__/**',
        '**/*.d.ts',
        '**/node_modules/**',
      ],
      reporter: ['text', 'json-summary', 'lcov'],
      reportsDirectory: 'coverage',
    },
  },
});
