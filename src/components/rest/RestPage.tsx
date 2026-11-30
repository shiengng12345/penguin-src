// The REST page (owner-approved 2026-11-29: C's home page, search and paste-a-curl, with B's look and the
// environment dots always on top):
//   ┌─ env colour strip ───────────────────────────────────────────────────────────┐
//   │ ☰ Project ▾   [ 🔍 ⌘K ]   ● 不分环境 ● QAT ● UAT  变量 6  cURL  + 新建          │
//   │ 首页 │ POST 创建订单 × │ 📌 GET /health │ GET /v1/refunds ● ×     (open request tabs) │
//   ├──────────────┬───────────────────────────────────────────────────────────────┤
//   │ 收藏          │ home: 最近发过 | 开始 · 收藏 · 集合                              │
//   │ 订单 · 9      │ or an open request: request ‖ response (stacked when narrow)   │
//   └──────────────┴───────────────────────────────────────────────────────────────┘
import { rs, useRestLanguage } from "./rest.strings";
import { useEffect, useMemo, useState, type ReactElement, type ReactNode } from "react";

import { ConfirmDialog, DANGER_BUTTON, LAYERED, PRIMARY_BUTTON, TEXT_BUTTON } from "@/workbench/components/page";
import { Input } from "@/components/ui/input";
import { useAppStore } from "@/lib/store";
import {
  REST_CLOSE_TAB_EVENT,
  REST_FOCUS_SEARCH_EVENT,
  REST_NEW_REQUEST_EVENT,
  REST_OPEN_CURL_IMPORT_EVENT,
  REST_OPEN_HISTORY_EVENT,
} from "@/lib/rest-events";
import {
  createCollection, createEnvironment, createProject, createRequest, deleteCollection, deleteEnvVar, deleteEnvironment,
  deleteProject, deleteRequest, loadCollections, loadEnvVars, loadEnvironments, loadProjects, loadRequests,
  renameCollection, renameEnvironment, renameProject, upsertEnvVar, upsertRequest,
} from "./rest-storage";
import { onRestStoreChange, onRestStoreSaveError, storeDiscardDraft, storeList, storeSave } from "./rest-store";
import type { RestAuth, RestBody, RestCollection, RestEnvVar, RestEnvironment, RestError, RestHeader, RestMethod, RestProject, RestRequest, RestRequestRecord, RestResponse } from "./rest-types";
import { RestRequestEditor } from "./RestRequestEditor";
import { RestNewRequestDialog } from "./RestNewRequestDialog";
import { RestCurlImportDialog } from "./RestCurlImportDialog";
import { RestHistoryPanel } from "./RestHistoryPanel";
import { loadHistory, type RestHistoryEntry } from "./rest-history";
import { handleIdForAuth, resolveSecretMasked, stripAuthHandle } from "./rest-keychain";
import { applyCurlToRequest } from "./rest-curl-apply";
import { pathOf, recentRuns, renamePlan, requestLabels } from "./rest-home";
import { RestTopBar } from "./RestTopBar";
import { RestRequestList } from "./RestRequestList";
import { RestHome } from "./RestHome";
import { RestEnvDialog } from "./RestEnvDialog";
import { RestFindDialog } from "./RestFindDialog";
import { RestPopup } from "./RestPopup";
import { RestTabs, TabBody } from "./RestTabs";
import { afterClose, moveTab, openTab, shownTabs, togglePin, type RestTab } from "./rest-tabs";
import { useOpenTarget } from "@/workbench/openLink";
import { readAiCall } from "@/workbench/client/clientAiCall";
import { notify } from "@/workbench/components/page/noticeStore";
import { t } from "@/workbench/lib/i18n";

export interface RestPageProps {
  onClose: () => void;
}

type NamePrompt = { title: string; label: string; initial: string; submit(name: string): void };
type Confirm = { title: string; body: ReactNode; label: string; danger?: boolean; run(): void; alt?: { label: string; run(): void } };

const RECENT = 10;
const RUNS = 6;

// Unsaved requests (a pasted curl or URL, or a past send whose request is gone) are kept in the store's drafts, each
// in its own tab: leaving REST and coming back, or a restart, keeps them, marked 未保存, until 保存 or 放弃.
const storedDrafts = (): RestRequestRecord[] => storeList<RestRequestRecord>("drafts");
/** The open tabs as the store holds them now (not as the last render saw them). */
const freshTabs = (): RestTab[] => {
  const drafts = storedDrafts();
  const ids = new Set([...loadRequests(), ...drafts].map((r) => r.id));
  return shownTabs(storeList<RestTab>("tabs"), (id) => ids.has(id), drafts.map((d) => d.id));
};

