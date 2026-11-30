// Every UI capability ships with its MCP tool, its AI-permission row and tests (scripts/check-ai-capabilities.mjs).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

const script = new URL("../scripts/check-ai-capabilities.mjs", import.meta.url).pathname;

test("AI capability coverage passes: manifest, MCP tools, permission rows, tests, Tauri commands", () => {
  const run = spawnSync(process.execPath, [script], { encoding: "utf8" });
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
  assert.match(run.stdout, /AI capability coverage OK/);
});

// The persisted-settings part of the check, on a copy whose exemptions file is changed: it must catch a user setting
// that is neither mapped to a tool nor exempted, a stale entry, and a write whose key it cannot work out.
import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function checkWith(change) {
  const repo = new URL("..", import.meta.url).pathname;
  const root = mkdtempSync(join(tmpdir(), "ai-cap-"));
  try {
    for (const dir of ["src", "src-tauri", "tests"]) symlinkSync(join(repo, dir), join(root, dir));
    mkdirSync(join(root, "packages/mcp/src"), { recursive: true });
    for (const file of ["index.ts", "bridge-manifest.json"]) symlinkSync(join(repo, "packages/mcp/src", file), join(root, "packages/mcp/src", file));
    mkdirSync(join(root, "scripts"));
    cpSync(join(repo, "scripts/check-ai-capabilities.mjs"), join(root, "scripts/check-ai-capabilities.mjs"));
    const exemptions = JSON.parse(readFileSync(join(repo, "scripts/ai-capability-exemptions.json"), "utf8"));
    change(exemptions);
    writeFileSync(join(root, "scripts/ai-capability-exemptions.json"), JSON.stringify(exemptions));
    return spawnSync(process.execPath, [join(root, "scripts/check-ai-capabilities.mjs")], { encoding: "utf8" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("a persisted user setting with no MCP tool and no reason fails the check", () => {
  const run = checkWith((e) => { delete e.appValues.tools["penguin-theme"]; });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /app storage key penguin-theme \(written in [^)]+\): a persisted user value with no MCP tool/);
});

test("stale app-storage entries and unexplained dynamic writers fail the check", () => {
  const run = checkWith((e) => {
    e.appValues.exempt["penguin-no-such-key"] = "a key nobody writes any more";
    delete e.appValues.dynamicWriters["src/workbench/broker/brokerTopics.ts: storageKey(connectionId)"];
  });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /app storage key penguin-no-such-key is not written by the UI any more/);
  assert.match(run.stderr, /src\/workbench\/broker\/brokerTopics\.ts: storageKey\(connectionId\): a persisted app-storage key the check cannot work out/);
});

test("a key mapped to a tool the bridge does not have fails the check", () => {
  const run = checkWith((e) => { e.appValues.tools["penguin-theme"] = ["settings_no_such_tool"]; });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /app storage key penguin-theme: tool settings_no_such_tool is not in the bridge manifest/);
});
