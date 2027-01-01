// ⌘K: find a request (name and URL) or a past send in this project; a method narrows it. A curl command or a URL
// typed or pasted here opens, on Enter, as a new unsaved request.
import { useMemo, useState, type ReactElement } from "react";
import { Search, X, Zap } from "lucide-react";

import { ICON_BUTTON, TONE_TEXT, usePinned } from "@/workbench/components/page";
import { cn } from "@/lib/utils";
import { rs } from "./rest.strings";
import { METHOD_TONE, pastedKind, searchHistory, searchRequests, type RequestLabel } from "./rest-home";
import { Hit, MethodText, RequestName, StatusCode, timeOf } from "./RestBits";
import { RestPopup } from "./RestPopup";
import type { RestHistoryEntry } from "./rest-history";
import type { RestCollection, RestMethod, RestRequestRecord } from "./rest-types";

const FILTERS: RestMethod[] = ["GET", "POST", "PUT", "PATCH", "DELETE"];
const MAX_ROWS = 50;

export interface RestFindDialogProps {
  requests: RestRequestRecord[];
  labels: Map<string, RequestLabel>;
  collections: RestCollection[];
  history: RestHistoryEntry[];
  onClose(): void;
  onOpen(id: string): void;
  onOpenHistory(entry: RestHistoryEntry): void;
  onPaste(text: string, kind: "curl" | "url"): void;
}

