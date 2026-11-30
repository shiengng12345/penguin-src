// An open request: its name, collection, 收藏 and cURL copy on top; the URL bar ({{variables}} tinted); then the request
// (params, headers, authorization, body) and the response side by side on a wide window, one above the other on a narrow one.

import { rs } from "./rest.strings";
import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ChevronDown, ChevronUp, Copy, Plus, RotateCcw, Save, Send, Square, Star, X, Braces } from "lucide-react";
import { cn } from "@/lib/utils";
import { Select } from "@/components/ui/select";
import { ICON_BUTTON, PRIMARY_BUTTON, ROW_BUTTON, TEXT_BUTTON, Tag, type LayerTone } from "@/workbench/components/page";
import {
  REST_FOCUS_URL_EVENT,
  REST_SAVE_REQUEST_EVENT,
  REST_SEND_REQUEST_EVENT,
} from "@/lib/rest-events";
import { authToSecretRefs } from "./rest-keychain";
import { RestAuthorizationPanel } from "./RestAuthorizationPanel";
import { buildCurl } from "./rest-curl-builder";
import { applyCurlToRequest } from "./rest-curl-apply";
import { appendHistory, type RestHistoryEntry } from "./rest-history";
import { METHOD_TONE, isUnnamed, pathOf } from "./rest-home";
import { UrlText } from "./RestBits";
import { RestResponsePanel } from "./RestResponsePanel";
import { generatePenguinRequestId, PENGUIN_REQUEST_ID_HEADER } from "@/lib/penguin-request-id";
import { useAppStore } from "@/lib/store";
import type { RestResponseSlot } from "@/lib/store-types";
import { JsonEditor } from "@/components/ui/json-editor";
import { RestKeyValueBody } from "./RestKeyValueBody";
import { fieldsToJson, jsonToFields, newBodyField } from "@/lib/rest-body-fields";
import type { RestHeader, RestMethod, RestRequestRecord, RestResponse } from "./rest-types";
import { writeClipboard } from "@/lib/clipboard";

const METHOD_OPTIONS: { value: RestMethod; label: string }[] = [
  { value: "GET", label: "GET" },
  { value: "POST", label: "POST" },
  { value: "PUT", label: "PUT" },
  { value: "PATCH", label: "PATCH" },
  { value: "DELETE", label: "DELETE" },
  { value: "HEAD", label: "HEAD" },
  { value: "OPTIONS", label: "OPTIONS" },
];

export interface RestRequestEditorProps {
  request: RestRequestRecord;
  onChange: (next: RestRequestRecord) => void;
  envVars?: Record<string, string>;
  envId?: string | null;
  envName?: string;
  collectionName?: string;
  /** A request opened from a pasted curl or URL: kept as a draft (未保存) until 保存 or 放弃. */
  unsaved?: boolean;
  onSaveDraft?: () => void;
  /** 放弃 an unsaved request (the page asks first). */
  onDiscardDraft?: () => void;
  /** This request's last sends, newest first. */
  runs?: RestHistoryEntry[];
  /** After a send is written to history. */
  onSent?: () => void;
  /** Changes to ask for a send (「再发一次」 from the home page), through the normal send. */
  sendSignal?: number;
}

const DEFAULT_REST_SLOT: RestResponseSlot = {
  response: null, sendError: null, sending: false,
  sendVersion: 0, subTab: "body", showFullBody: false,
};

