// The real App with the Client shown, in a plain browser, for the pixel check against the reference shots
// (client.identical.spec.ts). The desktop backend is the reference fixture in Penguin's shapes (fixture.ts), so the
// page, the adapter (penguinClientApi.ts), the store and Penguin's own clients run end to end. The spec drives the
// theme through `window.__identicalTheme` (light / dark: the two Penguin themes the frame maps to light and dark).
import { createRoot } from "react-dom/client";
import { hydratePersistedValues, setPersistedValue } from "@/lib/app-persistence";
import { APP_VALUE_KEYS } from "@/lib/persistence-keys";
import { installIdenticalBackend, readSetup } from "./fixture";
import "@/index.css";

declare global {
  interface Window { __identicalTheme?: (theme: "light" | "dark") => void }
}

async function mount(): Promise<void> {
  const setup = readSetup();
  installIdenticalBackend(setup);
  await hydratePersistedValues();
  setPersistedValue(APP_VALUE_KEYS.userName, "Penguin");
  // The fixture's app version (0.0.0) is the one already welcomed: no release dialog over the shots.
  setPersistedValue(APP_VALUE_KEYS.releaseWelcomeSeenVersion, "0.0.0");
  setPersistedValue(APP_VALUE_KEYS.activeModule, "client");
  setPersistedValue(APP_VALUE_KEYS.theme, setup.theme);
  const { useAppStore } = await import("@/lib/store");
  const { default: App } = await import("@/App");
  useAppStore.getState().setTheme(setup.theme);
  window.__identicalTheme = (theme) => useAppStore.getState().setTheme(theme);
  createRoot(document.getElementById("root")!).render(<App />);
}

void mount();
