import { useEffect, type ReactNode } from "react";
import { Maximize2, Minimize2, X } from "lucide-react";

/** The single shared right drawer (spec §4.3): Send, message detail and
 *  consumer detail reuse it; its owner holds one content value, so drawers
 *  never stack. 640px by default, full width when expanded or narrow. */
export function ConsoleDrawer({ open, title, subtitle, expanded, onExpandedChange, onClose, footer, children }: {
  open: boolean; title: string; subtitle?: string; expanded: boolean; onExpandedChange(next: boolean): void;
  onClose(): void; footer?: ReactNode; children: ReactNode;
}) {
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      event.preventDefault();
      onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, onClose]);
  if (!open) return null;
  return (
    <aside className="bc-drawer" role="complementary" aria-label={title} data-expanded={expanded}>
      <header className="bc-drawer-header">
        <div><h2>{title}</h2>{subtitle && <p className="bc-mono" title={subtitle}>{subtitle}</p>}</div>
        <button type="button" className="bc-button" data-variant="ghost" aria-label={expanded ? "Collapse drawer" : "Expand drawer"} onClick={() => onExpandedChange(!expanded)}>
          {expanded ? <Minimize2 size={15} aria-hidden="true" /> : <Maximize2 size={15} aria-hidden="true" />}
        </button>
        <button type="button" className="bc-button" data-variant="ghost" aria-label="Close drawer" onClick={onClose}><X size={15} aria-hidden="true" /></button>
      </header>
      <div className="bc-drawer-body">{children}</div>
      {footer && <footer className="bc-drawer-footer">{footer}</footer>}
    </aside>
  );
}
