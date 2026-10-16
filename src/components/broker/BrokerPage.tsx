// The one connections owner and workspace-lifetime Inspector controller.
// Destination components consume this shared controller and retained evidence.
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useBrokerConnections } from "@/hooks/useBrokerConnections";
import { useBrokerPlayground } from "@/hooks/useBrokerPlayground";
import { useBrokerWorkspace } from "@/hooks/useBrokerWorkspace";
import { resolveBrokerShortcut } from "@/lib/broker-shortcuts";
import type { BrokerDestination } from "@/lib/broker-workspace";
import { BrokerCommandPalette } from "./workspace/BrokerCommandPalette";
import { BrokerShortcutHelp } from "./workspace/BrokerShortcutHelp";
import { ConnectionActions } from "./ConnectionActions";
import { BrokerOverviewTab } from "./BrokerOverviewTab";
import { BrokerTopicsTab } from "./BrokerTopicsTab";
import { BrokerSendTab } from "./BrokerSendTab";
import { BrokerDeveloperTab } from "./BrokerDeveloperTab";
import { BrokerWorkspaceShell } from "./workspace/BrokerWorkspaceShell";
import type { BrokerNavigationGuard } from "./workspace/BrokerConnections";

interface BrokerPageProps { onClose(): void; onRegisterExitGuard?(guard: BrokerNavigationGuard | null): void; }
const legacyDestinations: Record<string, BrokerDestination> = {
  connections: "connections", overview: "dashboard", topics: "explorer", send: "playground", developer: "diagnostics",
};
export function BrokerPage({ onClose, onRegisterExitGuard }: BrokerPageProps) {
  const conn = useBrokerConnections();
  const workspace = useBrokerWorkspace(conn);
  const [shortcutHelp, setShortcutHelp] = useState(false);
  const [palette, setPalette] = useState(false);
  const { connection, destination } = workspace;
  const navigationGuard = useRef<BrokerNavigationGuard | null>(null);
  const registerNavigationGuard = useCallback((guard: BrokerNavigationGuard | null) => { navigationGuard.current = guard; }, []);
  const requestNavigation = useCallback<BrokerNavigationGuard>((continuation) => {
    if (navigationGuard.current) navigationGuard.current(continuation);
    else continuation();
  }, []);
  useLayoutEffect(() => { onRegisterExitGuard?.(requestNavigation); return () => onRegisterExitGuard?.(null); }, [onRegisterExitGuard, requestNavigation]);
  const setDestination = (next: BrokerDestination) => { if (next !== destination) requestNavigation(() => workspace.setDestination(next)); };
  const guardedConnections = { ...conn, setActive: (id: string | null) => { if (id !== conn.activeId) requestNavigation(() => conn.setActive(id)); } };
  const presentation = { ...workspace, setDestination, connectionController: guardedConnections,
    openTopic: (target: Parameters<typeof workspace.openTopic>[0]) => requestNavigation(() => workspace.openTopic(target)),
    openPlayground: (target: Parameters<typeof workspace.openPlayground>[0]) => requestNavigation(() => workspace.openPlayground(target)),
  };
  const playground = useBrokerPlayground(connection, workspace.playgroundTarget, workspace.protectSendTarget);
  const refresh = () => {
    if (destination === "playground") void playground.refreshHistory();
    else if (destination === "diagnostics" || destination === "connections") { if (connection) void conn.test(connection.id); }
    else window.dispatchEvent(new Event("broker:refresh"));
  };
  const search = () => {
    const active = document.querySelector('.broker-workspace');
    const input = active?.querySelector<HTMLInputElement>('input[role="searchbox"]:not(:disabled), input[aria-label="Search namespace"]');
    if (input && !input.closest('details:not([open])')) input.focus();
    else if (destination === "explorer") window.dispatchEvent(new Event("broker:open-topic-jump"));
    else setPalette(true);
  };
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (palette || shortcutHelp || document.querySelector('[role="dialog"], [role="menu"]')) return;
      const target = event.target;
      // The mounted Broker owns body shortcuts. Focused controls in the global
      // rail or another module retain their own keyboard contract.
      if (target instanceof HTMLElement && target !== document.body && !target.closest('.broker-workspace')) return;
      const shortcut = resolveBrokerShortcut(event);
      if (!shortcut || (shortcut === "close" && (destination !== "explorer" || !workspace.activeTopic))) return;
      event.preventDefault();
      if (shortcut === "palette") setPalette(true);
      else if (shortcut === "search") search();
      else if (shortcut === "close") { workspace.closeTabs("current"); requestAnimationFrame(() => { (document.querySelector<HTMLElement>('.broker-topic-tabs [aria-selected="true"]') ?? document.getElementById('broker-open-topic-trigger'))?.focus(); }); }
      else if (shortcut === "help") setShortcutHelp(true);
      else if (shortcut === "refresh") refresh();
      else setDestination(legacyDestinations[shortcut]);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });
  return <BrokerWorkspaceShell workspace={presentation} onClose={() => requestNavigation(onClose)} onSearch={() => setPalette(true)}>
    {palette && <BrokerCommandPalette workspace={presentation} onClose={() => setPalette(false)} onHelp={() => setShortcutHelp(true)} onRefresh={refresh} />}
    {shortcutHelp && <BrokerShortcutHelp onClose={() => setShortcutHelp(false)} />}
    {destination === "connections" && <ConnectionActions connections={conn.connections} activeId={conn.activeId} setActive={guardedConnections.setActive} save={conn.save} remove={conn.remove} test={conn.test} state={conn.state} error={conn.error} onRegisterNavigationGuard={registerNavigationGuard} />}
    {destination === "dashboard" && <BrokerOverviewTab connectionId={connection?.id ?? null} configVersion={connection?.configVersion} environmentFingerprint={connection?.environmentFingerprint} connection={connection} onOpenTopic={presentation.openTopic} onConnections={() => setDestination("connections")} onDiagnostics={() => setDestination("diagnostics")} onExplorer={() => setDestination("explorer")} />}
    {destination === "explorer" && <BrokerTopicsTab connectionId={connection?.id ?? null} environmentConnection={connection} capabilities={connection?.capabilities} environmentFingerprint={connection?.environmentFingerprint ?? null} workspace={presentation} />}
    {destination === "playground" && <BrokerSendTab connection={connection} controller={playground} onTarget={presentation.openPlayground} onConnections={() => setDestination("connections")} />}
    {destination === "diagnostics" && <BrokerDeveloperTab key={connection ? `${connection.id}:${connection.configVersion}:${connection.environmentFingerprint}` : "none"} connection={connection} workspace={workspace} onTest={conn.test} />}
  </BrokerWorkspaceShell>;
}
