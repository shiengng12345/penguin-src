// The REST page when no request is open: what was sent lately (open it, or send it again), how to start, the starred
// requests and the collections. All of it from the stored items and the send history.
import type { ReactElement } from "react";
import { Folder, Plus, RotateCcw, Star, Terminal } from "lucide-react";

import { EmptyScene, ICON_BUTTON, PRIMARY_BUTTON, ROW_BUTTON, TEXT_BUTTON } from "@/workbench/components/page";
import { cn } from "@/lib/utils";
import { rs } from "./rest.strings";
import { isUnnamed, pathOf, type RequestLabel } from "./rest-home";
import { EnvDot, MethodText, RequestName, StatusCode, timeOf } from "./RestBits";
import type { RestHistoryEntry } from "./rest-history";
import type { RestCollection, RestRequestRecord } from "./rest-types";

export interface RestHomeProps {
  recent: RestHistoryEntry[];
  requests: RestRequestRecord[];
  favorites: RestRequestRecord[];
  collections: RestCollection[];
  allCollections: RestCollection[];
  labels: Map<string, RequestLabel>;
  onOpenHistory(entry: RestHistoryEntry): void;
  onResend(entry: RestHistoryEntry): void;
  /** `background`: ⌘-click or middle click, opened in a tab while 首页 stays. */
  onOpen(id: string, background?: boolean): void;
  onNewRequest(): void;
  onCurl(): void;
  onNewCollection(): void;
  onShowCollection(id: string): void;
  onAllHistory(): void;
}

