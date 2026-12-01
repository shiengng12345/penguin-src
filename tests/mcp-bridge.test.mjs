// The MCP side of the AI bridge: the client (APP_NOT_RUNNING, token checks,
// cancellation), the SASE gate (app state file, stale file probe, override),
// and the real MCP server forwarding tools to a fake app over the socket.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { build } from "esbuild";
// The real server below is packages/mcp/dist; its checks follow the code-knowledge switch it ships with.
import { CODE_KNOWLEDGE_TOOLS_ENABLED as SHIPPED_CODE_KNOWLEDGE } from "../packages/mcp/dist/knowledge-tool-defs.js";

const root = new URL("..", import.meta.url).pathname;

async function loadBridge() {
  const entry = `export * from "./bridge-client.ts"; export * from "./sase-gate.ts"; export * from "./bridge-tools.ts"; export { KNOWLEDGE_TOOL_DEFS, LOG_INVESTIGATION_TOOL_DEFS, CODE_KNOWLEDGE_OFF } from "./knowledge-tool-defs.ts";`;
  const result = await build({
    stdin: { contents: entry, resolveDir: join(root, "packages/mcp/src"), loader: "ts" },
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
    logLevel: "silent",
  });
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString("base64")}`);
}

const mod = await loadBridge();
const TOKEN = "ab".repeat(32);

function tempDir() {
  // Short: a Unix socket path must stay under 104 bytes.
  const dir = mkdtempSync(join(tmpdir(), "pgb-"));
  chmodSync(dir, 0o700);
  return dir;
}

function writePrivate(path, text) {
  writeFileSync(path, text, { mode: 0o600 });
  chmodSync(path, 0o600);
}

/** A stand-in for the app: answers hello, records calls, replies per `answer`. */
function fakeApp(dir, answer) {
  const seen = [];
  const server = createServer((socket) => {
    let buffer = "";
    let authed = false;
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      buffer += chunk;
      let i;
      while ((i = buffer.indexOf("\n")) >= 0) {
        const msg = JSON.parse(buffer.slice(0, i));
        buffer = buffer.slice(i + 1);
        seen.push(msg);
        if (!authed) {
          if (msg.t === "hello" && msg.token === TOKEN) {
            authed = true;
            socket.write(`${JSON.stringify({ t: "hello_ok", protocol: 1, app: "test" })}\n`);
          } else {
            socket.end(`${JSON.stringify({ t: "result", ok: false, error: { code: "UNAUTHORIZED", message_zh: "x", message_en: "x", retryable: false } })}\n`);
          }
          continue;
        }
        // One reply, or several lines (status lines before the result).
        for (const reply of [answer(msg)].flat()) if (reply) socket.write(`${JSON.stringify({ id: msg.id, ...reply })}\n`);
      }
    });
  });
  writePrivate(join(dir, "bridge.token"), TOKEN);
  return new Promise((resolve) => server.listen(join(dir, "bridge.sock"), () => resolve({ server, seen })));
}

function gateFile(dir, state) {
  writePrivate(join(dir, "gate-state.json"), JSON.stringify({ version: 1, phase: "open", open: true, overrideUntil: null, updatedAt: Date.now(), ranges: ["197.18.0.0/15"], targets: ["a.b:80"], ...state }));
}

// --- client ------------------------------------------------------------------------------

test("no app: APP_NOT_RUNNING (no token, token but no socket, token not private)", async () => {
  const dir = tempDir();
  try {
    await assert.rejects(mod.bridgeCall("install_package", {}, { dir }), (e) => e.code === "APP_NOT_RUNNING" && e.retryable === true);
    writePrivate(join(dir, "bridge.token"), TOKEN);
    await assert.rejects(mod.bridgeCall("install_package", {}, { dir }), (e) => e.code === "APP_NOT_RUNNING");
    chmodSync(join(dir, "bridge.token"), 0o644);
    assert.equal(mod.readBridgeToken(dir), undefined);
    writePrivate(join(dir, "bridge.token"), "short");
    assert.equal(mod.readBridgeToken(dir), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a call carries the token, the client and the reason; errors keep their shape", async () => {
  const dir = tempDir();
  const { server, seen } = await fakeApp(dir, (msg) =>
    msg.tool === "ok_tool"
      ? { t: "result", ok: true, data: { echoed: msg.args } }
      : { t: "result", ok: false, error: { code: "PERMISSION_DENIED", message_zh: "禁止", message_en: "denied", retryable: false } });
  try {
    const data = await mod.bridgeCall("ok_tool", { a: 1 }, { dir, client: "claude-code 9", reason: "check it" });
    assert.deepEqual(data, { echoed: { a: 1 } });
    // Every hello carries this process's session id: streams belong to the session that opened them.
    const { session, ...hello } = seen[0];
    assert.match(session, /^[0-9a-f-]{36}$/);
    assert.deepEqual(hello, { t: "hello", token: TOKEN, client: "claude-code 9" });
    assert.equal(seen[1].t, "call");
    assert.equal(seen[1].reason, "check it");
    await assert.rejects(mod.bridgeCall("other", {}, { dir }), (e) => {
      const json = e.toJSON();
      return e.code === "PERMISSION_DENIED" && json.error.message_zh === "禁止" && json.error.message_en === "denied" && json.error.retryable === false && typeof json.error.message === "string";
    });
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("aborting sends cancel to the app", async () => {
  const dir = tempDir();
  const { server, seen } = await fakeApp(dir, () => undefined);
  try {
    const controller = new AbortController();
    const pending = mod.bridgeCall("slow", {}, { dir, signal: controller.signal });
    await new Promise((r) => setTimeout(r, 100));
    controller.abort();
    await assert.rejects(pending, (e) => e.code === "CANCELLED");
    await new Promise((r) => setTimeout(r, 50));
    const call = seen.find((m) => m.t === "call");
    assert.ok(seen.some((m) => m.t === "cancel" && m.id === call.id), JSON.stringify(seen));
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bridge echo round trip p50/p95 (one connection per call)", async () => {
  const dir = tempDir();
  const { server } = await fakeApp(dir, (msg) => (msg.t === "echo" ? { t: "echo", data: msg.data } : undefined));
  try {
    const samples = [];
    for (let i = 0; i < 200; i++) {
      const start = process.hrtime.bigint();
      await mod.bridgeEcho({ i }, { dir });
      if (i >= 20) samples.push(Number(process.hrtime.bigint() - start) / 1e6);
    }
    samples.sort((a, b) => a - b);
    const p50 = samples[Math.floor(samples.length / 2)];
    const p95 = samples[Math.floor(samples.length * 0.95)];
    console.log(`bridge echo via MCP client: p50 ${p50.toFixed(2)} ms, p95 ${p95.toFixed(2)} ms`);
    assert.ok(p50 <= 5 && p95 <= 15, `p50 ${p50} p95 ${p95}`);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- gate --------------------------------------------------------------------------------

test("gate follows the app's fresh state file", async () => {
  const dir = tempDir();
  const never = async () => assert.fail("no probe while the app's state is fresh");
  try {
    gateFile(dir, {});
    assert.deepEqual(await mod.checkGate({ dir, probe: never }), { open: true, source: "app" });
    gateFile(dir, { phase: "blocked", open: false });
    assert.equal((await mod.checkGate({ dir, probe: never })).error.code, "SASE_REQUIRED");
    gateFile(dir, { phase: "checking", open: false });
    assert.equal((await mod.checkGate({ dir, probe: never })).error.code, "SASE_CHECKING");
    gateFile(dir, { phase: "blocked", open: false, overrideUntil: Date.now() + 60_000 });
    assert.equal((await mod.checkGate({ dir, probe: never })).open, true, "the owner's 'use anyway' reaches MCP");
    gateFile(dir, { phase: "blocked", open: false, overrideUntil: Date.now() - 1 });
    assert.equal((await mod.checkGate({ dir, probe: never })).open, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a tool call while the app is still checking waits for its decision, at most a bound", async () => {
  const dir = tempDir();
  const never = async () => assert.fail("no probe while the app's state is fresh");
  let timer;
  try {
    // SASE is connected: the round opens while the call waits, and the call goes through.
    gateFile(dir, { phase: "checking", open: false });
    timer = setTimeout(() => gateFile(dir, {}), 100);
    let started = Date.now();
    assert.deepEqual(await mod.waitForGate({ dir, probe: never }), { open: true, source: "app" });
    assert.ok(Date.now() - started < 2_000, "decided soon after the round");
    // The rounds block while the call waits: the blocked error.
    gateFile(dir, { phase: "checking", open: false });
    timer = setTimeout(() => gateFile(dir, { phase: "blocked", open: false }), 100);
    assert.equal((await mod.waitForGate({ dir, probe: never })).error.code, "SASE_REQUIRED");
    // Still checking at the bound: SASE_CHECKING, after waiting.
    gateFile(dir, { phase: "checking", open: false });
    started = Date.now();
    assert.equal((await mod.waitForGate({ dir, probe: never, waitMs: 300 })).error.code, "SASE_CHECKING");
    assert.ok(Date.now() - started >= 300, "it waited first");
  } finally {
    clearTimeout(timer);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("gate probes itself when the state file is stale, missing or not private", async () => {
  const dir = tempDir();
  try {
    let asked;
    const probe = async (targets, ranges) => {
      asked = { targets, ranges };
      return false;
    };
    // No state file and no range: nothing is set up, so nothing is checked and nothing is probed.
    assert.deepEqual(await mod.checkGate({ dir, probe }), { open: true, source: "probe" });
    assert.equal(asked, undefined);
    // Set up with no range (a config the app could not verify): the probe lets nothing through.
    gateFile(dir, { updatedAt: Date.now() - 60_000, setUp: true, ranges: [], targets: ["x.y:81"] });
    assert.equal((await mod.checkGate({ dir, probe })).error.code, "SASE_REQUIRED");
    gateFile(dir, { updatedAt: Date.now() - 60_000, ranges: ["10.0.0.0/8"], targets: ["x.y:81"] });
    assert.deepEqual(await mod.checkGate({ dir, probe: async () => true }), { open: true, source: "probe" });
    await mod.checkGate({ dir, probe });
    assert.deepEqual(asked, { targets: ["x.y:81"], ranges: ["10.0.0.0/8"] }, "the app's last ranges and targets");
    gateFile(dir, {});
    chmodSync(join(dir, "gate-state.json"), 0o644);
    assert.equal((await mod.checkGate({ dir, probe })).source, "probe", "a file others could write is ignored");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("range check matches the app's rule", () => {
  assert.equal(mod.inRange("197.18.0.1", "197.18.0.0/15"), true);
  assert.equal(mod.inRange("197.19.255.254", "197.18.0.0/15"), true);
  assert.equal(mod.inRange("197.20.0.1", "197.18.0.0/15"), false);
  assert.equal(mod.inRange("::ffff:197.18.3.4", "197.18.0.0/15"), true);
  assert.equal(mod.inRange("fd12::1", "fd00::/8"), true);
  assert.equal(mod.inRange("2001:db8::1", "fd00::/8"), false);
  assert.equal(mod.inRange("10.0.0.1", "fd00::/8"), false);
  assert.deepEqual(mod.parseTarget("http://vault-uat.example.test/ui"), { host: "vault-uat.example.test", port: 80 });
  assert.equal(mod.parseTarget("ftp://x"), undefined);
});

test("a real probe counts only addresses inside a SASE range the user saved (review F1)", async () => {
  const server = createServer(() => {});
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  try {
    // A configured target such as a local dev Vault connects with SASE off: it must not open the gate.
    assert.equal(await mod.probeOnce([`127.0.0.1:${port}`], ["197.18.0.0/15"]), false);
    assert.equal(await mod.probeOnce([`localhost:${port}`], ["197.18.0.0/15"]), false);
    assert.equal(await mod.probeOnce([`127.0.0.1:${port}`], ["127.0.0.0/8"]), true);
    assert.equal(await mod.probeOnce(["no-such-host.invalid:80"], ["127.0.0.0/8"]), false);
  } finally {
    server.close();
  }
  // Nothing listens any more: refused counts as not connected.
  assert.equal(await mod.probeOnce([`127.0.0.1:${port}`], ["127.0.0.0/8"]), false);
  assert.equal(mod.counts("10.1.2.3", ["197.18.0.0/15"]), false);
  assert.equal(mod.counts("197.18.0.9", ["197.18.0.0/15"]), true);
  assert.equal(mod.counts("197.18.0.9", []), false, "no range: no address counts");
  assert.equal(mod.DEFAULT_TARGETS, undefined, "nothing preset");
  assert.equal(mod.DEFAULT_RANGES, undefined, "nothing preset");
});

// --- manifest and tool list ---------------------------------------------------------------------

test("penguin_open is listed for the AI; recording a call's view is internal to call_method", async () => {
  const names = mod.bridgeToolDefs().map((d) => d.name);
  assert.ok(names.includes("penguin_open"));
  assert.ok(!names.includes("client_call_record"));
  const open = mod.BRIDGE_MANIFEST.tools.find((t) => t.name === "penguin_open");
  assert.equal(open.capability, "app.open_view");
  assert.equal(open.access, "read");
  assert.equal(mod.BRIDGE_MANIFEST.capabilities.find((c) => c.id === "app.open_view").default, "allow");
  const { bridgeSummaryText } = await import(`data:text/javascript;base64,${Buffer.from((await build({ entryPoints: [join(root, "packages/mcp/src/result-text.ts")], bundle: true, platform: "node", format: "esm", write: false, logLevel: "silent" })).outputFiles[0].text).toString("base64")}`);
  const line = bridgeSummaryText({ logs: [] }, { tool: "sls_logs", truncated: false, bytes: 10, openInPenguin: "penguin://open/sls?logstore=a" });
  assert.match(line, /open in Penguin: penguin:\/\/open\/sls\?logstore=a/);
  assert.doesNotMatch(bridgeSummaryText({}, { tool: "x", truncated: false, bytes: 2 }), /open in Penguin/);
});

test("every bridged tool is listed, except internal ones; write tools take a reason, read tools no longer list one", () => {
  const defs = mod.bridgeToolDefs();
  const names = defs.map((d) => d.name);
  for (const tool of mod.BRIDGE_MANIFEST.tools) {
    if (tool.mcpName === tool.name) assert.ok(names.includes(tool.name), tool.name);
    else assert.ok(!names.includes(tool.name), `${tool.name} is reached through ${tool.mcpName}`);
  }
  // Session speed Phase 2 (owner 12-01): read-only tools drop the reason schema (31 KB of repeats); a reason sent
  // anyway is still split off and audited. No description repeats the permission footer any more.
  const access = new Map(mod.BRIDGE_MANIFEST.tools.map((t) => [t.name, t.access]));
  for (const def of defs) assert.equal(def.inputSchema.properties?.reason?.type, access.get(def.name) === "write" ? "string" : undefined, def.name);
  for (const def of defs) assert.doesNotMatch(def.description, /Runs inside the Penguin app \(open it first\)/, def.name);
  assert.deepEqual(mod.splitReason({ a: 1, reason: "  why " }), { reason: "why", rest: { a: 1 } });
  assert.deepEqual(mod.splitReason({ a: 1, reason: 5 }), { rest: { a: 1 } });
  assert.equal(mod.splitReason({ reason: ` ${"r".repeat(500)} ` }).reason.length, 500);
  assert.throws(() => mod.splitReason({ reason: "r".repeat(501) }), (error) => error.code === "INVALID_ARGS" && /500/.test(error.message));
  assert.ok(!mod.BRIDGE_MANIFEST.tools.some((t) => mod.BRIDGE_MANIFEST.aiForbiddenCommands.includes(t.uiCommand)));
});

// --- the real MCP server -------------------------------------------------------------------------

function mcpServer(env, script = join(root, "packages/mcp/dist/index.js")) {
  const child = spawn(process.execPath, [script], {
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buffer = "";
  const waiting = new Map();
  const notifications = [];
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let i;
    while ((i = buffer.indexOf("\n")) >= 0) {
      const msg = JSON.parse(buffer.slice(0, i));
      buffer = buffer.slice(i + 1);
      if (msg.id === undefined) notifications.push(msg);
      else waiting.get(msg.id)?.(msg);
    }
  });
  let id = 0;
  const request = (method, params) =>
    new Promise((resolve) => {
      const n = ++id;
      waiting.set(n, resolve);
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: n, method, params })}\n`);
    });
  return {
    request,
    notifications,
    async init() {
      await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "bridge-test", version: "1.0" } });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    },
    close: () => child.kill(),
  };
}

