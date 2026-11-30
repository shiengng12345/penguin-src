import { useEffect, useCallback, useState, lazy, Suspense } from "react";
import { loadRequestData, useAppStore } from "@/lib/store";
import { usePackages } from "@/hooks/usePackages";
// Imported for its load: it reads every protocol's saved environments into the store (the Client and REST read them there).
import "@/hooks/useEnvironments";
import { useRegistryAutoRefresh } from "@/hooks/useRegistryAutoRefresh";
import { RestPage } from "@/components/rest/RestPage";
import { MODULE_HASH, asModule, type MainModule } from "@/workbench/shell/modules";
import { PenguinWorkbench } from "@/workbench/shell/PenguinWorkbench";
import { ClientModule } from "@/workbench/client/ClientModule";
import { BrokerModule } from "@/workbench/broker/BrokerModule";
import { OpsModule } from "@/workbench/vault";
import { BotsModule } from "@/workbench/bots";
import { SettingsPage } from "@/workbench/settings/SettingsPage";
// Its load puts AI permissions, AI activity and the SASE check into Settings.
import { AiConfirmHost, SaseGate } from "@/workbench/ai";
// "Open in Penguin" links (a click, the AI's penguin_open): drained from the app's queue, each opened on its page.
import { OpenLinkHost } from "@/workbench/openLink";
import { ErrorBoundary as WorkbenchErrorBoundary } from "@/workbench/components/page";
import { useLanguage } from "@/workbench/lib/i18n";
import { getPersistedValue, setPersistedValue } from "@/lib/app-persistence";
import { APP_VALUE_KEYS } from "@/lib/persistence-keys";
import { fetchRegistryPackages } from "@/lib/registry-search";

// Restore activeModule across main-webview reloads (the OS context menu's "Reload" refreshes Penguin itself). A value
// that is no module now (an old build's Docs, Wiki or Extras) opens the Client.
function loadInitialActiveModule(): MainModule {
  try {
    return asModule(getPersistedValue(APP_VALUE_KEYS.activeModule)) ?? "client";
  } catch {
    return "client";
  }
}

/** Every way into Settings goes through its route, so the shell's leave check runs as for any module. */
function openSettingsPage(section?: string): void {
  window.location.hash = section ? `${MODULE_HASH.settings}/${section}` : MODULE_HASH.settings;
}
import {
  REST_NEW_REQUEST_EVENT,
  REST_CLOSE_TAB_EVENT,
  REST_SEND_REQUEST_EVENT,
  REST_SAVE_REQUEST_EVENT,
  REST_FOCUS_SEARCH_EVENT,
  REST_FOCUS_URL_EVENT,
  REST_OPEN_CURL_IMPORT_EVENT,
  REST_OPEN_HISTORY_EVENT,
} from "@/lib/rest-events";

const ShortcutCheatSheet = lazy(() => import("@/components/shortcuts/ShortcutCheatSheet").then(m => ({ default: m.ShortcutCheatSheet })));
const NetworkCheck = lazy(() => import("@/components/network/NetworkCheck").then(m => ({ default: m.NetworkCheck })));
const ReleaseWelcomeDialog = lazy(() => import("@/components/onboarding/ReleaseWelcomeDialog").then(m => ({ default: m.ReleaseWelcomeDialog })));

import { Toaster } from "@/components/ui/toast";

