// The real App for the final design check (e2e/final-design-screenshots.mjs), in a plain browser, no desktop app.
// `?backend=ops|client|broker|none` picks the existing fixture backend; on top of it this stands in the network check
// and AI bridge commands: `?net=down` has Jenkins down, `?confirm=1` queues one AI confirm request (`?confirm=rerun`: an
// AI's 照 #N 重跑, the card Rust writes for it; `?confirm=platform-restart|platform-create`: an AI's change through the
// platform, with its 原因 and the 经过平台 row; `?confirm=values`: an AI's 读取 Vault 的值; `?confirm=fx:<fixture>`: any golden
// fixture of src/workbench/ai/__fixtures__; each the card Rust writes for it). `?module=`, `?theme=`, `?lang=en`, `?system=&site=&env=` (Vault module),
// `?rerun=` (Jenkins) as in the other harnesses. New look (e2e/premium-shots.mjs): `?layout=tako|avren` the layout setting;
// `?data=premium&vault=data|empty|error|long` the mocks' data (e2e/premium-fixture.ts) with Ops on SA · QAT (`?data=start`:
// only the App's start commands no backend answers); a command still unanswered is listed in `window.__missingCmds`;
// `?route=settings/connections` (any hash) opens that route at once. Every value is fixture data.
import { createRoot } from "react-dom/client";
import { hydratePersistedValues, setPersistedValue } from "@/lib/app-persistence";
import { APP_VALUE_KEYS } from "@/lib/persistence-keys";
import { isAppTheme } from "@/lib/theme";
import { installOpsFixtureBackend } from "./ops-backend-fixture";
import { installClientFixtureBackend } from "./client-backend-fixture";
import { installBrokerBackend } from "./identical/broker-fixture";
import { premiumAnswers, premiumAppValues, premiumScrub, premiumStartAnswers, type PremiumState } from "./premium-fixture";
import rerunSummary from "@/workbench/ai/__fixtures__/jenkins-rerun.json";
import platformRestart from "@/workbench/ai/__fixtures__/argocd-restart-platform.json";
import platformCreate from "@/workbench/ai/__fixtures__/vault-create-platform.json";
import valuesSummary from "@/workbench/ai/__fixtures__/vault-read-values.json";
import "@/index.css";

