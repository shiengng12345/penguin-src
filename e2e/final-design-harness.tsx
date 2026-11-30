// The real App for the final design check (e2e/final-design-screenshots.mjs), in a plain browser, no desktop app.
// `?backend=ops|client|broker|none` picks the existing fixture backend; on top of it this stands in the SASE gate and
// AI bridge commands: `?gate=blocked` shows the SASE page, `?confirm=1` queues one AI confirm request. `?module=`,
// `?theme=`, `?lang=en`, `?system=&site=&env=` (Vault module) as in the other harnesses. Every value is fixture data.
import { createRoot } from "react-dom/client";
import { hydratePersistedValues, setPersistedValue } from "@/lib/app-persistence";
import { APP_VALUE_KEYS } from "@/lib/persistence-keys";
import { isAppTheme } from "@/lib/theme";
import { installOpsFixtureBackend } from "./ops-backend-fixture";
import { installClientFixtureBackend } from "./client-backend-fixture";
import { installBrokerBackend } from "./identical/broker-fixture";
import "@/index.css";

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
  ["vault", "list", "allow", true], ["vault", "read_value", "deny", true], ["vault", "write_value", "deny", true],
  ["vault", "delete", "ask", true], ["vault", "destroy", "ask", true],
  ["argocd", "read", "allow", true], ["argocd", "sync", "ask", true], ["argocd", "rollback", "ask", true], ["argocd", "delete_app", "ask", true],
  ["jenkins", "read", "allow", false], ["jenkins", "trigger", "ask", false], ["jenkins", "abort", "ask", false],
  ["sites", "list", "allow", false], ["sites", "edit", "ask", false], ["sites", "delete", "ask", false],
  ["ai", "read_permissions", "allow", false],
];

function gate(blocked: boolean) {
  return {
    phase: blocked ? "blocked" : "open", open: !blocked, failures: blocked ? 3 : 0, overrideUntil: null,
    overrideAvailableAt: blocked ? Date.now() + 8000 : null, lastRoundAt: Date.now(), saseRunning: true,
    targets: [{ target: "jenkins.platform-server.net:80", dns: blocked ? { Err: "no answer" } : { Ok: ["10.0.0.1"] }, addrs: [], ok: !blocked }],
    roundEverySeconds: 5,
  };
}

const CONFIRM = {
  id: "c1", client: "Claude", tool: "argocd_sync", capability: "argocd.sync", site: "CP", env: "QAT", timeoutSeconds: 120, canRemember: true,
  summary: { title: "同步 fpms-nt", target: "CP / QAT · fpms-nt", operation: "同步到 0e24814，不删除多余资源", payloadPreview: "{\"revision\":\"0e24814\",\"prune\":false}", diff: null, aiReason: "修复 ccms-rollout 一直重启的问题后重新部署" },
};

async function mount(): Promise<void> {
  const params = new URLSearchParams(window.location.search);
  const backend = params.get("backend") ?? "ops";
  const theme = params.get("theme") ?? "light";
  if (backend === "ops") installOpsFixtureBackend(params.get("fail"));
  else if (backend === "client") installClientFixtureBackend();
  else if (backend === "broker") installBrokerBackend("light");
  const internals = (window as unknown as { __TAURI_INTERNALS__?: { invoke: Handler } }).__TAURI_INTERNALS__;
  if (internals) {
    const base = internals.invoke;
    const extra: Record<string, (args: Args) => unknown> = {
      sase_gate_status: () => gate(params.get("gate") === "blocked"),
      sase_gate_recheck: () => gate(params.get("gate") === "blocked"),
      sase_gate_config_get: () => ({ ranges: ["10.0.0.0/8"], extraTargets: [] }),
      ai_permissions_list: () => CAPS.map(([module, op, perm, needsSite]) => ({ module, op, default: perm, needsSite, perm, invalid: false, overrides: [], tools: [`${module}_${op}`] })),
      ai_confirm_ready: () => (params.get("confirm") === "1" ? [CONFIRM] : []),
      ai_audit_list: () => ({ entries: [], limit: 50, offset: 0, total: 0 }),
      "plugin:app|version": () => "2.0.0",
      mcp_install_to_local_clients: () => ({ message: "", wroteConfig: true, changedClients: [], unchangedClients: [], skippedClients: [] }),
    };
    const lang = params.get("lang") === "en" ? "en" : "zh";
    extra.db_list_app_values = async (args) => ({ ...((await base("db_list_app_values", args)) as Record<string, string>), "penguin.workbench.language": lang });
    extra.db_get_app_value = async (args) => (args.key === "penguin.workbench.language" ? lang : base("db_get_app_value", args));
    internals.invoke = async (command, args = {}) => {
      const answer = extra[command];
      if (answer) return answer(args);
      try {
        return await base(command, args);
      } catch (error) {
        if (command === "broker_list_connections") return [];
        throw error;
      }
    };
  }
  await hydratePersistedValues();
  if (backend === "ops") {
    setPersistedValue("penguin.ops.local.v1", JSON.stringify({
      system: params.get("system") ?? "vault",
      place: { site: params.get("site") ?? "CP", env: params.get("env") ?? "UAT" },
      favourites: ["FPMS_NT/player-service-deploy", "FPMS_NT/payment-deploy", "FPMS_NT/admin-grpc-web"],
      recent: ["FPMS_NT/player-service-deploy", "FLINK/flink-job-sync"],
    }));
  }
  setPersistedValue(APP_VALUE_KEYS.userName, "Penguin");
  // `?whatsnew=1` leaves this version unseen, so the what's-new page shows.
  if (params.get("whatsnew") !== "1") setPersistedValue(APP_VALUE_KEYS.releaseWelcomeSeenVersion, "2.0.0");
  setPersistedValue(APP_VALUE_KEYS.activeModule, params.get("module") ?? "vault");
  // The Broker reference fixture stores English; this check is in the shipped default, Chinese, unless `?lang=en`.
  setPersistedValue("penguin.workbench.language", params.get("lang") === "en" ? "en" : "zh");
  if (isAppTheme(theme)) setPersistedValue(APP_VALUE_KEYS.theme, theme);
  const { useAppStore } = await import("@/lib/store");
  const { default: App } = await import("@/App");
  if (isAppTheme(theme)) useAppStore.getState().setTheme(theme);
  createRoot(document.getElementById("root")!).render(<App />);
}

void mount();
