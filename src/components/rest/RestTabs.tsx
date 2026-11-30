// The row of open requests under the REST top bar (direction B, 2026-11-29): 「首页」 first and fixed, then each open
// request (pinned first, with a pin), its method in colour, a dot when unsaved. Click shows it, × or a middle click
// closes it (a pinned one has no ×), right click pins or closes, drag reorders.
import { useRef, useState, type ReactElement, type ReactNode } from "react";
import { House, Pin, X } from "lucide-react";

import { cn } from "@/lib/utils";
import { MenuItem, PointMenu } from "@/workbench/vault/sls/SlsTabs";
import { rs } from "./rest.strings";
import type { RequestLabel } from "./rest-home";
import { useKeptScroll, type RestTab } from "./rest-tabs";
import { MethodText, RequestName } from "./RestBits";
import type { RestMethod } from "./rest-types";

export interface RestTabsProps {
  tabs: RestTab[];
  activeId: string | null;
  methodOf(id: string): RestMethod;
  labelOf(id: string): RequestLabel | undefined;
  unsaved(id: string): boolean;
  onHome(): void;
  onShow(id: string): void;
  onClose(id: string): void;
  onPin(id: string): void;
  onMove(id: string, before: string | null): void;
}

const CELL = "group relative flex shrink-0 items-center gap-1.5 border-r border-[var(--pg-ly-line-soft)] px-2.5 text-[12.5px] transition-colors";
const on = (yes: boolean) => (yes ? "bg-card font-semibold text-foreground" : "text-muted-foreground hover:bg-card/40 hover:text-foreground");

export function RestTabs(props: RestTabsProps): ReactElement {
  const [menu, setMenu] = useState<{ id: string; x: number; y: number; anchor: HTMLElement } | null>(null);
  const dragging = useRef<string | null>(null);
  const name = (id: string) => props.labelOf(id)?.title || rs("page.untitled");
  const menuTab = menu ? props.tabs.find((t) => t.id === menu.id) : undefined;
  return (
    <div role="tablist" aria-label={rs("tabs.label")} data-testid="rest-tabs"
      className="flex h-9 shrink-0 items-stretch overflow-x-auto border-b border-[var(--pg-ly-line-soft)] bg-[var(--pg-ly-nav)]"
      onDragOver={(e) => { if (dragging.current) e.preventDefault(); }}
      onDrop={(e) => { e.preventDefault(); if (dragging.current) props.onMove(dragging.current, null); dragging.current = null; }}>
      <button type="button" role="tab" aria-selected={props.activeId === null} onClick={props.onHome} data-testid="rest-home-button" className={cn(CELL, on(props.activeId === null))}>
        {props.activeId === null && <Mark />}<House className="h-3.5 w-3.5" aria-hidden="true" />{rs("top.home")}
      </button>
      {props.tabs.map((tab) => {
        const shown = tab.id === props.activeId;
        return (
          <div key={tab.id} role="presentation" draggable data-testid="rest-tab" data-pinned={tab.pinned ? "true" : undefined} className={cn(CELL, "max-w-[240px]", on(shown))}
            onDragStart={(e) => { dragging.current = tab.id; e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", tab.id); }}
            onDragEnd={() => { dragging.current = null; }}
            onDrop={(e) => { e.preventDefault(); e.stopPropagation(); if (dragging.current) props.onMove(dragging.current, tab.id); dragging.current = null; }}
            onContextMenu={(e) => { e.preventDefault(); setMenu({ id: tab.id, x: e.clientX, y: e.clientY, anchor: e.currentTarget }); }}
            onAuxClick={(e) => { if (e.button === 1 && !tab.pinned) { e.preventDefault(); props.onClose(tab.id); } }}>
            {shown && <Mark />}
            <button type="button" role="tab" aria-selected={shown} onClick={() => props.onShow(tab.id)} title={name(tab.id)} className="flex h-full min-w-0 items-center gap-1.5 outline-none focus-visible:underline">
              {tab.pinned && <Pin className="h-3 w-3 shrink-0" aria-label={rs("tabs.pinned")} />}
              <MethodText method={props.methodOf(tab.id)} className="w-auto" />
              <span className="min-w-0"><RequestName label={props.labelOf(tab.id)} tag={false} /></span>
              {props.unsaved(tab.id) && <span role="img" aria-label={rs("list.unsaved")} data-testid="rest-tab-unsaved" className="h-2 w-2 shrink-0 rounded-round bg-[var(--pg-ly-info)]" />}
            </button>
            {!tab.pinned && (
              <button type="button" className="grid h-4 w-4 shrink-0 place-items-center rounded-control opacity-50 hover:bg-[var(--pg-ly-well)] hover:opacity-100"
                aria-label={rs("tabs.close", { name: name(tab.id) })} onClick={() => props.onClose(tab.id)} data-testid="rest-tab-close"><X className="h-3 w-3" aria-hidden="true" /></button>
            )}
          </div>
        );
      })}
      {menu && menuTab && (
        <PointMenu x={menu.x} y={menu.y} label={rs("tabs.menu")} anchor={menu.anchor} onClose={() => setMenu(null)} testId="rest-tab-menu">
          <MenuItem testId="rest-tab-pin" onPick={() => { setMenu(null); props.onPin(menuTab.id); }}>{rs(menuTab.pinned ? "tabs.unpin" : "tabs.pin")}</MenuItem>
          <MenuItem testId="rest-tab-menu-close" onPick={() => { setMenu(null); props.onClose(menuTab.id); }}>{rs("tabs.close", { name: name(menuTab.id) })}</MenuItem>
        </PointMenu>
      )}
    </div>
  );
}

const Mark = () => <span aria-hidden="true" className="absolute inset-x-0 top-0 h-[2px] bg-primary" />;

/** One tab's page: keyed by its id by the caller, so its scroll is kept and put back. */
export function TabBody(props: { id: string; children: ReactNode }): ReactElement {
  const ref = useRef<HTMLDivElement>(null);
  useKeptScroll(ref, props.id);
  return <div ref={ref} className="flex min-h-0 min-w-0 flex-1 flex-col">{props.children}</div>;
}
