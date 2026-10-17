import { RefreshCw } from "lucide-react";
import { useMemo, useState } from "react";
import type { UseConsoleWorkspaceResult } from "@/hooks/useConsoleWorkspace";
import type { UseTopicSummariesResult } from "@/hooks/useTopicSummaries";
import { openByFullName } from "@/lib/broker-console/open-topic";
import { rankSubscriptions, subscriptionsCaption, type RankedSubscription } from "@/lib/broker-console/subscription-ranking";
import { namesOnlySentence, refreshFailedSentence, type Sentence } from "@/lib/broker-console/topics-sentences";
import { BACKLOG_INFO, NOT_MEASURED_REASON, backlogValue, countValue, lowerBoundValue, rateValue, snapshotAgeMs, snapshotIsStale, type DisplayValue } from "@/lib/broker-console/values";
import type { WorkspaceTab } from "@/lib/broker-console/workspace-state";
import { ConsoleGrid, type GridColumn } from "../primitives/ConsoleGrid";
import { InfoTip } from "../primitives/InfoTip";
import { MetricValue } from "../primitives/MetricValue";
import { Sparkline } from "../primitives/Sparkline";
import { StateBadge } from "../primitives/StateBadge";

const TONE = { red: "red", amber: "amber", green: "green" } as const;
const BADGE = { red: "blocked", amber: "warning", green: "ok" } as const;
const NOT_MEASURED: DisplayValue = { kind: "unavailable", reason: NOT_MEASURED_REASON };
const PARTIAL_REASON = "This topic is only partly loaded on the broker, so its figures are lower bounds and no status is asserted.";
const subTypeLabel = (row: RankedSubscription) => (row.subscription.subType.state === "named" ? row.subscription.subType.name : row.subscription.subType.state === "unset" ? "None" : "—");

/** Why the table is empty, said once: the page ranks only topics loaded on the broker. */
function emptySentence(data: NonNullable<UseTopicSummariesResult["data"]>, loadedTopics: number, problemsOnly: boolean, stale: boolean): string {
  const snapshot = data.snapshot;
  if (snapshot.state === "unavailable") {
    return snapshot.status === "unknown"
      ? "Nothing to rank: the broker's stats snapshot is unavailable."
      : "Nothing to rank: this credential cannot read the broker's stats snapshot.";
  }
  if (stale) return "Nothing to rank: the stats snapshot is older than one stats interval.";
  if (loadedTopics === 0) return "Nothing to rank: no topic is loaded on the broker right now.";
  return problemsOnly ? "No problems found in loaded topics." : "No subscriptions in loaded topics.";
}

function SentenceLine({ line, label, role }: { line: Sentence; label: string; role?: "alert" }) {
  return <p className="bc-sentence" data-tone={line.tone} role={role}>{line.text}{line.info && <InfoTip label={label}>{line.info}</InfoTip>}</p>;
}