// Every golden fixture Rust writes (PENGUIN_UPDATE_GOLDEN=1), by file name.
const FIXTURES = import.meta.glob<{ default: { aiReason?: string | null; readable?: { place?: { site?: string | null; env?: string | null; derivedFrom?: string | null } } | null } }>("../src/workbench/ai/__fixtures__/*.json", { eager: true });
// The tool and capability behind each fixture (Rust's registry); `false`: Rust never offers "1 hour" (`confirm::can_remember`:
// a Deny default, an always-asked send or a destructive op; or `never_remember`: reading Vault values).
// shortcut: a hand copy of Rust's rule, for screenshots only (never shipped); if a shot's footer looks wrong, check
// `confirm.rs` can_remember and the tool's never_remember first, or have Rust write canRemember into the fixtures.
const FIXTURE_TOOLS: Record<string, [string, string, boolean]> = {
  "argocd-restart": ["argocd_restart", "argocd.restart", true], "argocd-restart-pod": ["argocd_restart_pod", "argocd.restart", true],
  "argocd-sync": ["argocd_sync", "argocd.sync", true], "argocd-rollback": ["argocd_rollback", "argocd.rollback", false],
  "jenkins-trigger": ["jenkins_trigger", "jenkins.trigger", true], "jenkins-trigger-branch": ["jenkins_trigger", "jenkins.trigger", true],
  "jenkins-rerun": ["jenkins_trigger", "jenkins.trigger", true], "vault-create": ["vault_write", "vault.write_value", false],
  "vault-write": ["vault_write", "vault.write_value", false], "vault-patch": ["vault_patch", "vault.write_value", false],
  "vault-read-values": ["vault_read_values", "vault.reveal_values", false], "vault-read-values-platform": ["vault_read_values", "vault.reveal_values", false], "pulsar-send": ["broker_send_execute", "broker.send", false],
  "rest-send": ["rest_send_with_secrets", "rest.send_with_secrets", true],
  "settings-requests": ["settings_requests_set", "settings.requests_edit", true], "jenkins-abort-long": ["jenkins_abort", "jenkins.abort", false],
  "jenkins-receipt": ["jenkins_trigger", "jenkins.trigger", false],
  "vault-patch-two": ["vault_patch", "vault.write_value", false], "vault-patch-existing": ["vault_patch", "vault.write_value", false],
  "vault-patch-generate": ["vault_patch", "vault.write_value", false], "vault-patch-bigint": ["vault_patch", "vault.write_value", false],
  "vault-patch-text": ["vault_patch", "vault.write_value", false],
  "argocd-restart-platform": ["argocd_restart", "argocd.restart", true], "vault-create-platform": ["vault_write", "vault.write_value", false],
};
// A fixture without a reason gets one, so the shot shows the reason line as the owner sees it (fixture words only).
function fixtureConfirm(name: string, en: boolean, premium = false) {
  const golden = FIXTURES[`../src/workbench/ai/__fixtures__/${name}.json`]?.default;
  // The new look's shots carry no company names (AGENT-RULES): the golden patch fixtures' mount gets a neutral name.
  const summary: typeof golden = golden && premium ? JSON.parse(JSON.stringify(golden).replaceAll("FPMS-NT-V2", "kv-main")) : golden;
  const [tool, capability, canRemember] = FIXTURE_TOOLS[name] ?? [];
  if (!summary || !tool) throw new Error(`no confirm fixture ${name}`);
  // The request's own site and env: a place read from the parameters (Jenkins' SITE / ENV_TYPE) is not the request's.
  const place = summary.readable?.place?.derivedFrom ? null : summary.readable?.place;
  const aiReason = summary.aiReason ?? (en ? "As you asked in the chat." : "按你在对话里的要求做。");
  return { id: `fx-${name}`, client: "Claude", tool, capability, site: place?.site ?? null, env: place?.env ?? null, timeoutSeconds: 300, canRemember, summary: { ...summary, aiReason } };
}

type Args = Record<string, unknown>;
type Handler = (command: string, args?: Args) => Promise<unknown>;

// Rust's capability table (src-tauri/src/ai_bridge, `capability!`) with its defaults; sites.* rows are guessed.
const CAPS: Array<[string, string, string, boolean]> = [
  ["client", "read", "allow", false], ["client", "call", "allow", false], ["client", "call_signed", "allow", false],
  ["client", "save_requests", "allow", false], ["client", "delete_requests", "ask", false], ["client", "manage_packages", "ask", false],
  ["rest", "read", "allow", false], ["rest", "send", "allow", false], ["rest", "send_with_secrets", "ask", false], ["rest", "cookies", "ask", false],
  ["broker", "read", "allow", false], ["broker", "read_messages", "allow", false], ["broker", "open_idle_topic", "ask", false],
  ["broker", "manage_connections", "ask", false], ["broker", "stop_resume", "ask", false], ["broker", "create_topic", "ask", false],
  ["broker", "send_prepare", "allow", false], ["broker", "send", "ask", false], ["broker", "resolve_send", "ask", false],
  ["vault", "list", "allow", true], ["vault", "read_value", "deny", true], ["vault", "reveal_values", "ask", true], ["vault", "write_value", "deny", true],
  ["vault", "delete", "ask", true], ["vault", "destroy", "ask", true],
  ["argocd", "read", "allow", true], ["argocd", "sync", "ask", true], ["argocd", "rollback", "ask", true], ["argocd", "delete_app", "ask", true],
  ["jenkins", "read", "allow", false], ["jenkins", "trigger", "ask", false], ["jenkins", "abort", "ask", false],
  ["sites", "list", "allow", false], ["sites", "edit", "ask", false], ["sites", "delete", "ask", false],
  ["ai", "read_permissions", "allow", false],
];

