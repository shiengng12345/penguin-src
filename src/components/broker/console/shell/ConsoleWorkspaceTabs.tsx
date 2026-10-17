import { useState, type KeyboardEvent, type ReactNode } from "react";
import { List, X } from "lucide-react";
import type { ConsoleTabView } from "@/hooks/useConsoleWorkspace";

const tabId = (key: string) => `bc-tab-${encodeURIComponent(key)}`;
export const WORKSPACE_PANEL_ID = "bc-workspace-panel";

/** Open-topic tabs (WAI-ARIA tabs, manual activation). A restored tab shows
 *  its name only; activating it (click, Enter or Space) is what opens it
 *  (Invariant 9), so rendering and arrow-key focus never touch the broker.
 *  The tablist's children are role="none" groups holding the tab and its
 *  close button; the close button is a sibling of the tab, not a tab. Tabs
 *  and close buttons are named by the full topic name (two namespaces can
 *  share a short name); the short name is the visible text. With
 *  `onShowList`, an "All topics" button sits before the tablist, outside it. */
export function ConsoleWorkspaceTabs({ tabs, activeKey, onActivate, onClose, onShowList }: {
  tabs: ConsoleTabView[]; activeKey: string | null; onActivate(key: string): void; onClose(key: string): void; onShowList?(): void;
}) {
  const [focusKey, setFocusKey] = useState<string | null>(null);
  if (tabs.length === 0) return null;
  const keys = tabs.map((tab) => tab.key);
  const stop = [focusKey, activeKey].find((key) => key && keys.includes(key)) ?? keys[0];
  const move = (event: KeyboardEvent, index: number) => {
    const next = event.key === "ArrowRight" ? (index + 1) % keys.length
      : event.key === "ArrowLeft" ? (index - 1 + keys.length) % keys.length
      : event.key === "Home" ? 0 : event.key === "End" ? keys.length - 1 : null;
    if (next === null) return;
    event.preventDefault();
    setFocusKey(keys[next]);
    document.getElementById(tabId(keys[next]))?.focus();
  };
  const list = (
    <div className="bc-tabs" role="tablist" aria-label="Open topics">
      {tabs.map((tab, index) => {
        const selected = tab.key === activeKey;
        return (
          <span key={tab.key} role="none" className="bc-tab" data-selected={selected} data-status={tab.status.state}>
            <button type="button" role="tab" id={tabId(tab.key)} aria-selected={selected} aria-controls={selected ? WORKSPACE_PANEL_ID : undefined}
              tabIndex={tab.key === stop ? 0 : -1} aria-label={tab.target.fullName}
              title={tab.status.state === "restored" ? "Not opened in this session" : tab.target.fullName}
              onClick={() => onActivate(tab.key)} onFocus={() => setFocusKey(tab.key)} onKeyDown={(event) => move(event, index)}>{tab.target.shortName}</button>
            <button type="button" className="bc-tab-close" aria-label={`Close ${tab.target.fullName}`} onClick={() => onClose(tab.key)}><X size={12} aria-hidden="true" /></button>
          </span>
        );
      })}
    </div>
  );
  if (!onShowList) return list;
  return (
    <div className="bc-tab-strip">
      <button type="button" className="bc-button" data-variant="ghost" onClick={onShowList}><List size={14} aria-hidden="true" />All topics</button>
      {list}
    </div>
  );
}

/** The panel the selected tab controls; unlabelled and role-less with no active tab. */
export function ConsoleWorkspacePanel({ activeKey, children }: { activeKey: string | null; children?: ReactNode }) {
  return activeKey
    ? <div id={WORKSPACE_PANEL_ID} role="tabpanel" aria-labelledby={tabId(activeKey)} className="bc-tabpanel">{children}</div>
    : <div className="bc-tabpanel">{children}</div>;
}
