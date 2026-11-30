import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

test("Cmd+N in the Client is the Client workbench's own new tab; App's dispatcher never opens the old dialog", async () => {
  const source = await readFile(new URL("../src/App.tsx", import.meta.url), "utf8");
  const cmdNStart = source.indexOf('case "n":');
  const cmdNEnd = source.indexOf("break;", cmdNStart);
  const cmdNBlock = source.slice(cmdNStart, cmdNEnd);

  // The old request UI and its new-request dialog are gone from the code base.
  assert.doesNotMatch(source, /NewRequestDialog|setNewRequestOpen/);
  assert.doesNotMatch(cmdNBlock, /addTab\(\)/);
  const shortcuts = await readFile(new URL("../src/workbench/client/clientShortcuts.ts", import.meta.url), "utf8");
  assert.match(shortcuts, /'newTab'/);
});

test("SDK protocol is labeled JS-SDK in primary app chrome", async () => {
  const files = [
    "../src/workbench/settings/sections/GeneralSections.tsx",
    "../src/components/shortcuts/ShortcutCheatSheet.tsx",
  ];

  for (const file of files) {
    const source = await readFile(new URL(file, import.meta.url), "utf8");
    assert.doesNotMatch(source, /label: "SDK"/, file);
    assert.doesNotMatch(source, /sdk: "SDK"/, file);
    assert.doesNotMatch(source, /[,→·] SDK\b/, file);
    // The App cheat sheet no longer lists the Client's keys (the Client has its own sheet), so it names no protocol.
    if (!file.endsWith("ShortcutCheatSheet.tsx")) assert.match(source, /JS-SDK|js-sdk/, file);
  }
  assert.doesNotMatch(await readFile(new URL("../src/components/shortcuts/ShortcutCheatSheet.tsx", import.meta.url), "utf8"), /\bSDK\b/);
});