export function RestHome(props: RestHomeProps): ReactElement {
  const collectionName = (id: string | null) => props.allCollections.find((c) => c.id === id)?.name ?? "";
  // Nothing sent or saved yet (a first look): what this page is for and how to start, the ways to start right there.
  if (props.recent.length === 0 && props.requests.length === 0) {
    return (
      <div className="pg-ly-canvas min-h-0 flex-1 overflow-y-auto p-4 max-md:p-2" data-testid="rest-home">
        <EmptyScene testId="rest-start" title={rs("home.empty_title")} lead={rs("home.empty_lead")}
          steps={[{ title: rs("home.step_new"), text: rs("home.step_new_text") }, { title: rs("home.step_env"), text: rs("home.step_env_text") }, { title: rs("home.step_send"), text: rs("home.step_send_text") }]}>
          <div className="flex flex-wrap justify-center gap-2">
            <button type="button" className={PRIMARY_BUTTON} onClick={props.onNewRequest} data-testid="rest-start-new"><Plus aria-hidden="true" />{rs("tree.new_request")}</button>
            <button type="button" className={TEXT_BUTTON} onClick={props.onCurl} data-testid="rest-start-curl"><Terminal aria-hidden="true" />{rs("home.paste_curl")}</button>
            <button type="button" className={TEXT_BUTTON} onClick={props.onNewCollection} data-testid="rest-start-collection"><Folder aria-hidden="true" />{rs("sidebar.new_collection")}</button>
          </div>
        </EmptyScene>
      </div>
    );
  }
  // Lines, no boxes (owner 2027-01-02): one line for each past send, its path said once.
  const line = "flex min-h-[30px] w-full items-center gap-2 text-left text-[13px] hover:underline";
  return (
    <div className="pg-ly-canvas min-h-0 flex-1 overflow-y-auto px-5 py-3 max-md:px-3" data-testid="rest-home">
      <div className="grid max-w-[1400px] grid-cols-[minmax(0,1fr)_280px] gap-x-9 gap-y-5 max-[1100px]:grid-cols-1">
        <section data-testid="rest-recent">
          <div className="flex items-center gap-2 pb-1.5">
            <b className="text-[13.5px]">{rs("home.recent")}</b>
            <span className="text-[12px] text-muted-foreground max-md:hidden">{rs("home.recent_scope")}</span>
            <span className="flex-1" /><button type="button" className={ROW_BUTTON} onClick={props.onAllHistory}>{rs("home.all_history")}</button>
          </div>
          {props.recent.length === 0 && <p className="py-6 text-center text-[12.5px] text-muted-foreground">{rs("home.no_recent")}</p>}
          {props.recent.map((h) => {
            const label = h.requestId ? props.labels.get(h.requestId) : undefined;
            const path = pathOf(h.snapshot.url);
            const title = label?.title || (isUnnamed(h.requestName) ? path : h.requestName);
            return (
              <div key={h.id} className="flex min-h-[36px] items-center gap-2.5 border-t border-[var(--pg-ly-line-soft)] text-[13px]" data-testid="rest-recent-row">
                <button type="button" className="flex min-w-0 flex-1 items-center gap-2.5 text-left" onClick={() => props.onOpenHistory(h)}>
                  <span className="w-20 shrink-0 whitespace-nowrap font-mono text-[11.5px] text-muted-foreground">{timeOf(h.timestamp)}</span>
                  <MethodText method={h.snapshot.method} />
                  <span className="min-w-0 max-w-full"><RequestName label={{ title, unnamed: title === path, suffix: null, ordinal: label?.ordinal ?? null }} tag={false} /></span>
                  <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground">{[collectionName(h.collectionId), title === path ? "" : path].filter(Boolean).join(" · ")}</span>
                </button>
                <span className="flex w-28 shrink-0 items-center gap-1.5 text-[12px] text-muted-foreground max-md:hidden"><EnvDot name={h.envName ?? null} className="h-1.5 w-1.5" /><span className="truncate">{h.envName ?? rs("top.no_env")}</span></span>
                <StatusCode status={h.status} />
                <span className="w-14 shrink-0 text-right font-mono text-[11.5px] text-muted-foreground">{rs("home.ms", { ms: h.elapsedMs })}</span>
                <button type="button" className={cn(ICON_BUTTON, "h-7 w-7")} aria-label={rs("home.resend")} title={rs("home.resend")} onClick={() => props.onResend(h)} data-testid="rest-resend"><RotateCcw className="h-3.5 w-3.5" /></button>
              </div>
            );
          })}
        </section>
        <div className="flex min-w-0 flex-col gap-5 pt-1">
          <section>
            <b className="text-[13.5px]">{rs("home.start")}</b>
            <div className="mt-1">
              {([[Plus, rs("tree.new_request"), "⌘N", props.onNewRequest], [Terminal, rs("home.paste_curl"), "⌘⇧I", props.onCurl], [Folder, rs("sidebar.new_collection"), "", props.onNewCollection]] as const).map(([Icon, label, key, run]) => (
                <button key={label} type="button" onClick={run} className={line}><Icon className="h-4 w-4 shrink-0" /><span className="flex-1">{label}</span><kbd className="text-[10.5px] text-muted-foreground">{key}</kbd></button>
              ))}
            </div>
          </section>
          <section>
            <div className="flex items-center gap-2"><Star className="h-4 w-4 fill-[var(--pg-ly-gold)] text-[var(--pg-ly-gold)]" /><b className="text-[13.5px]">{rs("list.favorites")}</b></div>
            <div className="mt-1">
              {props.favorites.length === 0 && <p className="py-1 text-[12px] text-muted-foreground">{rs("home.no_favorites")}</p>}
              {props.favorites.map((r) => (
                <button key={r.id} type="button" onClick={(e) => props.onOpen(r.id, e.metaKey || e.ctrlKey)}
                  onAuxClick={(e) => { if (e.button === 1) { e.preventDefault(); props.onOpen(r.id, true); } }} className={line}>
                  <MethodText method={r.method} /><span className="min-w-0 flex-1"><RequestName label={props.labels.get(r.id)} tag={false} /></span>
                  <span className="shrink-0 text-[11.5px] text-muted-foreground">{collectionName(r.collectionId)}</span>
                </button>
              ))}
            </div>
          </section>
          <section>
            <div className="flex items-center gap-2"><Folder className="h-4 w-4 text-muted-foreground" /><b className="text-[13.5px]">{rs("sidebar.collections")}</b>
              <span className="text-[12px] text-muted-foreground">{rs("home.request_count", { count: props.requests.filter((r) => props.collections.some((c) => c.id === r.collectionId)).length })}</span></div>
            <div className="mt-1">
              {props.collections.length === 0 && <p className="py-1 text-[12px] text-muted-foreground">{rs("list.no_collections")}</p>}
              {props.collections.map((c) => {
                const rows = props.requests.filter((r) => r.collectionId === c.id);
                const unnamed = rows.filter((r) => isUnnamed(r.name)).length;
                return (
                  <button key={c.id} type="button" onClick={() => props.onShowCollection(c.id)} className={line}>
                    <span className="truncate">{c.name}</span><span className="flex-1 text-[11.5px] text-muted-foreground">{rows.length}</span>
                    {unnamed > 0 && <span className="shrink-0 text-[11.5px] text-muted-foreground">{rs("home.unnamed_count", { count: unnamed })}</span>}
                  </button>
                );
              })}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
