// The REST page when no request is open: what was sent lately (open it, or send it again), how to start, the starred
// requests and the collections. All of it from the stored items and the send history.
import type { ReactElement } from "react";
import { Folder, History, Plus, RotateCcw, Star, Terminal } from "lucide-react";

import { EmptyScene, ICON_BUTTON, PRIMARY_BUTTON, ROW_BUTTON, TEXT_BUTTON, TONE_TEXT, Tag } from "@/workbench/components/page";
import { cn } from "@/lib/utils";
import { rs } from "./rest.strings";
import { METHOD_TONE, envTone, isUnnamed, pathOf, type RequestLabel } from "./rest-home";
import { MethodText, RequestName, StatusCode, timeOf } from "./RestBits";
import type { RestHistoryEntry } from "./rest-history";
import type { RestCollection, RestEnvironment, RestRequestRecord } from "./rest-types";

export interface RestHomeProps {
  recent: RestHistoryEntry[];
  requests: RestRequestRecord[];
  favorites: RestRequestRecord[];
  collections: RestCollection[];
  allCollections: RestCollection[];
  environments: RestEnvironment[];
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
  const envIndex = (id: string | null | undefined) => props.environments.findIndex((e) => e.id === id);
  const sheet = "pg-ly-sheet overflow-hidden";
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
  return (
    <div className="pg-ly-canvas min-h-0 flex-1 overflow-y-auto p-4 max-md:p-2" data-testid="rest-home">
      <div className="mx-auto grid max-w-[1180px] grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)] gap-3 max-[1100px]:grid-cols-1">
        <section className={sheet} data-testid="rest-recent">
          <div className="flex items-center gap-2 border-b border-[var(--pg-ly-line-soft)] px-3 py-2.5">
            <History className="h-4 w-4 text-muted-foreground" /><b className="text-[13.5px]">{rs("home.recent")}</b>
            <span className="text-[12px] text-muted-foreground max-md:hidden">{rs("home.recent_scope")}</span>
            <span className="flex-1" /><button type="button" className={ROW_BUTTON} onClick={props.onAllHistory}>{rs("home.all_history")}</button>
          </div>
          {props.recent.length === 0 && <p className="px-3 py-6 text-center text-[12.5px] text-muted-foreground">{rs("home.no_recent")}</p>}
          {props.recent.map((h) => {
            const saved = h.requestId ? props.requests.find((r) => r.id === h.requestId) : undefined;
            const i = envIndex(h.envId);
            return (
              <div key={h.id} className="flex min-h-[44px] items-center gap-2.5 border-t border-[var(--pg-ly-line-soft)] px-3 text-[13px] first:border-t-0" data-testid="rest-recent-row">
                <button type="button" className="flex min-w-0 flex-1 items-center gap-2.5 text-left" onClick={() => props.onOpenHistory(h)}>
                  <span className="w-[74px] shrink-0 font-mono text-[11.5px] text-muted-foreground">{timeOf(h.timestamp)}</span>
                  <MethodText method={h.snapshot.method} />
                  <span className="min-w-0 flex-1">
                    {saved ? <RequestName label={props.labels.get(saved.id)} tag={false} />
                      : <span className={cn("block truncate", isUnnamed(h.requestName) && "font-mono text-[12px]")}>{isUnnamed(h.requestName) ? pathOf(h.snapshot.url) || rs("page.untitled") : h.requestName}</span>}
                    <span className="block truncate font-mono text-[11px] text-muted-foreground">{[collectionName(h.collectionId), pathOf(h.snapshot.url)].filter(Boolean).join(" · ")}</span>
                  </span>
                </button>
                <span className="shrink-0 max-md:hidden"><Tag tone={envTone(h.envId ? i : null)}>{h.envName ?? rs("top.no_env")}</Tag></span>
                <StatusCode status={h.status} />
                <span className="w-14 shrink-0 text-right font-mono text-[11.5px] text-muted-foreground">{rs("home.ms", { ms: h.elapsedMs })}</span>
                <button type="button" className={cn(ICON_BUTTON, "h-7 w-7")} aria-label={rs("home.resend")} title={rs("home.resend")} onClick={() => props.onResend(h)} data-testid="rest-resend"><RotateCcw className="h-3.5 w-3.5" /></button>
              </div>
            );
          })}
        </section>
        <div className="flex min-w-0 flex-col gap-3">
          <section className="pg-ly-sheet p-3">
            <b className="text-[13.5px]">{rs("home.start")}</b>
            <div className="mt-2 grid grid-cols-3 gap-2">
              {([[Plus, rs("tree.new_request"), "⌘N", props.onNewRequest], [Terminal, rs("home.paste_curl"), "⌘⇧I", props.onCurl], [Folder, rs("sidebar.new_collection"), "", props.onNewCollection]] as const).map(([Icon, label, key, run]) => (
                <button key={label} type="button" onClick={run} className="flex flex-col items-center gap-1 rounded-control bg-[var(--pg-ly-well)] px-2 py-2.5 text-[12.5px] font-medium hover:bg-accent">
                  <Icon className="h-4 w-4 text-primary" />{label}<kbd className="min-h-[14px] text-[10.5px] font-normal text-muted-foreground">{key}</kbd>
                </button>
              ))}
            </div>
          </section>
          <section className={sheet}>
            <div className="flex items-center gap-2 px-3 pt-2.5"><Star className="h-4 w-4 fill-[var(--pg-ly-gold)] text-[var(--pg-ly-gold)]" /><b className="text-[13.5px]">{rs("list.favorites")}</b></div>
            <div className="p-1.5">
              {props.favorites.length === 0 && <p className="px-2 py-2 text-[12px] text-muted-foreground">{rs("home.no_favorites")}</p>}
              {props.favorites.map((r) => (
                <button key={r.id} type="button" onClick={(e) => props.onOpen(r.id, e.metaKey || e.ctrlKey)}
                  onAuxClick={(e) => { if (e.button === 1) { e.preventDefault(); props.onOpen(r.id, true); } }} className="flex h-8 w-full items-center gap-2 rounded-control px-2 text-left text-[13px] hover:bg-accent">
                  <MethodText method={r.method} /><span className="min-w-0 flex-1"><RequestName label={props.labels.get(r.id)} tag={false} /></span>
                  <span className="shrink-0 text-[11.5px] text-muted-foreground">{collectionName(r.collectionId)}</span>
                </button>
              ))}
            </div>
          </section>
          <section className={sheet}>
            <div className="flex items-center gap-2 px-3 pt-2.5"><Folder className="h-4 w-4 text-muted-foreground" /><b className="text-[13.5px]">{rs("sidebar.collections")}</b>
              <span className="text-[12px] text-muted-foreground">{rs("home.request_count", { count: props.requests.filter((r) => props.collections.some((c) => c.id === r.collectionId)).length })}</span></div>
            {props.collections.length === 0 && <p className="px-3 py-2 text-[12px] text-muted-foreground">{rs("list.no_collections")}</p>}
            <div className="grid grid-cols-2 gap-1.5 p-2 max-md:grid-cols-1">
              {props.collections.map((c) => {
                const rows = props.requests.filter((r) => r.collectionId === c.id);
                const unnamed = rows.filter((r) => isUnnamed(r.name)).length;
                return (
                  <button key={c.id} type="button" onClick={() => props.onShowCollection(c.id)} className="flex min-h-[64px] flex-col gap-1.5 rounded-control bg-[var(--pg-ly-well)] px-2.5 py-2 text-left hover:bg-accent">
                    <span className="flex min-w-0 items-center gap-1.5 text-[13px] font-medium"><span className="truncate">{c.name}</span><span className="text-[11.5px] font-normal text-muted-foreground">{rows.length}</span></span>
                    <span className="flex h-1.5 overflow-hidden rounded-full bg-border/60">{rows.map((r) => <span key={r.id} className={cn("flex-1 bg-current", TONE_TEXT[METHOD_TONE[r.method]])} />)}</span>
                    {unnamed > 0 && <span className="text-[11px] text-muted-foreground">{rs("home.unnamed_count", { count: unnamed })}</span>}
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
