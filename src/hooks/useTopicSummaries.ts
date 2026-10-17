// One summary source per console (spec §4.1, §4.5, §6.1): the non-loading
// `broker_get_topic_summaries` every 15–30 s with jitter, paused while the
// window is hidden or offline, stopped after 401/403 until a manual refresh,
// backed off on 429/unavailable — for the envelope and, separately, for the
// snapshot read inside a successful envelope (Ruling F1: a snapshot 401/403
// keeps the lists refreshing with `includeSnapshot: false`). It keeps
// per-session backlog samples (one per distinct snapshot, Ruling D3) and
// records when the broker's averaged rate last changed (Ruling D6).
import { useCallback, useEffect, useRef, useState } from "react";
import type { BrokerConnection, BrokerErrorCode, SnapshotStatus, TopicSummaries } from "@penguin/broker-contracts";
import { getTopicSummaries } from "@/lib/broker-console-client";
import { brokerReadKey, BrokerReadSupersededError, withBrokerRead } from "@/lib/broker-read-coordinator";
import { pollingDelayMs, pollingDirective } from "@/lib/broker-polling";
import { subscriptionSampleKey, type BacklogSample } from "@/lib/broker-console/topics-view";
import { frequencyMsFor } from "@/lib/broker-console/series";
import { usePageActivity } from "./usePageActivity";

export { subscriptionSampleKey };

export const SUMMARY_CADENCE_MS: readonly [number, number] = [15_000, 30_000];
export const MAX_SESSION_SAMPLES = 60;
export type AutoRefresh = "running" | "pausedInactive" | "stoppedAuth";
export interface TopicSummariesState {
  data: TopicSummaries | null;
  state: "idle" | "loading" | "ready" | "error";
  error: string | null;
  errorCode: BrokerErrorCode | null;
  warnings: string[];
  refreshing: boolean;
  observedAtMs: number | null;
  /** When the broker's rate last changed between two snapshots; null until one is observed (Ruling D6). */
  rateChangedAtMs: number | null;
  topicSamples: ReadonlyMap<string, BacklogSample[]>;
  subscriptionSamples: ReadonlyMap<string, BacklogSample[]>;
  autoRefresh: AutoRefresh;
  /** Ruling F1: the snapshot read got 401/403; ticks list names only until a manual refresh. */
  snapshotStopped: boolean;
}

type UnavailableSnapshot = Extract<SnapshotStatus, { state: "unavailable" }>;

const EMPTY: TopicSummariesState = {
  data: null, state: "idle", error: null, errorCode: null, warnings: [], refreshing: false, observedAtMs: null,
  rateChangedAtMs: null, topicSamples: new Map(), subscriptionSamples: new Map(), autoRefresh: "running", snapshotStopped: false,
};

function append(map: Map<string, BacklogSample[]>, key: string, sample: BacklogSample) {
  map.set(key, [...(map.get(key) ?? []), sample].slice(-MAX_SESSION_SAMPLES));
}

type RateMap = Map<string, readonly [number | null, number | null]>;

/** Rates by topic, only for rows that carry metrics. */
function rateMap(data: TopicSummaries): RateMap {
  const rates: RateMap = new Map();
  for (const row of data.rows) if (row.metrics) rates.set(row.fullName, [row.metrics.msgRateIn, row.metrics.msgRateOut]);
  return rates;
}

/** A change only counts for a topic measured in both baselines: a topic appearing,
 *  disappearing, or flipping loaded/unknown is not a rate change. */
function ratesChanged(before: RateMap, after: RateMap): boolean {
  for (const [name, rate] of after) {
    const old = before.get(name);
    if (old && (old[0] !== rate[0] || old[1] !== rate[1])) return true;
  }
  return false;
}

