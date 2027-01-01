// The real App in a plain browser with a scaled fixture backend, for e2e/perf/perf.mjs (headless, no desktop app,
// no network). On top of e2e/ops-backend-fixture.ts: `?module=vault|settings`, `?system=vault|argocd|jenkins`,
// `?rows=N` (Vault: N secrets in N/10 service folders; Argo CD: N apps; Jenkins: N jobs; Settings: 10 x N audit
// rows), `?sites=N` (N sites x 4 environments; 6 unless said, as FPMS-NT has), `?consoleMb=M` (a Jenkins console of M MiB served in 4 MiB pieces, like UI_CONSOLE_BYTES),
// `?latencyMs=` (each call waits this long, like an intranet round trip). All data is made up.
// `?system=grafana`: the Grafana page on e2e/perf/grafana-fixture.ts, every command after its measured delay, the last
// dashboard opened being a V3-shaped one (`&board=jvm`: the JVM-shaped one, one host chosen; `&board=k8s`: the one with
// the Kubernetes Pod board's variables, saved values, no cache); `&cache=1` keeps what an
// earlier visit left in opsCache (a reopen, also after a restart; for the JVM board Grafana now lists one host more than
// it remembers); `&crowd=P` slows each SLS query P % for every other SLS query running with it. Each Grafana call is
// logged with its board, panel, start and end, and window.__grafana() says when each card first held its own data, for
// e2e/perf/perf.mjs.
import { createRoot } from "react-dom/client";
import { hydratePersistedValues, setPersistedValue } from "@/lib/app-persistence";
import { APP_VALUE_KEYS } from "@/lib/persistence-keys";
import { resolveVariables } from "@/workbench/vault/grafana/grafanaPlan";
import { readVariables } from "@/workbench/vault/grafana/grafanaVars";
import { installOpsFixtureBackend } from "../ops-backend-fixture";
import { boardOfQuery, delayOf, GRAFANA_ANSWERS, GRAFANA_URL, JVM_CHOSEN, JVM_UID, K8S_UID, panelOf, queriesIn, revisitCache, V3_UID } from "./grafana-fixture";
import "@/index.css";

type Args = Record<string, unknown>;
type Internals = { invoke: (command: string, args?: Args) => Promise<unknown> };

const params = new URLSearchParams(window.location.search);
const rows = Number(params.get("rows") ?? "1000");
const siteCount = Number(params.get("sites") ?? "6");
const consoleMb = Number(params.get("consoleMb") ?? "0");
const latencyMs = Number(params.get("latencyMs") ?? "0");
const CHUNK = 4 * 1024 * 1024;
const grafana = params.get("system") === "grafana";
const jvmBoard = params.get("board") === "jvm";
const k8sBoard = params.get("board") === "k8s";
/** The four reads the Grafana page sends together as it opens: the first of them is its time zero. */
const OPENING = new Set(["grafana_alerts", "grafana_search", "grafana_datasources", "grafana_dashboard"]);
type Call = { cmd: string; board: string | null; panel: number | null; text?: string; start: number; end?: number; failed?: boolean; base?: number; n?: number };