/** The network check: Vault and Argo CD at CP · UAT, Jenkins and Grafana; `?net=down` has Jenkins down. */
function network(jenkinsDown: boolean) {
  const row = (module: string, site: string | null, target: string, down = false) => ({
    module, site, env: site ? "UAT" : null, extra: null, target, state: down ? "down" : "up", ok: !down, latencyMs: down ? null : 120,
    reason: down ? { kind: "timeout", seconds: 2.5 } : null, fails: down ? 3 : 0, downSince: down ? Date.now() - 20_000 : null, checkedAt: Date.now(), openedAnyway: false,
  });
  const checks = [
    row("vault", "CP", "cp-vault-uat.example.invalid:80"), row("argocd", "CP", "cp-argocd-uat.example.invalid:80"),
    row("jenkins", null, "jenkins.example.invalid:80", jenkinsDown), row("grafana", null, "grafana.example.invalid:443"),
  ];
  const up = checks.filter((one) => one.state === "up").length;
  return { lastRoundAt: Date.now(), roundEverySeconds: 5, failsToDown: 3, up, total: checks.length, checks, timeline: [] };
}

const CONFIRM = {
  id: "c1", client: "Claude", tool: "argocd_sync", capability: "argocd.sync", site: "CP", env: "QAT", timeoutSeconds: 120, canRemember: true,
  summary: { title: "同步 fpms-nt", target: "CP / QAT · fpms-nt", operation: "同步到 0e24814，不删除多余资源", payloadPreview: "{\"revision\":\"0e24814\",\"prune\":false}", diff: null, aiReason: "修复 ccms-rollout 一直重启的问题后重新部署" },
};

const RERUN_CONFIRM = { id: "c2", client: "Claude", tool: "jenkins_trigger", capability: "jenkins.trigger", site: null, env: "UAT", timeoutSeconds: 300, canRemember: true, summary: rerunSummary };
const PLATFORM_CONFIRMS: Record<string, object> = {
  "platform-restart": { id: "c3", client: "Claude", tool: "argocd_restart", capability: "argocd.restart", site: "CP", env: "QAT", timeoutSeconds: 120, canRemember: true, summary: platformRestart },
  "platform-create": { id: "c4", client: "Claude", tool: "vault_write", capability: "vault.write_value", site: "CP", env: "QAT", timeoutSeconds: 120, canRemember: false, summary: platformCreate },
};
// Asked every time: Rust never offers "1 hour" for this one.
const VALUES_CONFIRM = { id: "c5", client: "Claude", tool: "vault_read_values", capability: "vault.reveal_values", site: "CP", env: "UAT", timeoutSeconds: 300, canRemember: false, summary: valuesSummary };

