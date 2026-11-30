import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import { test } from "node:test";

// Dev Mode is gone (owner 2026-11-23): everyone gets the same app, no token tiers, no gated module.
const source = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");

test("the shell has no Dev Mode: no unlock modal, no gesture, no module gates", async () => {
  for (const path of ["src/App.tsx", "src/workbench/shell/modules.ts", "src/workbench/shell/PenguinWorkbench.tsx"]) {
    assert.doesNotMatch(await source(path), /DeveloperModeModal|useDeveloperMode|initializeDevModeOnAppStart|hasValidToken|isSuperAdmin|moduleVisible|MODULE_GATES/, path);
  }
});

test("its store, hook, flags and keys are deleted (old stored rows are left untouched, unread)", async () => {
  await assert.rejects(access(new URL("../src/lib/dev-mode-store.ts", import.meta.url)));
  await assert.rejects(access(new URL("../src/hooks/useDeveloperMode.ts", import.meta.url)));
  for (const path of ["src/lib/store.ts", "src/lib/store-types.ts", "src/lib/persistence-keys.ts"]) {
    assert.doesNotMatch(await source(path), /devMode|hasValidToken|isSuperAdmin|wallpaperEnabled/, path);
  }
});
