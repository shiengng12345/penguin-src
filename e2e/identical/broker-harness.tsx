// The real App with the Broker shown, in a plain browser, for the pixel check against the Broker reference shots
// (broker.identical.spec.ts). Penguin's Broker commands are stood in from the reference fixture (broker-fixture.ts),
// so the Broker pages, their adapter (brokerApi.ts), the contract parsers and the store run end to end. The address
// (`#broker…`) is the page's own hash; the theme is `?theme=light|dark`, set before the App loads, as the reference
// pinned it before each page load.
import { createRoot } from "react-dom/client";
import { hydratePersistedValues, setPersistedValue } from "@/lib/app-persistence";
import { APP_VALUE_KEYS } from "@/lib/persistence-keys";
import { installBrokerBackend } from "./broker-fixture";
import "@/index.css";

async function mount(): Promise<void> {
  const theme = new URLSearchParams(window.location.search).get("theme") === "dark" ? "dark" : "light";
  installBrokerBackend(theme);
  await hydratePersistedValues();
  setPersistedValue(APP_VALUE_KEYS.userName, "Penguin");
  setPersistedValue(APP_VALUE_KEYS.releaseWelcomeSeenVersion, "0.0.0");
  setPersistedValue(APP_VALUE_KEYS.activeModule, "broker");
  setPersistedValue(APP_VALUE_KEYS.theme, theme);
  const { useAppStore } = await import("@/lib/store");
  const { default: App } = await import("@/App");
  useAppStore.getState().setTheme(theme);
  createRoot(document.getElementById("root")!).render(<App />);
}

void mount();
