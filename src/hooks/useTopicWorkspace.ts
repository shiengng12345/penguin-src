// The opened topic's workspace refresh (spec §4.2, §6.1; Invariant 9). This is
// the app's only loading read. Only the tab the caller passes — the active,
// visible, opened tab — refreshes, every 5–10 s, never overlapping; a restored
// or non-active tab issues nothing. Ledger detail, schema, namespace policies,
// per-partition stats and the applied inactive policy are read only while the
// section that needs them is showing (Ruling E12). A read slower than the
// cadence's lower bound drops that topic to the no-age scope. A topic deleted
// by the broker ends its Rust session and stops refreshing. Each read carries a
// token: one is in flight per tab, and a superseded result is discarded
// without clearing the newer read's marker.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { WorkspaceRequest } from "@penguin/broker-contracts";
import { getTopicWorkspace } from "@/lib/broker-console-client";
import { brokerReadKey, BrokerReadSupersededError, withBrokerRead } from "@/lib/broker-read-coordinator";
import { pollingDelayMs, pollingDirective } from "@/lib/broker-polling";
import { goneEvidence, goneSentence } from "@/lib/broker-console/inactive-policy-copy";
import { frequencyMsFor, storedStatsFrequencySecs } from "@/lib/broker-console/series";
import { topicSessionRefusal } from "@/lib/broker-console/topic-session-refusals";
import type { ConsoleTabView, UseConsoleWorkspaceResult } from "./useConsoleWorkspace";
import { isPageActive, usePageActivity } from "./usePageActivity";
import { WorkspaceRuntime, recordObservation, type WorkspaceRuntimeEntry } from "./workspace-runtime";

export { WorkspaceRuntime, type WorkspaceRuntimeEntry } from "./workspace-runtime";
export const WORKSPACE_CADENCE_MS: readonly [number, number] = [5_000, 10_000];
export type WorkspaceControls = Pick<UseConsoleWorkspaceResult, "connection" | "sessionId" | "markGone" | "markRestored">;
export interface WorkspaceNeeds { ledger: boolean; config: boolean; partitions: boolean }
export interface TopicWorkspaceOptions {
  /** True only while the Topics destination is selected and its workspace (not the topic list) is shown.
   *  When false the hook issues nothing and holds no timer (Invariant 9). */
  visible: boolean;
  cadenceMs?: readonly [number, number];
  random?: () => number;
  now?: () => number;
}

/** Ledger and partition detail belong to Overview, schema and policies to
 *  Config: a need raised in another section is not read (Ruling E12). */
function effectiveNeeds(tab: ConsoleTabView | null, needs: WorkspaceNeeds): WorkspaceNeeds {
  const section = tab?.tab;
  return { ledger: needs.ledger && section === "overview", partitions: needs.partitions && section === "overview", config: needs.config && section === "config" };
}

interface Marker { token: number; needsKey: string }

