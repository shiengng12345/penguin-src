import { useState, type ReactNode } from "react";
import { ArrowLeft, Cable, FlaskConical, FolderTree, Gauge, Search, Stethoscope } from "lucide-react";
import type { UseBrokerWorkspaceResult } from "@/hooks/useBrokerWorkspace";
import type { BrokerDestination } from "@/lib/broker-workspace";
import { BrokerConnectionSwitcher } from "./BrokerConnectionSwitcher";
import { BrokerStatus } from "./BrokerStatus";
import { BrokerSidebarContext } from "./BrokerSidebarContent";
import { BrokerSplitView } from "./BrokerSplitView";
import "../broker-workspace.css";

const destinations = [
  ["dashboard", "Dashboard", Gauge], ["explorer", "Explorer", FolderTree], ["playground", "Playground", FlaskConical],
  ["diagnostics", "Diagnostics", Stethoscope], ["connections", "Connections", Cable],
] as const;
export interface BrokerWorkspaceShellProps {
  workspace: Pick<UseBrokerWorkspaceResult, "destination" | "setDestination" | "connectionController" | "connection"> & Partial<Pick<UseBrokerWorkspaceResult, "explorerWidth" | "setExplorerWidth">>;
  onClose(): void; onSearch(): void; children: ReactNode;
}
export function BrokerWorkspaceShell({ workspace, onClose, onSearch, children }: BrokerWorkspaceShellProps) {
  const [sidebarHost, setSidebarHost] = useState<HTMLDivElement | null>(null);
  return <section className="broker-workspace" aria-label="Broker workspace">
    <header className="broker-workspace-toolbar">
      <span className="broker-product-name">Broker</span>
      <BrokerConnectionSwitcher controller={workspace.connectionController} />
      <BrokerStatus connection={workspace.connection} />
      <div className="broker-toolbar-actions">
        <button type="button" onClick={onSearch} aria-label="Broker command palette" title="Commands and observed resources (⌘/Ctrl+K)"><Search size={15} /><span>Search</span></button>
        <button type="button" onClick={onClose}><ArrowLeft size={15} /><span>Home</span></button>
      </div>
    </header>
    <BrokerSidebarContext.Provider value={sidebarHost}>
    <div className="broker-workspace-frame">
      <BrokerSplitView width={workspace.explorerWidth ?? 236} onWidthChange={workspace.setExplorerWidth ?? (() => {})} resizeKey={workspace.destination} primary={<aside className="broker-sidebar" aria-label="Broker navigation and context">
      <nav className="broker-local-navigation" aria-label="Broker destinations">
        {destinations.map(([destination, label, Icon]) => <button type="button" key={destination} aria-current={workspace.destination === destination ? "page" : undefined}
          onClick={() => workspace.setDestination(destination as BrokerDestination)} title={label}><Icon size={16} aria-hidden="true" /><span>{label}</span></button>)}
      </nav>
      <div className="broker-sidebar-context" ref={setSidebarHost}/>
      </aside>} secondary={<main className="broker-workspace-content" data-broker-destination={workspace.destination}>{children}</main>}/>
    </div>
    </BrokerSidebarContext.Provider>
  </section>;
}
