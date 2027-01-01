// Session speed Phase 2 (docs/upgrade/ai-session-speed-plan-2026-12-01.md): the first-turn tool list on demand, the
// guide in instructions and penguin_guide, and call_method's trace: true. The real MCP server (built from source)
// against the benchmark's fake Penguin app: no model, no network, invented data.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { build } from "esbuild";
import { buildServer, makeSandbox, startMcp, toolJson } from "../packages/mcp/bench/session-speed/harness.mjs";
import { startFakeApp } from "../packages/mcp/bench/session-speed/fake-app.mjs";

const root = new URL("..", import.meta.url).pathname;
const read = (path) => readFileSync(join(root, path), "utf8");
const manifest = JSON.parse(read("packages/mcp/src/bridge-manifest.json"));
const bytes = (v) => Buffer.byteLength(JSON.stringify(v), "utf8");

const box = makeSandbox();
const fake = await startFakeApp(box.dir);
const mcp = startMcp(await buildServer(box.dir), { PENGUIN_BRIDGE_DIR: box.dir, HOME: box.home });
const init = await mcp.init();
const call = async (name, args = {}) => mcp.request("tools/call", { name, arguments: args });
const list = async () => (await mcp.request("tools/list", {})).result.tools;
const first = await list();
const named = (tools, name) => tools.find((t) => t.name === name);
const appCalls = () => fake.seen.filter((m) => m.t === "call").map((m) => m.tool);

test.after(() => {
  mcp.close();
  fake.server.close();
  box.cleanup();
});

test("the first tools/list is at most 80 KB: core tools whole, the rest stubs, the 7 old log tools folded", () => {
  assert.ok(bytes({ tools: first }) <= 80 * 1024, `${bytes({ tools: first })} B`);
  for (const name of ["penguin_tools", "penguin_guide", "call_method", "sls_find", "ops_pod_triage", "ops_env_changes", "list_environments"]) {
    assert.ok(named(first, name)?.inputSchema?.properties, `${name} is listed whole`);
  }
  const stub = named(first, "argocd_events");
  assert.deepEqual(stub.inputSchema, { type: "object" }, "argocd_events is a stub");
  // The stubs a playbook leads to carry their arguments' names and types (round 3): no penguin_tools trip first.
  const pod = named(first, "argocd_pod");
  assert.deepEqual(pod.inputSchema.required, ["site", "env", "app", "pod", "namespace"]);
  assert.equal(pod.inputSchema.properties.site.type, "string");
  assert.equal(pod.inputSchema.properties.site.description, undefined, "names and types only");
  assert.deepEqual(Object.keys(named(first, "resolve_environment").inputSchema.properties).sort(), ["environmentId", "environmentName", "protocol", "site"]);
  assert.deepEqual(named(first, "penguin_open").inputSchema.required, ["module"], "a tool with many arguments lists only the required");
  assert.ok(named(first, "jenkins_image_origin").inputSchema.properties.images, "jenkins_image_origin");
  assert.ok(stub.description.length <= 100 && stub.description.length > 20, stub.description);
  assert.equal(stub.annotations.readOnlyHint, true, "a stub keeps its hints");
  for (const name of ["list_sls_targets", "plan_log_investigation", "capture_log_investigation", "list_evidence_notes", "evidence_doctor", "set_evidence_status", "repair_evidence"]) {
    assert.equal(named(first, name), undefined, `${name} is folded`);
  }
  // Every app tool is still listed (whole or stub): only the 7 old log tools left the list.
  for (const t of manifest.tools.filter((t) => t.mcpName === t.name)) assert.ok(named(first, t.name), t.name);
});

test("read-only tools carry no destructiveHint; write tools keep readOnlyHint: false", () => {
  // Counted from the live list, not a fixed number.
  const readOnly = first.filter((t) => t.annotations?.readOnlyHint === true);
  assert.ok(readOnly.length > 100, `${readOnly.length} read-only tools`);
  assert.deepEqual(readOnly.filter((t) => "destructiveHint" in t.annotations).map((t) => t.name), []);
  const writes = [
    ...manifest.tools.filter((t) => t.access === "write" && t.mcpName === t.name).map((t) => t.name),
    "call_method", "compare_environments",
  ].filter((name) => named(first, name));
  assert.ok(writes.length > 20, `${writes.length} write tools`);
  for (const name of writes) assert.equal(named(first, name).annotations?.readOnlyHint, false, name);
  assert.equal(first.length, readOnly.length + first.filter((t) => t.annotations?.readOnlyHint === false).length, "every tool says which it is");
});

