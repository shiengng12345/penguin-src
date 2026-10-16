import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "path";
import { existsSync, readFileSync, renameSync, writeFileSync } from "fs";
import { nativeMeasurementBuildLayout } from "./e2e/phase-e-measurement-mode.mjs";

const pkg = JSON.parse(readFileSync("package.json", "utf-8"));
const measurementLayout = nativeMeasurementBuildLayout(process.env.BROKER_PHASE_E_MEASUREMENT_MODE);

const nativeIndexPlugin = {
  name: "phase-e-native-index",
  writeBundle(options: { dir?: string }) {
    const outputDir = options.dir ?? path.resolve(__dirname, measurementLayout.dist);
    const source = path.join(outputDir, "e2e/broker-panel-harness.html");
    const target = path.join(outputDir, "index.html");
    if (existsSync(source)) {
      renameSync(source, target);
      // The Rollup input lives under e2e/, but Tauri serves the renamed file
      // from the frontendDist root. Keep the asset URLs relative to that root.
      const html = readFileSync(target, "utf8").replaceAll("../assets/", "./assets/");
      writeFileSync(target, html, "utf8");
    }
  },
};

/**
 * Builds the existing broker-panel harness as the native app's index page.
 * It is intentionally a separate config so the production application entry
 * and dist/ are never replaced by a measurement fixture.
 */
export default defineConfig({
  base: "./",
  plugins: [react(), tailwindcss(), nativeIndexPlugin],
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
    __PHASE_E_NATIVE_HARNESS__: "true",
    __PHASE_E_NATIVE_MEASUREMENT_MODE__: JSON.stringify(measurementLayout.mode),
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
      "@penguin/core": path.resolve(__dirname, "./packages/core/src/index.ts"),
      "@tauri-apps/api/core": path.resolve(__dirname, "./e2e/phase-e-native-tauri-core.ts"),
    },
  },
  build: {
    outDir: measurementLayout.dist,
    emptyOutDir: true,
    target: "es2022",
    rollupOptions: {
      input: {
        index: path.resolve(__dirname, "./e2e/broker-panel-harness.html"),
      },
    },
  },
});
