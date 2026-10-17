import { useEffect, useRef, type ReactNode } from "react";
import { Maximize2, Minimize2, X } from "lucide-react";

/** The single shared right drawer (spec §4.3): Send, message detail and
 *  consumer detail reuse it; its owner holds one content value, so drawers
 *  never stack. 640px by default, full width when expanded or narrow.
 *
 *  Non-modal by design (role="complementary", no aria-modal, no focus trap):
 *  the workspace behind stays usable. On open, focus moves to the drawer's
 *  heading; on close, it returns to the element that opened the drawer, or
 *  to the workspace main region if that element is gone, unless the user has
 *  already moved focus elsewhere. Escape closes it only when no inner layer
 *  (ⓘ tip, select list) claimed the key first via preventDefault and no modal
 *  dialog (`[aria-modal="true"]`) is open. */
export function ConsoleDrawer({ open, title, subtitle, expanded, onExpandedChange, onClose, footer, children }: {
  open: boolean; title: string; subtitle?: string; expanded: boolean; onExpandedChange(next: boolean): void;
  onClose(): void; footer?: ReactNode; children: ReactNode;
}) {
  const aside = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      // A modal dialog (⌘K, Create topic, Switch connection…) owns Escape while it is open.
      if (document.querySelector('[aria-modal="true"]')) return;
      event.preventDefault();
      onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  useEffect(() => {
    if (!open) return;
    const opener = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null;
    const fallback = aside.current?.closest<HTMLElement>("main") ?? aside.current?.parentElement ?? null;
    const drawer = aside.current;
    heading.current?.focus();
    return () => {
      const current = document.activeElement;
      const focusLost = !current || current === document.body || (drawer?.contains(current) ?? false);
      if (!focusLost) return;
      const target = opener?.isConnected ? opener : fallback?.isConnected ? fallback : null;
      if (!target) return;
      if (target === fallback && !target.hasAttribute("tabindex")) target.setAttribute("tabindex", "-1");
      target.focus();
    };
  }, [open]);

  if (!open) return null;
  return (
    <aside ref={aside} className="bc-drawer" role="complementary" aria-label={title} data-expanded={expanded}>
      <header className="bc-drawer-header">
        <div><h2 ref={heading} tabIndex={-1}>{title}</h2>{subtitle && <p className="bc-mono" title={subtitle}>{subtitle}</p>}</div>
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