test("no permission footer on any tool; reason only on write tools", async () => {
  assert.deepEqual(first.filter((t) => /Runs inside the Penguin app \(open it first\); governed by/.test(t.description)).map((t) => t.name), []);
  assert.equal(named(first, "sls_find").inputSchema.properties.reason, undefined, "a read tool");
  const write = manifest.tools.find((t) => t.access === "write" && t.mcpName === t.name && ["ops_investigate", "jenkins_builds"].every((n) => n !== t.name));
  const whole = toolJson(await call("penguin_tools", { query: write.name }));
  const entry = whole.modules.flatMap((m) => m.tools).find((t) => t.name === write.name);
  assert.equal(entry.inputSchema.properties.reason.maxLength, 500, `${write.name} keeps reason`);
});

test("instructions: the identity fields, in order, then the guide; valid JSON within Claude Code's 4,096 characters", () => {
  const raw = init.result.instructions;
  assert.ok(raw.length <= 4096, `${raw.length} characters`);
  const parsed = JSON.parse(raw);
  assert.deepEqual(Object.keys(parsed), ["capabilityHash", "sessionId", "clientConnectedAt", "guide"]);
  assert.match(parsed.capabilityHash, /^[0-9a-f]{64}$/);
  assert.equal(parsed.guide, read("packages/mcp/skills/penguin/guide.txt").trim());
  assert.deepEqual(init.result.capabilities.tools, { listChanged: true });
});

test("penguin_guide returns SKILL.md as it is, read-only and without arguments", async () => {
  const def = named(first, "penguin_guide");
  assert.deepEqual([def.annotations.readOnlyHint, def.inputSchema.properties], [true, {}]);
  const before = appCalls().length;
  const r = await call("penguin_guide");
  assert.equal(r.result.isError, undefined);
  assert.equal(r.result.content[0].text, read("packages/mcp/skills/penguin/SKILL.md"));
  assert.equal(appCalls().length, before, "served by the MCP process, not the app");
});

test("a stub or a folded tool is called by name like any other", async () => {
  const r = await call("argocd_pod", { site: "CP", env: "UAT", app: "demo-orders", pod: "demo-orders-7c9d8f6b5-x2k4p", namespace: "demo" });
  assert.equal(toolJson(r).containers[0].lastState.terminated.reason, "OOMKilled");
  const folded = toolJson(await call("list_sls_targets"));
  assert.ok(!["CAPABILITY_NOT_IMPLEMENTED", "UNKNOWN_TOOL"].includes(folded?.error?.code), JSON.stringify(folded).slice(0, 300));
});

// A client that is not told `keys` is a list sends it as text and the app refuses the call (found 2026-12-07 on
// another tool): the short listing types it, and the list goes to the app as it came.
test("vault_read_values is listed with keys as an array, and an array reaches the app", async () => {
  const listed = named(first, "vault_read_values");
  assert.equal(listed.description, "Read the values of chosen keys of one Vault secret, when the owner allows it for that site.");
  assert.deepEqual(listed.inputSchema.required, ["site", "env", "mount", "path", "keys"]);
  assert.deepEqual(Object.keys(listed.inputSchema.properties).sort(), ["env", "keys", "mount", "path", "site"], "the required arguments only");
  assert.deepEqual(listed.inputSchema.properties.keys, { type: "array", items: { type: "string" } });
  assert.deepEqual(listed.inputSchema.properties.path, { type: "string" }, "names and types only");
  assert.equal(listed.annotations.readOnlyHint, false, "a write tool: never listed for an Agent 任务 run");
  const before = fake.seen.length;
  const r = await call("vault_read_values", { site: "CP", env: "UAT", mount: "secret", path: "auth/uat", keys: ["A", "B"], reason: "check that a list stays a list" });
  assert.equal(r.result.isError, undefined);
  const sent = fake.seen.slice(before).find((m) => m.t === "call" && m.tool === "vault_read_values");
  assert.deepEqual(sent.args, { site: "CP", env: "UAT", mount: "secret", path: "auth/uat", keys: ["A", "B"] }, "keys arrive as the list; reason is not an argument");
  assert.equal(sent.reason, "check that a list stays a list");
});

test("penguin_tools(module) hands out whole definitions, lists them whole from then on, and says so (list_changed)", async () => {
  const plain = toolJson(await call("penguin_tools"));
  assert.ok(plain.modules.flatMap((m) => m.tools).every((t) => t.inputSchema === undefined), "no filter: the index stays short");
  assert.match(plain.note ?? "", /./);
  const notified = () => mcp.notifications.filter((n) => n.method === "notifications/tools/list_changed").length;
  const before = notified();
  const argocd = toolJson(await call("penguin_tools", { module: "argocd" }));
  const pod = argocd.modules[0].tools.find((t) => t.name === "argocd_pod");
  assert.equal(pod.inputSchema.properties.pod.type, "string");
  assert.equal(pod.description, manifest.tools.find((t) => t.name === "argocd_pod").description);
  assert.equal(argocd.modules[0].tools.find((t) => t.name === "argocd_app").inputSchema, undefined, "a core tool is already whole in tools/list");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(notified(), before + 1, "one list_changed");
  const after = await list();
  assert.deepEqual(named(after, "argocd_pod").inputSchema, pod.inputSchema);
  assert.deepEqual(named(after, "vault_read").inputSchema, { type: "object" }, "other modules stay stubs");
  // Asked again: the definitions again (a client that ignores list_changed still lists the stub), no new notice.
  const again = toolJson(await call("penguin_tools", { module: "argocd" }));
  assert.ok(again.modules[0].tools.find((t) => t.name === "argocd_pod").inputSchema);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(notified(), before + 1);
});

