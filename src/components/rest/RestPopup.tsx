// REST's popups: centred over the page with the kit's fade and zoom, the whole screen on a narrow window. Never a side drawer.
import { useRef, type ReactElement, type ReactNode } from "react";
import { X } from "lucide-react";

import { ICON_BUTTON, useModalFocus } from "@/workbench/components/page";
import { cn } from "@/lib/utils";
import { rs } from "./rest.strings";

export function RestPopup(props: { title: string; onClose(): void; children: ReactNode; footer?: ReactNode; width?: number; testId?: string; head?: ReactNode }): ReactElement {
  const panel = useRef<HTMLElement>(null);
  useModalFocus(panel, props.onClose);
  return (
    // One row as tall as the window: the panel's `100%` is then the window's height, so a long body scrolls inside it.
    <div className="fixed inset-0 z-50 grid grid-rows-[minmax(0,1fr)] place-items-center p-6 max-md:p-0">
      <div className="pg-scrim-in absolute inset-0 bg-[var(--pg-scrim)]" onClick={props.onClose} aria-hidden="true" />
      <section ref={panel} role="dialog" aria-modal="true" aria-label={props.title} data-testid={props.testId} style={{ width: `min(${props.width ?? 600}px, 100%)` }}
        className="pg-dialog-in relative flex max-h-[min(820px,100%)] flex-col rounded-popup border border-border bg-card text-foreground shadow-[var(--pg-shadow-popup)] max-md:h-full max-md:max-h-none max-md:!w-full max-md:rounded-none max-md:border-0">
        <header className="flex shrink-0 items-center gap-2 px-4 pb-2 pt-3.5 max-md:px-3">
          <h3 className="min-w-0 flex-1 truncate text-[15px] font-semibold">{props.title}</h3>
          {props.head}
          <button type="button" data-pg-close="" className={ICON_BUTTON} aria-label={rs("common.close")} onClick={props.onClose}><X className="h-4 w-4" /></button>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-3 max-md:px-3">{props.children}</div>
        {props.footer && <footer className={cn("flex shrink-0 flex-wrap items-center gap-2 border-t border-border px-4 py-3 max-md:px-3")}>{props.footer}</footer>}
      </section>
    </div>
  );
}