async function mount(): Promise<void> {
  const params = new URLSearchParams(window.location.search);
  const backend = params.get("backend") ?? "ops";
  const theme = params.get("theme") ?? "light";
  if (backend === "ops") installOpsFixtureBackend(params.get("fail"), params.get("rerun"));
  else if (backend === "client") installClientFixtureBackend();
  else if (backend === "broker") installBrokerBackend("light");
  const internals = (window as unknown as { __TAURI_INTERNALS__?: { invoke: Handler } }).__TAURI_INTERNALS__;
  if (internals) {
    const base = internals.invoke;
    const extra: Record<string, (args: Args) => unknown> = {
      sase_gate_status: () => network(params.get("net") === "down"),
      sase_gate_recheck: () => network(params.get("net") === "down"),
      sase_gate_diagnostics: () => "Penguin network check diagnostics (fixture)",
      sase_gate_config_get: () => ({ extraTargets: [] }),
      ai_permissions_list: () => CAPS.map(([module, op, perm, needsSite]) => ({ module, op, default: perm, needsSite, perm, invalid: false, overrides: [], tools: [`${module}_${op}`] })),
      ai_confirm_ready: () => (params.get("confirm") === "1" ? [CONFIRM] : params.get("confirm") === "rerun" ? [RERUN_CONFIRM] : params.get("confirm") === "values" ? [VALUES_CONFIRM] : params.get("confirm")?.startsWith("fx:") ? [fixtureConfirm(params.get("confirm")!.slice(3), params.get("lang") === "en", params.get("data") === "premium")] : [PLATFORM_CONFIRMS[params.get("confirm") ?? ""]].filter(Boolean)),
      ai_audit_list: () => ({ entries: [], limit: 50, offset: 0, total: 0 }),
      "plugin:app|version": () => "2.0.0",
      mcp_install_to_local_clients: () => ({ message: "", wroteConfig: true, changedClients: [], unchangedClients: [], skippedClients: [] }),
    };
    const premium = params.get("data") === "premium";
    if (premium) Object.assign(extra, premiumAnswers((params.get("vault") ?? "data") as PremiumState));
    // The same network check (10 of 10) on the pages whose data the sticky harness gives.
    if (params.get("data") === "start") { const { sase_gate_status: net } = premiumAnswers("data"); Object.assign(extra, { sase_gate_status: net, sase_gate_recheck: net }); }
    const start: Record<string, (args: Args) => unknown> = premium || params.get("data") === "start" ? premiumStartAnswers(() => answered("sites_list", {})) : {};
    const unanswered = (error: unknown) => error instanceof Error && /not stood in|no stand-in/.test(error.message);
    const lang = params.get("lang") === "en" ? "en" : "zh";
    extra.db_list_app_values = async (args) => {
      const values = { ...((await base("db_list_app_values", args)) as Record<string, string>), "penguin.workbench.language": lang };
      return premium ? premiumAppValues(values) : values;
    };
    extra.db_get_app_value = async (args) => (args.key === "penguin.workbench.language" ? lang : base("db_get_app_value", args));
    const answered = async (command: string, args: Args) => {
      const answer = extra[command];
      if (answer) return answer(args);
      try {
        return await base(command, args);
      } catch (error) {
        if (command === "broker_list_connections") return [];
        if (unanswered(error) && start[command]) return start[command](args);
        if (unanswered(error)) ((window as unknown as { __missingCmds?: string[] }).__missingCmds ??= []).push(command);
        throw error;
      }
    };
    internals.invoke = async (command, args = {}) => (premium ? premiumScrub(await answered(command, args)) : answered(command, args));
  }
  await hydratePersistedValues();
  // The premium data's Ops place, whatever backend answers the rest (a Client shot may start on Ops).
  if (params.get("data") === "premium") {
    setPersistedValue("penguin.ops.local.v1", JSON.stringify({ system: params.get("system") ?? "vault", place: { site: params.get("site") ?? "SA", env: params.get("env") ?? "QAT" }, favourites: [], recent: [] }));
  } else if (backend === "ops") {
    setPersistedValue("penguin.ops.local.v1", JSON.stringify({
      system: params.get("system") ?? "vault",
      place: { site: params.get("site") ?? "CP", env: params.get("env") ?? "UAT" },
      favourites: ["FPMS_NT/player-service-deploy", "FPMS_NT/payment-deploy", "FPMS_NT/admin-grpc-web"],
      recent: ["FPMS_NT/player-service-deploy", "FLINK/flink-job-sync"],
    }));
  }
  setPersistedValue(APP_VALUE_KEYS.userName, "Penguin");
  // `?whatsnew=1` leaves this version unseen, so the what's-new page shows (and this Mac's first-run pages with it).
  if (params.get("whatsnew") !== "1") { setPersistedValue(APP_VALUE_KEYS.releaseWelcomeSeenVersion, "2.0.0"); setPersistedValue(APP_VALUE_KEYS.mcpIntroSeen, "1"); }
  setPersistedValue(APP_VALUE_KEYS.activeModule, params.get("module") ?? "vault");
  // The Broker reference fixture stores English; this check is in the shipped default, Chinese, unless `?lang=en`.
  setPersistedValue("penguin.workbench.language", params.get("lang") === "en" ? "en" : "zh");
  if (isAppTheme(theme)) setPersistedValue(APP_VALUE_KEYS.theme, theme);
  // The layout setting (default Tako); written as the shell keeps it, before the store reads it.
  const layout = params.get("layout");
  if (layout === "tako" || layout === "avren") setPersistedValue("penguin-layout", layout);
  const route = params.get("route");
  if (route) window.location.hash = `#${route}`;
  const { useAppStore } = await import("@/lib/store");
  const { default: App } = await import("@/App");
  if (isAppTheme(theme)) useAppStore.getState().setTheme(theme);
  createRoot(document.getElementById("root")!).render(<App />);
}

void mount();
