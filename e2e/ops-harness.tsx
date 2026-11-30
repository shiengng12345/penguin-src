// The real App on the Vault module in a plain browser, its backend stood in by ops-backend-fixture.ts (fixed data,
// no desktop app, no network). `?system=<vault|argocd|jenkins>` and `?site=&env=` pick what opens, `?theme=` the
// theme, `?lang=en` English (Chinese unless said), `?fail=sase` the "turn on SASE" state. For e2e/ops-screenshots.mjs.
import { createRoot } from "react-dom/client";
import { hydratePersistedValues, setPersistedValue } from "@/lib/app-persistence";
import { APP_VALUE_KEYS } from "@/lib/persistence-keys";
import { isAppTheme } from "@/lib/theme";
import { installOpsFixtureBackend } from "./ops-backend-fixture";
import "@/index.css";

async function mount(): Promise<void> {
  const params = new URLSearchParams(window.location.search);
  const theme = params.get("theme") ?? "penguin";
  installOpsFixtureBackend(params.get("fail"));
  await hydratePersistedValues();
  setPersistedValue("penguin.ops.local.v1", JSON.stringify({
    system: params.get("system") ?? "vault",
    place: { site: params.get("site") ?? "CP", env: params.get("env") ?? "UAT" },
    favourites: ["FPMS_NT/player-service-deploy", "FPMS_NT/payment-deploy", "FPMS_NT/admin-grpc-web"],
    recent: ["FPMS_NT/player-service-deploy", "FLINK/flink-job-sync"],
  }));
  setPersistedValue(APP_VALUE_KEYS.userName, "Penguin");
  setPersistedValue(APP_VALUE_KEYS.activeModule, "vault");
  if (params.get("lang") === "en") setPersistedValue("penguin.workbench.language", "en");
  if (isAppTheme(theme)) setPersistedValue(APP_VALUE_KEYS.theme, theme);
  const { useAppStore } = await import("@/lib/store");
  const { default: App } = await import("@/App");
  if (isAppTheme(theme)) useAppStore.getState().setTheme(theme);
  createRoot(document.getElementById("root")!).render(<App />);
}

void mount();
