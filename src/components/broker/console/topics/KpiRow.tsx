import type { ReactNode } from "react";
import type { StatsFrequency } from "@penguin/broker-contracts";
import type { TopicsKpis } from "@/lib/broker-console/topics-view";
import { BACKLOG_INFO, backlogValue, countValue, formatDuration, lowerBoundValue, rateValue, rateWindowLabel, type DisplayValue } from "@/lib/broker-console/values";
import { InfoTip } from "../primitives/InfoTip";
import { MetricValue } from "../primitives/MetricValue";

function Card({ name, info, children }: { name: string; info?: ReactNode; children: ReactNode }) {
  return (
    <article className="bc-kpi" aria-label={name}>
      <span className="bc-section-label">{name}{info}</span>
      {children}
    </article>
  );
}

// Captions truncate on a narrow card; the title carries the full text.
const Detail = ({ text, children }: { text: string; children?: ReactNode }) => <span className="bc-kpi-detail" title={text}>{children ?? text}</span>;

// A sum or maximum that omits something (a partial row, a null field) is a lower bound (Ruling D5): "≥", per card.
const bound = (value: DisplayValue, lowerBound: boolean) => (lowerBound ? lowerBoundValue(value) : value);

export function KpiRow({ kpis, frequency, rateChangedAtMs, nowMs }: { kpis: TopicsKpis; frequency: StatsFrequency; rateChangedAtMs: number | null; nowMs: number }) {
  const coverage = `loaded ${kpis.loaded}/${kpis.total}`;
  // The change age is unknown ("—") until a change was observed between two snapshots (Ruling D6).
  const window = `${rateWindowLabel(frequency)} · changed ${rateChangedAtMs === null ? "—" : formatDuration(Math.max(0, nowMs - rateChangedAtMs))}${rateChangedAtMs === null ? "" : " ago"}`;
  const breakdown = [
    kpis.problems.noConsumer ? `${kpis.problems.noConsumer} no consumer` : null,
    kpis.problems.backlogGrowing ? `${kpis.problems.backlogGrowing} backlog growing` : null,
  ].filter(Boolean).join(" · ");
  // "persistent://t/ns/name".split("/") → ["persistent:", "", "t", "ns", "name"]; the short name starts at index 4.
  const shortTopic = kpis.largest?.topic.split("/").slice(4).join("/") ?? "";
  const rate = (label: string, value: number | null, lowerBound: boolean) => (
    <Card name={label}>
      <strong className="bc-kpi-value"><MetricValue label={label} value={bound(rateValue(value, "No loaded topics"), lowerBound)} /></strong>
      <Detail text={window} />
      {lowerBound && value !== null && <Detail text="lower bound" />}
      <Detail text={coverage} />
    </Card>
  );
  return (
    <div className="bc-kpi-row">
      <Card name="Topics"><strong className="bc-kpi-value bc-num">{kpis.total}</strong><Detail text={coverage} /></Card>
      {rate("In msg/s", kpis.rateIn, kpis.rateInLowerBound)}
      {rate("Out msg/s", kpis.rateOut, kpis.rateOutLowerBound)}
      <Card name="Backlog" info={<InfoTip label="Backlog">{BACKLOG_INFO}</InfoTip>}>
        <strong className="bc-kpi-value"><MetricValue label="Largest backlog" value={bound(backlogValue(kpis.largest?.backlog, "No loaded subscription"), kpis.largestLowerBound)} /></strong>
        {kpis.largest && <Detail text={`${shortTopic} / ${kpis.largest.subscription}`}><span className="bc-mono">{`${shortTopic} / ${kpis.largest.subscription}`}</span></Detail>}
        {kpis.largestLowerBound && kpis.largest && <Detail text="lower bound" />}
        <Detail text={coverage} />
      </Card>
      <Card name="Problems">
        <strong className="bc-kpi-value">
          {/* Unassessed topics may hold problems, so the count is a lower bound (Ruling D17). */}
          <MetricValue label="Problems" value={kpis.problems.unknown > 0 ? lowerBoundValue(countValue(kpis.problems.topics)) : countValue(kpis.problems.topics)} />
        </strong>
        {breakdown ? <><Detail text={breakdown} /><Detail text={coverage} /></> : <Detail text={`None found in ${coverage}`} />}
        {kpis.problems.unknown > 0 && <Detail text={`${kpis.problems.unknown} not assessed`} />}
      </Card>
    </div>
  );
}
