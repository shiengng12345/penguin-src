// The real App in the workbench frame, in a plain browser: no desktop backend (every IPC call fails, as each module
// already handles). `?module=<client|broker|rest|vault|settings>` picks the module shown, `?lang=<zh|en>` the
// language (Chinese unless said), `?theme=<Penguin theme>` the theme; the display name is set
// unless `?fresh=1`. `?backend=fixture` stands in a desktop backend from fixed data for the Client
// (client-backend-fixture.ts), so its real page and adapter run end to end. Used for the shell's screenshots.
import { createRoot } from "react-dom/client";
import { hydratePersistedValues, setPersistedValue } from "@/lib/app-persistence";
import { APP_VALUE_KEYS } from "@/lib/persistence-keys";
import { isAppTheme } from "@/lib/theme";
import { installClientFixtureBackend } from "./client-backend-fixture";
import "@/index.css";

async function mount(): Promise<void> {
  const params = new URLSearchParams(window.location.search);
  const module = params.get("module") ?? "client";
  const theme = params.get("theme") ?? "penguin";
  if (params.get("backend") === "fixture") installClientFixtureBackend();
  await hydratePersistedValues();
  if (params.get("fresh") !== "1") {
    setPersistedValue(APP_VALUE_KEYS.userName, "Penguin");
  }
  setPersistedValue(APP_VALUE_KEYS.activeModule, module);
  if (params.get("lang") === "en") setPersistedValue("penguin.workbench.language", "en");
  // The store reads its theme from app storage at import: set it first.
  if (isAppTheme(theme)) setPersistedValue(APP_VALUE_KEYS.theme, theme);
  const { useAppStore } = await import("@/lib/store");
  const { default: App } = await import("@/App");
  if (isAppTheme(theme)) useAppStore.getState().setTheme(theme);
  createRoot(document.getElementById("root")!).render(<App />);
}

void mount();
