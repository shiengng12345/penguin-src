// Session-lifetime observations of opened topics (spec §4.2 charts, §6.1).
// Entries are immutable snapshots: a recording replaces the entry, so a
// consumer re-renders on identity. A body field the backend left out is
// unknown (Invariant 6), never zero and never NaN.
import type {
  AgeScope, EffectiveInactivePolicy, InternalStats, ObserveValue, ObservedTopicWorkspace, TopicObserveDto,
} from "@penguin/broker-contracts";
import { appendRatePoint, appendSeriesPoint, type RatePoint } from "@/lib/broker-console/series";
import type { BacklogSample } from "@/lib/broker-console/topics-view";

export type WorkspaceSectionKey =
  | "latestSchema" | "namespaceRetention" | "namespaceMessageTtl" | "namespaceBacklogQuotaMap" | "partitionMetadata" | "partitionedStats";
export const WORKSPACE_SECTIONS: readonly WorkspaceSectionKey[] = [
  "latestSchema", "namespaceRetention", "namespaceMessageTtl", "namespaceBacklogQuotaMap", "partitionMetadata", "partitionedStats",
];
/** Per-subscription backlog samples kept for the sparklines. */
const SUBSCRIPTION_SAMPLES = 60;

export interface WorkspaceRuntimeEntry {
  data: ObservedTopicWorkspace | null;
  observedAtMs: number | null;
  ageScope: AgeScope;
  ratePoints: RatePoint[];
  backlogPoints: BacklogSample[];
  subscriptionSamples: Map<string, BacklogSample[]>;
  policy: ObserveValue<EffectiveInactivePolicy> | null;
  internal: ObserveValue<InternalStats> | null;
  sections: Partial<Pick<TopicObserveDto, WorkspaceSectionKey>>;
  /** When the broker's rate average was last seen to change (Ruling E11): `null`
   *  until a change is observed, never derived from `ratePoints`. */
  rateChangedAtMs: number | null;
  /** The previous trustworthy rates the change detector compares against. */
  rateBaseline: { rateIn: number | null; rateOut: number | null } | null;
}

export class WorkspaceRuntime {
  private readonly entries = new Map<string, WorkspaceRuntimeEntry>();
  get(key: string): WorkspaceRuntimeEntry | undefined { return this.entries.get(key); }
  ensure(key: string): WorkspaceRuntimeEntry {
    let entry = this.entries.get(key);
    if (!entry) {
      entry = {
        data: null, observedAtMs: null, ageScope: "measured", ratePoints: [], backlogPoints: [], subscriptionSamples: new Map(),
        policy: null, internal: null, sections: {}, rateChangedAtMs: null, rateBaseline: null,
      };
      this.entries.set(key, entry);
    }
    return entry;
  }
  put(key: string, entry: WorkspaceRuntimeEntry): void { this.entries.set(key, entry); }
  clear(): void { this.entries.clear(); }
}

const num = (value: number | null | undefined): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);

/** The entry after one observed refresh. `slowAfterMs` is the cadence's lower
 *  bound: a read slower than it drops the topic to the no-age scope. Lower-
 *  bound coverage records gaps — a lower bound never enters a series (E10). */
export function recordObservation(
  previous: WorkspaceRuntimeEntry, data: ObservedTopicWorkspace, at: number, frequencyMs: number, slowAfterMs: number,
): WorkspaceRuntimeEntry {
  const exact = !data.metricsAreLowerBounds;
  const rateIn = exact ? num(data.stats?.msgRateIn) : null;
  const rateOut = exact ? num(data.stats?.msgRateOut) : null;
  const known = rateIn !== null || rateOut !== null;
  let rateChangedAtMs = previous.rateChangedAtMs;
  if (known && previous.rateBaseline && (previous.rateBaseline.rateIn !== rateIn || previous.rateBaseline.rateOut !== rateOut)) rateChangedAtMs = at;
  const subscriptions = data.stats?.subscriptions ?? [];
  const backlogs = subscriptions.map((sub) => (exact ? num(sub.msgBacklog) : null));
  const subscriptionSamples = new Map(previous.subscriptionSamples);
  subscriptions.forEach((sub, index) => {
    subscriptionSamples.set(sub.name, appendSeriesPoint(previous.subscriptionSamples.get(sub.name) ?? [], { at, value: backlogs[index] }, SUBSCRIPTION_SAMPLES));
  });
  const sections = { ...previous.sections };
  for (const section of WORKSPACE_SECTIONS) {
    const observation = data.observe?.[section];
    if (observation && observation.status !== "notRequested") (sections as Record<WorkspaceSectionKey, unknown>)[section] = observation;
  }
  return {
    ...previous,
    data, observedAtMs: at,
    ageScope: data.statsElapsedMs > slowAfterMs ? "notMeasured" : previous.ageScope,
    ratePoints: appendRatePoint(previous.ratePoints, { at, rateIn, rateOut }, frequencyMs),
    backlogPoints: appendSeriesPoint(previous.backlogPoints, { at, value: backlogs.length > 0 && backlogs.every((value) => value !== null) ? Math.max(...(backlogs as number[])) : null }),
    subscriptionSamples,
    policy: data.inactivePolicy && data.inactivePolicy.status !== "notRequested" ? data.inactivePolicy : previous.policy,
    internal: data.internal && data.internal.status !== "notRequested" ? data.internal : previous.internal,
    sections,
    rateChangedAtMs,
    rateBaseline: known ? { rateIn, rateOut } : null,
  };
}
