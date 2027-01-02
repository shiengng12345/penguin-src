// The response side of an open request: status, time taken, size, when (MYT) and in which environment; the body
// pretty or raw, the headers, the cookies it sets; find, copy, save. Under it, this request's last sends.
import { useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { ChevronDown, ChevronUp, Copy, FileDown, Search } from "lucide-react";
import { EditorView } from "@codemirror/view";
import { openSearchPanel } from "@codemirror/search";

import { ICON_BUTTON, Segmented, StatusPill, jsonHit, useFindDrop, type LayerTone } from "@/workbench/components/page";
import { JsonEditor } from "@/components/ui/json-editor";
import { JsonViewer } from "@/workbench/components/json/JsonViewer";
import type { Json } from "@/workbench/components/json/jsonLines";
import { writeClipboard } from "@/lib/clipboard";
import { parseJsonBody } from "@/lib/jsonpath-mini";
import { computeResponseMatches } from "@/lib/response-search";
import { cn } from "@/lib/utils";
import { rs } from "./rest.strings";
import { setCookies } from "./rest-home";
import { StatusCode, timeOf } from "./RestBits";
import { GrpcWebResponseView, isProtoLensResponse } from "./GrpcWebResponseView";
import type { RestHistoryEntry } from "./rest-history";
import type { RestResponse } from "./rest-types";

const RESPONSE_DISPLAY_CAP = 1_000_000;
/** A JSON body up to this many pretty lines shows in Penguin's JSON viewer (every row copyable).
 *  shortcut: the viewer draws every line, so a longer body stays in the code editor, which draws only what is on
 *  screen; raise it if the viewer learns to draw only what is shown. */
const VIEWER_MAX_LINES = 5000;

export interface RestResponsePanelProps {
  response: RestResponse | null;
  sendError: string | null;
  sending: boolean;
  url: string;
  envName: string;
  /** This request's last sends, newest first. */
  runs: RestHistoryEntry[];
}

export function RestResponsePanel(props: RestResponsePanelProps): ReactElement {
  // The newest send is the answer shown only when they agree (an AI call's stored answer, opened here, wrote no send).
  const first = props.runs[0];
  const latest = first && (props.response ? first.status === props.response.status && first.elapsedMs === props.response.elapsedMs : props.sendError ? first.status === 0 : false) ? first : undefined;
  return (
    <section className="flex min-h-[440px] min-w-0 flex-col overflow-hidden border-t border-[var(--pg-ly-line-soft)] @[860px]:min-h-[300px] @[860px]:border-l @[860px]:border-t-0" data-testid="rest-response">
      <div className="flex min-h-[38px] shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-[var(--pg-ly-line-soft)] px-4">
        <b className="text-[13px]">{rs("resp.title")}</b>
        {props.response && <>
          <StatusPill tone={statusTone(props.response.status)} dot>{props.response.status > 0 ? `${props.response.status}${statusText(props.response.status) ? ` ${statusText(props.response.status)}` : ""}` : "—"}</StatusPill>
          <span className="text-[12px] text-muted-foreground">{rs("home.ms", { ms: props.response.elapsedMs })}</span>
          <span className="text-[12px] text-muted-foreground">{formatBytes(props.response.bodyBytes)}</span>
          {latest && <span className="text-[12px] text-muted-foreground">{timeOf(latest.timestamp)}</span>}
          <span className="text-[12px] text-muted-foreground">{props.envName}</span>
          {props.response.truncated && <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] text-amber-600 dark:text-amber-400">{rs("editor.truncated")}</span>}
        </>}
      </div>
      {props.response
        ? isProtoLensResponse(props.response) ? <GrpcWebResponseView response={props.response} /> : <BodyPanel response={props.response} />
        : props.sendError ? <ErrorResponsePanel error={props.sendError} url={props.url} /> : <ResponseEmptyState sending={props.sending} />}
      {props.runs.length > 0 && (
        <div className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-t border-[var(--pg-ly-line-soft)] px-4 py-2 text-[11.5px]" data-testid="rest-runs">
          <span className="shrink-0 text-muted-foreground">{rs("resp.recent_runs")}</span>
          {props.runs.map((h, i) => (
            <span key={h.id} className={cn("flex shrink-0 items-center gap-1 rounded-round px-2 py-0.5", i === 0 && latest ? "bg-accent" : "bg-[var(--pg-ly-well)]")}>
              <StatusCode status={h.status} /><span className="text-muted-foreground">{rs("resp.run", { ms: h.elapsedMs, time: timeOf(h.timestamp) })}</span>
            </span>
          ))}
        </div>
      )}
    </section>
  );
}

type View = "body" | "headers" | "cookies";

function BodyPanel({ response }: { response: RestResponse }): ReactElement {
  const [view, setView] = useState<View>("body");
  const [raw, setRaw] = useState(false);
  const [showFullBody, setShowFullBody] = useState(false);
  const [bodyCopied, setBodyCopied] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [activeMatch, setActiveMatch] = useState(0);
  // One picked from the list, the current one too: gone to again.
  const [pressed, setPressed] = useState(0);
  const bodyContainerRef = useRef<HTMLDivElement | null>(null);
  const preRef = useRef<HTMLPreElement | null>(null);
  useEffect(() => { setShowFullBody(false); }, [response.body]);

  const parsedBody = useMemo(() => parseJsonBody(response.body), [response.body]);
  const prettyDisplay = useMemo(() => {
    if (raw || !parsedBody.ok || parsedBody.parsed === undefined) return response.body;
    try { return JSON.stringify(parsedBody.parsed, null, 2); } catch { return response.body; }
  }, [parsedBody, response.body, raw]);
  const display = !showFullBody && prettyDisplay.length > RESPONSE_DISPLAY_CAP ? prettyDisplay.slice(0, RESPONSE_DISPLAY_CAP) : prettyDisplay;
  const isDisplayTruncated = !showFullBody && prettyDisplay.length > RESPONSE_DISPLAY_CAP;
  const asEditor = parsedBody.ok && !raw;
  // The viewer finds keys only: 查找 shows the pretty text with the text find while it is open, then the viewer again.
  const viewerFits = useMemo(() => countLines(prettyDisplay) <= VIEWER_MAX_LINES, [prettyDisplay]);
  const asViewer = asEditor && !isDisplayTruncated && viewerFits;
  const cookies = useMemo(() => setCookies(response.headers), [response.headers]);

  const handleToggleSearch = () => {
    setView("body");
    const el = bodyContainerRef.current;
    const editor = el ? EditorView.findFromDOM(el.querySelector(".cm-editor") as HTMLElement ?? el) : null;
    if (editor) { openSearchPanel(editor); return; }
    setSearchOpen((o) => !o);
  };
  const displayLines = useMemo(() => display.split("\n"), [display]);
  const searching = searchOpen && searchQuery.trim().length > 0;
  const searchResult = useMemo(() => computeResponseMatches(displayLines, searching ? searchQuery : ""), [displayLines, searchQuery, searching]);
  const searchMatches = searchResult.flat;
  useEffect(() => { setActiveMatch(0); }, [searchQuery, display]);
  const goNextMatch = () => setActiveMatch((m) => searchMatches.length ? (m + 1) % searchMatches.length : 0);
  const goPrevMatch = () => setActiveMatch((m) => searchMatches.length ? (m - 1 + searchMatches.length) % searchMatches.length : 0);
  const currentMatch = searchMatches[activeMatch];
  const drop = useFindDrop({ query: searchQuery, total: searchMatches.length, current: searchMatches.length ? Math.min(activeMatch, searchMatches.length - 1) : -1, onMove: (i) => { setActiveMatch(i); setPressed((n) => n + 1); }, hit: (i) => jsonHit(displayLines, searchMatches[i].line) });
  useEffect(() => {
    if (!currentMatch || !preRef.current) return;
    preRef.current.querySelector(`[data-line="${currentMatch.line}"]`)?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [currentMatch, pressed]);
  const highlightedHtml = useMemo(() => {
    if (!searching || !searchMatches.length) return null;
    return displayLines.map((line, i) => {
      const ranges = [...(searchResult.perLine.get(i) ?? [])].sort((a, b) => a.start - b.start);
      let out = "";
      let pos = 0;
      for (const r of ranges) {
        out += escapeHtml(line.slice(pos, r.start));
        // i18n-ignore: markup
        out += `<mark class="${r.globalIndex === activeMatch ? "bg-amber-400 text-amber-950 dark:bg-amber-600 dark:text-white" : "bg-amber-500/20 text-inherit"} rounded-sm">${escapeHtml(line.slice(r.start, r.end))}</mark>`;
        pos = r.end;
      }
      // i18n-ignore: markup
      return `<span data-line="${i}">${out}${escapeHtml(line.slice(pos))}</span>`;
    }).join("\n");
  }, [displayLines, searching, searchMatches.length, searchResult.perLine, activeMatch]);

  const save = () => {
    const json = parsedBody.ok;
    const url = URL.createObjectURL(new Blob([response.body], { type: json ? "application/json" : "text/plain" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `response-${response.status}.${json ? "json" : "txt"}`; // i18n-ignore: a file name
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-2 px-4 pt-2">
        <Segmented<View> label={rs("resp.view")} value={view} onChange={setView} testId="rest-resp-view"
          options={[{ value: "body", label: rs("resp.body") }, { value: "headers", label: rs("resp.headers", { count: response.headers.length }) }, { value: "cookies", label: rs("resp.cookies", { count: cookies.length }) }]} />
        <span className="flex-1" />
        {view === "body" && <Segmented label={rs("resp.format")} value={raw ? "raw" : "pretty"} onChange={(v) => setRaw(v === "raw")} testId="rest-resp-format"
          options={[{ value: "pretty", label: rs("resp.pretty") }, { value: "raw", label: rs("resp.raw") }]} />}
        <button type="button" onClick={handleToggleSearch} className={cn(ICON_BUTTON, "h-7 w-7", searchOpen && "bg-accent")} aria-label={rs("editor.find")} title={rs("editor.find")}><Search className="h-3.5 w-3.5" /></button>
        <button type="button" onClick={async () => { try { await writeClipboard(response.body); setBodyCopied(true); window.setTimeout(() => setBodyCopied(false), 1200); } catch { /* the clipboard said no */ } }}
          className={cn(ICON_BUTTON, "h-7 w-7", bodyCopied && "text-emerald-500")} aria-label={rs("editor.copy_body")} title={rs("editor.copy_body")}><Copy className="h-3.5 w-3.5" /></button>
        <button type="button" onClick={save} className={cn(ICON_BUTTON, "h-7 w-7")} aria-label={rs("resp.save")} title={rs("resp.save")}><FileDown className="h-3.5 w-3.5" /></button>
      </div>
      {searchOpen && view === "body" && (
        <div ref={drop.anchor} className="flex items-center gap-2 border-y border-border bg-muted/10 px-3 py-1.5">
          <Search className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          <input {...drop.input} autoFocus value={searchQuery} onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || drop.key(e)) return;
              if (e.key === "Enter") { e.preventDefault(); if (e.shiftKey) goPrevMatch(); else goNextMatch(); }
              else if (e.key === "Escape") { e.preventDefault(); setSearchOpen(false); }
            }}
            aria-label={rs("editor.find")} spellCheck={false} autoComplete="off"
            className="h-6 min-w-0 flex-1 rounded border border-border bg-background px-2 text-[11px] outline-none focus:ring-1 focus:ring-primary/40" />
          <span className="shrink-0 font-mono text-[10px] tabular-nums text-muted-foreground">
            {searchMatches.length ? `${Math.min(activeMatch + 1, searchMatches.length)}/${searchMatches.length}` : searchQuery.trim() ? "0/0" : ""}
          </span>
          <button type="button" onClick={goPrevMatch} disabled={!searchMatches.length} className={cn(ICON_BUTTON, "h-5 w-5")} aria-label={rs("editor.prev_match")}><ChevronUp className="h-3.5 w-3.5" /></button>
          <button type="button" onClick={goNextMatch} disabled={!searchMatches.length} className={cn(ICON_BUTTON, "h-5 w-5")} aria-label={rs("editor.next_match")}><ChevronDown className="h-3.5 w-3.5" /></button>
          {drop.drop}
        </div>
      )}
      {view === "body" ? (
        <div ref={bodyContainerRef} className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
          {asViewer && !searchOpen ? <JsonViewer value={parsedBody.parsed as Json} label={rs("resp.body")} fill edge className="min-w-0 flex-1 [&>div:first-child]:px-4 [&>div:first-child]:pt-2" testId="rest-resp-json" /> : (
          <div className="flex w-full min-w-0 max-w-full flex-1 min-h-0 overflow-hidden px-2 pt-2">
            {asEditor && !asViewer
              ? <JsonEditor value={display} onChange={() => {}} readOnly />
              : highlightedHtml
                ? <pre ref={preRef} className="h-full w-full overflow-auto whitespace-pre-wrap break-all p-2 font-mono text-[11px] leading-relaxed text-foreground/90" dangerouslySetInnerHTML={{ __html: highlightedHtml }} />
                : <pre ref={preRef} className="h-full w-full overflow-auto whitespace-pre-wrap break-all p-2 font-mono text-[11px] leading-relaxed text-foreground/90">{display}</pre>}
          </div>
          )}
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-auto px-4 pb-3 pt-2 font-mono text-[12px]" data-testid={`rest-resp-${view}`}>
          {view === "headers"
            ? <KeyValues rows={response.headers.map((h) => [h.key, h.value])} head={[rs("resp.name"), rs("common.value")]} />
            : cookies.length === 0 ? <p className="py-3 font-sans text-[12px] text-muted-foreground">{rs("resp.no_cookies")}</p>
              : <KeyValues rows={cookies.map((c) => [c.name, c.attributes ? `${c.value}  ·  ${c.attributes}` : c.value])} head={[rs("resp.name"), rs("common.value")]} />}
        </div>
      )}
      {isDisplayTruncated && view === "body" && (
        <div className="flex shrink-0 items-center gap-2 border-t border-border px-3 py-1 text-[10px] text-muted-foreground">
          <span>{rs("editor.showing_first", { kb: (RESPONSE_DISPLAY_CAP / 1024).toFixed(0), total: formatBytes(prettyDisplay.length) })}</span>
          <button type="button" onClick={() => setShowFullBody(true)} className="rounded border border-border px-2 py-0.5 text-foreground hover:bg-accent">{rs("editor.show_full")}</button>
        </div>
      )}
    </div>
  );
}

/** A key–value list, left-aligned so keys and values line up (the owner's exception for key–value tables). */
function KeyValues(props: { rows: Array<[string, string]>; head: [string, string] }): ReactElement {
  return (
    <div className="grid grid-cols-[minmax(120px,32%)_minmax(0,1fr)] text-left">
      <span className="border-b border-[var(--pg-ly-line-soft)] py-1.5 pr-3 font-sans text-[11.5px] text-muted-foreground">{props.head[0]}</span>
      <span className="border-b border-[var(--pg-ly-line-soft)] py-1.5 font-sans text-[11.5px] text-muted-foreground">{props.head[1]}</span>
      {props.rows.map(([k, v], i) => (
        <div key={i} className="contents">
          <span className="break-all border-b border-[var(--pg-ly-line-soft)] py-1.5 pr-3">{k}</span>
          <span className="break-all border-b border-[var(--pg-ly-line-soft)] py-1.5">{v}</span>
        </div>
      ))}
    </div>
  );
}

function ResponseEmptyState({ sending }: { sending: boolean }): ReactElement {
  if (sending) return (
    <div className="flex flex-1 flex-col items-center justify-center gap-2 text-center text-muted-foreground">
      <div className="h-6 w-6 animate-spin rounded-full border-2 border-primary/30 border-t-primary" />
      <p className="text-xs">{rs("editor.sending")}</p><p className="text-[10px]">{rs("editor.esc_to_cancel")}</p>
    </div>
  );
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 py-8 text-center text-muted-foreground">
      <p className="text-sm text-foreground/80">{rs("editor.response_here")}</p>
      <p className="text-[11px]">{rs("editor.fill_url")}</p>
    </div>
  );
}

function ErrorResponsePanel({ error, url }: { error: string; url: string }): ReactElement {
  let kind = rs("editor.error"), message = error;
  try { const p = JSON.parse(error) as { kind?: string; message?: string }; if (p.kind) kind = p.kind; if (p.message) message = p.message; } catch { /* plain text */ }
  return (
    <div className="flex flex-1 min-h-0 min-w-0 flex-col overflow-hidden">
      <div className="flex shrink-0 flex-wrap items-center gap-3 px-3 py-1.5 text-[11px]">
        <span className="rounded bg-red-500/15 px-2 py-0.5 font-mono text-[11px] font-semibold text-red-600 dark:text-red-400">{kind.toUpperCase()}</span>
        <span className="text-muted-foreground">{rs("editor.request_failed")}</span>
      </div>
      <div className="space-y-2 p-3">
        <div><p className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">{rs("editor.message")}</p><p className="mt-1 font-mono text-[11px] text-red-600 dark:text-red-400">{message}</p></div>
        <div><p className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">{rs("editor.url_attempted")}</p><p className="mt-1 break-all font-mono text-[11px] text-foreground/80">{url || rs("editor.empty")}</p></div>
      </div>
    </div>
  );
}

function statusTone(status: number): LayerTone {
  return status === 0 ? "neutral" : status < 300 ? "ok" : status < 400 ? "warn" : "bad";
}
function statusText(status: number): string {
  // i18n-ignore: HTTP reason phrases
  const m: Record<number, string> = { 200: "OK", 201: "Created", 204: "No Content", 301: "Moved Permanently", 302: "Found", 304: "Not Modified", 400: "Bad Request", 401: "Unauthorized", 403: "Forbidden", 404: "Not Found", 409: "Conflict", 422: "Unprocessable", 429: "Too Many Requests", 500: "Server Error", 502: "Bad Gateway", 503: "Service Unavailable", 504: "Gateway Timeout" };
  return m[status] ?? "";
}
function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`; // i18n-ignore: a unit
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`; // i18n-ignore: a unit
}
function countLines(text: string): number {
  let n = 1;
  for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1)) n += 1;
  return n;
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
