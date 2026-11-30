// The real App in a plain browser with a scaled fixture backend, for e2e/perf/perf.mjs (headless, no desktop app,
// no network). On top of e2e/ops-backend-fixture.ts: `?module=vault|settings`, `?system=vault|argocd|jenkins`,
// `?rows=N` (Vault: N secrets in N/10 service folders; Argo CD: N apps; Jenkins: N jobs; Settings: 10 x N audit
// rows), `?sites=N` (N sites x 4 environments; 6 unless said, as FPMS-NT has), `?consoleMb=M` (a Jenkins console of M MiB served in 4 MiB pieces, like UI_CONSOLE_BYTES),
// `?latencyMs=` (each call waits this long, like an intranet round trip). All data is made up.
import { createRoot } from "react-dom/client";
import { hydratePersistedValues, setPersistedValue } from "@/lib/app-persistence";
import { APP_VALUE_KEYS } from "@/lib/persistence-keys";
import { installOpsFixtureBackend } from "../ops-backend-fixture";
import "@/index.css";

type Args = Record<string, unknown>;
type Internals = { invoke: (command: string, args?: Args) => Promise<unknown> };

const params = new URLSearchParams(window.location.search);
const rows = Number(params.get("rows") ?? "1000");
const siteCount = Number(params.get("sites") ?? "6");
const consoleMb = Number(params.get("consoleMb") ?? "0");
const latencyMs = Number(params.get("latencyMs") ?? "0");
const CHUNK = 4 * 1024 * 1024;
const counters = { calls: 0, inFlight: 0, maxInFlight: 0, byCommand: {} as Record<string, number>, inFlightBy: {} as Record<string, number>, maxInFlightBy: {} as Record<string, number> };
(window as unknown as { __perf: typeof counters }).__perf = counters;

const folders = Math.max(1, Math.round(rows / 10));
const vaultTop = Array.from({ length: folders }, (_, i) => `service-${String(i).padStart(4, "0")}/`);
const lanes = ["uat", "uat-st", "uat-swim", ...Array.from({ length: 7 }, (_, i) => `uat-swim-feature-${i}`)];
const line = "14:02:11 [INFO] Building player-service module fpms-nt-player 3.4.1 step ok ......\n";
const log = consoleMb > 0 ? line.repeat(Math.floor((consoleMb * 1024 * 1024) / line.length)) + "14:04:05 ERROR denied\nFinished: FAILURE\n" : "";

const scaled: Record<string, (args: Args) => unknown> = {
  vault_list: (args) => {
    const path = String(((args.args ?? {}) as Args).path ?? "");
    return path === "" ? vaultTop : lanes;
  },
  argocd_list_apps: () => Array.from({ length: rows }, (_, i) => ({
    name: `fpms-nt-app-${i}`, project: "fpms", namespace: "fpms-qat", health: i % 10 === 0 ? "Degraded" : "Healthy", sync: i % 7 === 0 ? "OutOfSync" : "Synced",
    operation: null, revision: "4b1d8e0", autoSync: true,
    verdict: i % 10 === 0 ? { level: "problem", zh: "拉不到镜像", en: "cannot pull its image" } : { level: "ok", zh: "正常", en: "Healthy" },
  })),
  jenkins_list_jobs: () => {
    const out: unknown[] = [];
    const perFolder = 50;
    for (let f = 0; f * perFolder < rows; f++) {
      out.push({ name: `FOLDER_${f}`, fullName: `FOLDER_${f}`, kind: "folder", status: "unknown", depth: 0 });
      for (let j = 0; j < perFolder && f * perFolder + j < rows; j++) out.push({ name: `job-${j}`, fullName: `FOLDER_${f}/job-${j}`, kind: "job", status: j % 9 === 0 ? "failed" : "success", depth: 1 });
    }
    return out;
  },
  sites_list: () => Array.from({ length: siteCount }, (_, i) => ({
    key: i === 0 ? "CP" : `S${i}`, environments: ["QAT", "UAT", "PROD", "NT2"].map((env) => ({ env, vaultUrl: `http://s${i}-vault-${env.toLowerCase()}.example.invalid`, argoUrl: null, pulsars: [], vaultStatus: { status: i % 13 === 0 ? "unreachable" : "ok", checkedAt: Date.now() }, argoStatus: null })),
  })),
  ai_audit_list: (args) => {
    const q = (args.query ?? {}) as { limit?: number; offset?: number };
    const limit = q.limit ?? 50; const offset = q.offset ?? 0;
    return { limit, offset, total: rows * 10, entries: Array.from({ length: Math.min(limit, rows * 10 - offset) }, (_, i) => ({
      id: rows * 10 - offset - i, at: Date.now() - (offset + i) * 60_000, client: "claude-code", tool: "client_history_list", capability: "client.read", site: null, env: null,
      title: "读取 Client 调用历史", target: "Client", operation: "list history", payloadShape: "{limit}", aiReason: "perf", decision: "allowed", outcome: "ok", errorCode: null, durationMs: 3,
    })) };
  },
  ai_permissions_list: () => Array.from({ length: 35 }, (_, i) => ({ module: `module${i % 9}`, op: `op_${i}`, default: "ask", needsSite: i % 2 === 0, perm: "ask", invalid: false,
    overrides: Array.from({ length: i % 2 === 0 ? 20 : 0 }, (_, k) => ({ site: `S${k}`, env: "UAT", perm: "allow" })), tools: [`tool_${i}_a`, `tool_${i}_b`, `tool_${i}_c`] })),
};
if (consoleMb > 0) {
  scaled.jenkins_console = (args) => {
    const start = Number(((args.args ?? {}) as Args).start ?? 0);
    const text = log.slice(start, start + CHUNK);
    return { text, next: start + text.length, more: start + text.length < log.length };
  };
}

async function mount(): Promise<void> {
  installOpsFixtureBackend(null);
  const internals = (window as unknown as { __TAURI_INTERNALS__: Internals }).__TAURI_INTERNALS__;
  const base = internals.invoke;
  internals.invoke = async (command, args = {}) => {
    counters.calls++; counters.inFlight++; counters.maxInFlight = Math.max(counters.maxInFlight, counters.inFlight);
    counters.byCommand[command] = (counters.byCommand[command] ?? 0) + 1;
    counters.inFlightBy[command] = (counters.inFlightBy[command] ?? 0) + 1;
    counters.maxInFlightBy[command] = Math.max(counters.maxInFlightBy[command] ?? 0, counters.inFlightBy[command]);
    try {
      if (latencyMs > 0) await new Promise((resolve) => setTimeout(resolve, latencyMs));
      const answer = scaled[command];
      return answer ? answer(args) : await base(command, args);
    } finally { counters.inFlight--; counters.inFlightBy[command]--; }
  };
  await hydratePersistedValues();
  const module = params.get("module") ?? "vault";
  setPersistedValue("penguin.ops.local.v1", JSON.stringify({ system: params.get("system") ?? "vault", place: { site: "CP", env: "UAT" }, favourites: ["FOLDER_0/job-0"], recent: ["FOLDER_0/job-0"] }));
  setPersistedValue(APP_VALUE_KEYS.userName, "Penguin");
  setPersistedValue(APP_VALUE_KEYS.activeModule, module);
  const { default: App } = await import("@/App");
  performance.mark("perf-render-start");
  createRoot(document.getElementById("root")!).render(<App />);
}

void mount();
