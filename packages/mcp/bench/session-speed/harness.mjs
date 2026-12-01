// Session-speed replay benchmark (docs/upgrade/ai-session-speed-plan-2026-12-01.md, Phase 0). Runs the real MCP
// server (built from packages/mcp/src) over stdio against the fake app in fake-app.mjs. No model, no network: every
// path lives under a temp dir that is removed afterwards.
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { startFakeApp, makeWorld, TOKEN } from "./fake-app.mjs";

const root = new URL("../../../../", import.meta.url).pathname;
const bytes = (v) => Buffer.byteLength(typeof v === "string" ? v : JSON.stringify(v), "utf8");
const BANNER = 'import { createRequire as __pgvCreateRequire } from "node:module"; import { fileURLToPath as __pgvFileURLToPath } from "node:url"; import { dirname as __pgvDirname } from "node:path"; const require = __pgvCreateRequire(import.meta.url); const __filename = __pgvFileURLToPath(import.meta.url); const __dirname = __pgvDirname(__filename);';

/** The MCP server from source, optionally with `patch(source)` applied to index.ts (the guide check uses it). */
export async function buildServer(outDir, patch) {
  const outfile = join(outDir, "index.js");
  const plugins = patch
    ? [{ name: "patch-index", setup(b) { b.onLoad({ filter: /packages\/mcp\/src\/index\.ts$/ }, async (args) => ({ contents: patch(await import("node:fs/promises").then((fs) => fs.readFile(args.path, "utf8"))), loader: "ts" })); } }]
    : [];
  await build({ entryPoints: [join(root, "packages/mcp/src/index.ts")], bundle: true, platform: "node", target: "node18", format: "esm", outfile, external: ["better-sqlite3", "onnxruntime-node"], logLevel: "silent", banner: { js: BANNER }, plugins });
  return outfile;
}

/** packages/mcp/src/bridge-client.ts as a module, for the per-call connection cost. */
export async function loadBridgeClient() {
  const out = await build({ stdin: { contents: 'export * from "./bridge-client.ts";', resolveDir: join(root, "packages/mcp/src"), loader: "ts" }, bundle: true, platform: "node", format: "esm", write: false, logLevel: "silent" });
  return import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString("base64")}`);
}

/** A temp HOME with one invented grpc package (the same method in two services) and an open SASE gate. */
export function makeSandbox() {
  const dir = mkdtempSync(join(tmpdir(), "pgs-")); // short: a socket path stays under 104 bytes
  chmodSync(dir, 0o700);
  const home = join(dir, "h");
  const pkg = join(home, ".penguin/grpc/node_modules/@snsoft/demo-player-grpc");
  mkdirSync(join(pkg, "proto"), { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@snsoft/demo-player-grpc", version: "1.0.0" }));
  writeFileSync(join(pkg, "proto/player.proto"), `syntax = "proto3"; package demo.player; message Req { string jwt = 1; } message Res { string status = 1; }
    service PlayerService { rpc GetPlayerProfileByJwt(Req) returns (Res); rpc GetBalance(Req) returns (Res); }
    service FrontendPlayerService { rpc GetPlayerProfileByJwt(Req) returns (Res); }`);
  writeFileSync(join(dir, "gate-state.json"), JSON.stringify({ version: 1, phase: "open", open: true, overrideUntil: null, updatedAt: Date.now(), ranges: ["197.18.0.0/15"], targets: ["a.b:80"] }), { mode: 0o600 });
  return { dir, home, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** The MCP server over stdio, as an AI client talks to it. */
export function startMcp(script, env) {
  const child = spawn(process.execPath, [script], { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });
  let buffer = "";
  const waiting = new Map();
  const notifications = [];
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    for (let i = buffer.indexOf("\n"); i >= 0; i = buffer.indexOf("\n")) {
      const msg = JSON.parse(buffer.slice(0, i));
      buffer = buffer.slice(i + 1);
      if (msg.id !== undefined) waiting.get(msg.id)?.(msg);
      else notifications.push(msg);
    }
  });
  let id = 0;
  const request = (method, params) => new Promise((resolve) => { const n = ++id; waiting.set(n, resolve); child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: n, method, params })}\n`); });
  return {
    request,
    notifications,
    async init() {
      const r = await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "session-speed-bench", version: "1.0" } });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
      return r;
    },
    close: () => child.kill(),
  };
}

