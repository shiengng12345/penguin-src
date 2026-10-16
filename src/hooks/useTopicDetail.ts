// useTopicDetail — state behind `TopicDetailPanel`, the pane the Topics tab
// opens when a topic row is selected.
//
// Observe uses the same ResultEnvelope discipline as the other broker hooks:
// it reduces `data`/`warnings`, never `source`, so partial or stale samples
// remain explainable instead of silently being misread as `"ready"`.
//
// A same-topic refresh keeps the last explainable snapshot and marks it
// stale when the refresh fails. A topic or environment identity change clears
// the old snapshot before loading, so an error for the new target cannot leave
// the previous target mislabeled on screen.
//
// Takes a `TopicSummary | null` rather than a bespoke `{tenant, namespace,
// topic, persistent}` shape so a caller can pass the row `TopicTable`
// handed it straight through; the effect dependency array below still
// destructures the primitive fields it needs so a fresh object identity
// each render (the row itself doesn't change, but a caller reconstructing
// it would) never causes a spurious refetch loop.
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  CapabilitySnapshot,
  BrokerSource,
  ResultEnvelope,
  TopicDetail,
  TopicObserveRequestDto,
  TopicObserveDto,
  TopicSummary,
} from "@penguin/broker-contracts";
import { getTopicDetailObserve } from "@/lib/broker-client";
import {
  BROKER_POLLING_ACTIVITY_NOTICE,
  BROKER_POLLING_AUTH_STOP_NOTICE,
  pollingDelayMs,
  pollingDirective,
} from "@/lib/broker-polling";
import { brokerReadKey, BrokerReadSupersededError, withBrokerRead } from "@/lib/broker-read-coordinator";
import { brokerTargetKey, type BrokerRuntimeCache, type BrokerTopicRef } from "@/lib/broker-workspace";
import { appendMetricSample, type BrokerMetricSample } from "@/lib/broker-phase-d";
import type { DataTableState } from "@/components/ui/data-table-types";
import { usePageActivity } from "./usePageActivity";

export interface UseTopicDetailResult {
  detail: TopicDetail | null;
  state: DataTableState;
  errorMessage?: string;
  /** Every warning attached to the current state — never truncated to one,
   *  same rule as every other broker-command hook. */
  warnings: string[];
  refresh: () => void;
  paused: boolean;
  refreshing: boolean;
  lastObservedAt?: string;
  lastSource?: BrokerSource;
  lastFreshnessMs?: number;
  /** True while the webview is hidden or offline; transport reads are
   * logically invalidated and automatic polling is paused. */
  activityPaused: boolean;
  envelope: ResultEnvelope<TopicDetail> | null;
  samples: BrokerMetricSample[];
}

export interface UseTopicDetailOptions {
  /** Workspace-owned read-only verification handoff; never persisted. */
  handoffEpoch?: number;
  /** Explicit decimal string; never a JavaScript Number. */
  schemaVersion?: string;
  enabled?: boolean;
  configVersion?: number;
  /** Owned by the workspace, never serialized. */
  runtimeCache?: BrokerRuntimeCache;
  /** Stops the timer only; it never clears the last captured snapshot. */
  paused?: boolean;
  /** Set to 0 in deterministic tests or when the caller wants manual-only
   * refresh. The product default follows the Observe specification's
   * 10-second open-detail target. The scheduler waits for each read before
   * scheduling the next one, so slow requests cannot overlap automatically. */
  autoRefreshMs?: number;
  /** Stable target/security identity; changing it invalidates the prior
   * snapshot even when the persisted connection id stays the same. */
  environmentFingerprint?: string | null;
  /** Partition metadata/stats are requested only after the Partitions view is
   * opened. */
  partitionsOpen?: boolean;
}