export default function App() {
  // A language switch re-renders the workbench pages from here, keeping every page's state.
  useLanguage();
  const { sanitizeHiddenRestTabs } = useAppStore();

  // 启动即预热包列表：后台拉一次 registry（顺带握好 TCP 连接、灌热内存缓存），
  // 用户点开安装弹窗时即开即最新。registry 未配置/网络失败静默忽略。
  // Saved requests and history: read now that the sign-in and the terms gate let App mount.
  useEffect(() => { void loadRequestData(); }, []);
  useEffect(() => {
    void fetchRegistryPackages().catch(() => {});
  }, []);

  // Keeps the store's installed packages current (the Client's package list reads them there).
  usePackages();

  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  // While the Client shows, the shell's "Keyboard shortcuts" opens the Client's own list (its keys differ).
  const [clientShortcutsRequest, setClientShortcutsRequest] = useState(0);
  const [networkOpen, setNetworkOpen] = useState(false);
  // Every module shows for everyone; the shell asks the module's leave check (the Broker's) before this runs.
  const [activeModule, setActiveModule] = useState<MainModule>(loadInitialActiveModule);
  const openSettings = useCallback(() => openSettingsPage(), []);
  const openMcpSettings = useCallback(() => openSettingsPage("mcp"), []);
  const selectApiClient = useCallback(() => setActiveModule("client"), []);
  // The Client workbench: mounted the first time it shows, then kept (hidden) while another module shows, so its tabs,
  // answers and calls under way are as they were on the way back.
  const clientShown = activeModule === "client";
  // The Broker and Settings are the workbench's own pages too.
  const brokerShown = activeModule === "broker";
  const [clientOpened, setClientOpened] = useState(clientShown);
  useEffect(() => {
    if (clientShown) setClientOpened(true);
  }, [clientShown]);
  // Ops (Vault, Argo CD, Jenkins, Grafana, 日志) stays mounted once opened too: back to it, its pages are as they were.
  const opsShown = activeModule === "vault";
  const [opsOpened, setOpsOpened] = useState(opsShown);
  useEffect(() => {
    if (opsShown) setOpsOpened(true);
  }, [opsShown]);
  // Background registry refresh for admins/super-admins — keeps the cache warm
  // while the installer is closed (strictly gated inside the hook).
  useRegistryAutoRefresh();

  useEffect(() => {
    sanitizeHiddenRestTabs();
  }, [sanitizeHiddenRestTabs]);

  // Registry 包列表预热：启动即后台爬一轮 + 每 5 分钟静默刷新——用户按
  // Cmd+S 打开安装器时永远是热缓存（秒开），新 publish 的包名最多 5 分钟
  // 进列表；版本/tag 层始终点开实时拉，不受此间隔影响。registry 未配置时
  // fetch 静默失败，无副作用。
  useEffect(() => {
    let interval: ReturnType<typeof setInterval> | null = null;
    void import("@/lib/registry-search").then((m) => {
      const warm = () => void m.fetchRegistryPackages().catch(() => {});
      warm();
      interval = setInterval(warm, 5 * 60_000);
    });
    return () => {
      if (interval) clearInterval(interval);
    };
  }, []);

  useEffect(() => {
    // Module-aware shortcut dispatcher for Penguin's own modules. The Client is the workbench's page now
    // (ClientModule): it handles every one of its shortcuts itself, so none of the old Client's run here, and none
    // fire twice. REST's dispatch as `penguin:rest-*` events; elsewhere a Cmd/Ctrl key no module uses is a no-op.
    const onKeyDown = (e: KeyboardEvent) => {
      if (!e.metaKey && !e.ctrlKey) return;
      // ⌘, opens Settings from every module, the Client included (macOS's own key for it).
      if (e.key === ",") {
        e.preventDefault();
        openSettingsPage();
        return;
      }
      if (activeModule === "client") return;
      // None of these holds ⌥, or ⌃ beside ⌘: ⌃⌥⌘S (prevent sleep, or keys the owner cleared it from) is not ⌘S save.
      if (e.altKey || (e.metaKey && e.ctrlKey)) return;
      const isRest = activeModule === "rest";

      switch (e.key.toLowerCase()) {
        // Universal — always available; module-aware target.
        case "/":
          e.preventDefault();
          setShortcutsOpen((o) => !o);
          break;
        case "i":
          e.preventDefault();
          if (e.shiftKey) {
            // cURL import is REST-shaped: only REST has one outside the Client.
            if (isRest) document.dispatchEvent(new CustomEvent(REST_OPEN_CURL_IMPORT_EVENT));
          } else {
            setNetworkOpen((o) => !o);
          }
          break;

        // Find — REST focuses its sidebar search.
        case "f":
          e.preventDefault();
          if (isRest) document.dispatchEvent(new CustomEvent(REST_FOCUS_SEARCH_EVENT));
          break;

        // New (Cmd+N) — REST; Cmd+T is a REST alias.
        case "n":
          e.preventDefault();
          if (isRest) document.dispatchEvent(new CustomEvent(REST_NEW_REQUEST_EVENT));
          break;
        case "t":
          if (isRest) {
            e.preventDefault();
            document.dispatchEvent(new CustomEvent(REST_NEW_REQUEST_EVENT));
          }
          break;

        // Close active tab — REST.
        case "w":
          e.preventDefault();
          if (isRest) document.dispatchEvent(new CustomEvent(REST_CLOSE_TAB_EVENT));
          break;

        // ⌘R does not reload Penguin's page (REST records auto-persist).
        case "r":
          e.preventDefault();
          break;

        // Save — REST always saves the active request (Postman convention).
        case "s":
          e.preventDefault();
          if (isRest) document.dispatchEvent(new CustomEvent(REST_SAVE_REQUEST_EVENT));
          break;

        // History — REST's own.
        case "h":
          if (isRest) {
            e.preventDefault();
            document.dispatchEvent(new CustomEvent(REST_OPEN_HISTORY_EVENT));
          }
          break;

        // Send active request — REST.
        case "enter":
          e.preventDefault();
          if (isRest) document.dispatchEvent(new CustomEvent(REST_SEND_REQUEST_EVENT));
          break;

        // Focus URL bar — REST-only (Postman convention).
        case "l":
          if (isRest) {
            e.preventDefault();
            document.dispatchEvent(new CustomEvent(REST_FOCUS_URL_EVENT));
          }
          break;
      }
    };

    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [activeModule]);

  // Persist the active module on every change so an OS-level reload
  // (right-click → Reload, Cmd+R, etc.) re-enters the same module
  // instead of dumping the user back on Client.
  useEffect(() => {
    try {
      setPersistedValue(APP_VALUE_KEYS.activeModule, activeModule);
    } catch {
      /* best-effort — losing this just means the next reload resets */
    }
  }, [activeModule]);

  useEffect(() => {
    const closeAll = () => {
      setShortcutsOpen(false);
      setNetworkOpen(false);
    };
    document.addEventListener("penguin:close-all-dialogs", closeAll);
    return () => document.removeEventListener("penguin:close-all-dialogs", closeAll);
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute(
      "data-theme",
      useAppStore.getState().theme
    );
  }, []);

  return (
    // The whole app, rail included, sits behind the SASE gate; its first status call also starts the AI bridge.
    <SaseGate>
      <PenguinWorkbench
        active={activeModule}
        onSelect={setActiveModule}
        onOpenSettings={openSettings}
        onOpenShortcuts={() => (clientShown ? setClientShortcutsRequest((count) => count + 1) : setShortcutsOpen(true))}
        kept={<>
          {clientOpened ? (
            <div className={clientShown ? "flex min-h-0 min-w-0 flex-1 flex-col" : "hidden"} data-testid="client-module">
              <WorkbenchErrorBoundary>
                <ClientModule active={clientShown} shortcutsRequest={clientShortcutsRequest} />
              </WorkbenchErrorBoundary>
            </div>
          ) : null}
          {opsOpened ? (
            <div className={opsShown ? "flex min-h-0 min-w-0 flex-1 flex-col" : "hidden"} data-testid="vault-module">
              <WorkbenchErrorBoundary>
                <OpsModule active={opsShown} />
              </WorkbenchErrorBoundary>
            </div>
          ) : null}
        </>}
        overlays={
          <>
            <Toaster />
            <AiConfirmHost />
            <OpenLinkHost />
            <Suspense fallback={null}>
              {shortcutsOpen && <ShortcutCheatSheet open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} activeModule={activeModule} />}
              {networkOpen && <NetworkCheck open={networkOpen} onClose={() => setNetworkOpen(false)} />}
              <ReleaseWelcomeDialog onOpenMcpSettings={openMcpSettings} />
            </Suspense>
          </>
        }
      >
        {/* The Client (kept above), the Broker, Vault (Vault, Argo CD, Jenkins), Settings and REST (since its 2026-11-29
            redesign) are the workbench's own pages. */}
        {clientShown ? null : brokerShown ? (
          <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="broker-workbench-module">
            <WorkbenchErrorBoundary>
              <BrokerModule active={brokerShown} />
            </WorkbenchErrorBoundary>
          </div>
        ) : opsShown ? null : activeModule === "bots" ? (
          <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="bots-workbench-module">
            <WorkbenchErrorBoundary>
              <BotsModule active />
            </WorkbenchErrorBoundary>
          </div>
        ) : activeModule === "settings" ? (
          <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="settings-module">
            <WorkbenchErrorBoundary>
              <SettingsPage />
            </WorkbenchErrorBoundary>
          </div>
        ) : (
          <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="rest-workbench-module">
            <WorkbenchErrorBoundary>
              <RestPage onClose={selectApiClient} />
            </WorkbenchErrorBoundary>
          </div>
        )}
      </PenguinWorkbench>
    </SaseGate>
  );
}