// --- (a) the first-turn tool surface ----------------------------------------------------------------------------

const FOOTER = /\s?Runs inside the Penguin app \(open it first\); governed by Penguin's AI permissions \([^)]*\)\.$/;
/** The 7 log-investigation tools the plan folds away (decision 3, 12-01): sls_* covers them. */
export const LEGACY_LOG_TOOLS = ["list_sls_targets", "plan_log_investigation", "capture_log_investigation", "list_evidence_notes", "evidence_doctor", "set_evidence_status", "repair_evidence"];

export function measureSurface(initialize, tools) {
  const instructions = initialize.result.instructions ?? "";
  const per = tools.map((t) => {
    const reason = t.inputSchema?.properties?.reason;
    const footer = FOOTER.exec(t.description ?? "")?.[0] ?? "";
    return { name: t.name, total: bytes(t), name_b: bytes(t.name), description: bytes(t.description ?? ""), schema: bytes(t.inputSchema ?? {}), annotations: bytes(t.annotations ?? {}), footer: bytes(footer), reason: reason ? bytes(`"reason":${JSON.stringify(reason)},`) : 0 };
  });
  const sum = (k, list = per) => list.reduce((n, p) => n + p[k], 0);
  const legacy = per.filter((p) => LEGACY_LOG_TOOLS.includes(p.name));
  return {
    tools: tools.length,
    toolsListBytes: bytes({ tools }),
    instructionsBytes: bytes(instructions),
    namesBytes: sum("name_b"),
    descriptionsBytes: sum("description"),
    schemasBytes: sum("schema"),
    annotationsBytes: sum("annotations"),
    footerTools: per.filter((p) => p.footer > 0).length,
    footerBytes: sum("footer"),
    reasonTools: per.filter((p) => p.reason > 0).length,
    reasonBytes: sum("reason"),
    legacyLogTools: legacy.length,
    legacyLogBytes: sum("total", legacy),
    largest: [...per].sort((a, b) => b.total - a.total).slice(0, 5).map((p) => ({ name: p.name, bytes: p.total })),
  };
}

// --- (b) local latency -------------------------------------------------------------------------------------------

export function pct(values) {
  const v = [...values].sort((a, b) => a - b);
  const p = (q) => +v[Math.round((v.length - 1) * q)].toFixed(2);
  return { n: v.length, p50: p(0.5), p95: p(0.95), max: +v.at(-1).toFixed(2) };
}

/** Representative tools: local ones (no bridge) and bridged reads (one bridge round-trip each, the fake answers). */
export const LATENCY_TOOLS = [
  ["mcp_health", {}],
  ["list_packages", { protocol: "grpc" }],
  ["search_methods", { query: "profile" }],
  ["sites_list", {}],
  ["list_environments", { protocol: "grpc", site: "CP" }],
  ["ai_permissions_read", {}],
  ["sls_find", { site: "CP", env: "QAT", id: "rq-none", from: 1_764_547_000, to: 1_764_547_900 }],
  ["argocd_app", { site: "CP", env: "UAT", app: "demo-orders" }],
  ["jenkins_builds", { job: "DEMO/orders-deploy", page_choices: true }],
  ["call_method", { protocol: "grpc", packageName: "@snsoft/demo-player-grpc", serviceName: "demo.player.PlayerService", methodName: "GetBalance", environmentName: "QAT", site: "BX", body: "{}" }],
];