const DEFAULT_AUTO_REFRESH_MS = 10_000;
const SLOW_OBSERVE_CACHE_MS = 5 * 60_000;
const PAUSED_NOTICE = "Auto-refresh paused; showing the last observed topic snapshot.";
const REFRESHING_NOTICE = "Refreshing; showing the last observed topic snapshot until the response arrives.";
const ACTIVITY_NOTICE = BROKER_POLLING_ACTIVITY_NOTICE;
const AUTH_STOP_NOTICE = BROKER_POLLING_AUTH_STOP_NOTICE;

function supportsObserveOperation(
  capabilities: CapabilitySnapshot | null | undefined,
  operationId: string,
): boolean {
  return Boolean(
    capabilities?.observeOperations?.some(
      (probe) => probe.operationId === operationId && probe.supported,
    ),
  );
}

/** Builds the only Observe request the current Topic Detail screen needs.
 * Unknown optional capabilities are still represented in the request, but
 * the Rust command turns them into `unsupported` without sending a probe.
 * This keeps the UI state explicit instead of silently omitting a section. */
export function buildTopicObserveRequest(
  capabilities: CapabilitySnapshot | null | undefined,
  options: {
    includeSlowObserve?: boolean;
    includePartitions?: boolean;
    schemaVersion?: string;
  } = {},
): TopicObserveRequestDto {
  const includeSlowObserve = options.includeSlowObserve ?? true;
  const includePartitions = options.includePartitions ?? true;
  return {
    nonPersistentTopics: includeSlowObserve,
    nonPersistentCapabilityKnown: includeSlowObserve && supportsObserveOperation(capabilities, "listNonPersistentTopics"),
    partitionMetadata: includePartitions,
    partitionedStatsMode: includePartitions ? "perPartition" : null,
    ...(options.schemaVersion !== undefined ? {schemaVersion: options.schemaVersion} : {}),
    // The legacy DTO has one shared schema gate. A version lookup must use
    // evidence for that exact endpoint; latest-schema support cannot license it.
    schemaCapabilityKnown: options.schemaVersion !== undefined
      ? supportsObserveOperation(capabilities, "schemaVersion")
      : includeSlowObserve && supportsObserveOperation(capabilities, "latestSchema"),
    latestSchema: includeSlowObserve && (options.schemaVersion === undefined
      || (supportsObserveOperation(capabilities, "latestSchema") && supportsObserveOperation(capabilities, "schemaVersion"))),
    namespacePolicies: includeSlowObserve,
  };
}

interface ObserveCache {
  topicKey: string;
  slowCapturedAtMs: number | null;
  partitionsCapturedAtMs: number | null;
  observe: TopicObserveDto;
  schemaVersions: Record<string, {capturedAtMs: number; value: TopicObserveDto["schemaVersion"]}>;
}

export interface BrokerTopicRuntimeSnapshot {
  verifiedHandoff?: boolean;
  verifiedHandoffRequest?: TopicObserveRequestDto;
  detail: TopicDetail | null;
  observeCache: ObserveCache | null;
  envelope: ResultEnvelope<TopicDetail> | null;
  authPollingBlocked: boolean;
  backoffAttempt: number;
  samples: BrokerMetricSample[];
  warnings: string[];
  errorMessage?: string;
}