export function useTopicWorkspace(controls: WorkspaceControls, tab: ConsoleTabView | null, needs: WorkspaceNeeds, runtime: WorkspaceRuntime, options: TopicWorkspaceOptions) {
  const cadence = options.cadenceMs ?? WORKSPACE_CADENCE_MS;
  const random = options.random ?? Math.random;
  const now = options.now ?? Date.now;
  const active = usePageActivity();
  const [version, setVersion] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pausedKeys, setPausedKeys] = useState<ReadonlySet<string>>(new Set());
  const { connection, sessionId } = controls;
  const frequency = useMemo(() => frequencyMsFor(storedStatsFrequencySecs(connection?.capabilities?.brokerSettings)), [connection?.capabilities?.brokerSettings]);
  const enabled = options.visible && !!tab && tab.status.state === "opened" && !!connection && !!sessionId;
  const paused = !!tab && pausedKeys.has(tab.key);
  const wanted = effectiveNeeds(tab, needs);
  const needsKey = `${wanted.ledger}|${wanted.config}|${wanted.partitions}`;
  const scopeKey = `${tab?.key ?? ""}|${tab?.tab ?? ""}`;
  const identity = `${connection?.id ?? ""}|${connection?.configVersion ?? ""}|${connection?.environmentFingerprint ?? ""}|${sessionId ?? ""}`;

  // The newest inputs, read by the stable async code below.
  const latest = useRef({ controls, tab, wanted, needsKey, enabled, active, paused, frequencyMs: frequency.ms, cadence, random, now });
  // Synced before any timer or effect of this commit can run.
  useLayoutEffect(() => {
    latest.current = { controls, tab, wanted, needsKey, enabled, active, paused, frequencyMs: frequency.ms, cadence, random, now };
  });
  const inFlight = useRef(new Map<string, Marker>());
  const tokenSeq = useRef(0);
  const attempt = useRef(0);
  const halted = useRef(false);

  const load = useCallback(async (manual = false) => {
    const now0 = latest.current;
    const current = now0.tab;
    const { connection: conn, sessionId: session } = now0.controls;
    if (!current || current.status.state !== "opened" || !conn || !session) return;
    // The page state is read live: a native visibility event can precede the re-render.
    if (!now0.enabled || !isPageActive() || halted.current || (now0.paused && !manual)) return;
    const key = current.key;
    if (inFlight.current.has(key)) return;
    const token = ++tokenSeq.current;
    const needsKeyAtRead = now0.needsKey;
    inFlight.current.set(key, { token, needsKey: needsKeyAtRead });
    const isCurrent = () => inFlight.current.get(key)?.token === token;
    const entry = runtime.ensure(key);
    const partitioned = current.status.result.partitioned;
    const persistent = current.target.persistent;
    const wantedNow = now0.wanted;
    const request: WorkspaceRequest = {
      ageScope: entry.ageScope,
      internalStats: wantedNow.ledger && !partitioned,
      inactivePolicy: entry.policy === null || wantedNow.config,
      observe: {
        partitionMetadata: (wantedNow.config || wantedNow.partitions) && persistent && partitioned,
        partitionedStatsMode: wantedNow.partitions && persistent && partitioned ? "perPartition" : null,
        schemaCapabilityKnown: wantedNow.config, latestSchema: wantedNow.config, namespacePolicies: wantedNow.config,
      },
    };
    setRefreshing(true);
    let rerun = false;
    try {
      const result = await withBrokerRead(
        brokerReadKey("broker_get_topic_workspace", { connectionId: conn.id, configVersion: conn.configVersion, environmentFingerprint: conn.environmentFingerprint }, { key, sessionId: session, request }),
        () => getTopicWorkspace(conn.id, session, { tenant: current.target.tenant, namespace: current.target.namespace, topic: current.target.shortName, persistent }, partitioned, request),
        // Checked again when a queued read is granted its slot: hiding or pausing drops it.
        { eligible: () => isCurrent() && isPageActive() && latest.current.enabled && (manual || !latest.current.paused) },
      );
      if (!isCurrent()) return;
      if (!result.data) {
        const message = result.error?.message ?? "The topic workspace could not be read.";
        const refusal = topicSessionRefusal(message);
        if (refusal !== null) {
          halted.current = true;
          latest.current.controls.markRestored(key, refusal === "staleSession" ? "staleSession" : undefined);
          return;
        }
        if (pollingDirective(result.error?.code) === "stop") halted.current = true; else attempt.current += 1;
        setError(message);
        return;
      }
      const data = result.data;
      if (data.state !== "observed") {
        halted.current = true;
        latest.current.controls.markGone(key, goneSentence(data.state, data.deletedByInactivePolicy), goneEvidence(data.state, data.deletedByInactivePolicy));
        return;
      }
      attempt.current = 0;
      const live = latest.current;
      runtime.put(key, recordObservation(runtime.ensure(key), data, live.now(), live.frequencyMs, live.cadence[0]));
      setError(null);
      rerun = live.needsKey !== needsKeyAtRead;
    } catch (cause) {
      if (cause instanceof BrokerReadSupersededError || !isCurrent()) return;
      attempt.current += 1;
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      // Only this read's own marker is cleared: a newer read keeps its own.
      const own = isCurrent();
      if (own) inFlight.current.delete(key);
      if (own) { setRefreshing(false); setVersion((value) => value + 1); }
    }
    if (rerun) void load();
  }, [runtime]);

  // A new scope (tab, sub-tab, connection, session) supersedes every read.
  useEffect(() => {
    halted.current = false;
    attempt.current = 0;
    setError(null);
    setRefreshing(false);
    const markers = inFlight.current;
    return () => { markers.clear(); };
  }, [scopeKey, identity, enabled]);

  // First load, and resume after the page shows again or the tab is unpaused.
  useEffect(() => {
    if (enabled && active && !paused) void load();
  }, [scopeKey, identity, enabled, active, paused, load]);

  // The next read is scheduled only after the previous one completed.
  useEffect(() => {
    if (!enabled || !active || paused || halted.current || version === 0) return;
    const [min, max] = cadence;
    const delay = attempt.current > 0 ? pollingDelayMs(min, attempt.current, random) : min + Math.floor(random() * (max - min));
    const timer = window.setTimeout(() => void load(), delay);
    return () => window.clearTimeout(timer);
  }, [version, scopeKey, identity, enabled, active, paused, load]);

  // A view asking for more (or less) while idle is served at once.
  useEffect(() => {
    if (enabled && active && !paused && version > 0) void load();
  }, [needsKey]);

  const setPaused = useCallback((next: boolean) => {
    const key = latest.current.tab?.key;
    if (!key) return;
    setPausedKeys((keys) => {
      if (keys.has(key) === next) return keys;
      const copy = new Set(keys);
      if (next) copy.add(key); else copy.delete(key);
      return copy;
    });
  }, []);
  const refresh = useCallback(() => { halted.current = false; attempt.current = 0; void load(true); }, [load]);

  const entry: WorkspaceRuntimeEntry | null = tab ? runtime.get(tab.key) ?? null : null;
  const state: "idle" | "loading" | "ready" | "error" = entry?.data ? "ready" : error ? "error" : enabled ? "loading" : "idle";
  return { entry, state, error, refreshing, paused, setPaused, refresh, frequency };
}

export type UseTopicWorkspaceResult = ReturnType<typeof useTopicWorkspace>;
