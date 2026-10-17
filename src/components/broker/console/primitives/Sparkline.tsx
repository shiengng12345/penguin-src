import type { BacklogSample } from "@/lib/broker-console/topics-view";

const isMeasured = (value: number | null | undefined): value is number => typeof value === "number" && Number.isFinite(value);

/** Session trend of the broker's msgBacklog (spec §4.1, §5). No axes; an
 *  unknown sample (null / NaN / missing) breaks the line instead of being drawn as zero. */
export function Sparkline({ samples, label, width = 72, height = 18 }: { samples: BacklogSample[]; label: string; width?: number; height?: number }) {
  const values = samples.map((sample) => sample.value).filter(isMeasured);
  if (values.length < 2) return <span className="bc-sparkline-empty" style={{ width, height }} role="img" aria-label={`${label}: not enough samples`} />;
  const min = Math.min(...values);
  const range = Math.max(...values) - min;
  const step = width / (samples.length - 1);
  const segments: string[][] = [];
  let current: string[] = [];
  samples.forEach((sample, index) => {
    if (!isMeasured(sample.value)) {
      if (current.length) segments.push(current);
      current = [];
      return;
    }
    // Constant series: centre a nonzero level so it differs from a measured 0 (baseline).
    const y = range === 0 ? (min === 0 ? height - 1 : (height - 1) / 2) : height - 1 - ((sample.value - min) / range) * (height - 2);
    current.push(`${(index * step).toFixed(1)},${y.toFixed(1)}`);
  });
  if (current.length) segments.push(current);
  return (
    <svg className="bc-sparkline" role="img" aria-label={`${label}: ${values.length} samples, ${isMeasured(samples[samples.length - 1].value) ? "latest" : "latest unknown, last measured"} ${values[values.length - 1]}`} viewBox={`0 0 ${width} ${height}`} width={width} height={height}>
      {segments.map((points, index) => (
        points.length === 1
          ? <circle key={index} data-testid="sparkline-point" cx={points[0].split(",")[0]} cy={points[0].split(",")[1]} r="1.2" fill="currentColor" />
          : <polyline key={index} data-testid="sparkline-segment" points={points.join(" ")} fill="none" stroke="currentColor" strokeWidth="1.4" />
      ))}
    </svg>
  );
}
