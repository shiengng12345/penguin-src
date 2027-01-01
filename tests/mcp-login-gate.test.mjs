// The Lark sign-in on the MCP side (packages/mcp/src/login-gate.ts): the app's login-state.json decides, only from a
// private file of this user; penguin_login_status says the state and nothing about who; every other tool is refused
// with LOGIN_REQUIRED before SASE is asked (design §6.7).
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { build } from "esbuild";

const root = new URL("..", import.meta.url).pathname;

const result = await build({
  stdin: { contents: `export * from "./login-gate.ts";`, resolveDir: join(root, "packages/mcp/src"), loader: "ts" },
  bundle: true, platform: "node", format: "esm", write: false, logLevel: "silent",
});
const mod = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString("base64")}`);

function withDir(run) {
  const dir = mkdtempSync(join(tmpdir(), "pgl-"));
  chmodSync(dir, 0o700);
  try {
    return run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function stateFile(dir, patch, mode = 0o600) {
  const path = join(dir, "login-state.json");
  const now = Date.now();
  writeFileSync(path, JSON.stringify({ version: 1, setUp: true, signedIn: true, validUntil: now + 3_600_000, checking: false, updatedAt: now, pid: 1, ...patch }), { mode });
  chmodSync(path, mode);
}

test("the sign-in follows the app's state file", () => withDir((dir) => {
  assert.deepEqual(mod.checkLogin({ dir }), { open: true, state: "not_set_up", validUntil: null }, "no file: not set up");
  stateFile(dir, {});
  assert.equal(mod.checkLogin({ dir }).state, "signed_in");
  stateFile(dir, { signedIn: false, validUntil: null });
  assert.equal(mod.checkLogin({ dir }).error.code, "LOGIN_REQUIRED");
  stateFile(dir, { signedIn: true, validUntil: Date.now() - 1 });
  assert.equal(mod.checkLogin({ dir }).error.code, "LOGIN_REQUIRED", "past validUntil, even when the app last said signed in");
  stateFile(dir, { signedIn: false, checking: true });
  assert.equal(mod.checkLogin({ dir }).error.code, "LOGIN_CHECKING");
  stateFile(dir, { signedIn: false, checking: true, updatedAt: Date.now() - 60_000 });
  assert.equal(mod.checkLogin({ dir }).error.code, "LOGIN_REQUIRED", "a stale 'checking' is not waited on");
  stateFile(dir, { setUp: false, signedIn: false });
  assert.equal(mod.checkLogin({ dir }).state, "not_set_up", "a fixture build carries no gate");
}));

test("a file others could write, a future file or a wrong version is not trusted", () => withDir((dir) => {
  stateFile(dir, {}, 0o644);
  assert.equal(mod.checkLogin({ dir }).error.code, "LOGIN_REQUIRED");
  stateFile(dir, { updatedAt: Date.now() + 60_000 });
  assert.equal(mod.checkLogin({ dir }).open, false);
  stateFile(dir, { version: 2 });
  assert.equal(mod.checkLogin({ dir }).open, false);
}));

test("a tool call waits for a running check, at most a bound", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pgl-"));
  chmodSync(dir, 0o700);
  try {
    stateFile(dir, { signedIn: false, checking: true });
    setTimeout(() => stateFile(dir, {}), 300);
    assert.equal((await mod.waitForLogin({ dir, waitMs: 3_000 })).state, "signed_in");
    stateFile(dir, { signedIn: false, checking: true });
    const started = Date.now();
    assert.equal((await mod.waitForLogin({ dir, waitMs: 400 })).state, "checking");
    assert.ok(Date.now() - started < 2_000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("penguin_login_status_never_names_the_person: exactly state, validUntil and the two messages", () => withDir((dir) => {
  stateFile(dir, { name: "张三", openId: "ou_1", userCode: "KQ7M-3XPA" });
  const out = mod.loginStatusResult(mod.checkLogin({ dir }));
  assert.deepEqual(Object.keys(out).sort(), ["message_en", "message_zh", "state", "validUntil"]);
  const text = JSON.stringify(out);
  for (const word of ["张三", "ou_1", "KQ7M", "http"]) assert.ok(!text.includes(word), word);
}));

test("login_is_asked_first: the server asks the sign-in first, has no network gate, and lists the tool as local read-only", () => {
  const index = readFileSync(join(root, "packages/mcp/src/index.ts"), "utf8");
  const login = index.indexOf("await waitForLogin()");
  const terms = index.indexOf("termsRefusal(name)");
  assert.ok(login > 0 && terms > login, "waitForLogin runs before the terms");
  assert.ok(!index.includes("waitForGate"), "no SASE gate on the MCP side");
  assert.match(index, /LOCAL_READ_ONLY_TOOLS = \[[^\]]*"penguin_login_status"/);
  assert.match(index, /login: checkLogin\(\)\.state/, "mcp_health carries the state only");
  const tool = index.slice(index.indexOf('name: "penguin_login_status"'), index.indexOf('name: "mcp_health"'));
  assert.match(tool, /readOnlyHint: true/);
  assert.match(tool, /inputSchema: \{ type: "object", properties: \{\} \}/, "no input at all");
});