// --- SLS crowding (plan 5.2, P0-1) ---------------------------------------------------------------------------------
// Each SLS query (a V3 card's grafana_query, its 110 ms data source read included) runs `crowd` slower for every other
// one running with it, re-timed whenever one starts or ends: 1.7 % makes 8 at once 12 % slower, the middle of the
// measured 5-20 %. Prometheus (the JVM board) is another server: not slowed. 0: the fixed delays of round 1.
const crowd = Number(params.get("crowd") ?? "0") / 100;
type Job = { left: number; timer?: number; done: () => void };
const sls = new Set<Job>();
let lastAt = 0;
const pace = (): number => 1 + crowd * Math.max(0, sls.size - 1);
/** Each running job's work done since the last change, at the pace it ran. */
function advance(): void { const now = performance.now(); for (const job of sls) job.left -= (now - lastAt) / pace(); lastAt = now; }
function retime(): void { for (const job of sls) { window.clearTimeout(job.timer); job.timer = window.setTimeout(() => finish(job), Math.max(0, job.left * pace())); } }
function finish(job: Job): void { advance(); sls.delete(job); retime(); job.done(); }
const crowded = (ms: number): Promise<void> => new Promise((done) => { advance(); sls.add({ left: ms, done }); retime(); });
const counters = { calls: 0, inFlight: 0, maxInFlight: 0, byCommand: {} as Record<string, number>, inFlightBy: {} as Record<string, number>, maxInFlightBy: {} as Record<string, number>,
  /** Grafana: every call, and when the page's first Grafana read went out (performance.now()). */ log: [] as Call[], t0: null as number | null };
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
    const call: Call | null = grafana && command.startsWith("grafana_") ? { cmd: command, panel: panelOf(command, args), start: performance.now(),
      board: command === "grafana_query" ? boardOfQuery(args) : typeof (args.args as Args | undefined)?.uid === "string" ? String((args.args as Args).uid) : null } : null;
    // The first query's text (cut): shows what a card asked, e.g. variables not yet resolved.
    if (call && command === "grafana_query") { const q = ((args.args as Args).queries as Args[] | undefined)?.[0]; call.text = String(q?.expr ?? q?.query ?? "").slice(0, 160); }
    // A whole read's values (review 12-08: a whole read sent with the last board's values after a switch).
    if (call && command === "grafana_dashboard_read") call.text = JSON.stringify((args.args as Args | undefined)?.vars ?? null).slice(0, 160);
    if (call) { call.base = delayOf(command, args); call.n = queriesIn(command, args); counters.log.push(call); if (counters.t0 === null && OPENING.has(call.cmd)) counters.t0 = call.start; }
    try {
      // Screenshots (F6): commands named in window.__hold wait until they are taken out of it.
      const hold = (window as unknown as { __hold?: Set<string> }).__hold;
      while (hold?.has(command)) await new Promise((resolve) => setTimeout(resolve, 50));
      const wait = grafana ? delayOf(command, args) : latencyMs;
      if (wait > 0 && crowd > 0 && command === "grafana_query" && call?.board === V3_UID) await crowded(wait);
      else if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      const answer = (grafana ? GRAFANA_ANSWERS[command] : undefined) ?? scaled[command];
      return answer ? answer(args) : await base(command, args);
    } catch (error) { if (call) call.failed = true; throw error; }
    finally { counters.inFlight--; counters.inFlightBy[command]--; if (call) call.end = performance.now(); }
  };
  await hydratePersistedValues();
  const module = params.get("module") ?? "vault";
  const uid = jvmBoard ? JVM_UID : k8sBoard ? K8S_UID : V3_UID;
  setPersistedValue("penguin.ops.local.v1", JSON.stringify({ system: params.get("system") ?? "vault", place: { site: "CP", env: "UAT" }, favourites: ["FOLDER_0/job-0"], recent: ["FOLDER_0/job-0"],
    ...(grafana ? { grafana: { [GRAFANA_URL]: { dashboard: uid, range: "3h", recent: [uid], ...(jvmBoard ? { vars: { [JVM_UID]: JVM_CHOSEN } } : {}) } } } : {}) }));
  if (grafana && params.get("cache") === "1") {
    const kept = revisitCache(uid);
    if (jvmBoard) {
      // The variables as the page resolved them last time, when Grafana listed one host fewer than it does now.
      const label = (_source: string, name: string): Promise<string[]> => { const now = GRAFANA_ANSWERS.grafana_label_values({ args: { label: name } }) as string[]; return Promise.resolve(name === "host" ? now.slice(0, -1) : now); };
      const board = (GRAFANA_ANSWERS.grafana_dashboard({ args: { uid } }) as { dashboard: unknown }).dashboard;
      kept[`grafana:vars:${GRAFANA_URL}:${uid}:${JSON.stringify(JVM_CHOSEN)}`] = await resolveVariables(readVariables(board), JVM_CHOSEN, GRAFANA_ANSWERS.grafana_datasources({}) as never, { from: Date.now() - 10_800_000, to: Date.now() }, label);
    }
    // opsCache's own layout (opsCache.ts): one value per entry plus an index, kept a minute ago.
    const at = Date.now() - 60_000;
    const index: Record<string, { at: number; size: number }> = {};
    for (const [key, value] of Object.entries(kept)) {
      const text = JSON.stringify({ value, at });
      setPersistedValue(`penguin.ops.cache.v1/${key}`, text);
      index[key] = { at, size: text.length };
    }
    setPersistedValue("penguin.ops.cache.v1", JSON.stringify(index));
  }
  if (grafana) watchGrafana();
  setPersistedValue(APP_VALUE_KEYS.userName, "Penguin");
  setPersistedValue(APP_VALUE_KEYS.activeModule, module);
  const { default: App } = await import("@/App");
  performance.mark("perf-render-start");
  createRoot(document.getElementById("root")!).render(<App />);
}

