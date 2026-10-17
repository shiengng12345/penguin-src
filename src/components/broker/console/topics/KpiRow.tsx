import type { ReactNode } from "react";
import type { StatsFrequency } from "@penguin/broker-contracts";
import type { TopicsKpis } from "@/lib/broker-console/topics-view";
import { BACKLOG_INFO, backlogValue, formatDuration, lowerBoundValue, rateValue, rateWindowLabel, type DisplayValue } from "@/lib/broker-console/values";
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

const Detail = ({ children }: { children: ReactNode }) => <span className="bc-kpi-detail">{children}</span>;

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
      <Detail>{window}</Detail>
      {lowerBound && <Detail>lower bound</Detail>}
      <Detail>{coverage}</Detail>
    </Card>
  );
  return (
    <div className="bc-kpi-row">
      <Card name="Topics"><strong className="bc-kpi-value bc-num">{kpis.total}</strong><Detail>{coverage}</Detail></Card>
      {rate("In msg/s", kpis.rateIn, kpis.rateInLowerBound)}
      {rate("Out msg/s", kpis.rateOut, kpis.rateOutLowerBound)}
      <Card name="Backlog" info={<InfoTip label="Backlog">{BACKLOG_INFO}</InfoTip>}>
        <strong className="bc-kpi-value"><MetricValue label="Largest backlog" value={bound(backlogValue(kpis.largest?.backlog, "No loaded subscription"), kpis.largestLowerBound)} /></strong>
        {kpis.largest && <Detail><span className="bc-mono">{`${shortTopic} / ${kpis.largest.subscription}`}</span></Detail>}
        {kpis.largestLowerBound && <Detail>lower bound</Detail>}
        <Detail>{coverage}</Detail>
      </Card>
      <Card name="Problems">
        <strong className="bc-kpi-value bc-num">{kpis.problems.topics}</strong>
        {breakdown ? <><Detail>{breakdown}</Detail><Detail>{coverage}</Detail></> : <Detail>{`None in ${coverage}`}</Detail>}
        {kpis.problems.unknown > 0 && <Detail>{`${kpis.problems.unknown} not assessed`}</Detail>}
      </Card>
    </div>
  );
}
