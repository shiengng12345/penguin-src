#!/usr/bin/env node
// 发版前多模型回放 (docs/upgrade/ai-session-speed-plan-2026-12-01.md, 怎么量 / Phase 3): real AI CLIs, headless, ask
// each of the 12 replay jobs as a user would ("用 Penguin …") against the BUILT MCP server (packages/mcp/dist) wired to
// the benchmark's fake app. Never the real Penguin app: each CLI sees only one MCP server, launched through tap.mjs with
// a sandbox HOME and the fake bridge dir (see `isolation` in the results). Costs real model tokens.
//   node scripts/with-temp-sandbox.mjs node packages/mcp/bench/session-speed/live/run.mjs [--client claude,codex] [--scenario grafana-alerts,...]
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { makeSandbox, startMcp } from "../harness.mjs";
import { startFakeApp, makeWorld, T0 } from "../fake-app.mjs";
import { SCENARIOS } from "../scenarios.mjs";
import { PROMPTS } from "./prompts.mjs";

const here = new URL(".", import.meta.url).pathname;
const DIST = new URL("../../../dist/index.js", import.meta.url).pathname;
const TAP = join(here, "tap.mjs");
const REAL_HOME = userInfo().homedir; // the CLIs' own login lives here; the MCP server never sees it
const TIMEOUT_MS = 180_000;
const MAX_TURNS = 15;
const SIM_WAIT_S = 60;
const STORY_AGO_S = 3 * 3600; // the story's last event (the crash, t0 + 2399) is then ~20 min before now

// --- parsing (exported for live.test.mjs) -------------------------------------------------------------------------

/** The last line of the answer asks something (a question back, or an offer that waits on the user). */
export const askedBack = (text) => /[?？]/.test(String(text ?? "").trim().split("\n").filter((l) => l.trim()).at(-1) ?? "");

const inputOf = (u) => (u ? (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) : null);

/** claude -p --output-format stream-json --verbose */
export function parseClaude(events) {
  const init = events.find((e) => e.type === "system" && e.subtype === "init");
  const first = events.find((e) => e.type === "assistant");
  const result = events.find((e) => e.type === "result");
  return {
    model: init?.model ?? null,
    text: result?.result ?? "",
    turns: result?.num_turns ?? null,
    firstTurnInputTokens: inputOf(first?.message?.usage),
    totalInputTokens: inputOf(result?.usage),
    costUsd: result?.total_cost_usd ?? null,
    error: result?.is_error ? result.subtype : null,
  };
}

/** Why a claude init event is not isolated (null: only the fake-wired penguin server, only its tools). */
export function claudeBreach(init) {
  const servers = init?.mcp_servers ?? [];
  if (servers.length !== 1 || servers[0].name !== "penguin") return `MCP servers: ${servers.map((s) => s.name).join(", ") || "none"}`;
  if (servers[0].status !== "connected") return `penguin server ${servers[0].status}`;
  const other = (init.tools ?? []).filter((t) => !t.startsWith("mcp__penguin__"));
  return other.length ? `other tools: ${other.join(", ")}` : null;
}

/** codex exec --json */
export function parseCodex(events) {
  const items = events.filter((e) => e.type === "item.completed").map((e) => e.item ?? {});
  const usage = events.filter((e) => e.type === "turn.completed").map((e) => e.usage).at(-1);
  return {
    model: null,
    text: items.filter((i) => i.type === "agent_message").map((i) => i.text).at(-1) ?? "",
    turns: null,
    firstTurnInputTokens: null, // codex reports one total per user turn, not per model request
    totalInputTokens: usage?.input_tokens ?? null,
    costUsd: null,
    error: events.find((e) => e.type === "turn.failed")?.error?.message ?? events.find((e) => e.type === "error")?.message ?? null,
  };
}

/** A codex event that used anything but the penguin server's tools. */
export function codexBreach(event) {
  const i = event.item;
  if (!i || !["item.started", "item.completed"].includes(event.type)) return null;
  if (["command_execution", "web_search", "file_change"].includes(i.type)) return `used ${i.type}`;
  if (i.type === "mcp_tool_call" && i.server !== "penguin") return `MCP server ${i.server}`;
  return null;
}

// --- clients ------------------------------------------------------------------------------------------------------

const cliEnv = () => {
  const env = { ...process.env, HOME: REAL_HOME };
  for (const k of Object.keys(env)) if (/^(CLAUDE|CODEX_COMPANION|MCP_|PENGUIN_)/.test(k)) delete env[k]; // no parent-session or Penguin wiring leaks in
  return env;
};

