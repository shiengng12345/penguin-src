// The flat request list beside the page (Penguin's own look, like Ops › 日志): the note about unnamed requests,
// 收藏 on top, then each collection of the current environment, its name in small grey.
import type { MouseEvent, ReactElement } from "react";
import { Pencil, Plus, Star, Trash2 } from "lucide-react";

import { ICON_BUTTON, Tag } from "@/workbench/components/page";
import { cn } from "@/lib/utils";
import { rs } from "./rest.strings";
import type { RequestLabel } from "./rest-home";
import { MethodText, RequestName } from "./RestBits";
import type { RestCollection, RestRequestRecord } from "./rest-types";

export interface RestRequestListProps {
  collections: RestCollection[];
  requests: RestRequestRecord[];
  favorites: RestRequestRecord[];
  labels: Map<string, RequestLabel>;
  drafts: RestRequestRecord[];
  activeId: string | null;
  unnamedCount: number;
  hasProject: boolean;
  /** `background`: ⌘-click or middle click, opened in a tab without leaving the one shown. */
  onOpen(id: string, background?: boolean): void;
  onNameByPath(): void;
  onNewRequest(collectionId: string): void;
  onNewCollection(): void;
  onRenameCollection(c: RestCollection): void;
  onDeleteCollection(c: RestCollection): void;
  onDeleteRequest(r: RestRequestRecord): void;
}

export function RestRequestList(props: RestRequestListProps): ReactElement {
  const opener = (id: string) => ({
    onClick: (e: MouseEvent) => props.onOpen(id, e.metaKey || e.ctrlKey),
    onAuxClick: (e: MouseEvent) => { if (e.button === 1) { e.preventDefault(); props.onOpen(id, true); } },
  });
  if (!props.hasProject) return <p className="p-4 text-center text-[12px] text-muted-foreground">{rs("sidebar.select_project")}</p>;
  const row = (r: RestRequestRecord, star = false) => (
    <div key={`${star ? "fav-" : ""}${r.id}`} className={cn("group flex h-[30px] items-center gap-1.5 rounded-control px-2", r.id === props.activeId ? "bg-[var(--pg-ly-tree-on)] font-semibold" : "hover:bg-[var(--pg-ly-tree-hover)]")}>
      <button type="button" className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-[13px]" data-testid="rest-list-row" {...opener(r.id)}>
        <MethodText method={r.method} className="w-[38px]" /><span className="min-w-0 flex-1"><RequestName label={props.labels.get(r.id)} tag={false} /></span>
      </button>
      {/* 删除 takes room only when reached: names keep their width, stars one column. */}
      {!star && <button type="button" className={cn(ICON_BUTTON, "h-6 w-0 overflow-hidden opacity-0 hover:text-destructive group-hover:w-6 group-hover:opacity-100 focus-visible:w-6 focus-visible:opacity-100")} aria-label={rs("tree.delete_request")} onClick={() => props.onDeleteRequest(r)}><Trash2 className="h-3 w-3" /></button>}
      {r.favorite && <Star aria-label={rs("list.favorite")} className="h-3.5 w-3.5 shrink-0 fill-[var(--pg-ly-gold)] text-[var(--pg-ly-gold)]" />}
    </div>
  );
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2 py-2" data-testid="rest-request-list">
      {props.unnamedCount > 0 && (
        <div className="flex items-center gap-2 px-3 text-[12px] text-muted-foreground" data-testid="rest-unnamed-note">
          <span className="min-w-0 flex-1 truncate">{rs("list.unnamed_note", { count: props.unnamedCount })}</span>
          <button type="button" className="shrink-0 font-medium text-foreground hover:underline" onClick={props.onNameByPath}>{rs("list.name_by_path")}</button>
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto px-1 text-[13px]">
        {props.drafts.length > 0 && (
          <>
            <p className="px-2 pb-1 pt-1 text-[11.5px] text-muted-foreground">{rs("list.unsaved")}</p>
            {props.drafts.map((d) => (
              <div key={d.id} className={cn("flex h-[30px] items-center gap-1.5 rounded-control px-2", d.id === props.activeId ? "bg-[var(--pg-ly-tree-on)] font-semibold" : "hover:bg-[var(--pg-ly-tree-hover)]")}>
                <button type="button" className="flex min-w-0 flex-1 items-center gap-1.5 text-left" {...opener(d.id)}>
                  <MethodText method={d.method} className="w-[38px]" /><span className="min-w-0 flex-1"><RequestName label={props.labels.get(d.id)} tag={false} /></span>
                </button>
                <Tag tone="info" className="h-[17px] px-1 text-[10.5px]">{rs("list.unsaved")}</Tag>
              </div>
            ))}
          </>
        )}
        {props.favorites.length > 0 && (
          <>
            <p className="px-2 pb-1 pt-1 text-[11.5px] text-muted-foreground">{rs("list.favorites")}</p>
            {props.favorites.map((r) => row(r, true))}
          </>
        )}
        {props.collections.length === 0 && <p className="px-2 py-3 text-[12px] text-muted-foreground">{rs("list.no_collections")}</p>}
        {props.collections.map((c) => {
          const rows = props.requests.filter((r) => r.collectionId === c.id);
          return (
            <div key={c.id} id={`rest-col-${c.id}`} className="scroll-mt-2">
              <div className="group flex items-center gap-1 px-2 pb-1 pt-2.5 text-[11.5px] text-muted-foreground">
                <span className="truncate">{c.name}</span><span className="shrink-0">· {rows.length}</span><span className="flex-1" />
                <button type="button" className={cn(ICON_BUTTON, "h-5 w-5 opacity-0 group-hover:opacity-100 focus-visible:opacity-100")} aria-label={rs("top.rename_named", { name: c.name })} onClick={() => props.onRenameCollection(c)}><Pencil className="h-3 w-3" /></button>
                <button type="button" className={cn(ICON_BUTTON, "h-5 w-5 opacity-0 group-hover:opacity-100 focus-visible:opacity-100")} aria-label={rs("list.new_in", { name: c.name })} onClick={() => props.onNewRequest(c.id)}><Plus className="h-3 w-3" /></button>
                <button type="button" className={cn(ICON_BUTTON, "h-5 w-5 opacity-0 hover:text-destructive group-hover:opacity-100 focus-visible:opacity-100")} aria-label={rs("top.delete_named", { name: c.name })} onClick={() => props.onDeleteCollection(c)}><Trash2 className="h-3 w-3" /></button>
              </div>
              {rows.length === 0 ? <p className="px-2 py-1 text-[11.5px] text-muted-foreground/70">{rs("tree.no_requests")}</p> : rows.map((r) => row(r))}
            </div>
          );
        })}
        <button type="button" className="mx-2 mt-3 flex h-7 items-center gap-1 text-[12px] text-primary" onClick={props.onNewCollection}><Plus className="h-3.5 w-3.5" />{rs("sidebar.new_collection")}</button>
      </div>
    </div>
  );
}
