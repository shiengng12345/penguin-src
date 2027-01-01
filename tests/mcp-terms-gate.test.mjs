// 使用须知 on the MCP side (packages/mcp/src/terms-gate.ts): once signed in, every tool but mcp_health,
// penguin_login_status and penguin_update_status refuses with TERMS_REQUIRED until the person accepted the terms in the
// window; the app says it as one bool in login-state.json. Asked after the sign-in, before SASE; no tool accepts.
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { build } from "esbuild";

const root = new URL("..", import.meta.url).pathname;

const result = await build({
  stdin: { contents: `export * from "./terms-gate.ts";`, resolveDir: join(root, "packages/mcp/src"), loader: "ts" },
  bundle: true, platform: "node", format: "esm", write: false, logLevel: "silent",
});
const mod = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString("base64")}`);

function withDir(run) {
  const dir = mkdtempSync(join(tmpdir(), "pgt-"));
  chmodSync(dir, 0o700);
  try {
    return run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function loginFile(dir, patch) {
  const path = join(dir, "login-state.json");
  writeFileSync(path, JSON.stringify({ version: 1, setUp: true, signedIn: true, validUntil: Date.now() + 60_000, checking: false, termsAccepted: false, updatedAt: Date.now(), pid: 1, ...patch }), { mode: 0o600 });
  chmodSync(path, 0o600);
}

test("terms not accepted refuse every tool but the three", () => withDir((dir) => {
  loginFile(dir, {});
  for (const name of ["call_method", "broker_send_execute", "sls_logs", "penguin_tools", "vault_read", "search_methods"]) {
    const error = mod.termsRefusal(name, { dir });
    assert.equal(error?.code, "TERMS_REQUIRED", name);
    assert.equal(error.message_zh, "请先在 Penguin 窗口里阅读并同意使用须知（点菜单栏的 Penguin 图标 › 打开 Penguin 窗口）");
  }
  for (const name of ["mcp_health", "penguin_login_status", "penguin_update_status"]) {
    assert.equal(mod.termsRefusal(name, { dir }), undefined, name);
  }
}));

test("accepted, an older app without the field, a build without the sign-in, or no file: open", () => withDir((dir) => {
  assert.equal(mod.termsRefusal("call_method", { dir }), undefined, "no file");
  loginFile(dir, { termsAccepted: true });
  assert.equal(mod.termsRefusal("call_method", { dir }), undefined);
  loginFile(dir, { termsAccepted: undefined });
  assert.equal(mod.termsRefusal("call_method", { dir }), undefined, "an app from before the terms");
  loginFile(dir, { setUp: false });
  assert.equal(mod.termsRefusal("call_method", { dir }), undefined, "fixture build");
}));

test("the server asks update, then sign-in, then terms (no network gate); nothing accepts the terms", () => {
  const index = readFileSync(join(root, "packages/mcp/src/index.ts"), "utf8");
  const update = index.indexOf("updateRefusal(name)");
  const login = index.indexOf("await waitForLogin()");
  const terms = index.indexOf("termsRefusal(name)");
  assert.ok(update > 0 && login > update && terms > login, "update → login → terms");
  assert.ok(!index.includes("waitForGate"), "no SASE gate on the MCP side");
  assert.ok(!index.includes("terms_accept"), "no tool accepts the terms");
  const manifest = JSON.parse(readFileSync(join(root, "packages/mcp/src/bridge-manifest.json"), "utf8"));
  for (const command of ["terms_status", "terms_accept"]) {
    assert.ok(manifest.aiForbiddenCommands.includes(command), command);
    assert.ok(!manifest.tools.some((t) => t.uiCommand === command), command);
  }
});
