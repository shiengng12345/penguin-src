// Scoped to the Broker module's React components. The rest of the repo is
// covered by `pnpm test` (node:test over tests/*.test.mjs) and stays that way —
// this config deliberately does not glob tests/.
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import path from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

// No UI test may reach the owner's real home (~/.penguin, ~/.npmrc): workers see a throwaway HOME, removed with
// whatever the tests wrote there when this run (or watch session) ends.
const testHome = mkdtempSync(path.join(tmpdir(), "penguin-vitest-home-"));
process.on("exit", () => rmSync(testHome, { recursive: true, force: true }));

export default defineConfig({
  plugins: [react()],
  test: {
    environment: "jsdom",
    globals: true,
    // Bound jsdom worker memory on the shared development Mac.
    maxWorkers: 1,
    // Broker UI tests exercise several asynchronous observed-data effects in
    // jsdom. Keep the timeout bounded, but allow the full interaction path to
    // complete under the repository's parallel test load.
    testTimeout: 15_000,
    setupFiles: ["./src/test/setup.ts"],
    env: { HOME: testHome },
    include: ["src/**/*.test.tsx", "src/**/*.test.ts"],
    exclude: ["node_modules", "dist", "tests/**"],
  },
  resolve: {
    // Keep this alias map in step with vite.config.ts's `resolve.alias` —
    // if one changes, change the other, so tests resolve the same modules
    // the app build does.
    alias: {
      "@": path.resolve(__dirname, "./src"),
      "@penguin/core": path.resolve(__dirname, "./packages/core/src/index.ts"),
    },
  },
});