export async function measureLatency(mcp, fake, iterations) {
  const out = {};
  for (const [name, args] of LATENCY_TOOLS) {
    for (let i = 0; i < Math.min(10, iterations); i++) await mcp.request("tools/call", { name, arguments: args });
    const before = fake.seen.filter((m) => m.t === "call").length;
    const ms = [];
    for (let i = 0; i < iterations; i++) {
      const t = performance.now();
      const r = await mcp.request("tools/call", { name, arguments: args });
      ms.push(performance.now() - t);
      if (r.result?.isError) throw new Error(`${name}: ${r.result.content[0].text.slice(0, 300)}`);
    }
    const bridgeCalls = (fake.seen.filter((m) => m.t === "call").length - before) / iterations;
    out[name] = { ...pct(ms), bridgeCallsPerToolCall: bridgeCalls };
  }
  return out;
}

/** bridge-client.ts opens a socket and says hello for every request; the alternative is one held connection. */
export async function measureBridgeConnection(client, dir, iterations) {
  for (let i = 0; i < 20; i++) await client.bridgeEcho({ x: 1 }, { dir });
  const fresh = [];
  for (let i = 0; i < iterations; i++) {
    const t = performance.now();
    await client.bridgeEcho({ x: 1 }, { dir });
    fresh.push(performance.now() - t);
  }
  // The same echo over one connection that said hello once.
  const socket = createConnection({ path: join(dir, "bridge.sock") });
  socket.setEncoding("utf8");
  let buffer = "";
  let waiter;
  socket.on("data", (c) => {
    buffer += c;
    for (let i = buffer.indexOf("\n"); i >= 0; i = buffer.indexOf("\n")) {
      const line = buffer.slice(0, i);
      buffer = buffer.slice(i + 1);
      waiter?.(JSON.parse(line));
    }
  });
  const next = () => new Promise((r) => { waiter = r; });
  await new Promise((r) => socket.once("connect", r));
  socket.write(`${JSON.stringify({ t: "hello", token: TOKEN, client: "bench", session: "00000000-0000-4000-8000-000000000000" })}\n`);
  await next();
  const held = [];
  for (let i = 0; i < iterations + 20; i++) {
    const t = performance.now();
    socket.write(`${JSON.stringify({ t: "echo", id: `e${i}`, data: { x: 1 } })}\n`);
    await next();
    if (i >= 20) held.push(performance.now() - t);
  }
  socket.destroy();
  const a = pct(fresh);
  const b = pct(held);
  return { perCallConnect: a, heldConnection: b, handshakeOverheadP50Ms: +(a.p50 - b.p50).toFixed(2) };
}

// --- (c) scenarios -----------------------------------------------------------------------------------------------

const textOf = (r) => (r.result?.content ?? []).map((c) => c.text).join("\n");
export const toolJson = (r) => JSON.parse(r.result.content[0].text);

/** Runs one path: each step's call, whether the answer is what the step says it is today, and its cost. */
export async function runPath(mcp, fake, steps, ctx) {
  const out = { calls: 0, deadEnds: 0, selfCorrecting: 0, resultBytes: 0, textBytes: 0, argBytes: 0, ms: 0, bridgeCalls: 0, waitS: 0, steps: [], unexpected: [] };
  for (const step of steps) {
    if (step.advance) {
      fake.world.now += step.advance;
      out.waitS += step.advance;
    }
    const args = typeof step.args === "function" ? step.args(ctx) : step.args;
    const before = fake.seen.filter((m) => m.t === "call").length;
    const t = performance.now();
    const r = await mcp.request("tools/call", { name: step.tool, arguments: args });
    const ms = performance.now() - t;
    const isError = r.result?.isError === true;
    const json = (() => { try { return toolJson(r); } catch { return null; } })();
    const holds = step.is ? step.is(json, textOf(r), isError) : !isError;
    if (!holds) out.unexpected.push(`${step.tool}: expected ${step.expect}, got ${textOf(r).slice(0, 400)}`);
    step.save?.(json, ctx);
    out.calls += 1;
    out.deadEnds += step.expect === "deadEnd" ? 1 : 0;
    out.selfCorrecting += step.expect === "selfCorrecting" ? 1 : 0;
    out.resultBytes += bytes(r.result ?? r);
    out.textBytes += bytes(textOf(r));
    out.argBytes += bytes(args);
    out.ms += ms;
    out.bridgeCalls += fake.seen.filter((m) => m.t === "call").length - before;
    out.steps.push({ tool: step.tool, expect: step.expect, ms: +ms.toFixed(2), resultBytes: bytes(r.result ?? r), ...(step.note ? { note: step.note } : {}) });
    ctx.last = { tool: step.tool, json, text: textOf(r), isError };
    ctx.answers.push(ctx.last);
  }
  out.ms = +out.ms.toFixed(2);
  return out;
}