function mergeObserveCache(
  incoming: TopicObserveDto,
  cached: ObserveCache | null,
  request: TopicObserveRequestDto,
  selectedSchemaVersion: string | undefined = request.schemaVersion ?? undefined,
): TopicObserveDto {
  if (!cached) return incoming;
  const useCachedSlow = incoming.nonPersistentTopics.status === "notRequested";
  const useCachedSchema = incoming.latestSchema.status === "notRequested";
  const useCachedPolicies = incoming.namespaceRetention.status === "notRequested"
    && incoming.namespaceMessageTtl.status === "notRequested"
    && incoming.namespaceBacklogQuotaMap.status === "notRequested";
  const useCachedPartitions = incoming.partitionMetadata.status === "notRequested"
    && incoming.partitionedStats.status === "notRequested";
  return {
    ...incoming,
    nonPersistentTopics: request.nonPersistentTopics && !useCachedSlow
      ? incoming.nonPersistentTopics
      : cached.observe.nonPersistentTopics,
    partitionMetadata: request.partitionMetadata && !useCachedPartitions
      ? incoming.partitionMetadata
      : cached.observe.partitionMetadata,
    partitionedStats: request.partitionedStatsMode && !useCachedPartitions
      ? incoming.partitionedStats
      : cached.observe.partitionedStats,
    latestSchema: request.latestSchema && !useCachedSchema ? incoming.latestSchema : cached.observe.latestSchema,
    schemaVersion: request.schemaVersion != null ? incoming.schemaVersion
      : selectedSchemaVersion !== undefined ? cached.schemaVersions?.[selectedSchemaVersion]?.value ?? {status:"notRequested",reason:"This explicit schema version has not been observed."}
      : incoming.schemaVersion,
    namespaceRetention: request.namespacePolicies && !useCachedPolicies
      ? incoming.namespaceRetention
      : cached.observe.namespaceRetention,
    namespaceMessageTtl: request.namespacePolicies && !useCachedPolicies
      ? incoming.namespaceMessageTtl
      : cached.observe.namespaceMessageTtl,
    namespaceBacklogQuotaMap: request.namespacePolicies && !useCachedPolicies
      ? incoming.namespaceBacklogQuotaMap
      : cached.observe.namespaceBacklogQuotaMap,
  };
}

function updateObserveCache(
  previous: ObserveCache | null,
  topicKey: string,
  observe: TopicObserveDto,
  request: TopicObserveRequestDto,
): ObserveCache {
  const now = Date.now();
  const sameTopic = previous?.topicKey === topicKey;
  const schemaVersions = {...(sameTopic ? previous?.schemaVersions : {})};
  if (request.schemaVersion != null) {
    delete schemaVersions[request.schemaVersion];
    schemaVersions[request.schemaVersion] = {capturedAtMs: now, value: observe.schemaVersion};
    while (Object.keys(schemaVersions).length > 8) delete schemaVersions[Object.keys(schemaVersions)[0]];
  }
  return {
    schemaVersions,
    topicKey,
    slowCapturedAtMs: request.latestSchema || request.namespacePolicies || request.nonPersistentTopics
      ? now
      : sameTopic ? previous?.slowCapturedAtMs ?? null : null,
    partitionsCapturedAtMs: request.partitionMetadata || request.partitionedStatsMode
      ? now
      : sameTopic ? previous?.partitionsCapturedAtMs ?? null : null,
    observe,
  };
}

/** Accept only an already identity-verified read-only observation. Explorer
 * primes the existing owner, including Observe cache and original metric time. */
export function primeVerifiedBrokerTopic(runtime: BrokerRuntimeCache, target: BrokerTopicRef, envelope: ResultEnvelope<TopicDetail>, request: TopicObserveRequestDto): void {
  if(!envelope.data || envelope.error || (envelope.data.topic!==target.fullName && envelope.data.topic!==target.shortName))throw new Error("Verified topic handoff identity mismatch.");
  const previous=runtime.getTopic<BrokerTopicRuntimeSnapshot>(target);
  const detail={...envelope.data,observe:mergeObserveCache(envelope.data.observe,previous?.observeCache??null,request)};
  const observedAt=Date.parse(envelope.observedAt);let samples=previous?.samples??[];
  if(Number.isFinite(observedAt)&&!samples.some(sample=>sample.observedAt===observedAt))samples=appendMetricSample(samples,{environmentFingerprint:target.environmentFingerprint,topic:target.fullName,observedAt,msgRateIn:detail.stats.msgRateIn,msgRateOut:detail.stats.msgRateOut,msgInCounter:detail.stats.msgInCounter,msgOutCounter:detail.stats.msgOutCounter,quality:envelope.warnings.length||(envelope.cacheObservation&&envelope.cacheObservation.freshness!=="fresh")?"stale":"live"},60);
  runtime.setTopic(target,{verifiedHandoff:true,verifiedHandoffRequest:request,detail,observeCache:updateObserveCache(previous?.observeCache??null,brokerTargetKey(target),detail.observe,request),envelope:{...envelope,data:detail},authPollingBlocked:false,backoffAttempt:0,samples,warnings:envelope.warnings} satisfies BrokerTopicRuntimeSnapshot);
}