export function useTopicSummaries(
  connection: BrokerConnection | null,
  scope: { tenant: string; namespace: string } | null,
  options: { cadenceMs?: readonly [number, number]; random?: () => number; now?: () => number } = {},
) {
  const cadence = options.cadenceMs ?? SUMMARY_CADENCE_MS;
  const random = options.random ?? Math.random;
  const now = options.now ?? Date.now;
  const active = usePageActivity();
  const [state, setState] = useState<TopicSummariesState>(EMPTY);
  const [tick, setTick] = useState(0);
  const generation = useRef(0);
  const attempt = useRef(0);
  const authStopped = useRef(false);
  const snapshotStopped = useRef<UnavailableSnapshot | null>(null);
  const samples = useRef({ topics: new Map<string, BacklogSample[]>(), subs: new Map<string, BacklogSample[]>() });
  const lastSampleAt = useRef<number | null>(null);
  const rateBaseline = useRef<{ rates: RateMap; at: number } | null>(null);
  const identity = connection && scope && scope.tenant && scope.namespace
    ? JSON.stringify([connection.id, connection.configVersion, connection.environmentFingerprint, scope.tenant, scope.namespace]) : null;

  const load = useCallback(async () => {
    if (!connection || !scope || !scope.tenant || !scope.namespace) return;
    const gen = generation.current;
    const includeSnapshot = snapshotStopped.current === null;
    setState((current) => ({ ...current, refreshing: true, state: current.data ? current.state : "loading" }));
    try {
      const result = await withBrokerRead(
        brokerReadKey(
          "broker_get_topic_summaries",
          { connectionId: connection.id, configVersion: connection.configVersion, environmentFingerprint: connection.environmentFingerprint },
          { ...scope, includeNonPersistent: true, includeSnapshot },
        ),
        () => getTopicSummaries(connection.id, scope.tenant, scope.namespace, true, includeSnapshot),
        { eligible: () => generation.current === gen },
      );
      if (generation.current !== gen) return;
      const data = result.data;
      if (!data) {
        const code = result.error?.code ?? null;
        const directive = pollingDirective(code ?? undefined);
        if (directive === "stop") authStopped.current = true;
        if (directive === "backoff") attempt.current += 1;
        setState((current) => ({
          ...current, refreshing: false, state: current.data ? "ready" : "error",
          error: result.error?.message ?? "Topic summaries are unavailable.", errorCode: code,
          autoRefresh: authStopped.current ? "stoppedAuth" : current.autoRefresh,
        }));
        return;
      }
      // Spec §6.1 / Ruling F1: a snapshot-level failure travels in a successful
      // envelope, so its code gets the same stop/back-off rules.
      const snapshotDirective = pollingDirective(data.snapshot.state === "unavailable" ? data.snapshot.code : undefined);
      if (snapshotDirective === "stop" && data.snapshot.state === "unavailable") snapshotStopped.current = data.snapshot;
      attempt.current = snapshotDirective === "backoff" ? attempt.current + 1 : 0;
      // While stopped, keep showing why the snapshot is missing instead of "not requested".
      const shown: TopicSummaries = data.snapshot.state === "notRequested" && snapshotStopped.current
        ? { ...data, snapshot: snapshotStopped.current } : data;
      const at = now();
      let sampled = false;
      let rateChangedAt: number | null = null;
      // Ruling D14: at most one sample per statsUpdateFrequency (the broker's numbers do not move
      // faster), measured on this hook's clock; names-only or failed reads observe nothing.
      if (data.snapshot.state === "available") {
        const intervalMs = frequencyMsFor(data.statsUpdateFrequency.seconds).ms;
        const rates = rateMap(data);
        if (lastSampleAt.current === null || at - lastSampleAt.current >= intervalMs) {
          lastSampleAt.current = at;
          sampled = true;
          for (const row of data.rows) {
            // Ruling D16: a partial row's figures are lower bounds; record a gap, never a value
            // that would mix with the exact ones in its history.
            const exact = row.loadState !== "partial";
            append(samples.current.topics, row.fullName, { at, value: exact ? row.metrics?.maxBacklog?.msgBacklog ?? null : null });
            for (const sub of row.metrics?.subscriptions ?? []) append(samples.current.subs, subscriptionSampleKey(row.fullName, sub.name), { at, value: exact ? sub.msgBacklog : null });
          }
        }
        // Ruling D6: only a change between two snapshots sets the age.
        const baseline = rateBaseline.current;
        if (!baseline) rateBaseline.current = { rates, at };
        else if (at - baseline.at >= intervalMs) {
          if (ratesChanged(baseline.rates, rates)) rateChangedAt = at;
          rateBaseline.current = { rates, at };
        }
      }
      setState((current) => ({
        ...current, data: shown, state: "ready", error: null, errorCode: null, warnings: result.warnings, refreshing: false,
        snapshotStopped: snapshotStopped.current !== null,
        observedAtMs: at, rateChangedAtMs: rateChangedAt ?? current.rateChangedAtMs,
        topicSamples: sampled ? new Map(samples.current.topics) : current.topicSamples,
        subscriptionSamples: sampled ? new Map(samples.current.subs) : current.subscriptionSamples,
      }));
    } catch (error) {
      if (error instanceof BrokerReadSupersededError || generation.current !== gen) return;
      attempt.current += 1;
      setState((current) => ({ ...current, refreshing: false, state: current.data ? "ready" : "error", error: error instanceof Error ? error.message : String(error), errorCode: null }));
    } finally {
      if (generation.current === gen) setTick((value) => value + 1);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- identity covers connection and scope.
  }, [identity]);

  useEffect(() => {
    generation.current += 1;
    attempt.current = 0;
    authStopped.current = false;
    snapshotStopped.current = null;
    samples.current = { topics: new Map(), subs: new Map() };
    lastSampleAt.current = null;
    rateBaseline.current = null;
    setState(EMPTY);
    setTick(0);
    if (identity) void load();
  }, [identity, load]);

  useEffect(() => {
    if (!identity || tick === 0) return;
    if (!active) {
      setState((current) => (current.autoRefresh === "pausedInactive" ? current : { ...current, autoRefresh: "pausedInactive" }));
      return;
    }
    if (authStopped.current) return;
    setState((current) => (current.autoRefresh === "running" ? current : { ...current, autoRefresh: "running" }));
    const [min, max] = cadence;
    const delay = attempt.current > 0 ? pollingDelayMs(min, attempt.current, random) : min + Math.floor(random() * (max - min));
    const timer = window.setTimeout(() => void load(), delay);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- cadence/random are stable seams.
  }, [identity, tick, active, load]);

  const refresh = useCallback(() => {
    if (!identity) return;
    authStopped.current = false;
    snapshotStopped.current = null;
    attempt.current = 0;
    setState((current) => ({ ...current, autoRefresh: "running", snapshotStopped: false }));
    void load();
  }, [identity, load]);

  return { ...state, refresh };
}

export type UseTopicSummariesResult = ReturnType<typeof useTopicSummaries>;