// --- Grafana: when each card first holds its own data -------------------------------------------------------------
// A card is keyed by its title (two boards reuse the same test ids). Its own data: a drawn chart (uPlot's canvas) or a
// stat / table row. Times are performance.now() at the DOM change (painted within a frame). `content` / `shown`: the
// first time ever per title; `events`: every card put up and every card first holding data, per card put up (a board
// opened again puts up new cards); `line`: each time the top line starts or stops saying "还有 N 张图". F6: a "fresh"
// event when a card holding data no longer shows last time's answer (data-kept), and `aged`: each change of how many
// cards carry 「x 分钟前」 and whether the top line does.
function watchGrafana(): void {
  const content: Record<string, number> = {};
  const shown: Record<string, number> = {};
  const events: Array<[kind: "shown" | "data" | "fresh", title: string, at: number]> = [];
  const line: Array<[more: boolean, at: number]> = [];
  const put = new WeakSet<Element>();
  const filled = new WeakSet<Element>();
  const fresh = new WeakSet<Element>();
  const aged: Array<[cards: number, line: boolean, at: number]> = [];
  /** The picker's choices and the Ops tabs clicked, in order. */
  const picks: number[] = [];
  const tabs: Array<[tab: string, at: number]> = [];
  const marks = { firstChart: null as number | null, topLine: null as number | null, switchAt: null as number | null };
  const cards = () => [...document.querySelectorAll<HTMLElement>('[data-testid="grafana-panels"] > article')];
  const more = /还有 \d+ 张图|\d+ more charts|\d+ charts not read/;
  const look = () => {
    const now = performance.now();
    const list = cards();
    if (list.length === 0) return;
    for (const card of list) {
      const title = card.getAttribute("aria-label") ?? "";
      shown[title] ??= now;
      if (!put.has(card)) { put.add(card); events.push(["shown", title, now]); }
      if (!filled.has(card) && card.querySelector('canvas, [data-testid="grafana-compact-table"] tbody tr')) { filled.add(card); content[title] ??= now; events.push(["data", title, now]); }
      if (filled.has(card) && !fresh.has(card) && !card.hasAttribute("data-kept")) { fresh.add(card); events.push(["fresh", title, now]); }
    }
    const tags = document.querySelectorAll('[data-testid^="grafana-panel-"][data-testid$="-age"]').length;
    const lineTag = document.querySelector('[data-testid="grafana-verdict-age"]') !== null || /分钟前|min ago/.test(document.querySelector('[data-testid="grafana-verdict-unread"]')?.textContent ?? "");
    if (aged.at(-1)?.[0] !== tags || aged.at(-1)?.[1] !== lineTag) aged.push([tags, lineTag, now]);
    if (marks.firstChart === null && list.some((card) => card.querySelector('[data-holds="chart"]'))) marks.firstChart = now;
    // Since the Argo change (owner 2026-12-07) 「还有 N 张图没读」 has its own span; before it, the counts span held it.
    const counts = document.querySelector('[data-testid="grafana-verdict-unread"], [data-testid="grafana-verdict-counts"]')?.textContent ?? "";
    if (marks.topLine === null && !more.test(counts)) marks.topLine = now;
    if (more.test(counts) !== (line.at(-1)?.[0] ?? null)) line.push([more.test(counts), now]);
  };
  new MutationObserver(look).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-kind", "data-holds", "data-kept"], characterData: true });
  // The moment a dashboard is picked from the picker, or an Ops tab is clicked (before React handles the click).
  document.addEventListener("click", (event) => {
    const target = event.target as Element | null;
    if (target?.closest?.('[data-testid="grafana-dashboard-option"]')) { marks.switchAt = performance.now(); picks.push(marks.switchAt); }
    const tab = target?.closest?.('[data-testid^="ops-system-"]')?.getAttribute("data-testid");
    if (tab) tabs.push([tab, performance.now()]);
  }, true);
  const visible = () => {
    const main = document.querySelector('[data-testid="grafana-pane"]')?.getBoundingClientRect();
    return main ? cards().filter((card) => { const r = card.getBoundingClientRect(); return r.bottom > main.top && r.top < main.bottom && r.height > 0; }).map((card) => card.getAttribute("aria-label") ?? "") : [];
  };
  Object.assign(window, {
    __grafana: () => ({ t0: counters.t0, now: performance.now(), log: counters.log, maxInFlightBy: counters.maxInFlightBy, content, shown, events, line, aged, picks, tabs, ...marks, cards: cards().map((card) => card.getAttribute("aria-label") ?? ""), visible: visible() }),
    /** Scrolls the page down one screen: when, and which cards were in view before and after. */
    __grafanaScroll: () => {
      const main = document.querySelector<HTMLElement>('[data-testid="grafana-pane"]')!;
      const before = visible();
      const at = performance.now();
      main.scrollBy({ top: main.clientHeight, behavior: "instant" as ScrollBehavior });
      return { at, before, after: visible(), drawn: Object.keys(content) };
    },
  });
}

void mount();
