// Console navigation, persisted UI metadata and the topic-session lifecycle
// (spec §3, §4.2; Invariant 9). A new Rust topic session starts on every
// change of the active connection identity and on reconnect; every tab is
// then `restored` — shown by name only — and issues no topic IPC until it is
// activated through `broker_open_topic` (with its confirm when Rust asks for
// one). Rust decides the confirm, including for an unknown load state; this
// hook never confirms on the user's behalf. Results that arrive for an older
// session, or for an open the user superseded or abandoned, are ignored.
// Opens and closes of one topic run in call order (per-topic queue), so a
// close never lands after a later open. Returned functions are stable.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { BrokerConnection, OpenTopicResult, ResultEnvelope } from "@penguin/broker-contracts";
import { beginTopicSession, closeTopic, openTopic as openTopicIpc } from "@/lib/broker-console-client";
import { topicSessionRefusal } from "@/lib/broker-console/topic-session-refusals";
import { createPerKeyQueue } from "@/lib/broker-console/per-key-queue";
import { brokerTargetKey, parseBrokerTopicRef, type BrokerTopicRef } from "@/lib/broker-workspace";
import {
  DEFAULT_AGE_THRESHOLD_MS, MAX_AGE_THRESHOLD_MS, MAX_CONSOLE_TABS, MIN_AGE_THRESHOLD_MS,
  ageThresholdFor, reconcileConsoleWorkspace, scopeFor, topicIdentityKey, withScope,
  type ConsoleDestination, type ConsoleScope, type ConsoleWorkspaceMetadata, type WorkspaceTab,
} from "@/lib/broker-console/workspace-state";
import { useConsoleWorkspaceStore } from "./console-workspace-store";
import type { UseBrokerConnectionsResult } from "./useBrokerConnections";

/** Rust's `OpenTopicResult` keeps `opened` and `confirmRequired` in one
 *  member; `loadState` is what separates it from `notFound`. */
type OpenableResult = Extract<OpenTopicResult, { loadState: unknown }>;
export type OpenedResult = OpenableResult & { state: "opened" };
export type ConfirmResult = OpenableResult & { state: "confirmRequired" };
export type TabStatus =
  | { state: "restored" } | { state: "opening" } | { state: "confirm"; result: ConfirmResult } | { state: "opened"; result: OpenedResult }
  | { state: "notFound"; evidence?: string } | { state: "failed"; message: string; evidence?: string } | { state: "gone"; sentence: string; evidence?: string };
export interface ConsoleTabView { key: string; target: BrokerTopicRef; tab: WorkspaceTab; scrollTop: number; status: TabStatus }

/** A connection never measured (`unknown`) is usable; any failed check is not. */
export function isUsableConnection(connection: BrokerConnection | null): boolean {
  return connection?.lastStatus === "ok" || connection?.lastStatus === "unknown";
}

/** A tab whose session went stale is restarted at most once in this window. */
const STALE_RESTART_WINDOW_MS = 60_000;
const RESTORED: TabStatus = { state: "restored" };
const isOpened = (result: OpenTopicResult): result is OpenedResult => result.state === "opened";
const isConfirm = (result: OpenTopicResult): result is ConfirmResult => result.state === "confirmRequired";

const matchesConnection = (ref: BrokerTopicRef, connection: BrokerConnection | null) =>
  !!connection && ref.connectionId === connection.id && ref.configVersion === connection.configVersion && ref.environmentFingerprint === connection.environmentFingerprint;
/** Favourites and recents survive edits of their connection (I1): they match
 *  on connection and environment, and are shown at the current revision. */
const sameEnvironment = (ref: BrokerTopicRef, connection: BrokerConnection | null) =>
  !!connection && ref.connectionId === connection.id && ref.environmentFingerprint === connection.environmentFingerprint;
const atRevision = (ref: BrokerTopicRef, connection: BrokerConnection): BrokerTopicRef =>
  (ref.configVersion === connection.configVersion ? ref : { ...ref, configVersion: connection.configVersion });

function statusOf(envelope: ResultEnvelope<OpenTopicResult>): TabStatus {
  const data = envelope.data;
  if (!data) {
    const error = envelope.error;
    return { state: "failed", message: error?.message ?? "The topic could not be opened.", evidence: error ? `${error.code}: ${error.message}` : "The broker returned neither a result nor an error." };
  }
  if (isOpened(data)) return { state: "opened", result: data };
  if (isConfirm(data)) return { state: "confirm", result: data };
  return { state: "notFound", evidence: `The broker answered that ${data.fullName} does not exist.` };
}