test("trace: an empty header is said before anything is sent", async () => {
  const before = appCalls();
  const sent = fake.world.callSeq;
  let r = await call("call_method", { protocol: "grpc", packageName: "@snsoft/demo-player-grpc", serviceName: "demo.player.PlayerService", methodName: "GetBalance", environmentName: "UAT", site: "BX", body: "{}", trace: true });
  assert.equal(toolJson(r).error.code, "EMPTY_HEADER", JSON.stringify(toolJson(r)));
  assert.match(toolJson(r).error.message, /authorization .*TOKEN/);
  r = await call("call_method", { protocol: "grpc", packageName: "@snsoft/demo-player-grpc", serviceName: "demo.player.PlayerService", methodName: "GetBalance", environmentName: "QAT", site: "BX", body: "{}", headers: { "platform-id": " " }, trace: true });
  assert.equal(toolJson(r).error.details.candidates[0].header, "platform-id");
  // The environment's empty TOKEN is refused by the app (refuseEmptyHeaders); the typed empty header never leaves here.
  assert.deepEqual(appCalls().slice(before.length).filter((t) => t === "client_call"), ["client_call"]);
  assert.equal(fake.world.callSeq, sent, "nothing was sent");
  r = await call("call_method", { protocol: "grpc", packageName: "@snsoft/demo-player-grpc", serviceName: "demo.player.PlayerService", methodName: "GetBalance", url: "qat.bx.example.test:443", body: "{}", trace: true });
  assert.equal(toolJson(r).error.code, "INVALID_ARGS");
});

test("trace: a lookup that fails still answers the call once, with retryLogs for the logs only", async () => {
  const before = appCalls().length;
  const r = await call("call_method", { protocol: "grpc", packageName: "@snsoft/demo-player-grpc", serviceName: "demo.player.PlayerService", methodName: "GetBalance", environmentName: "UAT", site: "BX", body: "{}", headers: { authorization: "Bearer typed-not-real" }, trace: true });
  const j = toolJson(r);
  assert.equal(r.result.isError, undefined);
  assert.equal(j.status, "OK");
  assert.deepEqual(j.businessStatus, { state: "failed", field: "status", value: "STATUS_INTERNAL_ERROR", message: "profile service unavailable" });
  assert.equal(j.trace.state, "failed");
  assert.equal(j.trace.error.code, "NOT_FOUND");
  assert.deepEqual(Object.keys(j.trace.retryLogs.args), ["site", "env", "id", "from", "to"]);
  assert.equal(j.trace.retryLogs.tool, "sls_find");
  assert.equal(j.trace.retryLogs.args.id, j.headers["x-penguin-id"]);
  assert.deepEqual(appCalls().slice(before).filter((t) => t === "client_call"), ["client_call"], "sent once");
});

test("businessStatus: transport OK is not success when the body's own status failed", async () => {
  const out = await build({ entryPoints: [join(root, "packages/mcp/src/call-trace.ts")], bundle: true, platform: "node", format: "esm", write: false, logLevel: "silent" });
  const { businessStatus } = await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString("base64")}`);
  const state = (body) => businessStatus(JSON.stringify(body)).state;
  assert.equal(state({ status: "STATUS_INTERNAL_ERROR", message: "x" }), "failed");
  assert.equal(state({ status: "STATUS_OK", data: {} }), "ok");
  assert.equal(state({ status: { code: "STATUS_PERMISSION_DENIED", message: "no" } }), "failed");
  assert.equal(businessStatus(JSON.stringify({ status: { code: "STATUS_PERMISSION_DENIED", message: "no" } })).field, "status.code");
  assert.equal(state({ success: false, msg: "bad" }), "failed");
  assert.equal(state({ success: true }), "ok");
  assert.equal(state({ code: 0, data: 1 }), "ok");
  assert.equal(state({ code: 1001, message: "limit" }), "failed");
  assert.equal(state({ code: 1001 }), "unknown", "a bare number may be data");
  assert.equal(state({ balance: 10 }), "unknown");
  assert.equal(businessStatus("not json").state, "unknown");
  assert.equal(businessStatus("").state, "unknown");
});