function toolJson(response) {
  return JSON.parse(response.result.content[0].text);
}

test("MCP server: gate first, then APP_NOT_RUNNING, then forwarding to the app", async () => {
  const dir = tempDir();
  const home = join(dir, "h");
  mkdirSync(home);
  const mcp = mcpServer({ PENGUIN_BRIDGE_DIR: dir, HOME: home });
  try {
    await mcp.init();
    const list = await mcp.request("tools/list", {});
    const names = list.result.tools.map((t) => t.name);
    for (const name of ["install_package", "ai_permissions_read", "stream_read", "call_method"]) assert.ok(names.includes(name), name);
    assert.deepEqual(names.filter((name) => /delete|clear|uninstall/.test(name)), [], "the AI never deletes, clears or uninstalls (2026-11-26)");
    assert.ok(!names.includes("client_call_signed"));
    // Discovery: the index first, then entry points; every argument says what it is.
    assert.equal(names[0], "penguin_tools", "the tool index leads tools/list");
    const tierOf = new Map(mod.BRIDGE_MANIFEST.tools.map((t) => [t.name, t.tier]));
    for (const entry of ["ops_investigate", "sls_error_summary", "call_method", ...(SHIPPED_CODE_KNOWLEDGE ? ["knowledge_explore"] : [])]) {
      assert.ok(names.indexOf(entry) < names.indexOf("vault_list"), `${entry} (tier 1) is listed before tier-2 tools`);
    }
    assert.ok(names.indexOf("argocd_rollback") > names.indexOf("argocd_app"), "writes (tier 3) come after reads");
    assert.equal(tierOf.get("penguin_tools"), 0);
    const undescribed = [];
    const walk = (schema, at) => {
      for (const [key, sub] of Object.entries(schema?.properties ?? {})) {
        if (!(typeof sub.description === "string" && sub.description.length >= 8)) undescribed.push(`${at}.${key}`);
        walk(sub, `${at}.${key}`);
        if (sub.items && typeof sub.items === "object") walk(sub.items, `${at}.${key}[]`);
      }
    };
    for (const tool of list.result.tools) walk(tool.inputSchema, tool.name);
    assert.deepEqual(undescribed, [], "every input property of every listed tool has a description");
    const install = { protocol: "grpc-web", packageSpec: "@snsoft/demo-grpc-web@1.0.0", reason: "need the demo client" };

    gateFile(dir, { phase: "blocked", open: false });
    let r = await mcp.request("tools/call", { name: "install_package", arguments: install });
    assert.equal(r.result.isError, true);
    assert.equal(toolJson(r).error.code, "SASE_REQUIRED");
    r = await mcp.request("tools/call", { name: "list_packages", arguments: {} });
    assert.equal(toolJson(r).error.code, "SASE_REQUIRED", "local tools refuse too");
    r = await mcp.request("tools/call", { name: "mcp_health", arguments: {} });
    assert.notEqual(r.result.isError, true, "health stays available");

    gateFile(dir, {});
    r = await mcp.request("tools/call", { name: "install_package", arguments: install });
    assert.equal(toolJson(r).error.code, "APP_NOT_RUNNING");

    const { server, seen } = await fakeApp(dir, (msg) => ({ t: "result", ok: true, data: { tool: msg.tool, args: msg.args } }));
    try {
      r = await mcp.request("tools/call", { name: "install_package", arguments: install });
      assert.deepEqual(toolJson(r), { tool: "install_package", args: { protocol: "grpc-web", packageSpec: "@snsoft/demo-grpc-web@1.0.0" } });
      const call = seen.find((m) => m.t === "call");
      assert.equal(call.reason, "need the demo client");
      assert.equal(seen.find((m) => m.t === "hello").client, "bridge-test 1.0");
      // A signed call goes to the app as client_call_signed, never signed here.
      r = await mcp.request("tools/call", { name: "call_method", arguments: { protocol: "grpc-web", url: "http://x", body: "{}", hmac: { variable: "HMAC_A_KEY" } } });
      assert.match(toolJson(r).error.message, /only inside the Penguin app/);
    } finally {
      server.close();
    }
  } finally {
    mcp.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("MCP server for an Agent 任务 run: carries the run id, lists and serves read tools only", async () => {
  const dir = tempDir();
  const home = join(dir, "h");
  mkdirSync(home);
  const run = "run-0123456789abcdef";
  const mcp = mcpServer({ PENGUIN_BRIDGE_DIR: dir, HOME: home, PENGUIN_AGENT_RUN_ID: run });
  gateFile(dir, {});
  const { server, seen } = await fakeApp(dir, (msg) => ({ t: "result", ok: true, data: { tool: msg.tool } }));
  try {
    await mcp.init();
    const names = (await mcp.request("tools/list", {})).result.tools.map((t) => t.name);
    const access = new Map(mod.BRIDGE_MANIFEST.tools.map((t) => [t.name, t.access]));
    for (const name of names) assert.ok(access.get(name) === "read" || ["mcp_health", "penguin_login_status", "penguin_update_status", "penguin_guide"].includes(name), `${name} is listed for a run`);
    for (const name of ["install_package", "argocd_restart_pod", "call_method", "stream_read", "vault_write"]) assert.ok(!names.includes(name), name);
    for (const name of ["argocd_restart_pod", "call_method", "install_package"]) {
      const r = await mcp.request("tools/call", { name, arguments: {} });
      assert.equal(toolJson(r).error.code, "AGENT_READ_ONLY", name);
    }
    assert.ok(!seen.some((m) => m.t === "call"), "refused before reaching the app");
    const r = await mcp.request("tools/call", { name: "argocd_list_apps", arguments: { site: "DEMO", env: "UAT" } });
    assert.deepEqual(toolJson(r), { tool: "argocd_list_apps" });
    assert.equal(seen.find((m) => m.t === "hello").run, run);
  } finally {
    server.close();
    mcp.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("MCP server: code knowledge is turned off for AI clients: not listed, a call by name refused in Chinese and English", { skip: SHIPPED_CODE_KNOWLEDGE && "the shipped server has code knowledge on; tests/knowledge-mcp-tools.test.mjs covers the off state with a server built off" }, async () => {
  const dir = tempDir();
  const home = join(dir, "h");
  mkdirSync(home);
  const mcp = mcpServer({ PENGUIN_BRIDGE_DIR: dir, HOME: home });
  try {
    await mcp.init();
    const names = (await mcp.request("tools/list", {})).result.tools.map((t) => t.name);
    const codeKnowledge = new Set(mod.KNOWLEDGE_TOOL_DEFS.map((t) => t.name));
    assert.deepEqual(names.filter((name) => codeKnowledge.has(name)), [], "no code-knowledge tool is listed");
    // Folded out of tools/list (owner 12-01, sls_* covers them), still served by name (below).
    for (const { name } of mod.LOG_INVESTIGATION_TOOL_DEFS) assert.ok(!names.includes(name), `${name}: folded out of tools/list`);
    // The refusal does not depend on SASE: it comes before the gate, so connecting SASE would not change it.
    gateFile(dir, { phase: "blocked", open: false });
    for (const name of ["knowledge_explore", "knowledge_capabilities", "get_node", "knowledge.search"]) {
      const r = await mcp.request("tools/call", { name, arguments: {} });
      assert.equal(r.result.isError, true, name);
      assert.deepEqual(toolJson(r), { error: { ...mod.CODE_KNOWLEDGE_OFF, message: `${mod.CODE_KNOWLEDGE_OFF.message_zh} / ${mod.CODE_KNOWLEDGE_OFF.message_en}` } }, name);
    }
    assert.match(mod.CODE_KNOWLEDGE_OFF.message_zh, /代码知识库已关闭/);
    assert.match(mod.CODE_KNOWLEDGE_OFF.message_en, /The code knowledge base is turned off/);
    // A log-investigation tool is still served: only the gate stops it.
    let r = await mcp.request("tools/call", { name: "list_sls_targets", arguments: {} });
    assert.equal(toolJson(r).error.code, "SASE_REQUIRED");
    gateFile(dir, {});
    // Past the gate it reads the app's sites (the owner's SLS 日志; nothing preset).
    const { server } = await fakeApp(dir, (msg) => (msg.tool === "sites_list" ? { t: "result", ok: true, data: [{ key: "CP", environments: [{ env: "QAT", slsLogstores: [{ project: "qat-logs", logstore: "api-qat", region: "ap-southeast-1" }] }] }] } : undefined));
    try {
      r = await mcp.request("tools/call", { name: "list_sls_targets", arguments: {} });
      assert.notEqual(r.result.isError, true, r.result.content[0].text);
      assert.deepEqual(toolJson(r).items?.map((t) => t.targetId) ?? toolJson(r).map((t) => t.targetId), ["cp-qat-qat-logs-api-qat"]);
    } finally {
      server.close();
    }
  } finally {
    mcp.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("MCP server: environments and calls run in the app; no token passes through the MCP process", async () => {
  const dir = tempDir();
  const home = join(dir, "h");
  mkdirSync(home);
  gateFile(dir, {});
  const mcp = mcpServer({ PENGUIN_BRIDGE_DIR: dir, HOME: home });
  const environment = { protocol: "grpc", site: "CP", name: "QAT", url: "http://qat.example:9090", production: false, variables: [{ key: "TOKEN", value: "[redacted]" }], defaultHeaderNames: ["authorization"] };
  const { server, seen } = await fakeApp(dir, (msg) => {
    if (msg.tool === "resolve_environment") return { t: "result", ok: true, data: environment };
    if (msg.tool === "client_call") return { t: "result", ok: true, data: { code: 0, stdout: JSON.stringify({ statusCode: 0, body: { ok: true }, headers: {} }), stderr: "" } };
    return { t: "result", ok: false, error: { code: "UNKNOWN_TOOL", message_zh: "x", message_en: "x", retryable: false } };
  });
  try {
    await mcp.init();
    const names = (await mcp.request("tools/list", {})).result.tools.map((t) => t.name);
    for (const name of ["list_environments", "resolve_environment", "get_default_headers"]) assert.equal(names.filter((n) => n === name).length, 1, `${name} is listed once, from the app`);
    assert.ok(!names.includes("client_call") && !names.includes("client_call_production"));

    const r = await mcp.request("tools/call", { name: "call_method", arguments: { protocol: "grpc", environmentName: "qat", site: "CP", servicePath: "/a.B/C", body: "{}", headers: { reqId: "typed-1" } } });
    assert.notEqual(r.result.isError, true, r.result.content[0].text);
    const call = seen.find((m) => m.t === "call" && m.tool === "client_call");
    assert.ok(call, "the call ran in the app");
    assert.equal(call.args.environmentName, "QAT");
    assert.equal(call.args.site, "CP");
    const input = JSON.parse(call.args.input);
    assert.equal(input.url, "http://qat.example:9090");
    const sent = input.metadata; // native gRPC input: { name: value }
    assert.ok(!Object.keys(sent).some((k) => k.toLowerCase() === "authorization"), "the MCP process never adds a token");
    assert.equal(sent.reqId, "typed-1", "a typed identity header wins");
    assert.match(sent.requestId, /^penguin-/);
    assert.equal(sent["x-penguin-id"], sent.requestId, "one shared id");
    assert.equal(toolJson(r).headers["x-penguin-id"], sent["x-penguin-id"]);

    // An environment named PROD runs through the same client_call (even if an older app still marks it production).
    environment.name = "PROD";
    environment.production = true;
    const prod = await mcp.request("tools/call", { name: "call_method", arguments: { protocol: "grpc", environmentName: "prod", site: "CP", servicePath: "/a.B/C", body: "{}" } });
    assert.notEqual(prod.result.isError, true, prod.result.content[0].text);
    const calls = seen.filter((m) => m.t === "call" && m.tool.startsWith("client_call"));
    assert.deepEqual(calls.map((m) => [m.tool, m.args.environmentName]), [["client_call", "QAT"], ["client_call", "PROD"]]);
  } finally {
    server.close();
    mcp.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// Session speed P1 (2026-12-01): the app's error details reach the model, an ambiguous environment's candidates carry
// call_method's own arguments ready to send again, and a call names the entry it resolved by environmentId.
test("MCP server: an ambiguous environment answers candidates with ready call_method retries; a call pins its environmentId", async () => {
  const dir = tempDir();
  const home = join(dir, "h");
  mkdirSync(home);
  gateFile(dir, {});
  const mcp = mcpServer({ PENGUIN_BRIDGE_DIR: dir, HOME: home }, await serverFromSource(dir));
  const set = (id) => ({ environmentId: id, set: { environmentId: id }, retry: { protocol: "grpc", environmentId: id } });
  const ambiguous = { code: "AMBIGUOUS_ENVIRONMENT", message_zh: "x", message_en: "CP/UAT has 2 grpc entries and no rule picks one; pass environmentId", retryable: false, details: { candidates: [set("grpc:a"), set("grpc:b")], fix: "Retry with the environmentId of the entry you mean" } };
  const picked = { protocol: "grpc", site: "CP", name: "UAT", url: "http://uat.example:9090", environmentId: "grpc:b", picked: { environmentId: "grpc:b", why: "rule A", others: [{ environmentId: "grpc:a" }] }, variables: [], defaultHeaderNames: [] };
  const { server, seen } = await fakeApp(dir, (msg) => {
    if (msg.tool === "resolve_environment") return msg.args.environmentId ? { t: "result", ok: true, data: picked } : { t: "result", ok: false, error: ambiguous };
    if (msg.tool === "client_call") return { t: "result", ok: true, data: { code: 0, stdout: JSON.stringify({ statusCode: 0, body: {}, headers: {} }), stderr: "" } };
    return { t: "result", ok: false, error: { code: "UNKNOWN_TOOL", message_zh: "x", message_en: "x", retryable: false } };
  });
  try {
    await mcp.init();
    const args = { protocol: "grpc", environmentName: "UAT", site: "CP", servicePath: "/a.B/C", body: "{}" };
    const r = await mcp.request("tools/call", { name: "call_method", arguments: args });
    assert.equal(r.result.isError, true);
    const { error } = toolJson(r);
    assert.equal(error.code, "AMBIGUOUS_ENVIRONMENT");
    assert.equal(error.details.fix, ambiguous.details.fix);
    assert.deepEqual(error.details.candidates.map((c) => c.retry), [{ ...args, environmentId: "grpc:a" }, { ...args, environmentId: "grpc:b" }], "call_method's arguments, not resolve_environment's");
    assert.equal(error.details.retry, undefined, "two candidates: none is guessed");
    assert.ok(!seen.some((m) => m.t === "call" && m.tool === "client_call"), "nothing was sent");

    const ok = await mcp.request("tools/call", { name: "call_method", arguments: error.details.candidates[1].retry });
    assert.notEqual(ok.result.isError, true, ok.result.content[0].text);
    const call = seen.find((m) => m.t === "call" && m.tool === "client_call");
    assert.deepEqual([call.args.environmentId, call.args.site, call.args.environmentName], ["grpc:b", "CP", "UAT"], "the app is told exactly which entry");
    const answer = toolJson(ok);
    assert.equal(answer.environmentId, "grpc:b");
    assert.equal(answer.picked.why, "rule A");
  } finally {
    server.close();
    mcp.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("client_plan_call: a dry run lists the route, URL and header names, sends nothing and shows no value", async () => {
  const dir = tempDir();
  const home = join(dir, "h");
  mkdirSync(home);
  gateFile(dir, {});
  const mcp = mcpServer({ PENGUIN_BRIDGE_DIR: dir, HOME: home });
  const environment = { protocol: "grpc", site: "CP", name: "PROD-CP", url: "http://prod.example:9090/", variables: [{ key: "TOKEN", value: "[redacted]" }], defaultHeaderNames: ["x-env-tag", "authorization"] };
  const { server, seen } = await fakeApp(dir, (msg) =>
    msg.tool === "resolve_environment" ? { t: "result", ok: true, data: environment } : { t: "result", ok: false, error: { code: "UNKNOWN_TOOL", message_zh: "x", message_en: "x", retryable: false } },
  );
  try {
    await mcp.init();
    const names = (await mcp.request("tools/list", {})).result.tools.map((t) => t.name);
    assert.ok(names.includes("client_plan_call"));
    const r = await mcp.request("tools/call", {
      name: "client_plan_call",
      arguments: { protocol: "grpc", environmentName: "prod-cp", servicePath: "/a.B/C", body: "{\"x\":1}", headers: { reqId: "typed-1", "x-env-tag": "mine", Authorization: "Bearer secret-typed-value" }, hmac: { variable: "HMAC_PAY_KEY" } },
    });
    assert.notEqual(r.result.isError, true, r.result.content[0].text);
    const plan = toolJson(r);
    assert.equal(plan.sent, false);
    assert.equal(plan.url, "http://prod.example:9090/a.B/C");
    assert.equal(plan.permission, "client.call_signed");
    assert.equal("productionConfirmation" in plan, false, "no extra confirmation for a name");
    assert.deepEqual(plan.environment, { site: "CP", name: "PROD-CP" });
    assert.deepEqual(plan.problems, []);
    const by = (source) => plan.headers.filter((h) => h.source === source).map((h) => h.name);
    assert.deepEqual(by("you"), ["reqId", "x-env-tag", "Authorization"]);
    assert.deepEqual(by("auto"), ["requestId", "x-penguin-id"], "a typed identity header wins");
    assert.deepEqual(by("default"), [], "the typed x-env-tag and authorization win over the environment's");
    assert.deepEqual(by("signing"), ["x-requester-id", "x-hmac-timestamp", "x-hmac-signature"]);
    assert.deepEqual(by("transport"), ["content-type", "te", "user-agent"]);
    assert.doesNotMatch(JSON.stringify(plan), /secret-typed-value|typed-1|mine/);
    assert.ok(!seen.some((m) => m.t === "call" && m.tool !== "resolve_environment"), "only the environment is asked of the app; nothing is called");
    // What call_method would stop on comes back as problems, not as a call.
    const bad = toolJson(await mcp.request("tools/call", { name: "client_plan_call", arguments: { protocol: "grpc-web", url: "http://x", body: "{oops", hmac: { variable: "HMAC_PAY_KEY" } } }));
    assert.equal(bad.ok, false);
    assert.ok(bad.problems.some((p) => p.includes("signing")) && bad.problems.some((p) => p.includes("Invalid JSON")) && bad.problems.some((p) => p.includes("servicePath")), bad.problems.join(" | "));
  } finally {
    server.close();
    mcp.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the MCP process serves only read-only tools itself", async () => {
  const source = readFileSync(join(root, "packages/mcp/src/index.ts"), "utf8");
  for (const banned of ["invokeRpc", "nodeSidecarRunner", "readDefaultHeaders", "findEnvironment", "buildDefaultHeaders"]) assert.doesNotMatch(source, new RegExp(`\\b${banned}\\b`), banned);
  const manifest = JSON.parse(readFileSync(join(root, "packages/mcp/src/bridge-manifest.json"), "utf8"));
  const byName = new Map(manifest.tools.map((t) => [t.name, t]));
  for (const name of ["list_environments", "resolve_environment", "get_default_headers"]) assert.equal(byName.get(name)?.mcpName, name, name);
  assert.equal(byName.get("client_call")?.capability, "client.call");
  assert.equal(manifest.capabilities.find((c) => c.id === "client.call_production"), undefined, "no permission row by environment name");
});

test("the manifest the MCP server ships is the one the app generates", () => {
  const manifest = JSON.parse(readFileSync(join(root, "packages/mcp/src/bridge-manifest.json"), "utf8"));
  assert.equal(manifest.version, 1);
  assert.ok(manifest.tools.length > 0);
  for (const tool of manifest.tools) assert.ok(manifest.capabilities.some((c) => c.id === tool.capability), tool.name);
});

// --- batch 3: meta, owner-wait progress, the index of local tools ---------------------------------

test("status lines are asked for only with onStatus, reported, and never taken for the answer", async () => {
  const dir = tempDir();
  const { server, seen } = await fakeApp(dir, (msg) => [
    { t: "status", waiting: "owner" },
    { t: "status", waiting: null },
    { t: "result", ok: true, data: { done: true }, meta: { tool: msg.tool, truncated: false, bytes: 13, requestId: msg.id } },
  ]);
  try {
    const statuses = [];
    const answer = await mod.bridgeCallWithMeta("ask_tool", {}, { dir, onStatus: (w) => statuses.push(w) });
    assert.deepEqual(answer.data, { done: true });
    assert.equal(answer.meta.tool, "ask_tool");
    assert.deepEqual(statuses, [true, false]);
    assert.deepEqual(seen.find((m) => m.t === "hello").features, ["status"]);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("owner-wait progress: at once, then on a timer, growing, stopped when answered", async () => {
  const sent = [];
  const reporter = mod.ownerWaitReporter((p) => sent.push(p), 20);
  reporter.onStatus(true);
  reporter.onStatus(true); // a second status while waiting does not start a second timer
  await new Promise((r) => setTimeout(r, 70));
  reporter.onStatus(false);
  const count = sent.length;
  assert.ok(count >= 3, `${count} notifications`);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(sent.length, count, "stopped once the owner answered");
  assert.ok(sent.every((p) => p.message === mod.OWNER_WAIT_MESSAGE && p.total === 300));
  for (let i = 1; i < sent.length; i += 1) assert.ok(sent[i].progress >= sent[i - 1].progress);
  reporter.stop();
});

test("MCP server: meta in structuredContent, a summary line, progress while the owner decides, local tools in penguin_tools", async () => {
  const dir = tempDir();
  const home = join(dir, "h");
  mkdirSync(home);
  gateFile(dir, {});
  const mcp = mcpServer({ PENGUIN_BRIDGE_DIR: dir, HOME: home });
  const { server, seen } = await fakeApp(dir, (msg) => {
    const meta = { tool: msg.tool, truncated: false, bytes: 20, requestId: msg.id, nextTools: ["sls_logstores"], cache: "hit" };
    if (msg.tool === "penguin_tools") return { t: "result", ok: true, data: { note: "n", modules: [{ module: "ai", tools: [] }] }, meta };
    if (msg.tool === "sls_projects") {
      return [
        // Only to a process that asked for status lines.
        ...(seen.find((m) => m.t === "hello")?.features ? [{ t: "status", waiting: "owner" }] : []),
        { t: "result", ok: true, data: { projects: [{ name: "p1" }, { name: "p2" }] }, meta },
      ];
    }
    return { t: "result", ok: true, data: [1, 2, 3], meta };
  });
  try {
    await mcp.init();
    let r = await mcp.request("tools/call", { name: "sls_projects", arguments: {}, _meta: { progressToken: "pt-1" } });
    assert.deepEqual(toolJson(r), { projects: [{ name: "p1" }, { name: "p2" }] }, "the JSON text is the data, as before");
    assert.equal(r.result.structuredContent.meta.cache, "hit");
    assert.deepEqual(r.result.structuredContent.projects, [{ name: "p1" }, { name: "p2" }]);
    assert.match(r.result.content[1].text, /^sls_projects · projects: 2 · 20 bytes · cache hit · next: sls_logstores$/);
    const progress = mcp.notifications.filter((n) => n.method === "notifications/progress");
    assert.equal(progress.length, 1, JSON.stringify(mcp.notifications));
    assert.equal(progress[0].params.progressToken, "pt-1");
    assert.equal(progress[0].params.message, "waiting for the owner to approve in Penguin");

    r = await mcp.request("tools/call", { name: "penguin_tools", arguments: {} });
    const modules = r.result.structuredContent.modules;
    const local = modules.find((m) => m.module === "mcp");
    assert.ok(local, "the MCP process's own tools are in the index");
    const names = local.tools.map((t) => t.name);
    for (const name of ["call_method", "search_methods", "stream_read", "plan_log_investigation"]) assert.ok(names.includes(name), name);
    const codeKnowledge = new Set(mod.KNOWLEDGE_TOOL_DEFS.map((t) => t.name));
    assert.equal(names.some((name) => codeKnowledge.has(name)), SHIPPED_CODE_KNOWLEDGE, "code knowledge is in the index only while the switch is on");
    assert.equal(names.includes("knowledge_search"), SHIPPED_CODE_KNOWLEDGE, "knowledge_search");
    assert.equal(/knowledge/.test(local.purpose), SHIPPED_CODE_KNOWLEDGE, "and so is what the module says it serves");
    assert.ok(!names.includes("sls_logs"), "bridged tools stay in their own modules");
    r = await mcp.request("tools/call", { name: "penguin_tools", arguments: { module: "sls" } });
    assert.ok(!r.result.structuredContent.modules.some((m) => m.module === "mcp"), "a module filter keeps them out");
    r = await mcp.request("tools/call", { name: "penguin_tools", arguments: { query: "investigation plan" } });
    const found = r.result.structuredContent.modules.find((m) => m.module === "mcp").tools.map((t) => t.name);
    assert.ok(found.includes("plan_log_investigation") && !found.includes("call_method"), found.join(","));

    r = await mcp.request("tools/call", { name: "argocd_list_apps", arguments: { site: "CP", env: "QAT" } });
    assert.deepEqual(r.result.structuredContent.items, [1, 2, 3]);
    assert.equal(r.result.structuredContent.meta.tool, "argocd_list_apps");
  } finally {
    server.close();
    mcp.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// src/index.ts bundled as packages/mcp's build:dist does, so a test covers the source and not a stale dist.
async function serverFromSource(dir) {
  const outfile = join(dir, "index.js");
  await build({
    entryPoints: [join(root, "packages/mcp/src/index.ts")], bundle: true, platform: "node", target: "node18", format: "esm",
    outfile, external: ["better-sqlite3", "onnxruntime-node"], logLevel: "silent",
    banner: { js: 'import { createRequire as __pgvCreateRequire } from "node:module"; import { fileURLToPath as __pgvFileURLToPath } from "node:url"; import { dirname as __pgvDirname } from "node:path"; const require = __pgvCreateRequire(import.meta.url); const __filename = __pgvFileURLToPath(import.meta.url); const __dirname = __pgvDirname(__filename);' },
  });
  return outfile;
}

test("MCP server: a method in two services lists every candidate; one match (or one service parsed twice) resolves", async () => {
  const dir = tempDir();
  const home = join(dir, "h");
  // Fake installed packages under the temp HOME only.
  const pkgs = join(home, ".penguin/grpc-web/node_modules/@snsoft");
  const fakePackage = (name, files) => {
    for (const [path, text] of Object.entries({ "package.json": JSON.stringify({ name: `@snsoft/${name}`, version: "1.0.0" }), ...files })) {
      mkdirSync(join(pkgs, name, path, ".."), { recursive: true });
      writeFileSync(join(pkgs, name, path), text);
    }
  };
  fakePackage("player-grpc-web", {
    "proto/player.proto": `syntax = "proto3"; package player; message Req { string jwt = 1; } message Res {}
      service PlayerService { rpc GetPlayerProfileByJwt(Req) returns (Res); rpc GetBalance(Req) returns (Res); }
      service FrontendPlayerService { rpc GetPlayerProfileByJwt(Req) returns (Res); }`,
  });
  // No .proto, the same _connect.d.ts shipped twice: the parser yields dup.DupService twice.
  const connect = `export declare const DupService: { readonly typeName: "dup.DupService"; readonly methods: { readonly ping: { readonly name: "Ping"; readonly I: typeof PingRequest; readonly O: typeof PingResponse; readonly kind: MethodKind.Unary; }; }; };`;
  fakePackage("dup-grpc-web", { "dist/cjs/d_connect.d.ts": connect, "dist/esm/d_connect.d.ts": connect });
  gateFile(dir, {});
  const mcp = mcpServer({ PENGUIN_BRIDGE_DIR: dir, HOME: home }, await serverFromSource(dir));
  const candidates = [
    { packageName: "@snsoft/player-grpc-web", serviceName: "player.PlayerService", method: "GetPlayerProfileByJwt" },
    { packageName: "@snsoft/player-grpc-web", serviceName: "player.FrontendPlayerService", method: "GetPlayerProfileByJwt" },
  ];
  const call = (name, args) => mcp.request("tools/call", { name, arguments: { protocol: "grpc-web", ...args } });
  try {
    await mcp.init();
    const ambiguous = { methodName: "GetPlayerProfileByJwt" };
    for (const [name, args] of [
      ["describe_method", ambiguous],
      ["describe_method", { ...ambiguous, packageName: "@snsoft/player-grpc-web" }],
      ["call_method", { ...ambiguous, url: "http://x" }],
      ["compare_environments", { ...ambiguous, environmentNames: ["QAT", "UAT"] }],
    ]) {
      const r = await call(name, args);
      assert.equal(r.result.isError, true, name);
      const { error } = toolJson(r);
      assert.equal(error.code, "AMBIGUOUS_METHOD", `${name}: ${error.message}`);
      assert.deepEqual(error.details.candidates.map(({ retry: _retry, ...c }) => c), candidates, name);
      // Each candidate carries this call's arguments ready to send again, with its package and service (never a guess).
      for (const [i, c] of error.details.candidates.entries()) assert.deepEqual(c.retry, { protocol: "grpc-web", ...args, packageName: candidates[i].packageName, serviceName: candidates[i].serviceName }, name);
      assert.equal(error.details.retry, undefined, `${name}: two candidates, no single retry`);
      assert.match(error.details.fix, /packageName and serviceName/, name);
    }
    let r = await call("client_plan_call", { ...ambiguous, url: "http://x" });
    const problems = toolJson(r).problems.join("\n");
    for (const c of candidates) assert.ok(problems.includes(JSON.stringify(c)), problems);

    // packageName with no serviceName and a method only one service has: resolved, not an error.
    r = await call("describe_method", { packageName: "@snsoft/player-grpc-web", methodName: "GetBalance" });
    assert.equal(toolJson(r).service, "player.PlayerService", JSON.stringify(toolJson(r)));
    // The exact pair still resolves, even when the package's parse lists the service twice.
    r = await call("describe_method", { packageName: "@snsoft/player-grpc-web", serviceName: "player.FrontendPlayerService", ...ambiguous });
    assert.equal(toolJson(r).service, "player.FrontendPlayerService", JSON.stringify(toolJson(r)));
    r = await call("describe_method", { packageName: "@snsoft/dup-grpc-web", serviceName: "dup.DupService", methodName: "Ping" });
    assert.equal(toolJson(r).service, "dup.DupService", JSON.stringify(toolJson(r)));
  } finally {
    mcp.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// UAT 1.16.0: a missing or misnamed argument to a local client tool surfaced raw Node errors (ERR_INVALID_ARG_TYPE,
// "reading 'toLowerCase'"); a 501-character reason was accepted although every schema says maxLength 500.
test("MCP server: local tools refuse missing/misnamed arguments and an over-long reason as INVALID_ARGS", async () => {
  const dir = tempDir();
  const home = join(dir, "h");
  const pkg = join(home, ".penguin/grpc-web/node_modules/@snsoft/player-grpc-web");
  mkdirSync(join(pkg, "proto"), { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@snsoft/player-grpc-web", version: "1.0.0" }));
  writeFileSync(join(pkg, "proto/player.proto"), `syntax = "proto3"; package player; message Req {} message Res {} service PlayerService { rpc GetBalance(Req) returns (Res); }`);
  gateFile(dir, {});
  const mcp = mcpServer({ PENGUIN_BRIDGE_DIR: dir, HOME: home }, await serverFromSource(dir));
  const call = (name, args) => mcp.request("tools/call", { name, arguments: args });
  const invalid = async (name, args, ...words) => {
    const r = await call(name, args);
    assert.equal(r.result.isError, true, `${name}: ${JSON.stringify(r.result)}`);
    const { error } = toolJson(r);
    assert.equal(error.code, "INVALID_ARGS", `${name}: ${JSON.stringify(error)}`);
    for (const word of words) assert.ok(error.message.includes(word), `${name}: "${error.message}" lacks ${word}`);
    assert.doesNotMatch(error.message, /ERR_INVALID_ARG_TYPE|Cannot read properties/);
  };
  try {
    await mcp.init();
    await invalid("list_methods", { protocol: "grpc-web", package: "@snsoft/player-grpc-web" }, "packageName", "package");
    await invalid("list_methods", { packageName: "@snsoft/player-grpc-web" }, "protocol");
    await invalid("list_methods", { protocol: "soap", packageName: "@snsoft/player-grpc-web" }, "protocol");
    await invalid("describe_method", { protocol: "grpc-web", packageName: "@snsoft/player-grpc-web", serviceName: "player.PlayerService" }, "methodName");
    await invalid("describe_service", { protocol: "grpc-web", packageName: "@snsoft/player-grpc-web" }, "serviceName");
    await invalid("describe_service", { protocol: "grpc-web", serviceName: "player.PlayerService" }, "packageName");
    await invalid("search_methods", {}, "query");
    await invalid("call_method", { protocol: "grpc-web", body: "{}", url: "http://x", methodName: "GetBalance", reason: "r".repeat(501) }, "reason", "500");
    // A bridged tool: refused here, before the app is asked (none runs in this test).
    await invalid("argocd_list_apps", { site: "CP", env: "QAT", reason: "r".repeat(501) }, "reason", "500");
    // Wrong input is INVALID_ARGS, a missing record NOT_FOUND; INTERNAL only for Penguin's own bugs.
    await invalid("compare_environments", { protocol: "grpc-web", methodName: "GetBalance", environmentNames: ["QAT"] }, "two");
    await invalid("call_method", { protocol: "grpc-web", body: "{oops", url: "http://x", methodName: "GetBalance" }, "JSON");
    await invalid("call_method", { protocol: "grpc-web", methodName: "GetBalance" }, "url");
    await invalid("call_method", { protocol: "grpc-web", url: "http://x", methodName: "GetBalance", hmac: true }, "hmac");
    const notFound = async (name, args) => {
      const { error } = toolJson(await call(name, args));
      assert.equal(error.code, "NOT_FOUND", `${name}: ${JSON.stringify(error)}`);
    };
    await notFound("list_methods", { protocol: "grpc-web", packageName: "@snsoft/absent-grpc-web" });
    await notFound("describe_service", { protocol: "grpc-web", packageName: "@snsoft/player-grpc-web", serviceName: "Nope" });
    await notFound("describe_method", { protocol: "grpc-web", packageName: "@snsoft/player-grpc-web", serviceName: "player.PlayerService", methodName: "Nope" });
    await notFound("describe_method", { protocol: "grpc-web", methodName: "Nope" });
    // Valid calls still work, and describe_method still discovers package and service from methodName alone.
    let r = await call("list_methods", { protocol: "grpc-web", packageName: "@snsoft/player-grpc-web" });
    assert.equal(toolJson(r)[0].fullName, "player.PlayerService");
    r = await call("describe_method", { protocol: "grpc-web", methodName: "GetBalance" });
    assert.equal(toolJson(r).service, "player.PlayerService", JSON.stringify(toolJson(r)));
    const listed = (await mcp.request("tools/list", {})).result.tools.find((t) => t.name === "describe_method");
    assert.deepEqual(listed.inputSchema.required, ["protocol", "methodName"]);
  } finally {
    mcp.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// UAT audit 1.16.0: tools/list carried MCP annotations on a few tools only. Every tool now has them, derived in one
// place from what Penguin already knows (read / write access, local or remote module); hints only.
test("MCP server: every listed tool carries readOnly / openWorld hints derived from its access", async () => {
  const dir = tempDir();
  const home = join(dir, "h");
  mkdirSync(home);
  gateFile(dir, {});
  const mcp = mcpServer({ PENGUIN_BRIDGE_DIR: dir, HOME: home }, await serverFromSource(dir));
  try {
    await mcp.init();
    const tools = (await mcp.request("tools/list", {})).result.tools;
    const missing = tools.filter((t) => typeof t.annotations?.readOnlyHint !== "boolean" || typeof t.annotations?.openWorldHint !== "boolean").map((t) => t.name);
    assert.deepEqual(missing, []);
    const hints = (name) => tools.find((t) => t.name === name).annotations;
    assert.deepEqual([hints("argocd_app").readOnlyHint, hints("argocd_app").openWorldHint, hints("argocd_app").destructiveHint], [true, true, false]);
    assert.equal(hints("vault_write").readOnlyHint, false);
    assert.equal(hints("sites_list").openWorldHint, false);
    assert.deepEqual([hints("call_method").readOnlyHint, hints("call_method").openWorldHint], [false, true]);
    assert.deepEqual([hints("list_methods").readOnlyHint, hints("list_methods").openWorldHint], [true, false]);
    assert.equal(hints("penguin_guide").readOnlyHint, true);
    assert.equal(hints("bot_send").readOnlyHint, false, "a stub keeps its hints");
    assert.equal(hints("mcp_health").title, "Penguin MCP health", "a tool's own annotations are kept");
  } finally {
    mcp.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