interface SessionSlot { started: Promise<string> | null; value: string | null }
const NO_SESSION: SessionSlot = { started: null, value: null };
/** An open the user asked for; a `retry` is the one re-issue after a stale session. */
type OpenAttempt = "user" | "retry";
/** The user's open that met a stale session; `created` keeps the "added by
 *  this open" mark across the session restart, so Cancel still removes it. */
interface PendingRetry { identity: string; target: BrokerTopicRef; created: boolean }

export function useConsoleWorkspace(controller: UseBrokerConnectionsResult, options: { persist?: boolean; initialMetadata?: ConsoleWorkspaceMetadata } = {}) {
  const { metadata, metadataRef, commit } = useConsoleWorkspaceStore(options.persist !== false, options.initialMetadata);
  const statusRef = useRef<Record<string, TabStatus>>({});
  const [statuses, setStatusesState] = useState(statusRef.current);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [sessionEpoch, setSessionEpoch] = useState(0);
  const [workspaceVisible, setWorkspaceVisible] = useState(false);
  const [pendingConfirmKey, setPendingConfirmKey] = useState<string | null>(null);
  const [topicQueue] = useState(createPerKeyQueue);
  const session = useRef<SessionSlot>(NO_SESSION);
  /** Tabs added by an open that has not succeeded yet: Cancel removes them. */
  const created = useRef(new Set<string>());
  /** The latest open per tab; an answer to any other open is dropped. */
  const openTokens = useRef(new Map<string, number>());
  const tokenSeq = useRef(0);
  /** The user's open that met a stale session, re-issued once in the next one. */
  const retryAfterRestart = useRef<PendingRetry | null>(null);
  const restartedAt = useRef(new Map<string, number>());
  const landed = useRef(false);

  const controllerRef = useRef(controller);
  controllerRef.current = controller;
  const connection = controller.connections.find((row) => row.id === controller.activeId) ?? null;
  const connectionRef = useRef(connection);
  connectionRef.current = connection;
  const identity = connection ? JSON.stringify([connection.id, connection.configVersion, connection.environmentFingerprint]) : null;
  const identityRef = useRef(identity);
  identityRef.current = identity;

  const patchStatuses = useCallback((update: (current: Record<string, TabStatus>) => Record<string, TabStatus>) => {
    statusRef.current = update(statusRef.current);
    setStatusesState(statusRef.current);
  }, []);
  const setStatus = useCallback((key: string, status: TabStatus) => patchStatuses((current) => ({ ...current, [key]: status })), [patchStatuses]);

  // Tabs of a deleted connection or an older revision can never be activated
  // again: drop them whenever the connection list is known (as v1 did).
  const revisions = controller.state === "ready" || controller.state === "empty"
    ? JSON.stringify(controller.connections.map((row) => [row.id, row.configVersion, row.environmentFingerprint])) : null;
  useEffect(() => {
    if (revisions === null) return;
    commit((current) => reconcileConsoleWorkspace(current, controllerRef.current.connections));
    if (landed.current) return;
    landed.current = true;
    if (!isUsableConnection(connectionRef.current) && metadataRef.current.destination !== "connections") {
      commit((current) => ({ ...current, destination: "connections" }));
    }
  }, [revisions, commit, metadataRef]);

  const visibleTabs = useCallback(() => metadataRef.current.tabs.filter((tab) => matchesConnection(tab.target, connectionRef.current)), [metadataRef]);
  const closeInRust = useCallback((key: string, sessionValue: string, fullName: string) => {
    void topicQueue.run(key, () => closeTopic(sessionValue, fullName)).catch(() => undefined);
  }, [topicQueue]);

  const runOpen = useCallback(async (target: BrokerTopicRef, confirmed: boolean, attempt: OpenAttempt = "user") => {
    const key = brokerTargetKey(target);
    const slot = session.current;
    const current = connectionRef.current;
    if (!current || !slot.started) return;
    const token = ++tokenSeq.current;
    openTokens.current.set(key, token);
    setStatus(key, { state: "opening" });
    let status: TabStatus;
    try {
      const id = slot.value ?? await slot.started;
      const ref = { tenant: target.tenant, namespace: target.namespace, topic: target.shortName, persistent: target.persistent };
      status = statusOf(await topicQueue.run(key, () => openTopicIpc(current.id, id, ref, confirmed)));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      status = { state: "failed", message, evidence: `The open request itself failed: ${message}` };
    }
    // A new session clears every token, so this also drops older-session answers.
    if (openTokens.current.get(key) !== token) {
      // The tab was closed while Rust opened it in this session: end its reads.
      const abandoned = session.current === slot && !openTokens.current.has(key)
        && !metadataRef.current.tabs.some((tab) => brokerTargetKey(tab.target) === key);
      if (abandoned && status.state === "opened" && slot.value) closeInRust(key, slot.value, status.result.fullName);
      return;
    }
    openTokens.current.delete(key);
    if (status.state === "failed" && topicSessionRefusal(status.message) === "staleSession") {
      // Rust ended this session (e.g. a newer one began): start a new one and
      // re-issue this user open once there, unconfirmed (the §4.2 confirm applies again).
      retryAfterRestart.current = attempt === "user" && identityRef.current ? { identity: identityRef.current, target, created: created.current.has(key) } : null;
      setSessionEpoch((value) => value + 1);
      return;
    }
    setStatus(key, status);
    setPendingConfirmKey((pending) => (status.state === "confirm" ? key : pending === key ? null : pending));
    if (status.state === "opened") created.current.delete(key);
  }, [closeInRust, metadataRef, setStatus, topicQueue]);

  const connectionId = connection?.id ?? null;
  useEffect(() => {
    patchStatuses(() => ({}));
    setPendingConfirmKey(null);
    setWorkspaceVisible(false);
    setSessionId(null);
    created.current.clear();
    openTokens.current.clear();
    const retry = retryAfterRestart.current;
    retryAfterRestart.current = null;
    if (!connectionId || !identity) { session.current = NO_SESSION; return; }
    const slot: SessionSlot = { started: beginTopicSession(connectionId), value: null };
    session.current = slot;
    slot.started!.then((id) => {
      if (session.current !== slot) return;
      slot.value = id;
      setSessionId(id);
      const retryKey = retry && retry.identity === identity ? brokerTargetKey(retry.target) : null;
      // Re-issue only while the user still looks at that tab in Topics;
      // otherwise it stays restored (name-only) until activated again.
      const { activeTabKey, destination } = metadataRef.current;
      if (retry && retryKey && activeTabKey === retryKey && destination === "topics" && visibleTabs().some((tab) => brokerTargetKey(tab.target) === retryKey)) {
        if (retry.created) created.current.add(retryKey);
        setWorkspaceVisible(true);
        void runOpen(retry.target, false, "retry");
      }
    }, () => undefined);
    return () => { if (session.current === slot) session.current = NO_SESSION; };
  }, [identity, connectionId, sessionEpoch, metadataRef, patchStatuses, runOpen, visibleTabs]);

  const favorites = useMemo(() => (connectionRef.current ? metadata.favorites.filter((row) => sameEnvironment(row, connectionRef.current)).map((row) => atRevision(row, connectionRef.current!)) : []),
    // As for tabs below: the connection's identity is what matters.
    [metadata.favorites, identity]);
  const recents = useMemo(() => (connectionRef.current ? metadata.recents.filter((row) => sameEnvironment(row.target, connectionRef.current))
    .map((row) => { const target = atRevision(row.target, connectionRef.current!); return target === row.target ? row : { ...row, target }; }) : []),
  [metadata.recents, identity]);
  const tabs = useMemo<ConsoleTabView[]>(() => metadata.tabs
    .filter((tab) => matchesConnection(tab.target, connectionRef.current))
    .map((tab) => { const key = brokerTargetKey(tab.target); return { key, target: tab.target, tab: tab.tab, scrollTop: tab.scrollTop, status: statuses[key] ?? RESTORED }; }),
  // `connection` is a new object on every list refresh; its identity is what matters.
  [metadata.tabs, statuses, identity]);
  const activeTab = tabs.find((tab) => tab.key === metadata.activeTabKey) ?? null;

  /** Forgets a tab: its status, any open in flight, and Rust's read permission. */
  const dropTab = useCallback((key: string) => {
    const status = statusRef.current[key];
    if (status?.state === "opened" && session.current.value) closeInRust(key, session.current.value, status.result.fullName);
    openTokens.current.delete(key);
    created.current.delete(key);
    patchStatuses((current) => { const next = { ...current }; delete next[key]; return next; });
    setPendingConfirmKey((pending) => (pending === key ? null : pending));
  }, [closeInRust, patchStatuses]);
  const removeTab = useCallback((key: string) => {
    const visible = visibleTabs().map((tab) => brokerTargetKey(tab.target));
    const index = visible.indexOf(key);
    const remaining = visible.filter((row) => row !== key);
    const neighbour = remaining[Math.min(Math.max(index, 0), remaining.length - 1)] ?? null;
    commit((current) => ({
      ...current,
      tabs: current.tabs.filter((tab) => brokerTargetKey(tab.target) !== key),
      activeTabKey: current.activeTabKey === key ? neighbour : current.activeTabKey,
    }));
    dropTab(key);
    return remaining.length;
  }, [commit, dropTab, visibleTabs]);

  const openTopic = useCallback(async (topic: BrokerTopicRef, opts: { confirmed?: boolean; tab?: WorkspaceTab } = {}) => {
    const target = parseBrokerTopicRef(topic);
    if (!target || !matchesConnection(target, connectionRef.current)) return;
    const key = brokerTargetKey(target);
    const snapshot = metadataRef.current;
    const exists = snapshot.tabs.some((tab) => brokerTargetKey(tab.target) === key);
    let evicted: string | null = null;
    if (!exists) {
      created.current.add(key);
      if (snapshot.tabs.length >= MAX_CONSOLE_TABS) {
        const victim = snapshot.tabs.find((tab) => brokerTargetKey(tab.target) !== snapshot.activeTabKey);
        evicted = victim ? brokerTargetKey(victim.target) : null;
      }
    }
    commit((current) => {
      let nextTabs = current.tabs.filter((tab) => brokerTargetKey(tab.target) !== evicted);
      if (!nextTabs.some((tab) => brokerTargetKey(tab.target) === key)) nextTabs = [...nextTabs, { target, tab: opts.tab ?? "overview", scrollTop: 0 }];
      else if (opts.tab) nextTabs = nextTabs.map((tab) => (brokerTargetKey(tab.target) === key ? { ...tab, tab: opts.tab! } : tab));
      return {
        ...current, destination: "topics", tabs: nextTabs, activeTabKey: key,
        recents: [{ target, lastOpenedAt: Date.now() }, ...current.recents.filter((row) => topicIdentityKey(row.target) !== topicIdentityKey(target))].slice(0, 50),
      };
    });
    if (evicted) dropTab(evicted);
    setWorkspaceVisible(true);
    const state = statusRef.current[key]?.state;
    if (state === "opened" || state === "opening") return;
    if (state === "confirm" && !opts.confirmed) { setPendingConfirmKey(key); return; }
    await runOpen(target, opts.confirmed ?? false);
  }, [commit, dropTab, metadataRef, runOpen]);

  const activateTab = useCallback(async (key: string) => {
    const tab = visibleTabs().find((row) => brokerTargetKey(row.target) === key);
    if (!tab) return;
    commit((current) => ({ ...current, destination: "topics", activeTabKey: key }));
    setWorkspaceVisible(true);
    const state = statusRef.current[key]?.state ?? "restored";
    if (state === "confirm") setPendingConfirmKey(key);
    else if (state === "restored" || state === "failed") await runOpen(tab.target, false);
  }, [commit, runOpen, visibleTabs]);

  const confirmOpen = useCallback(async (key: string) => {
    const status = statusRef.current[key];
    const tab = visibleTabs().find((row) => brokerTargetKey(row.target) === key);
    if (tab && status?.state === "confirm") await runOpen(tab.target, true);
  }, [runOpen, visibleTabs]);

  const cancelOpen = useCallback((key: string) => {
    setPendingConfirmKey((pending) => (pending === key ? null : pending));
    if (statusRef.current[key]?.state !== "confirm") return;
    if (created.current.has(key)) {
      const wasActive = metadataRef.current.activeTabKey === key;
      removeTab(key);
      if (wasActive) setWorkspaceVisible(false);
    } else {
      setStatus(key, RESTORED);
    }
  }, [metadataRef, removeTab, setStatus]);

  const closeTab = useCallback((key: string) => {
    if (!visibleTabs().some((tab) => brokerTargetKey(tab.target) === key)) return;
    if (removeTab(key) === 0) setWorkspaceVisible(false);
  }, [removeTab, visibleTabs]);

  const updateTab = useCallback((key: string, patch: { tab?: WorkspaceTab; scrollTop?: number }, kind: "change" | "scroll") => {
    commit((current) => ({ ...current, tabs: current.tabs.map((tab) => (brokerTargetKey(tab.target) === key ? { ...tab, ...patch } : tab)) }), kind);
  }, [commit]);

  const setScope = useCallback((patch: Partial<Omit<ConsoleScope, "connectionId">>) => {
    const current = connectionRef.current;
    if (current) commit((metadataNow) => withScope(metadataNow, { ...scopeFor(metadataNow, current), ...patch, connectionId: current.id }));
  }, [commit]);

  const toggleFavorite = useCallback((topic: BrokerTopicRef) => {
    const target = parseBrokerTopicRef(topic);
    if (!target) return;
    const key = topicIdentityKey(target);
    commit((current) => ({ ...current, favorites: current.favorites.some((row) => topicIdentityKey(row) === key)
      ? current.favorites.filter((row) => topicIdentityKey(row) !== key) : [...current.favorites, target].slice(-100) }));
  }, [commit]);

  const reconnect = useCallback(async () => {
    const current = connectionRef.current;
    if (!current) return;
    // A failed test is shown by the connection's own status; the session still restarts.
    try { await controllerRef.current.test(current.id); } catch { /* reported through lastStatus */ } finally { setSessionEpoch((value) => value + 1); }
  }, []);

  const pendingConfirmRef = useRef(pendingConfirmKey);
  pendingConfirmRef.current = pendingConfirmKey;
  // The confirm belongs to the Topics workspace: leaving Topics dismisses it.
  const setDestination = useCallback((destination: ConsoleDestination) => {
    if (destination !== "topics" && pendingConfirmRef.current) cancelOpen(pendingConfirmRef.current);
    commit((current) => ({ ...current, destination }));
  }, [commit, cancelOpen]);
  const showTopicList = useCallback(() => setWorkspaceVisible(false), []);
  const setTabSection = useCallback((key: string, tab: WorkspaceTab) => updateTab(key, { tab }, "change"), [updateTab]);
  const setScrollTop = useCallback((key: string, scrollTop: number) => updateTab(key, { scrollTop }, "scroll"), [updateTab]);
  /** A topic the broker deleted: its Rust session is ended too (Ruling E5), so
   *  no read permission outlives the topic. */
  const markGone = useCallback((key: string, sentence: string, evidence?: string) => {
    const status = statusRef.current[key];
    if (status?.state === "opened" && session.current.value) closeInRust(key, session.current.value, status.result.fullName);
    setStatus(key, { state: "gone", sentence, evidence });
  }, [closeInRust, setStatus]);
  /** Returns a tab to name-only after Rust refused its session (1e). A stale
   *  session restarts the session and re-opens the tab the user is looking at. */
  const markRestored = useCallback((key: string, reason?: "staleSession") => {
    setStatus(key, RESTORED);
    setPendingConfirmKey((pending) => (pending === key ? null : pending));
    if (reason !== "staleSession" || !identityRef.current) return;
    // At most one restart per tab per minute: a second stale refusal stops here.
    const last = restartedAt.current.get(key);
    const at = Date.now();
    if (last !== undefined && at - last < STALE_RESTART_WINDOW_MS) {
      setStatus(key, { state: "failed", message: "This topic's session keeps expiring; open it again to retry.", evidence: "The broker refused this topic's session twice within a minute (stale session), so the app stopped re-opening it. Open it again to retry." });
      return;
    }
    restartedAt.current.set(key, at);
    const tab = visibleTabs().find((row) => brokerTargetKey(row.target) === key);
    if (!tab) return;
    retryAfterRestart.current = { identity: identityRef.current, target: tab.target, created: false };
    setSessionEpoch((value) => value + 1);
  }, [setStatus, visibleTabs]);
  const setDensity = useCallback((density: "compact" | "comfortable") => commit((current) => ({ ...current, density })), [commit]);
  const setAgeThresholdMs = useCallback((ms: number) => {
    const current = connectionRef.current;
    if (!current || !Number.isFinite(ms) || ms < MIN_AGE_THRESHOLD_MS || ms > MAX_AGE_THRESHOLD_MS) return;
    commit((metadataNow) => ({ ...metadataNow, ageThresholdMs: { ...metadataNow.ageThresholdMs, [current.id]: ms } }));
  }, [commit]);

  return {
    connection, sessionId, metadata,
    destination: metadata.destination, setDestination,
    scope: connection ? scopeFor(metadata, connection) : null,
    setScope,
    tabs, activeTab, workspaceVisible, showTopicList,
    openTopic, activateTab, confirmOpen, cancelOpen,
    pendingConfirm: tabs.find((tab) => tab.key === pendingConfirmKey && tab.status.state === "confirm") ?? null,
    closeTab, setTabSection, setScrollTop, markGone, markRestored, reconnect,
    favorites,
    toggleFavorite,
    recents,
    density: metadata.density, setDensity,
    ageThresholdMs: connection ? ageThresholdFor(metadata, connection.id) : DEFAULT_AGE_THRESHOLD_MS,
    setAgeThresholdMs,
  };
}
export type UseConsoleWorkspaceResult = ReturnType<typeof useConsoleWorkspace>;