/** One scenario on a fresh world: the naive path and today's shortest working path (null when none exists). */
export async function runScenario(mcp, fake, scenario) {
  const paths = {};
  for (const kind of ["naive", "shortest"]) {
    if (!scenario[kind]) { paths[kind] = null; continue; }
    Object.assign(fake.world, makeWorld());
    scenario.seed?.(fake.world);
    const ctx = { answers: [] };
    paths[kind] = await runPath(mcp, fake, scenario[kind], ctx);
    paths[kind].ctx = ctx;
    // Probes read what a target checks after the naive path, on its world; they never count as calls.
    if (kind === "naive" && scenario.probe) {
      const probeCtx = { answers: [] };
      paths.probe = await runPath(mcp, fake, scenario.probe, probeCtx);
      paths.probe.ctx = probeCtx;
    }
  }
  const best = paths.shortest ?? paths.naive;
  const summary = {
    id: scenario.id,
    title: scenario.title,
    works: paths.shortest !== null && paths.shortest.unexpected.length === 0,
    callsToday: paths.shortest?.calls ?? null,
    naiveCalls: paths.naive.calls,
    deadEnds: paths.naive.deadEnds,
    selfCorrecting: paths.naive.selfCorrecting,
    resultBytes: best.resultBytes,
    textBytes: best.textBytes,
    ms: best.ms,
    bridgeCalls: best.bridgeCalls,
    waitS: best.waitS,
  };
  const targets = scenario.targets.map((t) => ({ id: t.id, phase: t.phase, desc: t.desc, pass: Boolean(t.check(summary, paths)) }));
  const unexpected = [...paths.naive.unexpected, ...(paths.shortest?.unexpected ?? []), ...(paths.probe?.unexpected ?? [])];
  for (const p of Object.values(paths)) if (p) delete p.ctx;
  return { summary, targets, unexpected, paths };
}

/** Everything the benchmark measures, in one run. `iterations` sets the latency samples. */
export async function runBenchmark({ iterations = 200, scenarios }) {
  const box = makeSandbox();
  const fake = await startFakeApp(box.dir);
  const script = await buildServer(box.dir);
  const mcp = startMcp(script, { PENGUIN_BRIDGE_DIR: box.dir, HOME: box.home });
  try {
    const t = performance.now();
    const initialize = await mcp.init();
    const initMs = performance.now() - t;
    const t2 = performance.now();
    const list = await mcp.request("tools/list", {});
    const listMs = performance.now() - t2;
    const surface = { ...measureSurface(initialize, list.result.tools), initializeMs: +initMs.toFixed(1), toolsListMs: +listMs.toFixed(1) };
    const client = await loadBridgeClient();
    const connection = await measureBridgeConnection(client, box.dir, iterations);
    const latency = await measureLatency(mcp, fake, iterations);
    const results = [];
    for (const s of scenarios) results.push(await runScenario(mcp, fake, s));
    return { surface, connection, latency, scenarios: results };
  } finally {
    mcp.close();
    fake.server.close();
    box.cleanup();
  }
}
