import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: './src/setupTests.js',
    include: ['src/**/*.{test,spec}.?(c|m)[jt]s?(x)'],
    // Round 28 C11: the 5s default timed out a codec test under
    // coverage instrumentation on a loaded host; 15s is still a
    // bounded failure, not a hang.
    testTimeout: 15000,
    // Round 17: coverage on the data layer (the scan's ask) plus
    // the pure helpers the unit suite exercises. Thresholds sit a
    // little under the measured round-17 numbers so a coverage
    // regression fails the run instead of drifting silently.
    coverage: {
      provider: 'v8',
      // Round 28 C11: main-helpers.cjs + verify-dist.cjs are unit-
      // tested shell code; including them means a shell-helper
      // regression moves the thresholds instead of hiding outside.
      include: ['src/data/**/*.js', 'src/components/annMarks.js', 'src/components/lightboxZoom.js', 'src/pages/eventWindow.js', 'src/utils/*.js', 'main-helpers.cjs', 'scripts/verify-dist.cjs'],
      exclude: ['src/**/*.test.js'],
      reporter: ['text', 'json-summary'],
      thresholds: { lines: 75, functions: 75, branches: 60, statements: 70 },
    },
  },
})
