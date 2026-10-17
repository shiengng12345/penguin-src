import { useRef, type KeyboardEvent } from "react";
import { WORKSPACE_TABS, type WorkspaceTab } from "@/lib/broker-console/workspace-state";

const LABEL: Record<WorkspaceTab, string> = { overview: "Overview", messages: "Messages", subscriptions: "Subscriptions", producers: "Producers", config: "Config" };

/** The five sections of an opened topic (WAI-ARIA tabs, roving tabindex). An
 *  arrow key moves DOM focus and selects the section (Ruling E15). */
export function WorkspaceTabs({ value, onChange, panelId }: { value: WorkspaceTab; onChange(tab: WorkspaceTab): void; panelId: string }) {
  const root = useRef<HTMLDivElement>(null);
  const index = WORKSPACE_TABS.indexOf(value);
  const target = (key: string): WorkspaceTab | null => {
    const count = WORKSPACE_TABS.length;
    const next = key === "ArrowRight" ? (index + 1) % count : key === "ArrowLeft" ? (index + count - 1) % count
      : key === "Home" ? 0 : key === "End" ? count - 1 : null;
    return next === null ? null : WORKSPACE_TABS[next];
  };
  const onKeyDown = (event: KeyboardEvent) => {
    const next = target(event.key);
    if (!next) return;
    event.preventDefault();
    onChange(next);
    root.current?.querySelector<HTMLElement>(`[data-section="${next}"]`)?.focus();
  };
  return (
    <div role="tablist" aria-label="Topic sections" className="bc-ws-tabs" ref={root}>
      {WORKSPACE_TABS.map((tab) => (
        <button key={tab} type="button" role="tab" id={`${panelId}-${tab}`} data-section={tab} aria-selected={tab === value} aria-controls={panelId}
          tabIndex={tab === value ? 0 : -1} onClick={() => onChange(tab)} onKeyDown={onKeyDown}>
          {LABEL[tab]}
        </button>
      ))}
    </div>
  );
}
