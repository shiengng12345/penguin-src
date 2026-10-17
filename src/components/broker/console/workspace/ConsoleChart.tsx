import { isMeasured, measuredRuns } from "@/lib/broker-console/chart-runs";
import { backlogValue, countValue, formatDuration, rateValue, valuePrefix, type DisplayValue } from "@/lib/broker-console/values";
import { InfoTip } from "../primitives/InfoTip";

/** How a series' values are written in the summary and Data table: rate (default, one decimal), backlog (≈ on non-zero), count (exact integer). */
export type SeriesKind = "rate" | "backlog" | "count";
export interface ChartSeries { label: string; points: Array<{ at: number; value: number | null }>; step?: boolean; kind?: SeriesKind; tone: "brand" | "green" | "amber" }

const W = 360, H = 140, L = 40, R = 8, T = 8, B = 22;
const number = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 3 });
/** Axis ticks are rounded (3 s.f.); the summary and Data table are the exact
 *  alternative, so they use the same precision as the rest of the console. */
const tick = (value: number) => number.format(value);
const FORMAT: Record<SeriesKind, (value: number) => DisplayValue> = { rate: (v) => rateValue(v), backlog: (v) => backlogValue(v), count: (v) => countValue(v) };
const exact = (value: number, kind: SeriesKind = "rate") => { const v = FORMAT[kind](value); return v.kind === "unavailable" ? String(value) : `${valuePrefix(v)}${v.text}`; };
const pad = (n: number) => String(n).padStart(2, "0");
const clock = (ms: number) => { const d = new Date(ms); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const clockSeconds = (ms: number) => `${clock(ms)}:${pad(new Date(ms).getSeconds())}`;

function summarise(s: ChartSeries): string {
  const values = s.points.map((point) => point.value).filter(isMeasured);
  if (!values.length) return `${s.label}, no samples`;
  const latest = isMeasured(s.points[s.points.length - 1].value) ? "latest" : "latest unknown, last measured";
  return `${s.label}, ${values.length} samples, ${latest} ${exact(values[values.length - 1], s.kind)}, from ${exact(Math.min(...values), s.kind)} to ${exact(Math.max(...values), s.kind)}`;
}

/** Axis chart for an opened topic's session series (spec §4.2, §5). Shares the
 *  Sparkline's gap rule (chart-runs): an unknown point breaks the line and is
 *  never drawn as zero; a single-point run is a dot. A step series holds each
 *  value until the next point, and stops holding at a gap. The y axis starts at
 *  a real 0, so a measured 0 sits on the baseline and a constant nonzero series
 *  stays above it. Caption is a label; the session range reads "Since hh:mm". */
/** One dot per single-point run; circle / square / diamond by series so it also reads without colour (matches the legend glyph). */
function DotMark({ mark }: { mark: { tone: ChartSeries["tone"]; label: string; n: number; dot: { cx: string; cy: string } } }) {
  const cx = Number(mark.dot.cx), cy = Number(mark.dot.cy);
  const common = { className: "bc-chart-mark", "data-tone": mark.tone, "data-series": mark.n, "data-testid": "chart-point" } as const;
  const title = <title>{mark.label}</title>;
  if (mark.n === 1) return <rect {...common} x={cx - 2} y={cy - 2} width="4" height="4">{title}</rect>;
  if (mark.n === 2) return <polygon {...common} points={`${cx},${cy - 3} ${cx + 3},${cy} ${cx},${cy + 3} ${cx - 3},${cy}`}>{title}</polygon>;
  return <circle {...common} cx={mark.dot.cx} cy={mark.dot.cy} r="2">{title}</circle>;
}

export function ConsoleChart({ title, series, caption, info, nowMs }: { title: string; series: ChartSeries[]; caption: string; info?: string; nowMs: number }) {
  const all = series.flatMap((s) => s.points);
  const measured = all.map((point) => point.value).filter(isMeasured);
  const start = all.length ? Math.min(...all.map((point) => point.at)) : nowMs;
  const end = Math.max(nowMs, ...all.map((point) => point.at));
  const top = Math.max(...measured, 0) > 0 ? Math.max(...measured) : 1;
  const x = (at: number) => L + ((at - start) / Math.max(1, end - start)) * (W - L - R);
  const y = (value: number) => T + (1 - value / top) * (H - T - B);
  const f = (n: number) => n.toFixed(1);
  type Mark = { key: string; tone: ChartSeries["tone"]; label: string; n: number } & ({ dot: { cx: string; cy: string } } | { d: string });
  const marks: Mark[] = series.flatMap((s, seriesIndex) => measuredRuns(s.points).map((run, runIndex) => {
    const key = `${seriesIndex}-${runIndex}`;
    const first = run[0].point;
    const holdTo = s.step ? s.points[run[run.length - 1].index + 1]?.at ?? end : run[run.length - 1].point.at;
    if (run.length === 1 && (!s.step || holdTo <= first.at)) return { key, n: seriesIndex % 3, tone: s.tone, label: s.label, dot: { cx: f(x(first.at)), cy: f(y(first.value!)) } };
    let d = `M${f(x(first.at))} ${f(y(first.value!))}`;
    for (const { point } of run.slice(1)) d += s.step ? ` H${f(x(point.at))} V${f(y(point.value!))}` : ` L${f(x(point.at))} ${f(y(point.value!))}`;
    if (s.step) d += ` H${f(x(holdTo))}`;
    return { key, n: seriesIndex % 3, tone: s.tone, label: s.label, d };
  }));
  const times = [...new Set(all.map((point) => point.at))].sort((a, b) => a - b);
  return (
    <figure className="bc-chart" aria-label={title}>
      <figcaption className="bc-section-label">{title}{info && <InfoTip label={title}>{info}</InfoTip>}</figcaption>
      {measured.length === 0 ? <p className="bc-sentence" data-tone="grey">No samples yet</p> : (
        <>
          <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`${title} chart: ${series.map(summarise).join("; ")}`} className="bc-chart-svg">
            <line className="bc-chart-axis" x1={L} y1={T} x2={L} y2={H - B} />
            <line className="bc-chart-axis" x1={L} y1={H - B} x2={W - R} y2={H - B} />
            {[0, top / 2, top].map((t) => (
              <text key={t} className="bc-chart-label" data-axis-label="y" x={L - 4} y={y(t) + 3} textAnchor="end">{tick(t)}</text>
            ))}
            <text className="bc-chart-label" data-axis-label="x" x={L} y={H - 6}>{clock(start)}</text>
            <text className="bc-chart-label" data-axis-label="x" x={W - R} y={H - 6} textAnchor="end">{clock(end)}</text>
            {marks.map((mark) => "dot" in mark
              ? <DotMark key={mark.key} mark={mark} />
              : <path key={mark.key} className="bc-chart-line" data-tone={mark.tone} data-series={mark.n} data-testid="chart-segment" d={mark.d} fill="none"><title>{mark.label}</title></path>)}
          </svg>
          <ul className="bc-chart-legend">{series.map((s, i) => <li key={i} data-tone={s.tone} data-series={i % 3}>{s.label}</li>)}</ul>
          <details className="bc-chart-data">
            <summary>Data</summary>
            <table aria-label={`${title} data`}>
              <thead><tr><th scope="col">Time</th>{series.map((s, i) => <th scope="col" key={i}>{s.label}</th>)}</tr></thead>
              <tbody>{times.map((at) => (
                <tr key={at}><th scope="row">{clockSeconds(at)}</th>{series.map((s, i) => {
                  const point = s.points.find((candidate) => candidate.at === at);
                  return <td key={i} className="bc-num">{point && isMeasured(point.value) ? exact(point.value, s.kind) : "—"}</td>;
                })}</tr>
              ))}</tbody>
            </table>
          </details>
        </>
      )}
      <small className="bc-chart-caption">Since {clock(start)} · {formatDuration(Math.max(0, end - start))} · {caption}</small>
    </figure>
  );
}
