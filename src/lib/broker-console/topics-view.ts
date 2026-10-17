// Pure views over topic summaries (spec §4.1). Metrics, problems and metric
// sorting exist only for rows that carry metrics; idle, unknown and
// partitions-deleted rows carry none and sort after them, and captions state
// "within loaded X/Y" whenever such rows exist (Invariant 6). A partial row's
// figures are lower bounds, so it asserts no problem (Ruling D4) and every
// sum over it is a lower bound (Ruling D5).
import type { TopicLoadState, TopicSummaries, TopicSummaryRow } from "@penguin/broker-contracts";
import { carriesMetrics, effectiveLoadState } from "./values";
import type { TopicsFilters, TopicsSortColumn } from "./workspace-state";

export interface BacklogSample { at: number; value: number | null }
/** A structured, printable key: it is also written to the grid's data-topic attribute. */
export const subscriptionSampleKey = (fullName: string, subscription: string) => JSON.stringify([fullName, subscription]);
export type ProblemKind = "noConsumer" | "backlogGrowing";
export const PROBLEM_LABEL: Record<ProblemKind, string> = { noConsumer: "no consumer", backlogGrowing: "backlog growing" };

export interface TopicRowView {
  row: TopicSummaryRow;
  loadState: TopicLoadState;
  problems: ProblemKind[];
  /** Set on a partial row: its problems are unknown, not absent, and why. */
  problemsUnknownReason: string | null;
  backlog: number | null;
  samples: BacklogSample[];
  favorite: boolean;
}

/** The last three measured samples strictly increase. Samples are distinct
 *  per-interval observations (useTopicSummaries), so equal neighbours mean no
 *  growth. */
export function isGrowing(samples: BacklogSample[]): boolean {
  const measured = samples.filter((sample) => sample.value !== null).slice(-3).map((sample) => sample.value as number);
  return measured.length === 3 && measured[0] < measured[1] && measured[1] < measured[2];
}

export function buildRowViews(summaries: TopicSummaries, topicSamples: ReadonlyMap<string, BacklogSample[]>, favorites: ReadonlySet<string>, nowMs: number): TopicRowView[] {
  return summaries.rows.map((row) => {
    const loadState = effectiveLoadState(row, summaries.snapshot, summaries.statsUpdateFrequency, nowMs);
    const samples = topicSamples.get(row.fullName) ?? [];
    const metrics = carriesMetrics(loadState) ? row.metrics : null;
    const problems: ProblemKind[] = [];
    let problemsUnknownReason: string | null = null;
    if (metrics && loadState === "partial") {
      problemsUnknownReason = `Only ${metrics.partitionsLoaded} of ${row.partitionsListed} partitions are loaded; consumers and backlog on the rest are not counted.`;
    } else if (metrics) {
      if (metrics.subscriptions?.some((sub) => sub.consumerCount === 0 && (sub.msgBacklog ?? 0) > 0)) problems.push("noConsumer");
      if (isGrowing(samples)) problems.push("backlogGrowing");
    }
    return { row, loadState, problems, problemsUnknownReason, backlog: metrics?.maxBacklog?.msgBacklog ?? null, samples, favorite: favorites.has(row.fullName) };
  });
}

export interface TopicsKpis {
  total: number;
  /** Rows carrying metrics (loaded or partial). */
  loaded: number;
  /** Of those, rows whose partitions are only partly loaded. */
  partial: number;
  rateIn: number | null;
  rateOut: number | null;
  /** True when a sum omits something: a partial row or a loaded row with a null rate. */
  rateInLowerBound: boolean;
  rateOutLowerBound: boolean;
  largest: { topic: string; subscription: string; backlog: number } | null;
  /** True when a partial row or a loaded row with unknown backlog could hold a larger one. */
  largestLowerBound: boolean;
  /** `unknown`: rows whose problems are not asserted (partial, idle, unknown, partitions deleted), so "0 problems" is never read as complete. */
  problems: { noConsumer: number; backlogGrowing: number; topics: number; unknown: number };
}

export function computeKpis(views: TopicRowView[]): TopicsKpis {
  const loaded = views.filter((view) => carriesMetrics(view.loadState) && view.row.metrics);
  const partial = loaded.filter((view) => view.loadState === "partial").length;
  const sum = (pick: (view: TopicRowView) => number | null) => {
    const values = loaded.map(pick).filter((value): value is number => value !== null);
    return { total: values.length ? values.reduce((a, b) => a + b, 0) : null, complete: partial === 0 && values.length === loaded.length };
  };
  const rateIn = sum((view) => view.row.metrics!.msgRateIn);
  const rateOut = sum((view) => view.row.metrics!.msgRateOut);
  let largest: TopicsKpis["largest"] = null;
  for (const view of loaded) {
    const max = view.row.metrics!.maxBacklog;
    if (max && (!largest || max.msgBacklog > largest.backlog)) largest = { topic: view.row.fullName, subscription: max.subscription, backlog: max.msgBacklog };
  }
  // No subscriptions is a known none; otherwise every subscription must have a measured backlog (and a maximum) or the maximum may be understated.
  const unknownBacklog = loaded.some((view) => {
    const { subscriptions, maxBacklog } = view.row.metrics!;
    return subscriptions?.length !== 0 && (!maxBacklog || !subscriptions || subscriptions.some((sub) => sub.msgBacklog === null));
  });
  return {
    total: views.length,
    loaded: loaded.length,
    partial,
    rateIn: rateIn.total,
    rateOut: rateOut.total,
    rateInLowerBound: !rateIn.complete,
    rateOutLowerBound: !rateOut.complete,
    largest,
    largestLowerBound: partial > 0 || unknownBacklog,
    problems: {
      noConsumer: views.filter((view) => view.problems.includes("noConsumer")).length,
      backlogGrowing: views.filter((view) => view.problems.includes("backlogGrowing")).length,
      topics: views.filter((view) => view.problems.length > 0).length,
      unknown: views.filter((view) => view.problemsUnknownReason !== null || !carriesMetrics(view.loadState)).length,
    },
  };
}

