import { defineConfig, devices } from '@playwright/test'

// Pixel check of the Broker against the reference shots (broker.identical.spec.ts), on the same vite
// server and conditions as the Client check (playwright.config.ts): locale en-US, time zone UTC, reduced motion,
// scale 1, Chromium (full build) and WebKit. Run: pnpm exec playwright test -c e2e/identical/playwright.broker.config.ts
const port = Number(process.env.IDENTICAL_PORT ?? 1438)
const common = { locale: 'en-US', timezoneId: 'UTC', reducedMotion: 'reduce' as const, deviceScaleFactor: 1 }

export default defineConfig({
  testDir: '.',
  testMatch: /broker\.identical\.spec\.ts/,
  workers: Number(process.env.IDENTICAL_WORKERS ?? 4),
  fullyParallel: true,
  retries: 0,
  timeout: 120_000,
  outputDir: '../../test-results/identical-broker',
  reporter: [['list']],
  globalTeardown: './summarize-broker.ts',
  // A step that cannot reach its state fails within actionTimeout, so the shot is still taken and recorded as not reached.
  use: { baseURL: `http://127.0.0.1:${port}`, trace: 'off', screenshot: 'off', actionTimeout: 15_000 },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'], channel: 'chromium', ...common } },
    { name: 'webkit', use: { ...devices['Desktop Safari'], ...common } },
  ],
  webServer: {
    command: `pnpm exec vite --config e2e/identical/vite.config.mjs --host 127.0.0.1 --port ${port} --strictPort`,
    cwd: '../..',
    url: `http://127.0.0.1:${port}/e2e/identical/harness.html`,
    reuseExistingServer: true,
    timeout: 120_000,
  },
})
