import { lazy, Suspense } from "react";
import ReactDOM from "react-dom/client";
import "./index.css";
import { getPersistedValue, hydratePersistedValues } from "./lib/app-persistence";
import { APP_VALUE_KEYS } from "./lib/persistence-keys";
import { installErrorLogSink } from "./lib/error-log-sink";
import { followRestStore, hydrateRestStore } from "./components/rest/rest-store";
// IMPORTANT: do NOT statically `import App from "./App"` here. App's
// transitive import graph includes src/lib/store.ts, whose Zustand
// initializer SYNCHRONOUSLY reads persisted values (theme, user name, …) at
// module-eval time. With a static import those reads happen BEFORE
// `await hydratePersistedValues()` populates the cache and lock in defaults.
// Dynamic-importing App AFTER hydration restores the ordering contract.

// NOTE: installed packages (~/.penguin/*/node_modules) deliberately survive
// app updates. They are standard npm installs read at runtime — user data,
// not an app-version-derived cache. A version-triggered package wipe used to
// live here and forced everyone to reinstall every package (with registry
// auth) after every release. Manual clearing stays available in Settings; a
// future version that truly needs a wipe should ship a one-shot targeted
// migration instead.

// Prevent sleep's last on/off comes back in Rust at launch (runtime::commands::start), not here.

async function bootstrap(): Promise<void> {
  // Hydrate stays blocking — otherwise components mount with empty cache
  // and visibly pop when state lands. Then dynamic-import App so its
  // transitive module graph (including store.ts whose Zustand
  // initializer reads getPersistedValue synchronously) evaluates
  // against a POPULATED cache. See header comment for the bug class.
  const hydrated = hydratePersistedValues();
  // 强制更新: the update gate is the outermost wrapper and needs only local storage (theme, language), so it shows
  // even when the rest of the start fails: a broken release can still be updated past.
  const hydratedOk = await hydrated.then(() => true, () => false);
  const restReady = (async () => {
    await hydrated;
    // REST's projects, collections, requests and history come from the Rust store (the AI's too); a failed read is
    // logged and the page starts empty rather than blocking boot.
    await hydrateRestStore();
    followRestStore();
  })();
  const appModule = (async () => {
    await restReady;
    // Wire logger.warn() / logger.error() and global window errors into
    // the SQLite error_log table BEFORE App mounts — otherwise the
    // earliest crashes / warnings during boot escape the dialog.
    installErrorLogSink();
    const { default: App } = await import("./App");
    // 用 Lark 登录: while nobody is signed in App is not mounted at all (no module, hook or poll runs); Rust refuses
    // every command but the sign-in page's meanwhile. The reads above are on that page's list (local storage only).
    const { LoginGate } = await import("./workbench/login/LoginGate");
    // 使用须知: right after the sign-in, before SASE (App holds the SASE gate); App is not mounted until accepted.
    const { TermsGate } = await import("./workbench/terms/TermsGate");
    return { default: () => <LoginGate><TermsGate><App /></TermsGate></LoginGate> };
  })();
  // A failed start shows in the app's error boundary when it mounts; noted here so it is not an unhandled rejection.
  appModule.catch(() => {});
  // Loaded meanwhile; mounted only once the update gate lets the app in (a gated cold start never mounts it).
  const LoadedApp = lazy(() => appModule);
  const { ErrorBoundary } = await import("./components/error-log/ErrorBoundary");
  const { UpdateGate } = await import("./workbench/update/UpdateGate");
  // 更新后第一次: the welcome splash, once per version (dev builds skip it, as they skip the update gate). Inside the
  // update gate, so a required update wins and it never mounts; its bar follows the start's real steps.
  let content = (
    <ErrorBoundary>
      <Suspense fallback={null}>
        <LoadedApp />
      </Suspense>
    </ErrorBoundary>
  );
  if (!import.meta.env.DEV && hydratedOk) {
    const { StartupSplash, shouldShowStartupSplash } = await import("./components/onboarding/StartupSplash");
    if (shouldShowStartupSplash(__APP_VERSION__, getPersistedValue(APP_VALUE_KEYS.startupSplashSeenVersion))) {
      const loginKnown = import("./workbench/login/loginApi").then((login) => login.larkLoginKnown());
      content = <StartupSplash version={__APP_VERSION__} steps={[hydrated, restReady, appModule, loginKnown]}>{content}</StartupSplash>;
    }
  }

  ReactDOM.createRoot(document.getElementById("root")!).render(
    <UpdateGate>{content}</UpdateGate>,
  );
}

void bootstrap();
