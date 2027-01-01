// One fixed sequence of calls to the 7 SLS log-investigation MCP tools, run against a given MCP server entry with a
// temporary HOME and a stand-in Penguin app (sites_list only). The same sequence produced the 2.0.1 goldens in
// tests/fixtures/upgrade-from-2.0.1/mcp-log-tools-goldens.json; tests/mcp-log-tools-parity.test.mjs runs it against
// this build and compares. Answers are normalized (times, ids, the temporary HOME) so two runs can be compared.
import { spawn } from "node:child_process";
import { createHmac, createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TOKEN = "cd".repeat(32);
const SECRET = "parity-confirmation-secret";
const TARGET = "cp-qat-qat-logs-api-qat";

export const SITES = [
  { key: "CP", environments: [
    { env: "QAT", slsLogstores: [{ project: "qat-logs", logstore: "api-qat", region: "ap-southeast-1" }, { project: "qat-logs", logstore: "no-region" }] },
  ] },
];

const PLAN = {
  question: "Why did trace-1 fail?",
  scope: "targets",
  target_ids: [TARGET],
  time_range: { from: "2026-12-01T00:00:00Z", to: "2026-12-01T00:05:00Z", timezone: "Asia/Kuala_Lumpur" },
  clues: { traceIds: ["trace-1"] },
  budgets: { maxRowsPerTarget: 10 },
};
const ROW = { _time_: "2026-12-01T08:01:00+08:00", trace_id: "trace-1", span_id: "span-1", msg: "Turnstile rejected", level: "ERROR" };

function writePrivate(path, text) {
  writeFileSync(path, text, { mode: 0o600 });
  chmodSync(path, 0o600);
}

function fakeApp(dir) {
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
        if (!authed) {
          authed = msg.t === "hello" && msg.token === TOKEN;
          socket.write(`${JSON.stringify(authed ? { t: "hello_ok", protocol: 1, app: "parity" } : { t: "result", ok: false, error: { code: "UNAUTHORIZED", message_zh: "x", message_en: "x", retryable: false } })}\n`);
          continue;
        }
        if (msg.t !== "call") continue;
        const reply = msg.tool === "sites_list"
          ? { t: "result", ok: true, data: SITES }
          : { t: "result", ok: false, error: { code: "UNKNOWN_TOOL", message_zh: "x", message_en: `no ${msg.tool} in this stand-in`, retryable: false } };
        socket.write(`${JSON.stringify({ id: msg.id, ...reply })}\n`);
      }
    });
  });
  writePrivate(join(dir, "bridge.token"), TOKEN);
  writePrivate(join(dir, "gate-state.json"), JSON.stringify({ version: 1, phase: "open", open: true, overrideUntil: null, updatedAt: Date.now(), ranges: [], targets: [] }));
  return new Promise((resolve) => server.listen(join(dir, "bridge.sock"), () => resolve(server)));
}