interface DerivedResult {
  state: DataTableState;
  errorMessage?: string;
  warnings: string[];
}

/** Reduces one `broker_get_topic_detail` envelope to the `(state,
 *  errorMessage, warnings)` triple this hook returns. There is no
 *  `"empty"` case here — unlike a topic *list*, a topic detail is never a
 *  collection that can itself be empty; a topic with zero subscriptions
 *  still has real stats to show, which `TopicDetailPanel`'s own
 *  `SubscriptionTable` renders as its own "empty" sub-state. */
export function deriveTopicDetailResult(envelope: ResultEnvelope<TopicDetail>): DerivedResult {
  if (envelope.data === undefined) {
    return { state: "error", errorMessage: envelope.error?.message, warnings: [] };
  }
  if (envelope.warnings.length > 0) {
    return { state: "stale", warnings: envelope.warnings };
  }
  return { state: "ready", warnings: [] };
}

export function useTopicDetail(
  connectionId: string | null | undefined,
  topic: TopicSummary | null,
  capabilities: CapabilitySnapshot | null | undefined = null,
  options: UseTopicDetailOptions = {},
): UseTopicDetailResult {
  const {
    handoffEpoch = 0,
    schemaVersion,
    paused = false,
    autoRefreshMs = DEFAULT_AUTO_REFRESH_MS,
    environmentFingerprint = null,
    partitionsOpen = false,
    enabled = true,
    configVersion = 1,
    runtimeCache,
  } = options;
  const pageActive = usePageActivity();
  const [detail, setDetail] = useState<TopicDetail | null>(null);
  const [state, setState] = useState<DataTableState>("loading");
  const [errorMessage, setErrorMessage] = useState<string | undefined>(undefined);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [refreshing, setRefreshing] = useState(false);
  const [pollEpoch, setPollEpoch] = useState(0);
  const [lastObservedAt, setLastObservedAt] = useState<string | undefined>(undefined);
  const [lastSource, setLastSource] = useState<BrokerSource | undefined>(undefined);
  const [lastFreshnessMs, setLastFreshnessMs] = useState(0);
  const [envelopeSnapshot, setEnvelopeSnapshot] = useState<ResultEnvelope<TopicDetail> | null>(null);
  const [samples, setSamples] = useState<BrokerMetricSample[]>([]);
  const samplesRef = useRef<BrokerMetricSample[]>([]);
  const envelopeRef = useRef<ResultEnvelope<TopicDetail> | null>(null);
  const requestSequence = useRef(0);
  const detailRef = useRef<TopicDetail | null>(null);
  const loadedTopicKey = useRef<string | null>(null);
  const pausedRef = useRef(paused);
  const previousPaused = useRef(paused);
  const previousPageActive = useRef(pageActive);
  const observeCache = useRef<ObserveCache | null>(null);
  const forceSlowObserveRefresh = useRef(false);
  const authPollingBlocked = useRef(false);
  const backoffAttempt = useRef(0);
  pausedRef.current = paused;
  const observeCapabilitySignature = capabilities?.observeOperations
    ?.map((probe) => `${probe.operationId}:${probe.supported ? "1" : "0"}`)
    .sort()
    .join("\u001f") ?? "";
  const target: BrokerTopicRef | null = connectionId && topic ? {
    connectionId, configVersion, environmentFingerprint: environmentFingerprint ?? "environment-unknown",
    fullName: topic.fullName, tenant: topic.tenant, namespace: topic.namespace, shortName: topic.shortName, persistent: topic.persistent,
  } : null;
  const topicKey = target ? brokerTargetKey(target) : null;
  const currentSchemaVersion = useRef(schemaVersion);
  currentSchemaVersion.current = schemaVersion;
  const loadedSchemaVersion = useRef<string | undefined>(schemaVersion);
  const currentKey = useRef(topicKey);
  currentKey.current = topicKey;
  const eligible = useRef(false);
  eligible.current = enabled && pageActive;
  const previousTopicKey = useRef<string | null>(null);
  const previousHandoffEpoch=useRef(handoffEpoch);
  const previousPartitionsOpen = useRef(partitionsOpen);

  const fetchDetail = useCallback(async () => {
    if (!eligible.current) return;
    const sequence = ++requestSequence.current;
    const lease = { eligible: () => eligible.current && currentKey.current === topicKey && currentSchemaVersion.current === schemaVersion && sequence === requestSequence.current };
    if (!connectionId || !topic || !topicKey) {
      detailRef.current = null;
      loadedTopicKey.current = null;
      setDetail(null);
      setErrorMessage(undefined);
      setWarnings([]);
      setState("loading");
      setRefreshing(false);
      setLastObservedAt(undefined);
      setLastSource(undefined);
      setLastFreshnessMs(0);
      observeCache.current = null;
      return;
    }
    const hasSameSnapshot = loadedTopicKey.current === topicKey && detailRef.current !== null;
    if (!hasSameSnapshot) {
      detailRef.current = null;
      setDetail(null);
      setWarnings([]);
      setErrorMessage(undefined);
      setState("loading");
      setLastObservedAt(undefined);
      setLastSource(undefined);
      setLastFreshnessMs(0);
    } else {
      setState("stale");
      setWarnings((current) => (current.includes(REFRESHING_NOTICE) ? current : [...current, REFRESHING_NOTICE]));
    }
    setRefreshing(true);
    const now = Date.now();
    const cached = observeCache.current?.topicKey === topicKey ? observeCache.current : null;
    const includeSlowObserve = forceSlowObserveRefresh.current
      || !cached
      || cached.slowCapturedAtMs === null
      || now - cached.slowCapturedAtMs >= SLOW_OBSERVE_CACHE_MS;
    const versionEntry = schemaVersion !== undefined ? cached?.schemaVersions?.[schemaVersion] : undefined;
    const requestVersion = schemaVersion !== undefined && (forceSlowObserveRefresh.current || !versionEntry || now-versionEntry.capturedAtMs >= SLOW_OBSERVE_CACHE_MS) ? schemaVersion : undefined;
    const observeRequest = buildTopicObserveRequest(capabilities, {
      includeSlowObserve,
      includePartitions: partitionsOpen,
      schemaVersion: requestVersion,
    });
    try {
      const envelope = await withBrokerRead(brokerReadKey("broker_get_topic_detail_observe", { connectionId, configVersion, environmentFingerprint }, {
        tenant: topic.tenant, namespace: topic.namespace, topic: topic.shortName, persistent: topic.persistent,
        request: observeRequest, force: forceSlowObserveRefresh.current,
      }), () => getTopicDetailObserve(
          connectionId,
          topic.tenant,
          topic.namespace,
          topic.shortName,
          topic.persistent,
          observeRequest,
        ), lease);
      if (!lease.eligible()) {
        return;
      }
      forceSlowObserveRefresh.current = false;
      const directive = pollingDirective(envelope.error?.code ?? undefined);
      const wasAuthBlocked = authPollingBlocked.current;
      if (directive === "stop") {
        authPollingBlocked.current = true;
        if (!wasAuthBlocked) setPollEpoch((current) => current + 1);
      }
      if (directive === "backoff") backoffAttempt.current += 1;
      if (envelope.data !== undefined) {
        const mergedDetail = {
          ...envelope.data,
          observe: mergeObserveCache(envelope.data.observe, cached, observeRequest, schemaVersion),
        };
        loadedSchemaVersion.current = schemaVersion;
        detailRef.current = mergedDetail;
        loadedTopicKey.current = topicKey;
        observeCache.current = updateObserveCache(cached, topicKey, mergedDetail.observe, observeRequest);
        setDetail(mergedDetail);
        setLastObservedAt(envelope.observedAt);
        setLastSource(envelope.source);
        setLastFreshnessMs(envelope.freshnessMs);
        if (directive !== "backoff") backoffAttempt.current = 0;
        if (directive !== "stop") {
          authPollingBlocked.current = false;
          if (wasAuthBlocked) setPollEpoch((current) => current + 1);
        }
      } else {
        if (!hasSameSnapshot) {
          detailRef.current = null;
          loadedTopicKey.current = null;
          setDetail(null);
        }
      }
      if (envelope.data === undefined && hasSameSnapshot) {
        setState("stale");
        setErrorMessage(undefined);
        setWarnings([
          envelope.error?.message ?? "Refresh failed; showing the last observed topic snapshot.",
          ...(pausedRef.current ? [PAUSED_NOTICE] : []),
          ...(authPollingBlocked.current ? [AUTH_STOP_NOTICE] : []),
        ]);
      } else {
        const result = deriveTopicDetailResult(envelope);
        setState(result.state);
        setErrorMessage(result.errorMessage);
        setWarnings([
          ...result.warnings,
          ...(authPollingBlocked.current ? [AUTH_STOP_NOTICE] : []),
        ]);
      }
      // A failed refresh is a new failure, not a new observation of the
      // retained data. Keep the original successful envelope's timestamp.
      const acceptedEnvelope = envelope.data ? { ...envelope, data: detailRef.current! } : envelopeRef.current ?? envelope;
      envelopeRef.current = acceptedEnvelope;
      setEnvelopeSnapshot(acceptedEnvelope);
      if (envelope.data && environmentFingerprint) {
        const observedAt = Date.parse(envelope.observedAt);
        if (Number.isFinite(observedAt) && !samplesRef.current.some((sample) => sample.observedAt === observedAt)) {
          samplesRef.current = appendMetricSample(samplesRef.current, {
            environmentFingerprint, topic: topic.fullName, observedAt,
            msgRateIn: envelope.data.stats.msgRateIn, msgRateOut: envelope.data.stats.msgRateOut,
            msgInCounter: envelope.data.stats.msgInCounter, msgOutCounter: envelope.data.stats.msgOutCounter,
            quality: envelope.warnings.length || (envelope.cacheObservation && envelope.cacheObservation.freshness !== "fresh") ? "stale" : "live",
          }, 60);
          setSamples(samplesRef.current);
        }
      }
      if (runtimeCache && target) runtimeCache.setTopic(target, {
        detail: detailRef.current, observeCache: observeCache.current, envelope: acceptedEnvelope,
        authPollingBlocked: authPollingBlocked.current, backoffAttempt: backoffAttempt.current, samples: samplesRef.current,
        warnings: [
          ...(envelope.data === undefined && hasSameSnapshot ? [envelope.error?.message ?? "Refresh failed; showing the last observed topic snapshot."] : envelope.warnings),
          ...(pausedRef.current ? [PAUSED_NOTICE] : []), ...(authPollingBlocked.current ? [AUTH_STOP_NOTICE] : []),
        ],
        errorMessage: !detailRef.current ? envelope.error?.message : undefined,
      } satisfies BrokerTopicRuntimeSnapshot);
    } catch (err) {
      if (err instanceof BrokerReadSupersededError || !lease.eligible()) {
        return;
      }
      backoffAttempt.current += 1;
      if (hasSameSnapshot) {
        setState("stale");
        setErrorMessage(undefined);
        setWarnings([
          err instanceof Error ? err.message : String(err),
          ...(pausedRef.current ? [PAUSED_NOTICE] : []),
        ]);
      } else {
        detailRef.current = null;
        loadedTopicKey.current = null;
        setDetail(null);
        setState("error");
        setErrorMessage(err instanceof Error ? err.message : String(err));
        setWarnings([]);
      }
    } finally {
      if (sequence === requestSequence.current) {
        setRefreshing(false);
      }
    }
    // Deliberately destructured to primitive fields — see the file header.
  }, [
    connectionId,
    configVersion,
    environmentFingerprint,
    runtimeCache,
    capabilities,
    schemaVersion,
    observeCapabilitySignature,
    partitionsOpen,
    topicKey,
    topic?.tenant,
    topic?.namespace,
    topic?.shortName,
    topic?.persistent,
  ]);

  useEffect(() => {
    const targetChanged = previousTopicKey.current !== topicKey;
    const handoffChanged=previousHandoffEpoch.current!==handoffEpoch;previousHandoffEpoch.current=handoffEpoch;
    let acceptedHandoff=false;
    previousTopicKey.current = topicKey;
    const partitionsJustClosed = previousPartitionsOpen.current && !partitionsOpen;
    previousPartitionsOpen.current = partitionsOpen;
    const wasPageActive = previousPageActive.current;
    previousPageActive.current = pageActive;
    if (targetChanged || handoffChanged) {
      // A same-target verification supersedes an older in-flight poll too.
      requestSequence.current += 1;
      // A stopped auth chain belongs to the old identity. A new Topic,
      // environment, or a cleared selection must be allowed to fail closed
      // for itself and must not inherit the old block/snapshot.
      authPollingBlocked.current = false;
      backoffAttempt.current = 0;
      forceSlowObserveRefresh.current = false;
      detailRef.current = null;
      loadedTopicKey.current = null;
      observeCache.current = null;
      setDetail(null);
      setErrorMessage(undefined);
      setLastObservedAt(undefined);
      setLastSource(undefined);
      setLastFreshnessMs(0);
      setRefreshing(false);
      setState(pageActive ? "loading" : "stale");
      setWarnings(pageActive ? [] : [ACTIVITY_NOTICE]);
      const stored = runtimeCache && target ? runtimeCache.getTopic<BrokerTopicRuntimeSnapshot>(target) : undefined;
      loadedSchemaVersion.current = schemaVersion;
      detailRef.current = stored?.detail ? {...stored.detail, observe: {...stored.detail.observe, schemaVersion: schemaVersion !== undefined ? stored.observeCache?.schemaVersions?.[schemaVersion]?.value ?? {status:"notRequested",reason:"This explicit schema version has not been observed."} : stored.detail.observe.schemaVersion}} : null;
      loadedTopicKey.current = stored?.detail ? topicKey : null;
      observeCache.current = stored?.observeCache ?? null;
      authPollingBlocked.current = stored?.authPollingBlocked ?? false;
      backoffAttempt.current = stored?.backoffAttempt ?? 0;
      samplesRef.current = stored?.samples ?? [];
      setSamples(samplesRef.current);
      setEnvelopeSnapshot(stored?.envelope ?? null);
      envelopeRef.current = stored?.envelope ?? null;
      if (stored) {
        setDetail(detailRef.current);
        setLastObservedAt(stored.envelope?.observedAt);
        setLastSource(stored.envelope?.source);
        setLastFreshnessMs(stored.envelope?.freshnessMs ?? 0);
        acceptedHandoff=stored.verifiedHandoff===true
          && (!partitionsOpen || stored.verifiedHandoffRequest?.partitionMetadata===true)
          && (schemaVersion===undefined || stored.verifiedHandoffRequest?.schemaVersion===schemaVersion);
        setState(acceptedHandoff&&stored.envelope?deriveTopicDetailResult(stored.envelope).state:stored.detail ? "stale" : "error");
        if(stored.verifiedHandoff&&runtimeCache&&target)runtimeCache.setTopic(target,{...stored,verifiedHandoff:false});
        setErrorMessage(stored.errorMessage);
        setWarnings(stored.warnings);
      }
    }
    if (!enabled || !pageActive) {
      // Tauri invoke has no AbortSignal boundary. Invalidate the logical
      // request so a response that arrives after offline/background cannot
      // overwrite the last explainable snapshot or clear a newer request.
      requestSequence.current += 1;
      setRefreshing(false);
      if (detailRef.current !== null && loadedTopicKey.current === topicKey) {
        setState((current) => (current === "error" ? current : "stale"));
        setWarnings((current) => (
          !pageActive && current.includes(ACTIVITY_NOTICE)
            ? current
            : [
                ...current.filter((warning) => warning !== REFRESHING_NOTICE),
                ...(!pageActive ? [ACTIVITY_NOTICE] : []),
              ]
        ));
      }
      return;
    }
    if (acceptedHandoff) return;
    if (partitionsJustClosed && !targetChanged) return;
    // A user-paused detail remains paused when the webview becomes active
    // again. The explicit resume action below owns that fetch.
    if (!wasPageActive && pausedRef.current) return;
    if (authPollingBlocked.current) return;
    authPollingBlocked.current = false;
    backoffAttempt.current = 0;
    void fetchDetail();
  }, [fetchDetail, enabled, pageActive, partitionsOpen, topicKey, handoffEpoch]);

  useEffect(() => () => { requestSequence.current += 1; eligible.current = false; }, []);

  useEffect(() => {
    const wasPaused = previousPaused.current;
    previousPaused.current = paused;
    if (wasPaused && !paused && topicKey && pageActive && enabled) {
      // Resuming is an explicit user action: take one fresh sample now, then
      // let the interval continue. The old sample remains stale until this
      // response is accepted by the request sequence guard.
      void fetchDetail();
    }
  }, [fetchDetail, enabled, pageActive, paused, topicKey]);

  useEffect(() => {
    if (!paused || detailRef.current === null || loadedTopicKey.current !== topicKey) return;
    setState((current) => (current === "error" ? current : "stale"));
    setWarnings((current) => (current.includes(PAUSED_NOTICE) ? current : [...current, PAUSED_NOTICE]));
  }, [paused, topicKey, detail]);

  useEffect(() => {
    if (!enabled || paused || !pageActive || !topicKey || autoRefreshMs <= 0 || authPollingBlocked.current) return;
    let cancelled = false;
    let timer: number | undefined;
    const scheduleNext = () => {
      if (cancelled) return;
      const scheduledAttempt = backoffAttempt.current;
      timer = window.setTimeout(async () => {
        if (cancelled || authPollingBlocked.current) return;
        // A manual refresh, initial failure, or an in-flight retry may have
        // changed the backoff after this timer was created. Do not issue the
        // already-scheduled normal-cadence read; reschedule from the latest
        // backoff state instead.
        if (scheduledAttempt !== backoffAttempt.current) {
          scheduleNext();
          return;
        }
        await fetchDetail();
        if (!cancelled && !authPollingBlocked.current) scheduleNext();
      }, pollingDelayMs(autoRefreshMs, scheduledAttempt));
    };
    scheduleNext();
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [autoRefreshMs, fetchDetail, enabled, pageActive, paused, pollEpoch, topicKey]);

  const refresh = useCallback(() => {
    if (!eligible.current) return;
    authPollingBlocked.current = false;
    backoffAttempt.current = 0;
    forceSlowObserveRefresh.current = true;
    setPollEpoch((current) => current + 1);
    void fetchDetail();
  }, [fetchDetail]);

  const identityMatches = previousTopicKey.current === topicKey;
  return {
    detail: loadedTopicKey.current === topicKey && detail ? loadedSchemaVersion.current === schemaVersion ? detail
      : {...detail,observe:{...detail.observe,schemaVersion:{status:"notRequested",reason:"Waiting for the selected explicit schema version observation."}}} : null,
    state: identityMatches ? state : "loading",
    errorMessage: identityMatches ? errorMessage : undefined,
    warnings: identityMatches ? warnings : [],
    refresh,
    paused,
    refreshing,
    lastObservedAt: identityMatches ? lastObservedAt : undefined,
    lastSource: identityMatches ? lastSource : undefined,
    lastFreshnessMs: identityMatches ? lastFreshnessMs : 0,
    activityPaused: !pageActive,
    envelope: identityMatches ? envelopeSnapshot : null,
    samples: identityMatches ? samples : [],
  };
}
