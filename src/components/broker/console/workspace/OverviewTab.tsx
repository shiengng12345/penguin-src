// The Overview sub-tab of an opened topic (spec §4.2). Every figure here is the
// broker's last refresh: a partial refresh is shown as lower bounds with no
// judgement (Invariant 6, Rulings E8-E10); an unknown is "—", never 0.
import type { WorkspaceNeeds, WorkspaceRuntimeEntry } from "@/hooks/useTopicWorkspace";
import { partitionCoverage } from "@/lib/broker-console/partition-coverage";
import { oldestBacklogAge, problemSummary, slowestBacklog, subscriptionViews, WORKSPACE_STATUS_BADGE } from "@/lib/broker-console/workspace-view";
import { BACKLOG_INFO, backlogValue, formatDuration, lowerBoundValue, rateValue, rateWindowLabel, type DisplayValue } from "@/lib/broker-console/values";
import { InfoTip } from "../primitives/InfoTip";
import { MetricValue } from "../primitives/MetricValue";
import { StateBadge } from "../primitives/StateBadge";
import { ConsoleChart } from "./ConsoleChart";
import { LedgerSection, PartitionsSection, ProducersSection } from "./OverviewSections";

const plural = (count: number, one: string) => `${count} ${one}${count === 1 ? "" : "s"}`;

export function OverviewTab({ entry, frequency, nowMs, thresholdMs, partitioned, onShowSubscriptions, onNeeds }: {
  entry: WorkspaceRuntimeEntry; frequency: { ms: number; assumed: boolean }; nowMs: number; thresholdMs: number; partitioned: boolean;
  onShowSubscriptions(): void; onNeeds(next: Partial<WorkspaceNeeds>): void;
}) {
  const data = entry.data!;
  const partial = data.metricsAreLowerBounds;
  const views = subscriptionViews(data, entry.subscriptionSamples, thresholdMs);
  const slowest = slowestBacklog(data);
  const oldest = oldestBacklogAge(views, partial);
  const summary = problemSummary(views);
  const listed = views.filter((view) => view.status !== "green");
  const coverage = partitionCoverage(data);
  // Ledger G2/C13: a partial aggregate is a lower bound ("≥ 7", never "≥ ≈ 7").
  const lower = (value: DisplayValue) => (partial ? lowerBoundValue(value) : value);
  const window = rateWindowLabel({ seconds: frequency.ms / 1000, assumed: frequency.assumed });
  const changedFor = entry.rateChangedAtMs !== null && nowMs >= entry.rateChangedAtMs ? formatDuration(nowMs - entry.rateChangedAtMs) : null;
  const headline: DisplayValue = slowest === "noSubscriptions" ? { kind: "unavailable", reason: "No subscriptions" }
    : slowest === null ? { kind: "unavailable", reason: "A subscription's backlog is unknown." }
    : slowest.lowerBound ? lowerBoundValue(backlogValue(slowest.backlog)) : backlogValue(slowest.backlog);
  const rateSeries = (pick: "rateIn" | "rateOut") => entry.ratePoints.map((point) => ({ at: point.at, value: point[pick] }));
  const problemSentence = views.length === 0 ? "No subscriptions."
    : partial ? `${plural(summary.unknown, "subscription")} not assessed.`
    : `${summary.problems === 0 ? "No problems found" : plural(summary.problems, "problem")}${summary.unknown > 0 ? `; ${summary.unknown} not assessed` : ""}.`;
  return (
    <div className="bc-overview">
      <div className="bc-ws-kpis">
        <article className="bc-kpi" aria-label="In / Out msg/s">
          <span className="bc-section-label">In / Out msg/s</span>
          <strong className="bc-kpi-value"><MetricValue label="In msg/s" value={lower(rateValue(data.stats.msgRateIn))} /> / <MetricValue label="Out msg/s" value={lower(rateValue(data.stats.msgRateOut))} /></strong>
          <small className="bc-kpi-detail">{window} · {changedFor ? `updated ${changedFor} ago` : "no change seen yet"}</small>
        </article>
        <article className="bc-kpi" aria-label="Backlog">
          <span className="bc-section-label">Backlog<InfoTip label="Backlog">{BACKLOG_INFO}</InfoTip></span>
          <strong className="bc-kpi-value"><MetricValue label="Backlog" value={headline} /></strong>
          <small className="bc-kpi-detail">
            {typeof slowest === "object" && slowest ? <><span className="bc-mono">{slowest.subscription}</span> · </> : null}
            {oldest.kind !== "noSubscriptions" && <>Oldest unconsumed <MetricValue label="Oldest unconsumed" value={oldest.value} /></>}
          </small>
        </article>
      </div>
      {coverage && <p className="bc-sentence" data-tone="amber">{coverage}</p>}
      <div className="bc-ws-charts">
        <ConsoleChart title="Rates" nowMs={nowMs} caption={`${window}, a point per broker change`}
          series={[{ label: "In msg/s", tone: "brand", step: true, points: rateSeries("rateIn") }, { label: "Out msg/s", tone: "green", step: true, points: rateSeries("rateOut") }]} />
        <ConsoleChart title="Backlog" info={BACKLOG_INFO} nowMs={nowMs} caption="sampled every refresh"
          series={[{ label: "Backlog", tone: "amber", kind: "backlog", points: entry.backlogPoints }]} />
      </div>
      <section className="bc-ws-section">
        <header className="bc-ws-section-header">
          <h2 className="bc-section-label">Problem subscriptions</h2>
          <button type="button" className="bc-button" data-variant="ghost" onClick={onShowSubscriptions}>All subscriptions</button>
        </header>
        <p className="bc-sentence" data-tone={summary.problems > 0 ? "red" : "grey"}>{problemSentence}</p>
        {listed.length > 0 && (
          <table className="bc-table" aria-label="Problem subscriptions">
            <thead><tr><th>Subscription</th><th>Status</th><th className="bc-num">Backlog<InfoTip label="Backlog">{BACKLOG_INFO}</InfoTip></th><th className="bc-num">Oldest unconsumed</th></tr></thead>
            <tbody>{listed.map((view) => {
              const badge = WORKSPACE_STATUS_BADGE[view.status];
              return (
                <tr key={view.sub.name}>
                  <td className="bc-mono">{view.sub.name}</td>
                  <td><StateBadge tone={badge.tone}>{badge.text}</StateBadge> {view.reasons[0]}</td>
                  <td className="bc-num"><MetricValue label="Backlog" value={lower(backlogValue(view.sub.msgBacklog))} /></td>
                  <td className="bc-num"><MetricValue label="Oldest unconsumed" value={view.ageValue} /></td>
                </tr>
              );
            })}</tbody>
          </table>
        )}
      </section>
      <ProducersSection data={data} />
      <PartitionsSection entry={entry} partitioned={partitioned} onOpenChange={(open) => onNeeds({ partitions: open })} />
      <LedgerSection entry={entry} partitioned={partitioned} onOpenChange={(open) => onNeeds({ ledger: open })} />
    </div>
  );
}
