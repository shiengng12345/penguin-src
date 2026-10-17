import { Star } from "lucide-react";
import type { TopicsFilters, TopicsSortColumn } from "@/lib/broker-console/workspace-state";
import { PROBLEM_LABEL, type TopicRowView } from "@/lib/broker-console/topics-view";
import { BACKLOG_INFO, backlogValue, bytesValue, carriesMetrics, countValue, lowerBoundValue, rateValue, type DisplayValue } from "@/lib/broker-console/values";
import { ConsoleGrid, type GridColumn } from "../primitives/ConsoleGrid";
import { MetricValue } from "../primitives/MetricValue";
import { Sparkline } from "../primitives/Sparkline";
import { StateBadge } from "../primitives/StateBadge";

export const IDLE_INFO = "Not loaded on the broker; opening it loads it";
const UNKNOWN_INFO = "No usable stats snapshot; treated as idle when opening.";

function metricsOf(view: TopicRowView) {
  return carriesMetrics(view.loadState) ? view.row.metrics : null;
}

function TopicCell({ view, onToggleFavorite }: { view: TopicRowView; onToggleFavorite(view: TopicRowView): void }) {
  const metrics = metricsOf(view);
  return (
    <span className="bc-topic-cell">
      <button type="button" className="bc-star" aria-label={`Favorite ${view.row.fullName}`} aria-pressed={view.favorite}
        onClick={() => onToggleFavorite(view)}>
        <Star size={13} aria-hidden="true" fill={view.favorite ? "currentColor" : "none"} />
      </button>
      <span className="bc-mono bc-topic-name" title={view.row.fullName}>{view.row.shortName}</span>
      {!view.row.persistent && <StateBadge tone="grey">NP</StateBadge>}
      {view.loadState === "idle" && <StateBadge tone="grey" info={IDLE_INFO} infoLabel="idle">idle</StateBadge>}
      {view.loadState === "unknown" && <StateBadge tone="grey" info={UNKNOWN_INFO} infoLabel="unknown">unknown</StateBadge>}
      {view.loadState === "partial" && metrics && (
        <StateBadge tone="grey" info={view.problemsUnknownReason ?? view.row.unknownReasons.partitions} infoLabel="partial">{`partial ${metrics.partitionsLoaded}/${view.row.partitionsListed}`}</StateBadge>
      )}
      {view.loadState === "partitionsDeleted" && <StateBadge tone="grey" info={view.row.unknownReasons.metrics} infoLabel="partitions deleted">partitions deleted</StateBadge>}
      {view.problems.map((problem) => <StateBadge key={problem} tone="amber">{PROBLEM_LABEL[problem]}</StateBadge>)}
    </span>
  );
}

export function TopicsTable({ views, sort, onSort, onOpen, onToggleFavorite, rowHeight }: {
  views: TopicRowView[]; sort: TopicsFilters["sort"]; onSort(column: TopicsSortColumn): void;
  onOpen(view: TopicRowView): void; onToggleFavorite(view: TopicRowView): void; rowHeight: number;
}) {
  const reason = (view: TopicRowView, key: string) => view.row.unknownReasons[key] ?? "Unknown";
  // Ledger G2: a partial row's sums cover only its loaded partitions — lower bounds, never complete.
  const bound = (view: TopicRowView, value: DisplayValue) => (view.loadState === "partial" ? lowerBoundValue(value) : value);
  const metric = (label: string, pick: (m: NonNullable<ReturnType<typeof metricsOf>>, view: TopicRowView) => DisplayValue) =>
    (view: TopicRowView) => { const m = metricsOf(view); return m ? <MetricValue label={label} value={bound(view, pick(m, view))} /> : null; };
  const columns: GridColumn<TopicRowView>[] = [
    { id: "name", label: "Topic", width: "minmax(240px, 2.4fr)", sortKey: "name", render: (view) => <TopicCell view={view} onToggleFavorite={onToggleFavorite} /> },
    { id: "partitions", label: "Partitions", width: "84px", align: "right", sortKey: "partitions",
      render: (view) => (view.row.partitioned && view.loadState !== "partitionsDeleted" ? <span className="bc-num">{view.row.partitionsListed}</span> : null) },
    { id: "backlog", label: "Backlog", width: "104px", align: "right", sortKey: "backlog", info: BACKLOG_INFO,
      render: (view) => {
        const m = metricsOf(view);
        if (!m) return null;
        // Ruling F3: zero subscriptions is measured, not an unknown backlog. A partial row cannot
        // claim it: the unloaded partitions may have subscriptions.
        if (m.subscriptions?.length === 0 && view.loadState !== "partial") return <span className="bc-num" data-value-state="noSubscriptions">No subscriptions</span>;
        return <MetricValue label="Backlog" value={bound(view, backlogValue(view.backlog, view.problemsUnknownReason ?? reason(view, "maxBacklog")))} />;
      } },
    { id: "trend", label: "Trend", width: "84px",
      render: (view) => {
        if (!metricsOf(view)) return null;
        // Samples of a partial row are gaps (D16): no line is drawn over lower bounds.
        if (view.loadState === "partial") return <MetricValue label="Backlog trend" value={{ kind: "unavailable", reason: `No trend for a partly loaded topic. ${view.problemsUnknownReason ?? ""}`.trim() }} />;
        return <Sparkline label="Backlog trend" samples={view.samples} />;
      } },
    { id: "rateIn", label: "In msg/s", width: "88px", align: "right", sortKey: "rateIn", render: metric("In msg/s", (m, view) => rateValue(m.msgRateIn, reason(view, "msgRateIn"))) },
    { id: "rateOut", label: "Out msg/s", width: "88px", align: "right", sortKey: "rateOut", render: metric("Out msg/s", (m, view) => rateValue(m.msgRateOut, reason(view, "msgRateOut"))) },
    { id: "subscriptions", label: "Subscriptions", width: "104px", align: "right", sortKey: "subscriptions", render: metric("Subscriptions", (m, view) => countValue(m.subscriptions?.length, reason(view, "subscriptions"))) },
    { id: "connections", label: "Producers / Consumers", width: "128px", align: "right", sortKey: "consumers",
      render: (view) => {
        const m = metricsOf(view);
        return m ? (
          <span className="bc-pair">
            <MetricValue label="Producers" value={bound(view, countValue(m.publisherCount, reason(view, "publisherCount")))} /> / <MetricValue label="Consumers" value={bound(view, countValue(m.consumerCount, reason(view, "consumerCount")))} />
          </span>
        ) : null;
      } },
    { id: "storage", label: "Storage", width: "96px", align: "right", sortKey: "storage", render: metric("Storage", (m, view) => bytesValue(m.storageSize, reason(view, "storageSize"))) },
  ];
  return (
    <ConsoleGrid label="Topics" columns={columns} rows={views} rowKey={(view) => view.row.fullName} rowHeight={rowHeight}
      sort={{ key: sort.column, direction: sort.direction }} onSort={(key) => onSort(key as TopicsSortColumn)} onActivate={onOpen} />
  );
}