export const CLIENTS = {
  claude: {
    bin: join(REAL_HOME, ".local/bin/claude"),
    isolation: "--mcp-config <temp file with only penguin → tap.mjs> --strict-mcp-config, --tools \"\" (no built-in tools), --setting-sources project in an empty cwd (no user hooks/plugins), --allowedTools = every penguin tool (the app is the fake, so writes and call_method are safe); the init event must list exactly one MCP server (penguin, connected) and only mcp__penguin__* tools or the run is killed",
    args({ prompt, mcpConfig, allowed }) {
      return ["-p", prompt, "--output-format", "stream-json", "--verbose", "--mcp-config", mcpConfig, "--strict-mcp-config", "--tools", "", "--setting-sources", "project",
        "--allowedTools", allowed.map((n) => `mcp__penguin__${n}`).join(","), "--max-turns", String(MAX_TURNS), "--no-session-persistence", "--disable-slash-commands"];
    },
    parse: parseClaude,
    breach: (e) => (e.type === "system" && e.subtype === "init" ? claudeBreach(e) : null),
    // After the run: a run without an init event proves nothing, so it is not isolated either.
    verify: (events) => claudeBreach(events.find((e) => e.type === "system" && e.subtype === "init")),
    servers: (events) => events.find((e) => e.type === "system" && e.subtype === "init")?.mcp_servers?.map((s) => `${s.name}:${s.status}`) ?? null,
  },
  codex: {
    bin: join(REAL_HOME, ".local/bin/codex"),
    isolation: "--ignore-user-config (the user's config.toml and its penguin server are not loaded; auth still from CODEX_HOME), mcp_servers.penguin set by -c to tap.mjs with enabled_tools = every penguin tool and default_tools_approval_mode = approve (the app is the fake: writes and call_method are safe; approval_policy never would refuse them), shell/apps/plugins/browser/computer-use/web-search off, --ephemeral; any shell, web or non-penguin MCP item kills the run",
    args({ prompt, tapArgs, allowed, cwd }) {
      const c = (k, v) => ["-c", `${k}=${JSON.stringify(v)}`];
      const off = ["shell_tool", "apps", "plugins", "browser_use", "browser_use_external", "computer_use", "image_generation", "multi_agent", "memories", "hooks", "sleep_tool", "tool_suggest"];
      return ["exec", "--json", "--ephemeral", "--skip-git-repo-check", "--ignore-user-config", "--ignore-rules", "-s", "read-only", "-C", cwd,
        ...c("approval_policy", "never"), ...c("web_search", "disabled"),
        ...c("mcp_servers.penguin.command", process.execPath), ...c("mcp_servers.penguin.args", tapArgs), ...c("mcp_servers.penguin.enabled_tools", allowed), ...c("mcp_servers.penguin.default_tools_approval_mode", "approve"),
        ...off.flatMap((f) => ["--disable", f]), prompt];
    },
    parse: parseCodex,
    breach: codexBreach,
  },
  gemini: { bin: null, unsupported: "gemini CLI is not installed on this machine" },
};

function runCli(bin, args, cwd, breach) {
  return new Promise((resolve) => {
    const t = performance.now();
    const child = spawn(bin, args, { cwd, env: cliEnv(), stdio: ["ignore", "pipe", "pipe"] });
    const events = [];
    let stderr = "";
    let broke = null;
    let buffer = "";
    const kill = () => { child.kill("SIGTERM"); setTimeout(() => child.kill("SIGKILL"), 5000).unref(); };
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; kill(); }, TIMEOUT_MS);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      for (let i = buffer.indexOf("\n"); i >= 0; i = buffer.indexOf("\n")) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 1);
        let e;
        try { e = JSON.parse(line); } catch { continue; }
        events.push(e);
        const why = breach(e);
        if (why && !broke) { broke = why; kill(); }
      }
    });
    child.stderr.on("data", (c) => { stderr += c; });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ events, code, timedOut, broke, stderr: stderr.slice(-2000), wallS: +((performance.now() - t) / 1000).toFixed(1) });
    });
  });
}

/** Every replay job: the benchmark's scenarios, then the prompts that replay one of their worlds under another id. */
export const JOB_IDS = [...SCENARIOS.map((s) => s.id), ...Object.keys(PROMPTS).filter((k) => !SCENARIOS.some((s) => s.id === k))];
/** The benchmark scenario whose world (seed, fake answers) a job runs in. */
export const worldOf = (id) => SCENARIOS.find((s) => s.id === (PROMPTS[id]?.world ?? id));

// --- one job ------------------------------------------------------------------------------------------------------