export interface ParsedTopicUri { fullName: string; persistent: boolean; tenant: string; namespace: string; topic: string }

export function parseTopicUri(text: string): ParsedTopicUri | null {
  const trimmed = text.trim();
  const match = /^(persistent|non-persistent):\/\/([^/\s]+)\/([^/\s]+)\/(\S+)$/.exec(trimmed);
  return match ? { fullName: trimmed, persistent: match[1] === "persistent", tenant: match[2], namespace: match[3], topic: match[4] } : null;
}

export const SORT_LABEL: Record<TopicsSortColumn, string> = {
  name: "name", partitions: "partitions", backlog: "backlog", rateIn: "in msg/s", rateOut: "out msg/s",
  subscriptions: "subscriptions", producers: "producers", consumers: "consumers", storage: "storage",
};

function sortValue(view: TopicRowView, column: TopicsSortColumn): number | bigint | null {
  const metrics = carriesMetrics(view.loadState) ? view.row.metrics : null;
  switch (column) {
    case "partitions": return view.row.partitioned ? view.row.partitionsListed : null;
    case "backlog": return view.backlog;
    case "rateIn": return metrics?.msgRateIn ?? null;
    case "rateOut": return metrics?.msgRateOut ?? null;
    case "subscriptions": return metrics?.subscriptions?.length ?? null;
    case "producers": return metrics?.publisherCount ?? null;
    case "consumers": return metrics?.consumerCount ?? null;
    case "storage": return metrics?.storageSize && /^\d+$/.test(metrics.storageSize) ? BigInt(metrics.storageSize) : null;
    default: return null;
  }
}

export interface TopicsQuery { views: TopicRowView[]; caption: string; uri: ParsedTopicUri | null }

export function applyTopicsFilters(views: TopicRowView[], filters: TopicsFilters): TopicsQuery {
  const uri = parseTopicUri(filters.text);
  const needle = filters.text.trim().toLowerCase();
  const filtered = views.filter((view) =>
    (uri ? view.row.fullName === uri.fullName : !needle || view.row.fullName.toLowerCase().includes(needle))
    && (filters.kind === "all" || (filters.kind === "persistent") === view.row.persistent)
    && (!filters.favoritesOnly || view.favorite)
    && (!filters.problemsOnly || view.problems.length > 0));
  const { column, direction } = filters.sort;
  const sign = direction === "desc" ? -1 : 1;
  const metricSort = column !== "name" && column !== "partitions";
  const byName = (a: TopicRowView, b: TopicRowView) => a.row.fullName.localeCompare(b.row.fullName);
  // Metric sorts: rows with a value, then loaded rows without one, then rows
  // that carry no metrics; the last two tiers keep name order in both directions.
  const tier = (view: TopicRowView, value: unknown) => (value !== null ? 0 : column === "partitions" || carriesMetrics(view.loadState) ? 1 : 2);
  const sorted = [...filtered].sort((a, b) => {
    if (column === "name") return sign * byName(a, b);
    const va = sortValue(a, column), vb = sortValue(b, column);
    const ta = tier(a, va), tb = tier(b, vb);
    if (ta !== tb) return ta - tb;
    if (va === null || vb === null || va === vb) return byName(a, b);
    return va < vb ? -sign : sign;
  });
  const loaded = views.filter((view) => carriesMetrics(view.loadState) && view.row.metrics).length;
  const partial = views.filter((view) => view.loadState === "partial" && view.row.metrics).length;
  const restricted = loaded < views.length;
  const coverage = `loaded ${loaded}/${views.length}`;
  let caption = `Loaded ${loaded}/${views.length}`;
  if (restricted && filters.problemsOnly) caption = `Problems within ${coverage}${metricSort ? ` · sorted by ${SORT_LABEL[column]}` : ""}`;
  else if (restricted && metricSort) caption = `Sorted by ${SORT_LABEL[column]} within ${coverage}`;
  if (partial > 0) caption += ` · ${partial} partial (lower bounds, no problems asserted)`;
  return { views: sorted, caption, uri };
}
