import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.js'],
    environment: 'node',
    setupFiles: ['tests/setup.js'],
    testTimeout: 60_000,
    hookTimeout: 60_000,
    // PGlite instances are memory-heavy; keep DB files sequential
    fileParallelism: false
  }
});
