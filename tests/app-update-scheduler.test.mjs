// 强制更新 (docs/upgrade/force-update-plan-2026-11-30.md): the shape of the window's update wiring. The rules themselves
// are tested in src/lib/update-gate/controller.test.ts (fake updater, fake clock, fake state file).
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { access } from "node:fs/promises";
import { test } from "node:test";
import ts from "typescript";

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");
const exists = (path) => access(new URL(`../${path}`, import.meta.url)).then(() => true, () => false);

test("the release welcome still shows once per installed version", async () => {
  const source = await read("src/lib/app-update.ts");
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2022 } });
  const { shouldShowReleaseWelcome } = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString("base64")}`);
  assert.equal(shouldShowReleaseWelcome({ currentVersion: "1.16.0", lastSeenVersion: null }), true);
  assert.equal(shouldShowReleaseWelcome({ currentVersion: "1.16.0", lastSeenVersion: "1.16.0" }), false);
});

test("the update gate wraps the whole window, outside the Lark sign-in", async () => {
  const main = await read("src/main.tsx");
  const gate = main.indexOf("<UpdateGate>");
  assert.ok(gate > 0, "main.tsx renders <UpdateGate>");
  assert.ok(main.indexOf("<LoginGate>") > 0, "the sign-in is still there");
  // The sign-in (and the app, with its SASE gate) are inside the update gate: loaded behind it, mounted when it opens.
  // 使用须知 sits inside the sign-in, around the app (whose SASE gate comes after it).
  assert.ok(main.indexOf("<LoginGate><TermsGate><App /></TermsGate></LoginGate>") > 0);
  assert.ok(main.indexOf("<LoadedApp />") > gate);
});

test("no dismiss, no 稍后, no auto-check switch, no old toast: every release is required", async () => {
  assert.equal(await exists("src/hooks/useAppUpdateScheduler.ts"), false);
  assert.equal(await exists("src/components/layout/UpdateNotification.tsx"), false);
  const sources = await Promise.all(["src/App.tsx", "src/workbench/settings/sections/GeneralSections.tsx", "src/components/onboarding/ReleaseWelcomeDialog.tsx", "src/workbench/update/UpdateGate.tsx", "src/lib/update-gate/controller.ts", "src/lib/persistence-keys.ts"].map(read));
  for (const source of sources) {
    for (const word of ["autoCheckForUpdates", "updateDismissedVersion", "dismiss(", "UpdateNotification", "useAppUpdateScheduler", "暂时继续使用"]) {
      assert.ok(!source.includes(word), word);
    }
  }
  const strings = (await read("src/workbench/lib/i18n/en.ts")) + (await read("src/workbench/lib/i18n/zh.ts"));
  for (const key of ["settingsPage.updates.auto", "whatsNew.auto_check", "shell.update\""]) assert.ok(!strings.includes(`"${key}`), key);
});

test("the gate never compares versions as text, and never restarts on its own", async () => {
  const controller = await read("src/lib/update-gate/controller.ts");
  assert.match(controller, /isNewer\(offered\.version, current\)/);
  assert.doesNotMatch(controller, /version\s*!==|!==\s*[a-z.]*version/i);
  // The only restart is the person's click (restart() from the installed screen).
  assert.equal(controller.match(/deps\.restart\(\)/g)?.length, 1);
  assert.match(controller, /if \(snap\.screen\.kind === 'installed'\) await deps\.restart\(\)/);
  // Settings has no updater of its own.
  assert.doesNotMatch(await read("src/workbench/settings/sections/GeneralSections.tsx"), /plugin-updater/);
});