export function RestFindDialog(props: RestFindDialogProps): ReactElement {
  const [query, setQuery] = useState("");
  const [method, setMethod] = useState<RestMethod | null>(null);
  const [cursor, setCursor] = useState(0);
  const bar = usePinned<HTMLDivElement>(query, method);
  const paste = pastedKind(query);
  const found = useMemo(() => (paste ? [] : searchRequests(props.requests, query, method)), [props.requests, query, method, paste]);
  const sends = useMemo(() => (paste || !query.trim() ? [] : searchHistory(props.history, query, method).slice(0, 8)), [props.history, query, method, paste]);
  const rows: Array<{ kind: "request"; r: RestRequestRecord } | { kind: "history"; h: RestHistoryEntry }> = [
    ...found.slice(0, MAX_ROWS).map((r) => ({ kind: "request" as const, r })),
    ...sends.map((h) => ({ kind: "history" as const, h })),
  ];
  const collectionName = (id: string | null) => props.collections.find((c) => c.id === id)?.name ?? "";
  const choose = (i: number) => {
    const row = rows[i];
    if (!row) return;
    if (row.kind === "request") props.onOpen(row.r.id);
    else props.onOpenHistory(row.h);
  };

  return (
    <RestPopup title={rs("find.title")} width={640} testId="rest-find" onClose={props.onClose}>
      {/* The box and the method chips stay at the top as the list scrolls under them (owner 2026-12-06). */}
      <div ref={bar} className="sticky top-0 z-10 -mx-4 -mb-2 bg-card px-4 pb-2 max-md:-mx-3 max-md:px-3" data-testid="rest-find-bar">
      <label className="flex h-10 min-w-0 items-center gap-2 rounded-control border border-input bg-card px-2.5 focus-within:border-ring">
        <Search className="h-4 w-4 shrink-0 text-muted-foreground" />
        <input autoFocus value={query} aria-label={rs("find.label")} spellCheck={false} autoCapitalize="off" autoCorrect="off" data-testid="rest-find-input"
          onChange={(e) => { setQuery(e.target.value); setCursor(0); }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "ArrowDown") { e.preventDefault(); setCursor((c) => Math.min(c + 1, rows.length - 1)); }
            else if (e.key === "ArrowUp") { e.preventDefault(); setCursor((c) => Math.max(c - 1, 0)); }
            else if (e.key === "Enter") { e.preventDefault(); if (paste) props.onPaste(query.trim(), paste); else choose(cursor); }
          }}
          className="min-w-0 flex-1 bg-transparent text-[13.5px] outline-none" />
        {query && <button type="button" className={cn(ICON_BUTTON, "h-6 w-6")} aria-label={rs("find.clear")} onClick={() => setQuery("")}><X className="h-3.5 w-3.5" /></button>}
      </label>
      <div className="mt-2 flex flex-wrap items-center gap-1" role="radiogroup" aria-label={rs("find.method")}>
        {[null, ...FILTERS].map((m) => (
          <button key={m ?? "all"} type="button" role="radio" aria-checked={method === m} onClick={() => { setMethod(m); setCursor(0); }}
            className={cn("h-6 rounded-round px-2 font-mono text-[10.5px] font-bold", method === m ? "bg-foreground text-background" : cn("bg-[var(--pg-ly-well)]", m ? TONE_TEXT[METHOD_TONE[m]] : "font-sans text-muted-foreground"))}>
            {m ?? rs("find.all")}
          </button>
        ))}
        <span className="ml-auto text-[11.5px] text-muted-foreground" data-testid="rest-find-count">{rs("find.count", { found: found.length, total: props.requests.length })}</span>
      </div>
      </div>
      {paste ? (
        <button type="button" onClick={() => props.onPaste(query.trim(), paste)} data-testid="rest-find-paste"
          className="mt-3 flex w-full items-center gap-2 rounded-control bg-[var(--pg-ly-accent-soft)] px-3 py-2.5 text-left text-[13px] text-[var(--pg-ly-accent-ink)]">
          <Zap className="h-4 w-4 shrink-0" /><span className="min-w-0 flex-1">{paste === "curl" ? rs("find.open_curl") : rs("find.open_url")}</span><kbd className="text-[11px]">↵</kbd>
        </button>
      ) : (
        <div className="mt-2 text-[13px]" role="listbox" aria-label={rs("find.title")}>
          <p className="px-2 pb-1 pt-1 text-[11.5px] text-muted-foreground">{rs("find.requests", { count: found.length })}</p>
          {found.length === 0 && <p className="px-2 py-2 text-[12px] text-muted-foreground">{rs("tree.no_matches")}</p>}
          {rows.map((row, i) => row.kind === "request" ? (
            <button key={row.r.id} type="button" role="option" aria-selected={i === cursor} onMouseEnter={() => setCursor(i)} onClick={() => choose(i)}
              className={cn("flex h-8 w-full items-center gap-2 rounded-control px-2 text-left", i === cursor && "bg-accent")}>
              <MethodText method={row.r.method} className="w-[40px]" />
              <span className="min-w-0 flex-1"><RequestName label={props.labels.get(row.r.id)} query={query} /></span>
              <span className="hidden min-w-0 max-w-[40%] truncate font-mono text-[11px] text-muted-foreground min-[900px]:block"><Hit text={row.r.url} query={query} /></span>
              <span className="shrink-0 text-[11.5px] text-muted-foreground">{collectionName(row.r.collectionId)}</span>
            </button>
          ) : (
            <div key={row.h.id}>
              {i === found.slice(0, MAX_ROWS).length && <p className="px-2 pb-1 pt-2 text-[11.5px] text-muted-foreground">{rs("find.history", { count: sends.length })}</p>}
              <button type="button" role="option" aria-selected={i === cursor} onMouseEnter={() => setCursor(i)} onClick={() => choose(i)}
                className={cn("flex h-8 w-full items-center gap-2 rounded-control px-2 text-left", i === cursor && "bg-accent")}>
                <span className="w-[74px] shrink-0 font-mono text-[11.5px] text-muted-foreground">{timeOf(row.h.timestamp)}</span>
                <MethodText method={row.h.snapshot.method} className="w-[40px]" />
                <span className="min-w-0 flex-1 truncate"><Hit text={row.h.requestName || row.h.snapshot.url} query={query} /></span>
                <StatusCode status={row.h.status} />
              </button>
            </div>
          ))}
        </div>
      )}
      <p className="mt-2 flex items-center gap-2 border-t border-border px-2 pt-2 text-[12px] text-muted-foreground"><Zap className="h-3.5 w-3.5" />{rs("find.paste_hint")}</p>
    </RestPopup>
  );
}
