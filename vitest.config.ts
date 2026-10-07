import { defineConfig } from 'vitest/config'

// Pin the worker pool and per-test timeout. Unpinned, vitest sizes its default
// (forks) pool to availableParallelism() - 1 and caps tests at 5000ms, which
// turns CPU starvation on a shared host into false timeouts when several
// delivery lanes run their gates at once.
export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    maxWorkers: 4,
    minWorkers: 1,
    testTimeout: 20000,
    hookTimeout: 20000,
  },
})
