import { X } from "lucide-react";
import type { ConsoleTabView } from "@/hooks/useConsoleWorkspace";

/** Open-topic tabs. A restored tab shows its name only; activating it is what
 *  opens it (Invariant 9), so rendering here never touches the broker. */
export function ConsoleWorkspaceTabs({ tabs, activeKey, onActivate, onClose }: {
  tabs: ConsoleTabView[]; activeKey: string | null; onActivate(key: string): void; onClose(key: string): void;
}) {
  if (tabs.length === 0) return null;
  return (
    <div className="bc-tabs" role="tablist" aria-label="Open topics">
      {tabs.map((tab) => {
        const selected = tab.key === activeKey;
        return (
          <span key={tab.key} className="bc-tab" data-selected={selected} data-status={tab.status.state}>
            <button type="button" role="tab" aria-selected={selected} title={tab.target.fullName} onClick={() => onActivate(tab.key)}>{tab.target.shortName}</button>
            <button type="button" className="bc-tab-close" aria-label={`Close ${tab.target.shortName}`} onClick={() => onClose(tab.key)}><X size={12} aria-hidden="true" /></button>
          </span>
        );
      })}
    </div>
  );
}