const readJsonl = (path) => (existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

/** A fresh world for the job, moved to the real clock (the model picks time windows from today's date): the logs to
 * now, the story (deploys, the crash, the alert) to end STORY_AGO_S before now, so the last 24 h / 1 h hold it. */
export function resetWorld(world, scenario, nowS = Math.floor(Date.now() / 1000)) {
  Object.assign(world, makeWorld());
  scenario.seed?.(world);
  const shift = nowS - T0;
  world.now += shift;
  world.t0 = nowS - STORY_AGO_S;
  for (const l of world.logs) { l.time += shift; l.ingestAt += shift; }
}

async function runJob({ name, client, scenario, box, fake, allowed, sim }) {
  const job = PROMPTS[scenario.id];
  const tapLog = join(box.dir, `tap-${name}-${scenario.id}.jsonl`);
  const tapArgs = [TAP, DIST, tapLog, box.dir, box.home];
  const mcpConfig = join(box.dir, `mcp-${name}-${scenario.id}.json`);
  writeFileSync(mcpConfig, JSON.stringify({ mcpServers: { penguin: { type: "stdio", command: process.execPath, args: tapArgs, env: {} } } }));
  const cwd = join(box.dir, "cwd");
  mkdirSync(cwd, { recursive: true });

  resetWorld(fake.world, scenario);
  sim.sls = 0;
  sim.waitS = 0;
  const seenFrom = fake.seen.length;
  const run = await runCli(client.bin, client.args({ prompt: job.prompt, mcpConfig, tapArgs, allowed, cwd }), cwd, client.breach);
  const parsed = client.parse(run.events);

  const tap = readJsonl(tapLog);
  const tapEnv = tap.find((e) => e.t === "env")?.env;
  const calls = tap.filter((e) => e.t === "call");
  const seen = fake.seen.slice(seenFrom);
  const bridge = seen.filter((m) => m.t === "call").map((m) => ({ tool: m.tool, args: m.args }));
  const breach = run.broke ?? client.verify?.(run.events) ?? null;
  const isolation = {
    breach,
    cliMcpServers: client.servers?.(run.events) ?? null,
    tapLaunched: Boolean(tapEnv),
    mcpHome: tapEnv?.HOME ?? null,
    mcpBridgeDir: tapEnv?.PENGUIN_BRIDGE_DIR ?? null,
    realBridgeDir: join(REAL_HOME, ".penguin"),
    ok: !breach && tapEnv?.PENGUIN_BRIDGE_DIR === box.dir && tapEnv?.HOME === box.home && box.dir !== join(REAL_HOME, ".penguin"),
    bridgeConnections: seen.filter((m) => m.t === "hello").length,
  };
  return {
    client: name, model: parsed.model, scenario: scenario.id, prompt: job.prompt, facts: job.facts,
    toolCalls: calls.length, tools: calls.map((c) => c.name), toolErrors: tap.filter((e) => e.t === "result" && e.isError).length,
    bridgeCalls: bridge.length, bridgeTools: bridge.map((b) => b.tool),
    wallS: run.wallS, simWaitS: sim.waitS,
    askedBack: askedBack(parsed.text), solved: !breach && Boolean(job.solved({ text: parsed.text, bridge })),
    firstTurnInputTokens: parsed.firstTurnInputTokens, totalInputTokens: parsed.totalInputTokens, turns: parsed.turns, costUsd: parsed.costUsd,
    exitCode: run.code, timedOut: run.timedOut, error: parsed.error ?? (run.code ? run.stderr : null),
    isolation, finalText: parsed.text,
  };
}

// --- report -------------------------------------------------------------------------------------------------------

export function toMarkdown(report) {
  const rows = report.runs.map((r) => `| ${r.client} | ${r.scenario} | ${r.toolCalls} | ${r.bridgeCalls} | ${r.wallS} | ${r.simWaitS} | ${r.askedBack ? "是" : "否"} | ${r.solved ? "是" : "否"} | ${r.firstTurnInputTokens ?? "—"} | ${r.isolation.ok ? "ok" : "NO"} |`);
  const clients = report.clients.map((c) => `- ${c.name}: ${c.supported ? "supported" : "unsupported"} — ${c.reason}`);
  return [
    `# 多模型回放 ${report.startedAt}`, "", `MCP: ${report.dist} · tools/list ${report.toolsList.tools} tools, ${(report.toolsList.bytes / 1024).toFixed(1)} KB · allowed: ${report.allowedTools} (every penguin tool; the app is the fake)`, "",
    ...clients, "",
    "| client | scenario | Penguin 工具调用 | 桥接调用 | 秒（不含模拟等待） | 模拟等待 s | 反问 | 解决 | 首轮输入 tokens | 隔离 |",
    "|---|---|---|---|---|---|---|---|---|---|", ...rows, "",
    "反问 = 最后一行带问号（启发式）。解决 = prompts.mjs 里的事实对上（打开日志之类的看假 app 收到的调用）。",
  ].join("\n");
}

// --- main ---------------------------------------------------------------------------------------------------------

async function main() {
  const opt = (flag) => { const at = process.argv.indexOf(flag); return at > 0 ? process.argv[at + 1]?.split(",") : null; };
  const wantClients = opt("--client") ?? Object.keys(CLIENTS);
  const wantScenarios = opt("--scenario") ?? JOB_IDS;
  const unknown = [...wantClients.filter((c) => !CLIENTS[c]), ...wantScenarios.filter((s) => !PROMPTS[s] || !worldOf(s))];
  if (unknown.length) throw new Error(`unknown client/scenario: ${unknown.join(", ")}`);
  if (!existsSync(DIST)) throw new Error(`no ${DIST}: run pnpm -F @penguin/mcp build first`);

  const box = makeSandbox();
  const fake = await startFakeApp(box.dir);
  // The real app rewrites gate-state.json every 5 s; the MCP gate treats it as stale after 20 s and then probes the
  // sandbox's invented SASE target, which fails, so a live run longer than 20 s would see SASE_REQUIRED on every tool.
  const gatePath = join(box.dir, "gate-state.json");
  const gate = setInterval(() => writeFileSync(gatePath, JSON.stringify({ ...JSON.parse(readFileSync(gatePath, "utf8")), updatedAt: Date.now() })), 5000);
  // shortcut: the 2nd+ SLS lookup of a job sees the virtual clock 60 s later (the model "waited" for ingestion); the
  // wait is never real, so wall seconds exclude it. Upgrade if a job needs per-id waits.
  const sim = { sls: 0, waitS: 0 };
  const push = fake.seen.push.bind(fake.seen);
  fake.seen.push = (m) => {
    if (m.t === "call" && (m.tool === "sls_find" || m.tool === "sls_logs") && sim.sls++ > 0) { fake.world.now += SIM_WAIT_S; sim.waitS += SIM_WAIT_S; }
    return push(m);
  };
  try {
    // Every penguin tool may be called: the app on the other end is the fake (no real data, network or keychain).
    const mcp = startMcp(DIST, { PENGUIN_BRIDGE_DIR: box.dir, HOME: box.home });
    await mcp.init();
    const list = await mcp.request("tools/list", {});
    mcp.close();
    const tools = list.result.tools;
    const allowed = tools.map((t) => t.name);
    fake.seen.length = 0;

    const report = {
      startedAt: new Date().toISOString(), dist: DIST, toolsList: { tools: tools.length, bytes: Buffer.byteLength(JSON.stringify({ tools })) }, allowedTools: allowed.length,
      fakeBridgeDir: box.dir, realBridgeDir: join(REAL_HOME, ".penguin"), limits: { timeoutS: TIMEOUT_MS / 1000, maxTurns: MAX_TURNS, simWaitPerRetryS: SIM_WAIT_S },
      clients: [], runs: [],
    };
    for (const name of wantClients) {
      const c = CLIENTS[name];
      const reason = c.unsupported ?? (existsSync(c.bin) ? c.isolation : `${c.bin} not found`);
      const supported = !c.unsupported && existsSync(c.bin);
      const version = supported ? spawnSync(c.bin, ["--version"], { env: cliEnv(), encoding: "utf8" }).stdout.trim() : null;
      report.clients.push({ name, supported, version, reason });
      if (!supported) { console.log(`${name}: unsupported — ${reason}`); continue; }
      for (const id of wantScenarios) {
        const r = await runJob({ name, client: c, scenario: { ...worldOf(id), id }, box, fake, allowed, sim });
        report.runs.push(r);
        console.log(`${name} ${id}: calls ${r.toolCalls} (bridge ${r.bridgeCalls}) · ${r.wallS}s · solved ${r.solved} · asked ${r.askedBack} · isolation ${r.isolation.ok ? "ok" : `NO ${r.isolation.breach ?? ""}`}${r.error ? ` · error ${String(r.error).slice(0, 200)}` : ""}`);
        if (r.isolation.breach) { console.log(`${name}: stopped, isolation breach`); break; }
      }
    }
    const out = join(here, "results");
    mkdirSync(out, { recursive: true });
    const stamp = report.startedAt.replace(/[:.]/g, "-");
    writeFileSync(join(out, `live-${stamp}.json`), `${JSON.stringify(report, null, 2)}\n`);
    writeFileSync(join(out, `live-${stamp}.md`), `${toMarkdown(report)}\n`);
    // What each client and the MCP server said to each other, kept beside the report (fake data only).
    const taps = join(out, `tap-${stamp}`);
    mkdirSync(taps, { recursive: true });
    for (const f of readdirSync(box.dir).filter((f) => /^tap-.*\.jsonl$/.test(f))) copyFileSync(join(box.dir, f), join(taps, f));
    console.log(`wrote ${join(out, `live-${stamp}.json`)} and .md`);
    if (report.runs.some((r) => !r.isolation.ok)) process.exitCode = 1;
  } finally {
    clearInterval(gate);
    fake.server.close();
    box.cleanup();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