export function RestRequestEditor({ request, onChange, envVars = {}, envId = null, envName = "", collectionName = "", unsaved = false, onSaveDraft, onDiscardDraft, runs = [], onSent, sendSignal = 0 }: RestRequestEditorProps) {
  const interpolate = (text: string): string =>
    text.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, key: string) => envVars[key] ?? "");

  const slot = useAppStore((s): RestResponseSlot => s.restResponses[request.id] ?? DEFAULT_REST_SLOT);
  const { response, sendError, sending } = slot;

  const [savedFlash, setSavedFlash] = useState(false);
  // WHY: collapsed by default to keep the client-module layout — but the
  // section header always shows whether credentials are configured, so auth
  // is never silently injected with zero UI indication.
  const [authOpen, setAuthOpen] = useState(false);
  const [curlCopiedFlash, setCurlCopiedFlash] = useState(false);
  const [clipboardError, setClipboardError] = useState<string | null>(null);
  const [curlPasteFlash, setCurlPasteFlash] = useState<string | null>(null);
  const urlInputRef = useRef<HTMLInputElement | null>(null);
  const urlMirrorRef = useRef<HTMLDivElement | null>(null);

  const patch = (p: Partial<RestRequestRecord>) => onChange({ ...request, ...p });

  const requestRef = useRef(request);
  const sendingRef = useRef(sending);
  useEffect(() => { requestRef.current = request; sendingRef.current = sending; }, [request, sending]);

  // ---- Send (same logic as before, just extracted) ----
  const handleSend = async () => {
    const req = requestRef.current;
    if (sendingRef.current || !req.url.trim()) return;
    const rawUrl = interpolate(req.url);
    const sanitizedUrl = rawUrl.trim().replace(/[?}\s]+$/g, "");
    const myVersion = useAppStore.getState().bumpRestSendVersion(req.id);
    useAppStore.getState().setRestResponseResult(req.id, myVersion, null, null);
    useAppStore.getState().setRestSending(req.id, true);
    let resp: RestResponse | null = null;
    let failure = false;
    try {
      const sendHeaders = req.headers.map((h) => ({ ...h, value: interpolate(h.value) }));
      const sendQuery = req.queryParams.map((q) => ({ ...q, value: interpolate(q.value) }));
      const auth = req.auth;
      if (auth) {
        if (auth.kind === "bearer" && auth.tokenHandleId)
          sendHeaders.push({ key: "Authorization", value: "", enabled: true });
        else if (auth.kind === "basic" && auth.passwordHandleId)
          sendHeaders.push({ key: "Authorization", value: "", enabled: true });
        else if (auth.kind === "api-key" && auth.valueHandleId && auth.name.trim()) {
          const row = { key: auth.name.trim(), value: "", enabled: true };
          if (auth.in === "query") sendQuery.push(row);
          else sendHeaders.push(row);
        }
      }
      // Auto-attach x-penguin-id (matches gRPC client behavior)
      const penguinRequestId = generatePenguinRequestId().value;
      sendHeaders.push({ key: PENGUIN_REQUEST_ID_HEADER, value: penguinRequestId, enabled: true });
      const sendBody = req.body
        ? req.body.mode === "key-value"
          ? // Typed key→value rows serialize to a JSON body (the backend only
            // knows json/raw/form/etc — never "key-value").
            { mode: "json" as const, content: interpolate(fieldsToJson(req.body.fields)) }
          : (req.body.mode === "json" || req.body.mode === "raw")
            ? { ...req.body, content: interpolate(req.body.content) }
            : req.body
        : undefined;
      resp = await invoke<RestResponse>("rest_send_request", {
        payload: {
          req: {
            method: req.method, url: sanitizedUrl,
            headers: sendHeaders, queryParams: sendQuery, body: sendBody,
            timeoutMs: req.timeoutMs, followRedirects: req.followRedirects,
          },
          secretRefs: authToSecretRefs(req.auth),
          collectionId: req.collectionId,
        },
      });
      useAppStore.getState().setRestResponseResult(req.id, myVersion, resp, null);
    } catch (error) {
      failure = true;
      useAppStore.getState().setRestResponseResult(
        req.id, myVersion, null,
        error instanceof Error ? error.message : JSON.stringify(error),
      );
    } finally {
      const currentVersion = useAppStore.getState().restResponses[req.id]?.sendVersion ?? 0;
      if (currentVersion === myVersion) {
        // NOTE: sanitizedUrl is send-only — never write the interpolated URL
        // back into the record, or the {{var}} template is destroyed on save.
        appendHistory({
          status: failure ? 0 : resp?.status ?? 0,
          elapsedMs: resp?.elapsedMs ?? 0, bodyBytes: resp?.bodyBytes ?? 0,
          requestName: isUnnamed(req.name) ? pathOf(req.url) || req.name : req.name, collectionId: req.collectionId,
          requestId: req.id, envId, envName,
          snapshot: {
            method: req.method, url: req.url,
            headers: req.headers, queryParams: req.queryParams,
            body: req.body, auth: req.auth,
            followRedirects: req.followRedirects, timeoutMs: req.timeoutMs,
          },
        });
        onSentRef.current?.();
      }
    }
  };

  const handleCancel = () => {
    useAppStore.getState().bumpRestSendVersion(request.id);
    useAppStore.getState().setRestSending(request.id, false);
  };

  // WHY: the ⌘↩ document listener registers once ([] deps) and would capture
  // the first render's handleSend — whose `interpolate` closes over the first
  // render's envVars. Latest-ref keeps keyboard sends on current env values.
  const handleSendRef = useRef(handleSend);
  handleSendRef.current = handleSend;
  const onSentRef = useRef(onSent);
  onSentRef.current = onSent;
  // 「再发一次」: the home page opens the request and asks for one normal send.
  useEffect(() => { if (sendSignal > 0) void handleSendRef.current(); }, [sendSignal]);

  // ---- Query params (same rows as headers) ----
  const handleAddParam = () => patch({ queryParams: [...request.queryParams, { key: "", value: "", enabled: true }] });
  const handleUpdateParam = (i: number, p: Partial<RestHeader>) =>
    onChange({ ...request, queryParams: request.queryParams.map((q, j) => j === i ? { ...q, ...p } : q) });
  const handleRemoveParam = (i: number) => onChange({ ...request, queryParams: request.queryParams.filter((_, j) => j !== i) });
  const save = () => { if (unsaved) { onSaveDraft?.(); return; } setSavedFlash(true); window.setTimeout(() => setSavedFlash(false), 1200); };
  const saveRef = useRef(save);
  saveRef.current = save;

  // ---- Headers (matching client module style) ----
  const handleAddHeader = () => patch({ headers: [...request.headers, { key: "", value: "", enabled: true }] });
  const handleUpdateHeader = (i: number, p: Partial<typeof request.headers[number]>) =>
    onChange({ ...request, headers: request.headers.map((h, j) => j === i ? { ...h, ...p } : h) });
  const handleRemoveHeader = (i: number) =>
    onChange({ ...request, headers: request.headers.filter((_, j) => j !== i) });

  // ---- Body (JSON/raw editable — matching gRPC client) ----
  const body = request.body;
  const kvFields = body?.mode === "key-value" ? body.fields : [];
  const bodyContent =
    body === undefined || body.mode === "none"
      ? "{}"
      : body.mode === "key-value"
        ? fieldsToJson(body.fields)
        : body.mode === "form-urlencoded" || body.mode === "multipart"
          ? // Legacy form bodies (pre-simplification): show the real fields as
            // urlencoded text instead of a fake "{}" that hides them.
            body.fields
              .filter((f) => f.enabled)
              .map((f) => `${encodeURIComponent(f.key)}=${encodeURIComponent(f.value)}`)
              .join("&")
          : body.content;
  // The mode shown in the editor's toggle. Legacy form/multipart bodies render
  // under "json" (as editable text) since they have no dedicated tab.
  const bodyMode: "json" | "key-value" | "raw" | "binary" | "none" =
    body?.mode === "key-value" || body?.mode === "raw" || body?.mode === "binary" || body?.mode === "none"
      ? body.mode
      : "json";
  const binaryEncoding: "utf8" | "hex" | "base64" =
    body?.mode === "binary" ? body.encoding ?? "utf8" : "hex";
  // Switch body modes, preserving text where it makes sense. Entering Binary
  // clears content (JSON/text isn't valid hex/base64) and defaults to hex —
  // the common case for wire payloads like a gRPC-Web frame.
  const switchBodyMode = (mode: "json" | "key-value" | "raw" | "binary" | "none") => {
    if (mode === body?.mode) return;
    const carryText = body?.mode === "binary" || body?.mode === "none" ? "" : bodyContent;
    switch (mode) {
      case "key-value": {
        const parsed = jsonToFields(carryText || "{}");
        onChange({ ...request, body: { mode: "key-value", fields: parsed.length > 0 ? parsed : [newBodyField()] } });
        break;
      }
      case "json":
        onChange({ ...request, body: { mode: "json", content: carryText || "{}" } });
        break;
      case "raw":
        onChange({ ...request, body: { mode: "raw", content: carryText } });
        break;
      case "binary":
        onChange({ ...request, body: { mode: "binary", content: "", encoding: "hex" } });
        break;
      case "none":
        onChange({ ...request, body: { mode: "none" } });
        break;
    }
  };
  const setBinaryContent = (content: string) =>
    onChange({ ...request, body: { mode: "binary", content, encoding: binaryEncoding } });
  const setBinaryEncoding = (encoding: "utf8" | "hex" | "base64") => {
    if (body?.mode !== "binary") return;
    onChange({ ...request, body: { ...body, encoding } });
  };
  const handleBodyChange = (content: string) =>
    // WHY: keep non-json bodies raw — stamping mode:"json" onto an edited
    // form/raw body would misrepresent what gets sent.
    onChange({
      ...request,
      body: { mode: !request.body || request.body.mode === "json" ? "json" : "raw", content },
    });
  const handleFormatBody = () => {
    try { onChange({ ...request, body: { mode: "json", content: JSON.stringify(JSON.parse(bodyContent), null, 2) } }); }
    catch { /* not JSON */ }
  };

  // ---- Copy curl ----
  const handleCopyCurl = async () => {
    setClipboardError(null);
    try {
      await writeClipboard(await buildCurl(requestRef.current));
      setCurlCopiedFlash(true); window.setTimeout(() => setCurlCopiedFlash(false), 1200);
    } catch (e) {
      setClipboardError(`${rs("editor.clipboard_failed")}${e instanceof Error ? `: ${e.message}` : ""}`);
      window.setTimeout(() => setClipboardError(null), 3500);
    }
  };

  // ---- Event listeners ----
  useEffect(() => {
    const onSend = () => { void handleSendRef.current(); };
    const onSave = () => saveRef.current();
    const onFocusUrl = () => { const el = urlInputRef.current; if (el) { el.focus(); el.select(); } };
    const onEscape = (e: KeyboardEvent) => {
      if (e.key === "Escape" && sendingRef.current) { e.stopPropagation(); handleCancel(); }
    };
    document.addEventListener(REST_SEND_REQUEST_EVENT, onSend);
    document.addEventListener(REST_SAVE_REQUEST_EVENT, onSave);
    document.addEventListener(REST_FOCUS_URL_EVENT, onFocusUrl);
    document.addEventListener("keydown", onEscape, true);
    return () => {
      document.removeEventListener(REST_SEND_REQUEST_EVENT, onSend);
      document.removeEventListener(REST_SAVE_REQUEST_EVENT, onSave);
      document.removeEventListener(REST_FOCUS_URL_EVENT, onFocusUrl);
      document.removeEventListener("keydown", onEscape, true);
    };
  }, []);

  // ---- Render ----
  const sectionHead = "flex items-center justify-between bg-muted/20 px-3 py-1.5";
  const sectionLabel = "text-[11px] font-semibold text-muted-foreground";
  return (
    <div className="@container flex min-h-0 min-w-0 flex-1 flex-col gap-2 overflow-y-auto p-3 max-md:p-2" data-testid="rest-open-request">
      {/* Name, collection, 收藏, cURL, save */}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <input value={request.name} onChange={(e) => patch({ name: e.target.value })} aria-label={rs("editor.request_name")} spellCheck={false}
          style={{ width: `${nameWidthEm(request.name)}em` }}
          className="h-8 min-w-[120px] max-w-[min(420px,100%)] rounded-control border border-transparent bg-transparent px-1.5 text-[16px] font-bold outline-none hover:border-border focus:border-ring" />
        {isUnnamed(request.name) && <Tag className="h-[18px] px-1 text-[10.5px]">{rs("page.untitled")}</Tag>}
        {isUnnamed(request.name) && pathOf(request.url) && (
          <button type="button" className={ROW_BUTTON} onClick={() => patch({ name: pathOf(request.url) })} data-testid="rest-name-by-path">{rs("editor.name_by_path", { path: pathOf(request.url) })}</button>
        )}
        <span className="text-[12px] text-muted-foreground">{collectionName}</span>
        {unsaved && <Tag tone="info">{rs("list.unsaved")}</Tag>}
        <span className="flex-1" />
        {!unsaved && (
          <button type="button" className={cn(ICON_BUTTON, "h-8 w-8")} aria-pressed={!!request.favorite} aria-label={request.favorite ? rs("editor.unfavorite") : rs("editor.favorite")} title={request.favorite ? rs("editor.unfavorite") : rs("editor.favorite")}
            onClick={() => patch({ favorite: request.favorite ? undefined : true })} data-testid="rest-favorite">
            <Star className={cn("h-4 w-4", request.favorite && "fill-[var(--pg-ly-gold)] text-[var(--pg-ly-gold)]")} />
          </button>
        )}
        <button type="button" className={cn(TEXT_BUTTON, "h-8", curlCopiedFlash && "text-emerald-500")} onClick={() => { void handleCopyCurl(); }} title={rs("editor.copy_as_curl")}>
          <Copy />{curlCopiedFlash ? rs("editor.copied") : rs("auth.copy_curl")}
        </button>
        {clipboardError && <span className="text-[10px] text-red-500" title={clipboardError}>⚠ {clipboardError}</span>}
      </div>

      {/* URL bar: method in its colour, the URL with {{variables}} tinted behind a clear input */}
      <div className="flex min-w-0 items-center gap-2">
        <div className="flex h-[38px] min-w-0 flex-1 items-center rounded-control border border-input bg-card focus-within:border-ring">
          <Select value={request.method} onChange={(e) => patch({ method: e.target.value as RestMethod })} options={METHOD_OPTIONS}
            className={cn("h-full w-[96px] shrink-0 border-r border-[var(--pg-ly-line-soft)] font-mono font-bold [&>button]:rounded-none [&>button]:border-0 [&>button]:text-[12.5px]", SELECT_TONE[METHOD_TONE[request.method]])} />
          <div className="relative h-full min-w-0 flex-1">
            <div ref={urlMirrorRef} aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-hidden whitespace-pre px-2.5 font-mono text-[13px] leading-[36px]"><UrlText url={request.url} /></div>
            <input ref={urlInputRef} value={request.url} onChange={(e) => patch({ url: e.target.value })} aria-label="URL" /* i18n-ignore: the same word in every language */
              onScroll={(e) => { if (urlMirrorRef.current) urlMirrorRef.current.scrollLeft = e.currentTarget.scrollLeft; }}
              onKeyDown={(e) => { if (e.nativeEvent.isComposing) return; if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void handleSend(); } }}
              onPaste={(e) => {
                const text = e.clipboardData.getData("text") ?? "";
                if (!text.trim().toLowerCase().startsWith("curl")) return;
                e.preventDefault();
                void (async () => {
                  const result = await applyCurlToRequest(text, request.collectionId);
                  if (!result) {
                    setCurlPasteFlash(rs("editor.curl_not_read"));
                    window.setTimeout(() => setCurlPasteFlash(null), 2500);
                    patch({ url: text }); return;
                  }
                  onChange({ ...request, ...result.patch });
                  const parts = [rs("editor.curl_imported")];
                  if (result.parsedHeaderCount > 0) parts.push(rs("editor.curl_headers", { count: result.parsedHeaderCount }));
                  if (result.hasBody) parts.push(rs("editor.curl_body"));
                  if (result.promotedAuth) parts.push(rs("editor.curl_auth"));
                  setCurlPasteFlash(parts.join(" · ")); window.setTimeout(() => setCurlPasteFlash(null), 2500);
                })();
              }}
              spellCheck={false} autoCapitalize="off" autoCorrect="off" data-testid="rest-url"
              className="relative h-full w-full bg-transparent px-2.5 font-mono text-[13px] text-transparent caret-foreground outline-none selection:bg-primary/30 selection:text-foreground" />
          </div>
        </div>
        {sending ? (
          <button type="button" className={cn(PRIMARY_BUTTON, "h-[38px] bg-destructive hover:bg-destructive/90")} onClick={handleCancel} title={rs("editor.cancel_title")}><Square />{rs("common.cancel")}</button>
        ) : (
          <button type="button" className={cn(PRIMARY_BUTTON, "h-[38px] px-4")} onClick={() => { void handleSend(); }} disabled={!request.url.trim()} title={rs("editor.send_title")}>
            <Send />{rs("editor.send")}<kbd className="rounded bg-white/20 px-1 font-sans text-[10.5px] max-md:hidden">⌘↵</kbd>
          </button>
        )}
        <button type="button" className={cn(unsaved ? PRIMARY_BUTTON : TEXT_BUTTON, "h-[38px]", savedFlash && "text-emerald-500")} onClick={save} title={rs("editor.save_title")} data-testid="rest-save">
          <Save /><span className="max-md:hidden">{savedFlash ? rs("editor.saved") : rs("editor.save")}</span>
        </button>
        {unsaved && onDiscardDraft && (
          <button type="button" className={cn(TEXT_BUTTON, "h-[38px]")} onClick={onDiscardDraft} title={rs("editor.discard_title")} data-testid="rest-discard">{rs("editor.discard")}</button>
        )}
      </div>
      {curlPasteFlash && (
        <div className="shrink-0 rounded-control bg-emerald-500/10 px-3 py-1 text-[11px] text-emerald-700 dark:text-emerald-300">{curlPasteFlash}</div>
      )}

      {/* Request and response: side by side when there is room, one above the other when not */}
      <div className="grid shrink-0 grid-cols-1 gap-3 @[860px]:min-h-0 @[860px]:flex-1 @[860px]:shrink @[860px]:grid-cols-2" data-testid="rest-split">
        <section className="pg-ly-sheet flex min-h-[440px] min-w-0 flex-col overflow-hidden @[860px]:min-h-[300px]" data-testid="rest-request">
          <div className="flex shrink-0 items-center border-b border-[var(--pg-ly-line-soft)] px-3 py-2"><b className="text-[13px]">{rs("editor.request")}</b></div>
          <div className="flex min-h-0 flex-1 flex-col overflow-auto">
            <KeyValueRows title={rs("editor.params")} rows={request.queryParams} onAdd={handleAddParam} onUpdate={handleUpdateParam} onRemove={handleRemoveParam} headClass={sectionHead} labelClass={sectionLabel} />
            <KeyValueRows title={rs("editor.headers")} rows={request.headers} onAdd={handleAddHeader} onUpdate={handleUpdateHeader} onRemove={handleRemoveHeader} headClass={sectionHead} labelClass={sectionLabel} />

            {/* Authorization — collapsible; the header always says whether a credential is set */}
            <div className="border-b border-border">
              <button type="button" onClick={() => setAuthOpen((open) => !open)} className={cn(sectionHead, "w-full")}>
                <span className={sectionLabel}>
                  {rs("editor.auth")}
                  {request.auth && request.auth.kind !== "none" && (
                    <span className="ml-1.5 text-primary">· {rs("editor.auth_configured", { kind: request.auth.kind })}</span>
                  )}
                </span>
                {authOpen ? <ChevronUp className="h-3 w-3 opacity-60" /> : <ChevronDown className="h-3 w-3 opacity-60" />}
              </button>
              {authOpen && (
                <div className="px-3 py-2">
                  <RestAuthorizationPanel request={request} onChange={onChange} />
                </div>
              )}
            </div>

            {/* Body — JSON / key-value / raw text / binary (hex·base64) / none */}
            <div className="flex min-h-[220px] flex-1 flex-col">
              <div className={cn(sectionHead, "border-b border-border")}>
                <div className="flex flex-wrap items-center gap-2">
                  <span className={sectionLabel}>{rs("editor.body")}</span>
                  <div className="flex items-center gap-0.5 rounded border border-border p-0.5">
                    {([["json", "JSON"], ["key-value", rs("editor.mode.key_value")], ["raw", rs("editor.mode.raw")], ["binary", rs("editor.mode.binary")], ["none", rs("editor.mode.none")]] as const).map(([m, label]) => (
                      <button key={m} type="button" onClick={() => switchBodyMode(m)}
                        className={cn("rounded px-1.5 py-0.5 text-[10px] font-medium transition-colors", bodyMode === m ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-accent hover:text-accent-foreground")}>
                        {label}
                      </button>
                    ))}
                  </div>
                  {bodyMode === "binary" && (
                    <div className="flex items-center gap-0.5 rounded border border-border p-0.5">
                      {/* i18n-ignore: encodings */}
                      {(["hex", "base64", "utf8"] as const).map((enc) => (
                        <button key={enc} type="button" onClick={() => setBinaryEncoding(enc)}
                          className={cn("rounded px-1.5 py-0.5 text-[10px] font-medium transition-colors", binaryEncoding === enc ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-accent hover:text-accent-foreground")}>
                          {enc}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
                {bodyMode === "json" && (
                  <div className="flex gap-0.5">
                    <button type="button" className={cn(ICON_BUTTON, "h-5 w-5")} onClick={handleFormatBody} aria-label={rs("editor.format_json")} title={rs("editor.format_json")}><Braces className="h-3 w-3" /></button>
                    <button type="button" className={cn(ICON_BUTTON, "h-5 w-5")} onClick={() => onChange({ ...request, body: { mode: "json", content: "{}" } })} aria-label={rs("editor.reset")} title={rs("editor.reset")}><RotateCcw className="h-3 w-3" /></button>
                  </div>
                )}
              </div>
              <div className="min-h-0 w-full flex-1 overflow-auto">
                {bodyMode === "key-value" ? (
                  <RestKeyValueBody fields={kvFields} onChange={(fields) => onChange({ ...request, body: { mode: "key-value", fields } })} />
                ) : bodyMode === "none" ? (
                  <div className="flex h-full items-center justify-center p-4 text-[11px] text-muted-foreground">{rs("editor.no_body")}</div>
                ) : bodyMode === "binary" ? (
                  // What the box takes is said above it, never inside it.
                  <div className="flex h-full flex-col">
                    <p className="shrink-0 px-3 pt-2 text-[11px] text-muted-foreground" id="rest-binary-hint">
                      {binaryEncoding === "hex" ? rs("editor.hex_hint") : binaryEncoding === "base64" ? rs("editor.base64_hint") : rs("editor.utf8_hint")}
                    </p>
                    <textarea value={body?.mode === "binary" ? body.content : ""} onChange={(e) => setBinaryContent(e.target.value)} spellCheck={false} aria-describedby="rest-binary-hint"
                      className="min-h-0 w-full flex-1 resize-none bg-transparent px-3 py-2 font-mono text-xs text-foreground outline-none" />
                  </div>
                ) : (
                  <JsonEditor value={bodyContent} onChange={handleBodyChange} />
                )}
              </div>
            </div>
          </div>
        </section>
        <RestResponsePanel response={response} sendError={sendError} sending={sending} url={request.url} envName={envName} runs={runs} />
      </div>
    </div>
  );
}

// The method's colour on the select's shown value (the kit's tone colours, written out for Tailwind to find).
const SELECT_TONE: Record<LayerTone, string> = {
  ok: "[&>button>span]:!text-[var(--pg-ly-ok-ink)]", warn: "[&>button>span]:!text-[var(--pg-ly-warn-ink)]", info: "[&>button>span]:!text-[var(--pg-ly-info)]",
  violet: "[&>button>span]:!text-[var(--pg-ly-violet)]", bad: "[&>button>span]:!text-destructive", accent: "[&>button>span]:!text-[var(--pg-ly-accent-ink)]", neutral: "[&>button>span]:!text-muted-foreground",
};

/** About how wide a name is, in em (CJK about 1, Latin about 0.6), so the collection name sits right after it. */
function nameWidthEm(name: string): number {
  return [...name].reduce((sum, ch) => sum + (ch.codePointAt(0)! > 0x2e80 ? 1.05 : 0.62), 1.4);
}

/** Headers or params: key–value rows, left-aligned so keys and values line up (the owner's exception). */
function KeyValueRows(props: { title: string; rows: RestHeader[]; onAdd(): void; onUpdate(i: number, p: Partial<RestHeader>): void; onRemove(i: number): void; headClass: string; labelClass: string }) {
  return (
    <div className="border-b border-border">
      <div className={props.headClass}>
        <span className={props.labelClass}>{props.title}{props.rows.length > 0 && <span className="ml-1 font-normal">{props.rows.length}</span>}</span>
        <button type="button" className="inline-flex h-5 items-center rounded px-1.5 text-[10px] font-medium hover:bg-accent" onClick={props.onAdd}>
          <Plus className="mr-1 h-3 w-3" />{rs("editor.add")}
        </button>
      </div>
      {props.rows.length > 0 && (
        <div className="divide-y divide-border text-left">
          {props.rows.map((h, i) => (
            <div key={i} className="group flex items-center gap-1.5 px-3 py-1">
              <input type="checkbox" checked={h.enabled} aria-label={rs("editor.row_on")} onChange={(e) => props.onUpdate(i, { enabled: e.target.checked })}
                className="h-3.5 w-3.5 shrink-0 rounded border-border accent-primary" />
              <input value={h.key} onChange={(e) => props.onUpdate(i, { key: e.target.value })} aria-label={rs("editor.key")} autoCorrect="off" autoCapitalize="off" spellCheck={false}
                className="h-7 min-w-0 flex-1 rounded border border-transparent bg-transparent px-1.5 font-mono text-xs focus:border-border focus:outline-none" />
              <span className="shrink-0 text-xs text-muted-foreground/40">:</span>
              <input value={h.value} onChange={(e) => props.onUpdate(i, { value: e.target.value })} aria-label={rs("common.value")} autoCorrect="off" autoCapitalize="off" spellCheck={false}
                className="h-7 min-w-0 flex-[2] rounded border border-transparent bg-transparent px-1.5 font-mono text-xs focus:border-border focus:outline-none" />
              <button type="button" onClick={() => props.onRemove(i)} aria-label={rs("editor.remove_row")}
                className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded opacity-0 transition-opacity hover:bg-destructive/10 focus-visible:opacity-100 group-hover:opacity-100">
                <X className="h-3 w-3 text-muted-foreground" />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
