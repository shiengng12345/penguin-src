// node --test packages/mcp/bench/session-speed/live/live.test.mjs — the live replay's parsing and isolation checks.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CLIENTS, askedBack, claudeBreach, codexBreach, parseClaude, parseCodex, resetWorld } from "./run.mjs";
import { PROMPTS } from "./prompts.mjs";
import { SCENARIOS } from "../scenarios.mjs";
import { makeWorld, slsSecond } from "../fake-app.mjs";

test("every replay job has a 用 Penguin prompt and a check", () => {
  // Every scenario has a prompt; an extra prompt replays a named scenario's world.
  for (const s of SCENARIOS) assert.ok(PROMPTS[s.id], s.id);
  for (const [id, p] of Object.entries(PROMPTS)) assert.ok(SCENARIOS.some((s) => s.id === (p.world ?? id)), id);
  for (const p of Object.values(PROMPTS)) assert.match(p.prompt, /^用 Penguin/);
});

test("claude: only a connected penguin server with only its tools is isolated", () => {
  const ok = { mcp_servers: [{ name: "penguin", status: "connected" }], tools: ["mcp__penguin__grafana_alerts"] };
  assert.equal(claudeBreach(ok), null);
  assert.match(claudeBreach(undefined), /none/); // no init event: not proven isolated
  assert.match(claudeBreach({ ...ok, mcp_servers: [...ok.mcp_servers, { name: "claude.ai Slack", status: "connected" }] }), /MCP servers/);
  assert.match(claudeBreach({ ...ok, tools: [...ok.tools, "Bash"] }), /Bash/);
  assert.match(claudeBreach({ ...ok, mcp_servers: [{ name: "penguin", status: "failed" }] }), /failed/);
});

test("codex: shell, web and other MCP servers are breaches", () => {
  assert.equal(codexBreach({ type: "item.started", item: { type: "mcp_tool_call", server: "penguin", tool: "grafana_alerts" } }), null);
  assert.match(codexBreach({ type: "item.started", item: { type: "command_execution" } }), /command_execution/);
  assert.match(codexBreach({ type: "item.completed", item: { type: "mcp_tool_call", server: "other" } }), /other/);
});

test("parsers take the final answer and the first request's input tokens", () => {
  const c = parseClaude([
    { type: "system", subtype: "init", model: "m" },
    { type: "assistant", message: { usage: { input_tokens: 5, cache_creation_input_tokens: 100, cache_read_input_tokens: 20 } } },
    { type: "assistant", message: { usage: { input_tokens: 999 } } },
    { type: "result", result: "答案", num_turns: 2, usage: { input_tokens: 1 } },
  ]);
  assert.deepEqual([c.model, c.text, c.firstTurnInputTokens, c.turns], ["m", "答案", 125, 2]);
  const x = parseCodex([{ type: "item.completed", item: { type: "agent_message", text: "a" } }, { type: "item.completed", item: { type: "agent_message", text: "b" } }, { type: "turn.completed", usage: { input_tokens: 7 } }]);
  assert.deepEqual([x.text, x.totalInputTokens, x.firstTurnInputTokens], ["b", 7, null]);
});

test("asked back = the last line asks something", () => {
  assert.equal(askedBack("有两个服务。\n你要调哪一个？"), true);
  assert.equal(askedBack("现在有 1 个告警：demo-orders 5xx > 2%。"), false);
  assert.equal(askedBack(""), false);
});

test("every penguin tool is allowed, and only the penguin server's", () => {
  const allowed = ["grafana_alerts", "call_method"];
  const claude = CLIENTS.claude.args({ prompt: "p", mcpConfig: "m.json", allowed });
  const at = (flag) => claude[claude.indexOf(flag) + 1];
  assert.equal(at("--allowedTools"), "mcp__penguin__grafana_alerts,mcp__penguin__call_method");
  assert.equal(at("--tools"), "");
  assert.ok(claude.includes("--strict-mcp-config"));
  const codex = CLIENTS.codex.args({ prompt: "p", tapArgs: ["tap.mjs"], allowed, cwd: "/x" }).join(" ");
  assert.match(codex, /mcp_servers\.penguin\.enabled_tools=\["grafana_alerts","call_method"\]/);
  assert.match(codex, /mcp_servers\.penguin\.default_tools_approval_mode="approve"/);
  assert.match(codex, /--ignore-user-config/);
  for (const off of ["shell_tool", "browser_use", "computer_use"]) assert.ok(codex.includes(`--disable ${off}`), off);
});

test("the fake reads SLS windows as the real tools do: seconds, epoch ms, ISO 8601 with a zone, now-1h", () => {
  assert.deepEqual(slsSecond(1_700_000_000, 0), { seconds: 1_700_000_000, said: null });
  assert.deepEqual(slsSecond("1700000000", 0), { seconds: 1_700_000_000, said: null });
  assert.equal(slsSecond(1_700_000_000_999, 0).seconds, 1_700_000_000);
  assert.match(slsSecond(1_700_000_000_999, 0).said, /epoch milliseconds/);
  assert.equal(slsSecond("2023-11-15T07:13:20+08:00", 0).seconds, 1_700_003_600);
  assert.equal(slsSecond("2023-11-14T23:13:20Z", 0).seconds, 1_700_003_600);
  assert.equal(slsSecond("now-1h", 1_700_003_600).seconds, 1_700_000_000);
  for (const bad of ["yesterday", "2023-11-14T23:13:20", -5, null, {}]) assert.throws(() => slsSecond(bad, 0), (e) => e.shape?.code === "INVALID_ARGS", String(bad));
});

test("a live job's world is on the real clock: every story event in the last day, none ahead of now", () => {
  const world = makeWorld();
  const now = 1_796_000_000;
  resetWorld(world, SCENARIOS.find((s) => s.id === "late-log"), now);
  assert.equal(world.now, now);
  assert.ok(world.logs.length && world.logs.every((l) => Math.abs(l.time - now) < 3600));
  // The story's events run from t0 - 54000 (an older build) to t0 + 2400 (the alert).
  assert.ok(world.t0 + 2400 < now && world.t0 - 3300 > now - 86400, "deploy, crash and alert within the last 24 h");
});
