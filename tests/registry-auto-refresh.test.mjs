import assert from "node:assert/strict";
import { readFile as readFileP, writeFile as writeFileP, unlink as unlinkP } from "node:fs/promises";
import { test } from "node:test";
import ts from "typescript";

async function loadModule() {
  const source = await readFileP(new URL("../src/lib/registry-auto-refresh.ts", import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2022 },
  });
  const tmpUrl = new URL(`./.tmp-regauto-${process.pid}.mjs`, import.meta.url);
  await writeFileP(tmpUrl, outputText);
  try {
    return await import(tmpUrl.href);
  } finally {
    await unlinkP(tmpUrl);
  }
}
const {
  canBackgroundRefreshRegistry,
  nextRegistryPollDelay,
  REGISTRY_AUTO_REFRESH_OPEN_MS,
  REGISTRY_AUTO_REFRESH_BACKGROUND_MS,
  REGISTRY_AUTO_REFRESH_MAX_BACKOFF_MS,
} = await loadModule();

test("refresh follows the user's toggle alone: Dev Mode and its tokens are gone", async () => {
  assert.equal(canBackgroundRefreshRegistry({ enabled: true }), true);
  assert.equal(canBackgroundRefreshRegistry({ enabled: false }), false, "the toggle off must stop it");
  const hook = await readFileP(new URL("../src/hooks/useRegistryAutoRefresh.ts", import.meta.url), "utf8");
  assert.doesNotMatch(hook, /useDeveloperMode|devModeEnabled|hasValidToken/);
});

test("cadence: 5s while open, 30s in background", () => {
  assert.equal(REGISTRY_AUTO_REFRESH_OPEN_MS, 5_000);
  assert.equal(REGISTRY_AUTO_REFRESH_BACKGROUND_MS, 30_000);
});

test("backoff: base when healthy, doubles per failure, capped", () => {
  // healthy → base cadence
  assert.equal(nextRegistryPollDelay(5_000, 0), 5_000);
  // consecutive failures double
  assert.equal(nextRegistryPollDelay(5_000, 1), 10_000);
  assert.equal(nextRegistryPollDelay(5_000, 2), 20_000);
  assert.equal(nextRegistryPollDelay(5_000, 3), 40_000);
  // capped at the max
  assert.equal(nextRegistryPollDelay(5_000, 10), REGISTRY_AUTO_REFRESH_MAX_BACKOFF_MS);
  // background base backs off too
  assert.equal(nextRegistryPollDelay(30_000, 1), REGISTRY_AUTO_REFRESH_MAX_BACKOFF_MS);
});
