import type { BrokerMetricSample } from "@/lib/broker-phase-d";

export interface BrokerMetricCurveProps {
  samples: readonly BrokerMetricSample[];
  expectedIntervalMs: number;
}

export function BrokerMetricCurve({ samples, expectedIntervalMs }: BrokerMetricCurveProps) {
  return (
    <section aria-label="Short-term metrics" className="flex flex-col gap-2">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-sm font-medium">Short-term metrics</h3>
        <span className="text-xs text-muted-foreground">Window: {Math.round(expectedIntervalMs / 1000)}s cadence</span>
      </div>
      <p className="text-xs text-muted-foreground">
        This is a bounded observation window. Gaps are shown explicitly; no interpolation or zero filling is applied.
      </p>
      {samples.length === 0 ? (
        <div role="status" className="rounded-md border border-border bg-muted/30 px-3 py-2 text-sm">
          No metric samples for this open topic yet.
        </div>
      ) : (
        <>
          <MetricSvg samples={samples} />
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs" aria-label="Metric samples">
              <thead>
                <tr className="text-muted-foreground">
                  <th className="pr-4 font-normal">Observed</th>
                  <th className="pr-4 font-normal">Msg in/s</th>
                  <th className="pr-4 font-normal">Msg out/s</th>
                  <th className="pr-4 font-normal">Quality</th>
                </tr>
              </thead>
              <tbody>
                {samples.map((sample, index) => (
                  <tr key={`${sample.observedAt}-${index}`} data-quality={sample.quality}>
                    <td className="pr-4">{new Date(sample.observedAt).toLocaleTimeString()}</td>
                    <td className="pr-4">{formatMetric(sample.msgRateIn)}</td>
                    <td className="pr-4">{formatMetric(sample.msgRateOut)}</td>
                    <td className="pr-4">{qualityLabel(sample.quality)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </section>
  );
}

function MetricSvg({ samples }: { samples: readonly BrokerMetricSample[] }) {
  const measured = samples.filter((sample) => sample.quality !== "gap" && sample.msgRateIn !== null);
  const max = Math.max(1, ...measured.map((sample) => sample.msgRateIn ?? 0));
  const minObservedAt = Math.min(...samples.map((sample) => sample.observedAt));
  const maxObservedAt = Math.max(...samples.map((sample) => sample.observedAt));
  const xFor = (observedAt: number) => maxObservedAt === minObservedAt
    ? 10
    : 10 + ((observedAt - minObservedAt) / (maxObservedAt - minObservedAt)) * 280;
  const segments: Array<{ quality: Exclude<BrokerMetricSample["quality"], "gap">; points: string[] }> = [];
  let current: (typeof segments)[number] | null = null;
  for (const sample of samples) {
    if (sample.quality === "gap" || sample.msgRateIn === null) {
      if (current && current.points.length > 0) segments.push(current);
      current = null;
      continue;
    }
    if (!current || current.quality !== sample.quality) {
      if (current && current.points.length > 0) segments.push(current);
      current = { quality: sample.quality, points: [] };
    }
    const x = xFor(sample.observedAt);
    const y = 90 - ((sample.msgRateIn ?? 0) / max) * 70;
    current.points.push(`${x},${y}`);
  }
  if (current && current.points.length > 0) segments.push(current);

  return (
    <svg viewBox="0 0 300 100" role="img" aria-label="Inbound message rate curve" className="h-24 w-full rounded border border-border bg-muted/20">
      <line x1="10" y1="90" x2="290" y2="90" stroke="currentColor" strokeOpacity="0.25" />
      {segments.map((segment, index) => (
        <polyline
          key={`segment-${index}`}
          data-testid="metric-curve-segment"
          data-quality={segment.quality}
          points={segment.points.join(" ")}
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeDasharray={segment.quality === "live" ? undefined : "4 3"}
          strokeOpacity={segment.quality === "stale" ? "0.6" : "0.8"}
        />
      ))}
      {samples
        .filter((sample) => sample.quality !== "live" && sample.quality !== "gap" && sample.msgRateIn !== null)
        .map((sample, index) => {
          const x = xFor(sample.observedAt);
          const y = 90 - ((sample.msgRateIn ?? 0) / max) * 70;
          return <circle key={`quality-marker-${sample.observedAt}-${index}`} data-testid="metric-curve-quality-marker" data-quality={sample.quality} cx={x} cy={y} r="2.5" fill="currentColor" />;
        })}
      {samples.filter((sample) => sample.quality === "gap").map((sample, index) => (
        <line key={`${sample.observedAt}-${index}`} x1={xFor(sample.observedAt)} y1="10" x2={xFor(sample.observedAt)} y2="90" stroke="currentColor" strokeDasharray="3 3" strokeOpacity="0.5" />
      ))}
    </svg>
  );
}

function formatMetric(value: number | null): string {
  return value === null ? "—" : value.toLocaleString();
}

function qualityLabel(value: BrokerMetricSample["quality"]): string {
  if (value === "baselineReset") return "Baseline reset";
  if (value === "gap") return "Gap";
  if (value === "stale") return "Stale";
  return "Live";
}
