// 强制更新 on the MCP side (packages/mcp/src/update-gate.ts): the app's update-state.json decides, only from a private
// file of this user; while a newer version is required every tool but mcp_health, penguin_login_status and
// penguin_update_status refuses with UPDATE_REQUIRED, before the sign-in and SASE are asked.
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { build } from "esbuild";

const root = new URL("..", import.meta.url).pathname;

const result = await build({
  stdin: { contents: `export * from "./update-gate.ts";`, resolveDir: join(root, "packages/mcp/src"), loader: "ts" },
  bundle: true, platform: "node", format: "esm", write: false, logLevel: "silent",
});
const mod = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString("base64")}`);

function withDir(run) {
  const dir = mkdtempSync(join(tmpdir(), "pgu-"));
  chmodSync(dir, 0o700);
  try {
    return run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function stateFile(dir, patch, mode = 0o600) {
  const path = join(dir, "update-state.json");
  writeFileSync(path, JSON.stringify({ version: 1, enabled: true, current: "1.16.0", required: null, phase: "idle", downloaded: null, total: null, lastCheckAt: 1, lastCheckOk: true, updatedAt: Date.now(), pid: 1, ...patch }), { mode });
  chmodSync(path, mode);
}

test("SemVer, never text or 'not equal'", () => {
  assert.equal(mod.isNewer("1.17.0", "1.16.0"), true);
  assert.equal(mod.isNewer("1.16.10", "1.16.9"), true);
  assert.equal(mod.isNewer("1.16.0", "1.16.0"), false);
  assert.equal(mod.isNewer("1.15.9", "1.16.0"), false);
  assert.equal(mod.isNewer("1.16.0", "1.16.0-beta.2"), true, "a release is newer than its pre-release");
  assert.equal(mod.isNewer("1.16.0-beta.10", "1.16.0-beta.2"), true);
  assert.equal(mod.isNewer("1.16.0-beta.2", "1.16.0"), false);
  assert.equal(mod.isNewer("v1.17.0", "1.16.0"), true);
  assert.equal(mod.isNewer("latest", "1.16.0"), false);
  assert.equal(mod.isNewer("1.16.0+build.2", "1.16.0"), false, "build metadata is not newer (as Rust's cmp_precedence)");
  assert.equal(mod.isNewer("vv1.18.0", "1.16.0"), false, "one v at most (as Rust)");
  assert.equal(mod.isNewer("01.17.0", "1.16.0"), false, "leading zeros are not SemVer (Rust refuses them too)");
});

test("a required newer version refuses every tool but the three", () => withDir((dir) => {
  stateFile(dir, { required: "1.17.0", phase: "required" });
  const decision = mod.checkUpdate({ dir });
  assert.equal(decision.open, false);
  assert.equal(decision.error.code, "UPDATE_REQUIRED");
  assert.match(decision.error.message_zh, /更新/);
  assert.match(decision.error.message_en, /update/);
  for (const name of ["call_method", "broker_send_execute", "sls_logs", "penguin_tools", "stream_read", "search_methods", "vault_read"]) {
    assert.equal(mod.updateRefusal(name, { dir })?.code, "UPDATE_REQUIRED", name);
  }
  for (const name of ["mcp_health", "penguin_login_status", "penguin_update_status"]) {
    assert.equal(mod.updateRefusal(name, { dir }), undefined, name);
  }
}));

test("same or older, withdrawn, off builds and no file let everything through", () => withDir((dir) => {
  assert.equal(mod.checkUpdate({ dir }).state, "not_set_up", "no file");
  assert.equal(mod.updateRefusal("call_method", { dir }), undefined);
  stateFile(dir, { required: null });
  assert.equal(mod.checkUpdate({ dir }).state, "up_to_date", "withdrawn: the app cleared it");
  stateFile(dir, { required: "1.16.0" });
  assert.equal(mod.checkUpdate({ dir }).open, true, "same version");
  stateFile(dir, { current: "1.17.0", required: "1.17.0" });
  assert.equal(mod.checkUpdate({ dir }).open, true, "installed and restarted");
  stateFile(dir, { enabled: false, required: "9.0.0" });
  assert.equal(mod.checkUpdate({ dir }).state, "not_set_up", "dev / fixture build");
}));

test("the requirement holds while the app is closed (an old updatedAt is not stale)", () => withDir((dir) => {
  stateFile(dir, { required: "1.17.0", updatedAt: Date.now() - 7 * 24 * 3_600_000, lastCheckOk: false });
  assert.equal(mod.checkUpdate({ dir }).error.code, "UPDATE_REQUIRED");
}));

test("a file others could write or a wrong version is not trusted", () => withDir((dir) => {
  stateFile(dir, { required: null }, 0o644);
  assert.equal(mod.checkUpdate({ dir }).open, false);
  stateFile(dir, { version: 2 });
  assert.equal(mod.checkUpdate({ dir }).open, false);
}));

test("penguin_update_status says versions, state and progress, nothing else", () => withDir((dir) => {
  stateFile(dir, { required: "1.17.0", phase: "downloading", downloaded: 40, total: 80 });
  const out = mod.updateStatusResult(mod.checkUpdate({ dir }));
  assert.deepEqual(Object.keys(out).sort(), ["currentVersion", "lastCheckAt", "lastCheckOk", "message_en", "message_zh", "phase", "progress", "requiredVersion", "state"]);
  assert.equal(out.state, "update_required");
  assert.equal(out.currentVersion, "1.16.0");
  assert.equal(out.requiredVersion, "1.17.0");
  assert.deepEqual(out.progress, { downloadedBytes: 40, totalBytes: 80, percent: 50 });
  stateFile(dir, { required: "1.17.0", phase: "downloading", downloaded: 40, total: null });
  assert.equal(mod.updateStatusResult(mod.checkUpdate({ dir })).progress.percent, null, "size unknown");
}));

test("the server asks the update first, lists the status tool as local read-only and exposes no action", () => {
  const index = readFileSync(join(root, "packages/mcp/src/index.ts"), "utf8");
  const update = index.indexOf("updateRefusal(name)");
  const login = index.indexOf("await waitForLogin()");
  assert.ok(update > 0 && login > update, "the update is asked before the sign-in");
  assert.match(index, /LOCAL_READ_ONLY_TOOLS = \[[^\]]*"penguin_update_status"/);
  const tool = index.slice(index.indexOf('name: "penguin_update_status"'), index.indexOf('name: "mcp_health"'));
  assert.match(tool, /readOnlyHint: true/);
  assert.match(tool, /inputSchema: \{ type: "object", properties: \{\} \}/, "no input at all");
  // No tool can download, install or restart: nothing in the MCP touches the updater.
  for (const word of ["downloadAndInstall", "plugin-updater", "relaunch", "app_update_"]) assert.ok(!index.includes(word), word);
  const manifest = JSON.parse(readFileSync(join(root, "packages/mcp/src/bridge-manifest.json"), "utf8"));
  for (const command of ["app_update_state", "app_update_record_check", "app_update_set_phase", "app_update_busy", "app_update_stop_busy"]) {
    assert.ok(manifest.aiForbiddenCommands.includes(command), command);
    assert.ok(!manifest.tools.some((t) => t.uiCommand === command), command);
  }
});
