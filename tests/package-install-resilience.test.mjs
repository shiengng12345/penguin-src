import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("../src/lib/package-manager.ts", import.meta.url), "utf8");

test("package installs use an app-owned npm cache instead of ~/.npm", async () => {
  // npm runs in Rust now: the Client and the AI's install_package share it.
  const rust = await readFile(new URL("../src-tauri/src/ai_bridge/client_tools.rs", import.meta.url), "utf8");
  assert.match(rust, /"--cache"/);
  assert.match(rust, /\.npm-cache/);
  assert.match(source, /client_package_install/);
});

test("package installs deduplicate concurrent requests for the same protocol and spec", () => {
  assert.match(source, /installLocks/);
  assert.match(source, /protocol.*packageSpec|packageSpec.*protocol/);
});