function mcp(entry, env) {
  const child = spawn(process.execPath, [entry], { env, stdio: ["pipe", "pipe", "pipe"] });
  let buffer = "";
  let stderr = "";
  const waiting = new Map();
  child.stdout.setEncoding("utf8");
  child.stderr.on("data", (c) => { stderr += c; });
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let i;
    while ((i = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, i);
      buffer = buffer.slice(i + 1);
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id !== undefined) waiting.get(msg.id)?.(msg);
    }
  });
  let id = 0;
  const request = (method, params) => new Promise((resolve, reject) => {
    const n = ++id;
    const timer = setTimeout(() => reject(new Error(`${method} timed out\n${stderr}`)), 30_000);
    waiting.set(n, (msg) => { clearTimeout(timer); resolve(msg); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: n, method, params })}\n`);
  });
  return { request, close: () => child.kill(), stderr: () => stderr };
}

function mutationToken(capabilityId, input) {
  const copy = { ...input };
  const inputDigest = createHash("sha256").update(JSON.stringify(copy, Object.keys(copy).sort())).digest("hex");
  const scopeHash = createHash("sha256").update(JSON.stringify({ repo: null, branch: null, snapshot: null })).digest("hex");
  const encoded = Buffer.from(JSON.stringify({ capabilityId, scopeHash, inputDigest, expiresAt: Date.now() + 300_000 })).toString("base64url");
  return `${encoded}.${createHmac("sha256", SECRET).update(encoded).digest("base64url")}`;
}

const ISO = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})/g;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/** Times, ids, run numbers and the temporary HOME replaced by placeholders; the fixed inputs' own times are kept. */
export function normalize(value, home) {
  const keep = new Set([PLAN.time_range.from, PLAN.time_range.to, ROW._time_]);
  const text = (s) => s
    .split(home).join("<home>")
    .replace(ISO, (m) => (keep.has(m) ? m : "<time>"))
    .replace(UUID, "<uuid>")
    .replace(/run-\d+/g, "run-<n>");
  const walk = (v, key) => {
    if (key === "timingsMs") return "<timing>";
    if (key === "stateHash" && typeof v === "string") return "<hash>"; // covers the session's start time
    if (typeof v === "string") return text(v);
    if (typeof v === "number" && /(?:At|Ms|Time)$/.test(key ?? "") && v > 1e12) return "<time>";
    if (Array.isArray(v)) return v.map((x) => walk(x, key));
    if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, walk(v[k], k)]));
    return v;
  };
  return walk(value);
}

/**
 * Runs the sequence. `prepareHome(home)` may set up files first (the 2.0.1 run used it for its store); `capture: false`
 * skips answering the planned SLS calls, so no evidence note is written; `inspectHome(home)` runs after the
 * last call, before the temporary HOME is removed; `captureRounds: 2` plans and captures the same rows a second time
 * (steps plan-2, recapture-N).
 * Returns { tools: tools/list names → {inputSchema, description}, steps: [{ step, tool, isError, answer }] }.
 */
export async function runLogToolScenarios(entry, { prepareHome, inspectHome, mutations = true, capture = true, captureRounds = 1 } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pglp-")));
  chmodSync(root, 0o700);
  const home = join(root, "h");
  const bridge = join(root, "b");
  mkdirSync(home);
  mkdirSync(bridge, { mode: 0o700 });
  await prepareHome?.(home);
  const server = await fakeApp(bridge);
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, PENGUIN_BRIDGE_DIR: bridge, TZ: "UTC", ...(mutations ? { PENGUIN_MCP_MUTATIONS: "enabled", PENGUIN_MCP_CONFIRMATION_SECRET: SECRET } : {}) };
  const server2 = mcp(entry, env);
  const steps = [];
  try {
    await server2.request("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "log-parity", version: "1" } });
    const listed = (await server2.request("tools/list", {})).result.tools;
    const call = async (step, tool, args) => {
      const r = await server2.request("tools/call", { name: tool, arguments: args });
      const raw = r.result?.content?.[0]?.text;
      let answer;
      try { answer = JSON.parse(raw); } catch { answer = raw ?? r.error ?? null; }
      steps.push({ step, tool, isError: r.result?.isError === true, answer: normalize(answer, home) });
      return answer;
    };
    await call("targets", "list_sls_targets", {});
    await call("targets-all", "list_sls_targets", { include_disabled: true });
    await call("plan-no-clues", "plan_log_investigation", { ...PLAN, clues: {} });
    await call("list-before-capture", "list_evidence_notes", {});
    await call("doctor-before-capture", "evidence_doctor", {});
    // Answer each pending SLS call as the AI client would: a translate step gets SQL, an execute step gets the row.
    const answerSls = async (planned, prefix) => {
      let answer = planned;
      for (let round = 1; answer?.status === "awaiting_sls_execution" && round <= 4; round += 1) {
        const results = (answer.pendingCalls ?? []).map((pending) => ({
          stepId: pending.stepId, targetId: pending.targetId, queryHash: pending.queryHash, phase: pending.phase, ok: true,
          result: pending.phase === "translate"
            ? { sql: 'trace_id:"trace-1" | SELECT "_time_", trace_id, span_id, msg, level LIMIT 10' }
            : { page: { rows: [ROW], done: true, truncated: false, transportStatus: { code: 200 }, warnings: [] } },
        }));
        answer = await call(`${prefix}-${round}`, "capture_log_investigation", { continuation: answer.continuation, results });
      }
    };
    const planned = await call("plan", "plan_log_investigation", PLAN);
    if (capture) await answerSls(planned, "capture");
    for (let n = 2; capture && n <= captureRounds; n += 1) await answerSls(await call(`plan-${n}`, "plan_log_investigation", PLAN), n === 2 ? "recapture" : `recapture${n}`);
    const listedNotes = await call("list-after-capture", "list_evidence_notes", { target_id: TARGET });
    await call("doctor-after-capture", "evidence_doctor", {});
    const slug = (listedNotes?.items ?? listedNotes?.notes ?? [])[0]?.slug;
    const statusArgs = { slug: slug ?? "evidence-none", status: "reviewed" };
    const refused = await call("status-without-token", "set_evidence_status", statusArgs);
    if (mutations && refused?.capabilityId) {
      await call("status-with-token", "set_evidence_status", { ...statusArgs, confirmation_token: mutationToken(refused.capabilityId, statusArgs) });
    }
    const repairRefused = await call("repair-without-token", "repair_evidence", {});
    if (mutations && repairRefused?.capabilityId) {
      await call("repair-with-token", "repair_evidence", { confirmation_token: mutationToken(repairRefused.capabilityId, {}) });
    }
    await call("list-reviewed", "list_evidence_notes", { status: "reviewed" });
    await inspectHome?.(home);
    const tools = Object.fromEntries(listed.map((t) => [t.name, { description: t.description, inputSchema: t.inputSchema }]));
    return { tools, steps };
  } finally {
    server2.close();
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
}