function newRequestId(): string {
  return `req_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

export function RestPage({ onClose }: RestPageProps): ReactElement {
  useRestLanguage();
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      // An inline editor or a popup takes its own Escape; only a bare Escape closes the module.
      if (e.key === "Escape" && !e.defaultPrevented && !document.querySelector('[aria-modal="true"], [role="menu"]')) onClose();
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [onClose]);

  const [projects, setProjects] = useState<RestProject[]>(() => loadProjects());
  const [environments, setEnvironments] = useState<RestEnvironment[]>(() => loadEnvironments());
  const [collections, setCollections] = useState<RestCollection[]>(() => loadCollections());
  const [requests, setRequests] = useState<RestRequestRecord[]>(() => loadRequests());
  const [envVars, setEnvVars] = useState<RestEnvVar[]>(() => loadEnvVars());
  const [history, setHistory] = useState<RestHistoryEntry[]>(() => loadHistory());
  const reload = () => {
    setProjects(loadProjects()); setEnvironments(loadEnvironments()); setCollections(loadCollections());
    setRequests(loadRequests()); setEnvVars(loadEnvVars()); setHistory(loadHistory()); setDraftsState(storedDrafts()); setTabState(storeList<RestTab>("tabs"));
  };
  // The AI changed the store: show what is there now.
  useEffect(() => onRestStoreChange(reload), []);

  // Session-only workspace state (Zustand), so a module switch keeps the open request.
  const workspace = useAppStore((s) => s.restWorkspace);
  const setWorkspace = useAppStore((s) => s.setRestWorkspace);
  const { selectedProjectId, selectedEnvId, activeTabId: activeRequestId, lastCollectionId } = workspace;
  const setSelectedProjectId = (id: string | null) => setWorkspace({ selectedProjectId: id });
  const setSelectedEnvId = (id: string | null) => setWorkspace({ selectedEnvId: id });
  const setActiveRequestId = (id: string | null) => setWorkspace({ activeTabId: id });
  useEffect(() => {
    if (selectedProjectId === null && projects.length > 0) setSelectedProjectId(projects[0].id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const [drafts, setDraftsState] = useState<RestRequestRecord[]>(storedDrafts);
  const setDrafts = (next: RestRequestRecord[]) => { storeSave("drafts", next); setDraftsState(next); };
  const draftOf = (id: string | null) => drafts.find((d) => d.id === id) ?? null;
  const [tabState, setTabState] = useState<RestTab[]>(() => storeList<RestTab>("tabs"));
  /** Changes the open tabs from what the store holds now, dropping any whose request is gone. */
  const changeTabs = (change: (tabs: RestTab[]) => RestTab[]) => {
    const next = change(freshTabs());
    storeSave("tabs", next);
    setTabState(next);
  };
  /** Gone for good, with a secret only it used (its tab goes when the tabs are next changed). */
  const forgetDraft = (id: string) => {
    storeDiscardDraft(id);
    setDraftsState(storedDrafts());
    useAppStore.getState().clearRestResponse(id);
  };
  /** 放弃: the draft and its tab; when it was shown, its neighbour is shown. */
  const discardDraft = (id: string) => { dropTab(id); forgetDraft(id); };
  const [newRequestOpen, setNewRequestOpen] = useState(false);
  const [curlImportOpen, setCurlImportOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [envsOpen, setEnvsOpen] = useState(false);
  const [findOpen, setFindOpen] = useState(false);
  const [listOpen, setListOpen] = useState(false);
  const [namePrompt, setNamePrompt] = useState<NamePrompt | null>(null);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [resend, setResend] = useState<{ id: string; n: number } | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  useEffect(() => onRestStoreSaveError(() => setWarning(rs("page.save_failed"))), []);
  // The editor takes a resend on its mount; then the signal is spent, so coming back later sends nothing.
  useEffect(() => { if (resend) setResend(null); }, [resend]);

  const project = projects.find((p) => p.id === selectedProjectId) ?? null;
  const projectCollections = useMemo(() => collections.filter((c) => c.projectId === project?.id), [collections, project]);
  const scopeCollections = useMemo(() => projectCollections.filter((c) => c.envId === selectedEnvId), [projectCollections, selectedEnvId]);
  const projectRequests = useMemo(() => {
    const ids = new Set(projectCollections.map((c) => c.id));
    return requests.filter((r) => ids.has(r.collectionId));
  }, [requests, projectCollections]);
  const labels = useMemo(() => requestLabels([...projectRequests, ...drafts]), [projectRequests, drafts]);
  const tabLabels = useMemo(() => requestLabels([...requests, ...drafts]), [requests, drafts]);
  const tabs = useMemo(() => {
    const ids = new Set([...requests, ...drafts].map((r) => r.id));
    return shownTabs(tabState, (id) => ids.has(id), drafts.map((d) => d.id));
  }, [tabState, requests, drafts]);
  const favorites = useMemo(() => projectRequests.filter((r) => r.favorite), [projectRequests]);
  const plan = useMemo(() => renamePlan(projectRequests), [projectRequests]);
  const projectEnvs = useMemo(() => environments.filter((e) => e.projectId === project?.id), [environments, project]);
  const projectHistory = useMemo(() => {
    const ids = new Set(projectCollections.map((c) => c.id));
    return history.filter((h) => h.collectionId && ids.has(h.collectionId));
  }, [history, projectCollections]);
  const recent = projectHistory.slice(0, RECENT);
  const activeRequest = draftOf(activeRequestId) ?? requests.find((r) => r.id === activeRequestId) ?? null;
  // Whatever way a request was opened (new, imported, from the AI), it has a tab.
  useEffect(() => {
    if (activeRequest && !tabs.some((t) => t.id === activeRequest.id)) changeTabs((t) => openTab(t, activeRequest.id));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeRequest?.id]);
  const envName = projectEnvs.find((e) => e.id === selectedEnvId)?.name ?? rs("top.no_env");
  const envVarMap = useMemo(() => {
    const m: Record<string, string> = {};
    for (const v of envVars) if (v.scope === "env" && v.scopeId === selectedEnvId && v.key.trim() && v.value != null) m[v.key.trim()] = v.value;
    return m;
  }, [envVars, selectedEnvId]);
  const varCount = envVars.filter((v) => v.scope === "env" && v.scopeId === selectedEnvId).length;
  const defaultCollectionId =
    lastCollectionId && scopeCollections.some((c) => c.id === lastCollectionId) ? lastCollectionId
      : activeRequest && scopeCollections.some((c) => c.id === activeRequest.collectionId) ? activeRequest.collectionId
        : scopeCollections[0]?.id ?? null;

  // ---- Opening ----
  /** Goes to the project and environment a request belongs to: its collection's, or `envId` (a past send's) when that
   *  environment is still there. */
  const goTo = (record: RestRequestRecord, envId?: string | null) => {
    const collection = collections.find((c) => c.id === record.collectionId);
    if (!collection) return;
    if (collection.projectId !== selectedProjectId) setSelectedProjectId(collection.projectId);
    const env = envId !== undefined && (envId === null || environments.some((e) => e.id === envId && e.projectId === collection.projectId)) ? envId : collection.envId;
    if (env !== selectedEnvId) setSelectedEnvId(env);
    setWorkspace({ lastCollectionId: collection.id });
  };
  /** Opens a saved request (or a draft) in its tab, in the project and environment it belongs to. `background` (⌘-click,
   *  middle click): only its tab, the one shown stays. */
  const openRequest = (id: string, envId?: string | null, background = false) => {
    changeTabs((t) => openTab(t, id));
    if (background) return;
    const record = draftOf(id) ?? requests.find((r) => r.id === id);
    if (record) goTo(record, envId);
    setActiveRequestId(id);
    setListOpen(false);
    setFindOpen(false);
  };
  /** Opens an unsaved request in a new tab, beside any others. */
  const openDraft = (record: RestRequestRecord, envId?: string | null, then?: () => void) => {
    setDrafts([...storedDrafts(), record]);
    changeTabs((t) => openTab(t, record.id));
    goTo(record, envId); setActiveRequestId(record.id); setFindOpen(false); setListOpen(false); then?.();
  };
  /** Shows a tab (or 首页 for null). */
  const showTab = (id: string | null) => { if (id) openRequest(id); else setActiveRequestId(null); };
  /** Takes a tab away; when it was shown, its neighbour is shown. */
  const dropTab = (id: string) => {
    const next = afterClose(tabs, id, activeRequestId);
    changeTabs((t) => t.filter((x) => x.id !== id));
    if (next !== activeRequestId) showTab(next);
  };
  /** × / ⌘W / middle click: an unsaved one asks first (保存并关闭 or 放弃). */
  const closeTab = (id: string) => {
    if (!draftOf(id)) { dropTab(id); return; }
    ask({ title: rs("tabs.close_title"), body: rs("tabs.close_body", { name: tabLabels.get(id)?.title || rs("page.untitled") }), label: rs("tabs.close_save"),
      run: () => { saveDraft(id); dropTab(id); }, alt: { label: rs("tabs.close_discard"), run: () => discardDraft(id) } });
  };
  /** A past send, in the environment it was sent in: its saved request if it is still there, else a new unsaved
   *  request made from what was sent. `resend`: then sent again, through the normal send. */
  const openFromHistory = (entry: RestHistoryEntry, resend = false) => {
    const saved = (entry.requestId && requests.find((r) => r.id === entry.requestId))
      || requests.find((r) => !entry.requestId && r.collectionId === entry.collectionId && r.method === entry.snapshot.method && r.url === entry.snapshot.url);
    if (saved) {
      openRequest(saved.id, entry.envId);
      if (resend) setResend({ id: saved.id, n: Date.now() });
      return;
    }
    const collectionId = entry.collectionId && collections.some((c) => c.id === entry.collectionId) ? entry.collectionId : defaultCollectionId;
    if (!collectionId) { notify("error", rs("find.need_collection")); return; }
    const now = Date.now();
    const { method, url, headers, queryParams, body, auth, followRedirects, timeoutMs } = entry.snapshot;
    const record: RestRequestRecord = { id: newRequestId(), collectionId, name: entry.requestName, method, url, headers, queryParams, body, auth, followRedirects, timeoutMs, createdAt: now, updatedAt: now };
    openDraft(record, entry.envId, resend ? () => setResend({ id: record.id, n: Date.now() }) : undefined);
  };
  /** ⌘K: a pasted curl or URL opens as a new unsaved request, in the collection a new request would go to. A curl's
   *  credential goes to the secret store on paste; 放弃 removes it again unless another request uses it. */
  const openPasted = async (text: string, kind: "curl" | "url") => {
    if (!defaultCollectionId) { notify("error", rs("find.need_collection")); return; }
    const now = Date.now();
    const base: RestRequestRecord = { id: newRequestId(), collectionId: defaultCollectionId, name: "", method: "GET", url: text, headers: [], queryParams: [], followRedirects: true, createdAt: now, updatedAt: now };
    if (kind === "url") { openDraft({ ...base, name: pathOf(text) }); return; }
    const result = await applyCurlToRequest(text, defaultCollectionId);
    if (!result) { notify("error", rs("editor.curl_not_read")); return; }
    const record = { ...base, ...result.patch };
    openDraft({ ...record, name: pathOf(record.url) });
  };
  const saveDraft = (id: string) => {
    const draft = storedDrafts().find((d) => d.id === id);
    if (!draft) return;
    setRequests(upsertRequest(draft));
    setDrafts(storedDrafts().filter((d) => d.id !== id));
  };
  const askDiscardDraft = (id: string) => {
    ask({ title: rs("page.discard_draft_title"), body: rs("page.discard_draft", { name: tabLabels.get(id)?.title || rs("page.untitled") }), label: rs("page.discard_draft_ok"), danger: true,
      run: () => discardDraft(id) });
  };

  // ---- Changing ----
  const askName = (title: string, label: string, initial: string, submit: (name: string) => void) => setNamePrompt({ title, label, initial, submit });
  const ask = (c: Confirm) => setConfirm(c);
  const newProject = () => askName(rs("sidebar.new_project"), rs("common.project_name"), "", (name) => {
    const p = createProject({ name }); setProjects(loadProjects()); setSelectedProjectId(p.id); setSelectedEnvId(null); setActiveRequestId(null);
  });
  const newCollection = () => {
    if (!project) { newProject(); return; }
    askName(rs("sidebar.new_collection"), rs("sidebar.collection_name"), "", (name) => {
      const c = createCollection({ projectId: project.id, envId: selectedEnvId, name }); setCollections(loadCollections()); setWorkspace({ lastCollectionId: c.id });
    });
  };
  const newEnvironment = () => {
    if (!project) return;
    askName(rs("sidebar.new_environment"), rs("sidebar.env_name"), "", (name) => {
      const env = createEnvironment({ projectId: project.id, name }); setEnvironments(loadEnvironments()); setSelectedEnvId(env.id);
    });
  };
  const newRequestIn = (collectionId: string) => {
    const r = createRequest({ collectionId, name: "" });
    setRequests(loadRequests()); setWorkspace({ lastCollectionId: collectionId }); openRequest(r.id);
  };
  const createFromDialog = ({ method, collectionId }: { method: RestMethod; collectionId: string }) => {
    const r = createRequest({ collectionId, name: "" });
    upsertRequest({ ...r, method });
    setRequests(loadRequests()); setWorkspace({ lastCollectionId: collectionId }); setActiveRequestId(r.id); setNewRequestOpen(false);
  };
  const createCollectionFromDialog = (name: string): string => {
    if (!project) return "";
    const c = createCollection({ projectId: project.id, envId: selectedEnvId, name });
    setCollections(loadCollections());
    return c.id;
  };
  const createProjectFromDialog = (name: string) => {
    const p = createProject({ name }); setProjects(loadProjects()); setSelectedProjectId(p.id); setSelectedEnvId(null);
  };
  const importFromCurl = (params: { collectionId: string; name: string; method: RestMethod; url: string; headers: RestHeader[]; body?: RestBody; auth?: RestAuth }) => {
    const r = createRequest({ collectionId: params.collectionId, name: params.name });
    const promoted: RestRequestRecord = { ...r, method: params.method, url: params.url, headers: params.headers, body: params.body, auth: params.auth };
    upsertRequest(promoted);
    setRequests(loadRequests()); setWorkspace({ lastCollectionId: params.collectionId }); setActiveRequestId(promoted.id);
    return promoted;
  };
  const updateRequest = (next: RestRequestRecord) => {
    if (draftOf(next.id)) setDrafts(storedDrafts().map((d) => (d.id === next.id ? next : d)));
    else setRequests(upsertRequest(next));
  };
  const deleteRequestNow = (r: RestRequestRecord) => ask({
    title: rs("tree.delete_request"), body: rs("tree.confirm_delete_request", { name: labels.get(r.id)?.title || rs("page.untitled") }), label: rs("common.delete"), danger: true,
    run: () => {
      deleteRequest({ id: r.id });
      setRequests((prev) => prev.filter((x) => x.id !== r.id));
      dropTab(r.id);
      useAppStore.getState().clearRestResponse(r.id);
    },
  });
  const deleteCollectionNow = (c: RestCollection) => ask({
    title: rs("tree.delete_collection"), body: rs("tree.confirm_delete_collection", { name: c.name }), label: rs("common.delete"), danger: true,
    run: () => {
      for (const d of storedDrafts()) if (d.collectionId === c.id) forgetDraft(d.id); // unsaved requests go with their collection, as the saved ones do
      deleteCollection({ id: c.id });
      setCollections((prev) => prev.filter((x) => x.id !== c.id));
      setRequests((prev) => prev.filter((r) => r.collectionId !== c.id));
      changeTabs((t) => t);
      if (activeRequest?.collectionId === c.id) setActiveRequestId(null);
    },
  });
  const deleteProjectNow = (p: RestProject) => ask({
    title: rs("top.delete_named", { name: p.name }), body: rs("page.confirm_delete_project", { name: p.name }), label: rs("common.delete"), danger: true,
    run: () => {
      for (const d of storedDrafts()) if (collections.some((c) => c.id === d.collectionId && c.projectId === p.id)) forgetDraft(d.id);
      setProjects(deleteProject({ id: p.id })); reload();
      changeTabs((t) => t);
      if (selectedProjectId === p.id) { setSelectedProjectId(null); setSelectedEnvId(null); }
      setActiveRequestId(null);
    },
  });
  const deleteEnvironmentNow = (env: RestEnvironment) => ask({
    title: rs("top.delete_named", { name: env.name }), body: rs("page.confirm_delete_env", { name: env.name }), label: rs("common.delete"), danger: true,
    run: () => { setEnvironments(deleteEnvironment({ id: env.id })); setCollections(loadCollections()); setEnvVars(loadEnvVars()); if (selectedEnvId === env.id) setSelectedEnvId(null); },
  });
  const nameByPath = () => ask({
    title: rs("list.name_by_path"), label: rs("list.rename_confirm", { count: plan.length }),
    body: (
      <div className="flex flex-col gap-2">
        <p>{rs("list.rename_lead", { count: plan.length })}</p>
        <ul className="max-h-[300px] overflow-y-auto rounded-control border border-border text-[12.5px]" data-testid="rest-rename-plan">
          {plan.map((step) => (
            <li key={step.id} className="flex items-center gap-2 border-b border-border px-2.5 py-1.5 last:border-b-0">
              <span className="truncate text-muted-foreground">{step.from || rs("page.untitled")}</span><span aria-hidden="true">→</span><span className="truncate font-mono">{step.to}</span>
            </li>
          ))}
        </ul>
      </div>
    ),
    run: () => {
      const byId = new Map(plan.map((step) => [step.id, step.to]));
      for (const r of loadRequests()) if (byId.has(r.id)) upsertRequest({ ...r, name: byId.get(r.id)! });
      setRequests(loadRequests());
    },
  });
  const showCollection = (id: string) => {
    if (window.innerWidth < 768) setListOpen(true);
    window.requestAnimationFrame(() => document.getElementById(`rest-col-${id}`)?.scrollIntoView({ block: "start" }));
  };

  // History replay from the full-history panel: a new saved request from the snapshot, its credential checked first.
  const replayFromHistory = async (entry: RestHistoryEntry) => {
    const target = entry.collectionId && collections.some((c) => c.id === entry.collectionId) ? entry.collectionId : defaultCollectionId;
    if (!target) { setNewRequestOpen(true); return; }
    let auth: RestAuth | undefined = entry.snapshot.auth;
    let stripped = false;
    const handle = auth ? handleIdForAuth(auth) : null;
    if (auth && handle) {
      try { await resolveSecretMasked({ id: handle }); } catch { auth = stripAuthHandle(auth); stripped = true; }
    }
    const r = createRequest({ collectionId: target, name: rs("page.replay_name", { name: entry.requestName || pathOf(entry.snapshot.url) }) });
    const { method, url, headers, queryParams, body, followRedirects, timeoutMs } = entry.snapshot;
    upsertRequest({ ...r, method, url, headers, queryParams, body, auth, followRedirects, timeoutMs });
    setRequests(loadRequests());
    openRequest(r.id);
    if (stripped) { setWarning(rs("page.replay_credentials_gone")); window.setTimeout(() => setWarning(null), 8000); }
  };

  // "Open in Penguin": a REST send the AI made opens as a new request with its stored answer, never sent again.
  useOpenTarget(["rest"], (target) => {
    void readAiCall(target.call).then((call) => {
      if (!call || call.kind !== "rest") { notify("error", t("openLink.callGone")); return; }
      const record = call.record as { request?: Partial<RestRequest>; collectionId?: string | null; response?: RestResponse | { error: RestError } };
      const all = loadCollections();
      const collection = all.find((c) => c.id === record.collectionId) ?? scopeCollections[0] ?? all[0];
      if (!collection) { notify("error", rs("page.ai_call_no_collection")); return; }
      const request = record.request ?? {};
      const method = (request.method?.toUpperCase() ?? "GET") as RestMethod;
      const url = request.url ?? "";
      let host = url;
      try { host = new URL(url).host; } catch { /* keep the text */ }
      const created = createRequest({ collectionId: collection.id, name: rs("page.ai_call_name", { method, host }) });
      const promoted: RestRequestRecord = {
        ...created, method, url,
        headers: request.headers ?? [], queryParams: request.queryParams ?? [], body: request.body,
        followRedirects: request.followRedirects ?? true, timeoutMs: request.timeoutMs,
      };
      upsertRequest(promoted);
      setRequests(loadRequests());
      setCollections(all);
      if (collection.projectId !== selectedProjectId) setSelectedProjectId(collection.projectId);
      if (collection.envId !== selectedEnvId) setSelectedEnvId(collection.envId);
      setWorkspace({ lastCollectionId: collection.id });
      setActiveRequestId(promoted.id);
      const response = record.response;
      const failure = response && "error" in response && !("status" in response) ? response.error : null;
      const failed = failure ? `${failure.kind}: ${failure.message}` : null;
      useAppStore.getState().setRestResponseResult(promoted.id, 0, failed ? null : (response as RestResponse | undefined) ?? null, failed);
    }).catch(() => notify("error", t("openLink.callGone")));
  });

  // Shortcuts: App.tsx sends REST's as events; ⌘K is the page's own.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !(e.metaKey && e.ctrlKey) && e.key.toLowerCase() === "k" && !document.querySelector('[aria-modal="true"]')) { e.preventDefault(); setFindOpen(true); }
    };
    const handlers: Array<[string, () => void]> = [
      [REST_NEW_REQUEST_EVENT, () => setNewRequestOpen(true)],
      // ⌘W: a pinned tab stays open; 首页 is shown instead.
      [REST_CLOSE_TAB_EVENT, () => { const tab = tabs.find((t) => t.id === activeRequestId); if (tab?.pinned) setActiveRequestId(null); else if (tab) closeTab(tab.id); }],
      [REST_FOCUS_SEARCH_EVENT, () => setFindOpen(true)],
      [REST_OPEN_CURL_IMPORT_EVENT, () => setCurlImportOpen(true)],
      [REST_OPEN_HISTORY_EVENT, () => setHistoryOpen(true)],
    ];
    document.addEventListener("keydown", onKey);
    for (const [event, run] of handlers) document.addEventListener(event, run);
    return () => {
      document.removeEventListener("keydown", onKey);
      for (const [event, run] of handlers) document.removeEventListener(event, run);
    };
  });

  const list = (
    <RestRequestList collections={scopeCollections} requests={projectRequests} favorites={favorites} labels={labels} drafts={drafts.filter((d) => projectCollections.some((c) => c.id === d.collectionId))}
      activeId={activeRequestId} unnamedCount={plan.length} hasProject={!!project} onOpen={(id, background) => openRequest(id, undefined, background)} onNameByPath={nameByPath}
      onNewRequest={newRequestIn} onNewCollection={newCollection} onDeleteRequest={deleteRequestNow} onDeleteCollection={deleteCollectionNow}
      onRenameCollection={(c) => askName(rs("common.rename"), rs("sidebar.collection_name"), c.name, (name) => setCollections(renameCollection({ id: c.id, name })))} />
  );

  return (
    <div className={`${LAYERED} flex min-h-0 min-w-0 flex-1 flex-col bg-card text-foreground`} data-testid="rest-page">
      <RestTopBar projects={projects} project={project} environments={projectEnvs} envId={selectedEnvId} varCount={varCount}
        onList={() => setListOpen(true)}
        onSelectProject={(id) => { setSelectedProjectId(id); setSelectedEnvId(null); setActiveRequestId(null); }}
        onNewProject={newProject} onDeleteProject={deleteProjectNow}
        onRenameProject={(p) => askName(rs("common.rename"), rs("common.project_name"), p.name, (name) => setProjects(renameProject({ id: p.id, name })))}
        onSelectEnv={setSelectedEnvId} onOpenEnvs={() => setEnvsOpen(true)} onFind={() => setFindOpen(true)}
        onCurl={() => setCurlImportOpen(true)} onNew={() => setNewRequestOpen(true)} />
      <RestTabs tabs={tabs} activeId={activeRequest?.id ?? null} labelOf={(id) => tabLabels.get(id)} unsaved={(id) => !!draftOf(id)}
        methodOf={(id) => (draftOf(id) ?? requests.find((r) => r.id === id))?.method ?? "GET"}
        onHome={() => setActiveRequestId(null)} onShow={(id) => openRequest(id)} onClose={closeTab}
        onPin={(id) => changeTabs((t) => togglePin(t, id))} onMove={(id, before) => changeTabs((t) => moveTab(t, id, before))} />
      {warning && (
        <div className="flex shrink-0 items-start gap-2 border-b border-amber-500/40 bg-amber-500/10 px-3 py-2 text-[11px]">
          <span className="font-semibold text-amber-600 dark:text-amber-400">⚠</span>
          <span className="flex-1 text-foreground">{warning}</span>
          <button type="button" onClick={() => setWarning(null)} className="text-muted-foreground hover:text-foreground" aria-label={rs("common.dismiss")}>✕</button>
        </div>
      )}
      <div className="flex min-h-0 min-w-0 flex-1">
        <aside className="flex w-[250px] shrink-0 flex-col border-r border-[var(--pg-ly-line-soft)] bg-[var(--pg-ly-nav)] max-md:hidden">{list}</aside>
        <main className="pg-ly-canvas flex min-h-0 min-w-0 flex-1 flex-col">
          {activeRequest ? (
            <TabBody key={activeRequest.id} id={activeRequest.id}>
              <RestRequestEditor request={activeRequest} onChange={updateRequest} envVars={envVarMap} envId={selectedEnvId} envName={envName}
                collectionName={collections.find((c) => c.id === activeRequest.collectionId)?.name ?? ""} unsaved={!!draftOf(activeRequest.id)}
                onSaveDraft={() => saveDraft(activeRequest.id)} onDiscardDraft={() => askDiscardDraft(activeRequest.id)}
                runs={recentRuns(history, activeRequest, RUNS)} onSent={() => setHistory(loadHistory())} sendSignal={resend?.id === activeRequest.id ? resend.n : 0} />
            </TabBody>
          ) : (
            <RestHome recent={recent} requests={projectRequests} favorites={favorites} collections={scopeCollections} allCollections={collections} environments={projectEnvs}
              labels={labels} onOpenHistory={(h) => openFromHistory(h)} onResend={(h) => openFromHistory(h, true)} onOpen={(id, background) => openRequest(id, undefined, background)}
              onNewRequest={() => (project ? setNewRequestOpen(true) : newProject())} onCurl={() => setCurlImportOpen(true)} onNewCollection={newCollection}
              onShowCollection={showCollection} onAllHistory={() => setHistoryOpen(true)} />
          )}
        </main>
      </div>

      {listOpen && <RestPopup title={rs("list.title")} onClose={() => setListOpen(false)} testId="rest-list-popup">{list}</RestPopup>}
      {findOpen && (
        <RestFindDialog requests={projectRequests} labels={labels} collections={collections} history={projectHistory}
          onClose={() => setFindOpen(false)} onOpen={(id) => openRequest(id)} onOpenHistory={(h) => { setFindOpen(false); openFromHistory(h); }} onPaste={(text, kind) => { void openPasted(text, kind); }} />
      )}
      {envsOpen && project && (
        <RestEnvDialog environments={projectEnvs} envId={selectedEnvId} variables={envVars} onClose={() => setEnvsOpen(false)} onSelect={setSelectedEnvId}
          onNew={newEnvironment} onDelete={deleteEnvironmentNow} onUpsertVar={(v) => setEnvVars(upsertEnvVar(v))} onDeleteVar={(id) => setEnvVars(deleteEnvVar(id))}
          onRename={(env) => askName(rs("common.rename"), rs("sidebar.env_name"), env.name, (name) => setEnvironments(renameEnvironment({ id: env.id, name })))} />
      )}
      {namePrompt && <NamePromptPopup prompt={namePrompt} onClose={() => setNamePrompt(null)} />}
      {confirm && (
        <ConfirmDialog title={confirm.title} onClose={() => setConfirm(null)} wide={!confirm.danger}
          footer={<>
            <button type="button" className={TEXT_BUTTON} onClick={() => setConfirm(null)}>{rs("common.cancel")}</button>
            {confirm.alt && <button type="button" className={DANGER_BUTTON} data-testid="rest-confirm-alt" onClick={() => { confirm.alt!.run(); setConfirm(null); }}>{confirm.alt.label}</button>}
            <button type="button" className={confirm.danger ? DANGER_BUTTON : PRIMARY_BUTTON} data-testid="rest-confirm" onClick={() => { confirm.run(); setConfirm(null); }}>{confirm.label}</button>
          </>}>
          {typeof confirm.body === "string" ? <p className="whitespace-pre-line">{confirm.body}</p> : confirm.body}
        </ConfirmDialog>
      )}
      <RestNewRequestDialog open={newRequestOpen} onClose={() => setNewRequestOpen(false)} collections={scopeCollections} defaultCollectionId={defaultCollectionId}
        hasProject={!!project} onCreate={createFromDialog} onCreateCollection={createCollectionFromDialog} onCreateProject={createProjectFromDialog} />
      <RestCurlImportDialog open={curlImportOpen} onClose={() => setCurlImportOpen(false)} collections={scopeCollections} defaultCollectionId={defaultCollectionId}
        hasProject={!!project} onImport={importFromCurl} onCreateCollection={createCollectionFromDialog} />
      <RestHistoryPanel open={historyOpen} onClose={() => setHistoryOpen(false)} onReplay={(entry) => { void replayFromHistory(entry); }} />
    </div>
  );
}

function NamePromptPopup({ prompt, onClose }: { prompt: NamePrompt; onClose(): void }): ReactElement {
  const [value, setValue] = useState(prompt.initial);
  const submit = () => { if (!value.trim()) return; prompt.submit(value.trim()); onClose(); };
  return (
    <RestPopup title={prompt.title} width={420} onClose={onClose} testId="rest-name-popup"
      footer={<><span className="flex-1" /><button type="button" className={TEXT_BUTTON} onClick={onClose}>{rs("common.cancel")}</button>
        <button type="button" className={PRIMARY_BUTTON} disabled={!value.trim()} onClick={submit}>{prompt.initial ? rs("editor.save") : rs("common.create")}</button></>}>
      <label className="flex flex-col gap-1.5 text-[12.5px] text-muted-foreground">
        {prompt.label}
        <Input autoFocus value={value} onChange={(e) => setValue(e.target.value)} className="h-9 text-[13.5px] text-foreground"
          onKeyDown={(e) => { if (e.nativeEvent.isComposing) return; if (e.key === "Enter") { e.preventDefault(); submit(); } }} />
      </label>
    </RestPopup>
  );
}
