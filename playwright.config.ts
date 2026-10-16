import { defineConfig, devices } from "@playwright/test";

/**
 * Browser-level Broker UI coverage.
 *
 * The harness mounts the real React BrokerPage and replaces only the Tauri
 * IPC boundary with an in-memory fixture. Rust/Pulsar protocol evidence is
 * owned by the Rust integration suites; this suite proves the browser DOM,
 * keyboard paths, tabs, form security defaults, and the Topics -> Detail
 * journey without pretending a browser stub is a live Broker.
 */
export default defineConfig({
  testDir: "./tests/e2e",
  globalSetup: "./tests/e2e/global-setup.ts",
  timeout: 30_000,
  expect: { timeout: 5_000 },
  fullyParallel: false,
  // Bound Chromium worker memory on the shared development Mac.
  workers: 1,
  retries: process.env.CI ? 2 : 0,
  reporter: process.env.CI ? "line" : "list",
  use: {
    baseURL: "http://127.0.0.1:1430",
    ...devices["Desktop Chrome"],
    headless: true,
    trace: "retain-on-failure",
  },
  webServer: {
    command: "pnpm exec vite --host 127.0.0.1 --port 1430",
    url: "http://127.0.0.1:1430/e2e/broker-panel-harness.html",
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
});