export function SubscriptionsPage({ workspace, summaries, nowMs }: { workspace: UseConsoleWorkspaceResult; summaries: UseTopicSummariesResult; nowMs: number }) {
  const { connection, scope } = workspace;
  const [openError, setOpenError] = useState<Sentence | null>(null);
  const ranking = useMemo(() => (summaries.data ? rankSubscriptions(summaries.data, summaries.subscriptionSamples, nowMs, workspace.ageThresholdMs) : null), [summaries.data, summaries.subscriptionSamples, nowMs, workspace.ageThresholdMs]);
  if (!connection || !scope) return <div className="bc-page" aria-label="Subscriptions"><p className="bc-sentence" data-tone="grey">Choose a connection to rank its subscriptions.</p></div>;
  const problemsOnly = scope.subscriptionsProblemsOnly;
  const rows = (ranking?.rows ?? []).filter((row) => !problemsOnly || row.status !== "green" || !row.assessed);
  const open = (row: RankedSubscription, tab: WorkspaceTab) => {
    setOpenError(null);
    // The open rule, the confirm and every IPC belong to the workspace (spec §4.2).
    openByFullName(connection, (target) => workspace.openTopic(target, { tab }), row.topic.fullName, (message) => setOpenError({ tone: "red", text: `Could not open ${row.topic.fullName}.`, info: message }));
  };
  const data = summaries.data;
  const snapshotAge = data ? snapshotAgeMs(data.snapshot, nowMs) : null;
  const names = data && !summaries.error ? namesOnlySentence(data.snapshot, data.statsUpdateFrequency, nowMs) : null;
  const stale = data?.snapshot.state === "available" && snapshotIsStale(data.snapshot, data.statsUpdateFrequency, nowMs);
  const lines: Sentence[] = [];
  if (!data && summaries.error) lines.push({ tone: "red", text: "Subscriptions are unavailable.", info: summaries.error });
  if (data && summaries.error) lines.push(refreshFailedSentence(summaries.observedAtMs, nowMs, summaries.error));
  else if (names) lines.push(names);
  if (summaries.autoRefresh === "stoppedAuth") lines.push({ tone: "red", text: "Auto-refresh stopped: access was denied.", info: summaries.error ?? undefined });
  if (summaries.warnings.length > 0) lines.push({ tone: "grey", text: "Some details are unavailable.", info: summaries.warnings.join(" ") });
  // Ledger G2: a partly loaded topic's subscription figures cover only its loaded partitions.
  const bound = (row: RankedSubscription, value: DisplayValue) => (row.assessed ? value : lowerBoundValue(value));
  const columns: GridColumn<RankedSubscription>[] = [
    { id: "topic", label: "Topic", width: "minmax(160px, 1.4fr)", render: (row) => <span className="bc-mono" title={row.topic.fullName}>{row.topic.shortName}</span> },
    { id: "subscription", label: "Subscription", width: "minmax(140px, 1.2fr)", render: (row) => <span className="bc-mono">{row.subscription.name}</span> },
    { id: "type", label: "Type", width: "90px", render: subTypeLabel },
    { id: "backlog", label: "Backlog", width: "100px", align: "right", info: BACKLOG_INFO, render: (row) => <MetricValue label="Backlog" value={bound(row, backlogValue(row.subscription.msgBacklog))} /> },
    { id: "trend", label: "Trend", width: "84px", render: (row) => (row.assessed
      ? <Sparkline label="Backlog trend" samples={row.samples} />
      : <MetricValue label="Backlog trend" value={{ kind: "unavailable", reason: `No trend for a partly loaded topic. ${PARTIAL_REASON}` }} />) },
    { id: "age", label: "Oldest unconsumed", width: "120px", align: "right", render: () => <MetricValue label="Oldest unconsumed" value={NOT_MEASURED} /> },
    { id: "out", label: "Out msg/s", width: "88px", align: "right", render: (row) => <MetricValue label="Out msg/s" value={bound(row, rateValue(row.subscription.msgRateOut))} /> },
    { id: "unacked", label: "Delivered-not-acked", width: "130px", align: "right", render: () => <MetricValue label="Delivered-not-acked" value={NOT_MEASURED} /> },
    { id: "consumers", label: "Consumers", width: "90px", align: "right", render: (row) => <MetricValue label="Consumers" value={bound(row, countValue(row.subscription.consumerCount, "The snapshot omits this subscription's consumers."))} /> },
    { id: "status", label: "Status", width: "minmax(160px, 1.2fr)", render: (row) => (
      <span className="bc-status-cell">
        {row.assessed
          ? <StateBadge tone={TONE[row.status]}>{BADGE[row.status]}</StateBadge>
          : <StateBadge tone="grey" info={row.topic.unknownReasons.partitions ?? PARTIAL_REASON} infoLabel="not assessed">not assessed</StateBadge>}
        {row.reasons[0] && <span className="bc-reason">{row.reasons[0]}</span>}
        <button type="button" className="bc-button" data-variant="ghost" aria-label={`View backlog messages for ${row.topic.shortName}/${row.subscription.name}`}
          onClick={(event) => { event.stopPropagation(); open(row, "messages"); }}>View backlog messages</button>
      </span>
    ) },
  ];
  return (
    <div className="bc-page" aria-label="Subscriptions">
      <div className="bc-page-header">
        <h1 className="bc-page-title">Subscriptions <span className="bc-mono">{scope.tenant}/{scope.namespace}</span></h1>
        <button type="button" className="bc-button" aria-label="Refresh subscriptions" disabled={summaries.refreshing} onClick={summaries.refresh}><RefreshCw size={14} aria-hidden="true" /></button>
        <button type="button" className="bc-chip" aria-pressed={problemsOnly} onClick={() => workspace.setScope({ subscriptionsProblemsOnly: !problemsOnly })}>Problems only</button>
        {ranking && data && <span className="bc-caption" role="status">{subscriptionsCaption(ranking, snapshotAge)}</span>}
      </div>
      {lines.map((line, index) => <SentenceLine key={index} line={line} label="Details" />)}
      {openError && <SentenceLine line={openError} label="Details" role="alert" />}
      <ConsoleGrid label="Subscriptions" columns={columns} rows={rows} rowKey={(row) => row.key} rowHeight={workspace.density === "comfortable" ? 44 : 36}
        onActivate={(row) => open(row, "subscriptions")}
        empty={data && ranking ? <p className="bc-sentence" data-tone="grey" style={{ padding: 12 }}>{emptySentence(data, ranking.loadedTopics, problemsOnly, stale)}</p> : null} />
    </div>
  );
}
