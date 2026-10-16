import type { TopicDetail } from "@penguin/broker-contracts";
import { deriveMetricSeries, type BrokerMetricSample } from "@/lib/broker-phase-d";
import { BrokerMetricCurve } from "../BrokerMetricCurve";
import { StatsSection } from "../TopicDetailPanel";
import { formatNumber } from "../broker-value";

const qualityLabels: Record<BrokerMetricSample["quality"], string> = {
  live: "Live",
  stale: "Stale",
  gap: "Gap",
  baselineReset: "Baseline reset",
};

/** Samples are owned by useTopicDetail's exact-key workspace runtime, never this visual section. */
export function BrokerTopicMetrics({detail,samples}:{detail:TopicDetail;samples:readonly BrokerMetricSample[]}) {
  // Counter resets and gaps remain evidence even when rates cannot form a curve.
  const series=deriveMetricSeries(samples,10_000);
  const usable=series.filter(sample=>sample.quality!=="gap"&&(sample.msgRateIn!==null||sample.msgRateOut!==null));
  return <section className="broker-topic-metrics" aria-label="Topic metrics">
    <StatsSection detail={detail}/>
    <p>Current topic snapshot and observed session samples only; at most 60 observations. Rates describe delivery, never business completion.</p>
    {usable.length<2 ? <><div role="status">{usable.length===1?"One observed sample; waiting for another eligible active-topic observation.":"No usable rate samples; current unknown values remain unknown."} No historical curve is inferred.</div>
      <table aria-label="Metric samples"><thead><tr><th>Observed</th><th>Msg in/s</th><th>Msg out/s</th><th>Quality</th></tr></thead><tbody>{series.map((sample,index)=><tr key={`${sample.observedAt}-${index}`} data-quality={sample.quality}><td>{new Date(sample.observedAt).toISOString()}</td><td>{formatNumber(sample.msgRateIn)}</td><td>{formatNumber(sample.msgRateOut)}</td><td>{qualityLabels[sample.quality]}</td></tr>)}</tbody></table></>
      : <BrokerMetricCurve samples={series} expectedIntervalMs={10_000}/>}
  </section>;
}
