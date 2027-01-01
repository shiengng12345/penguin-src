// One Grafana time-series panel drawn by Penguin (uPlot on a canvas): its lines in the theme's series colours, the
// panel's limit as a red dashed line, and what the cursor is over written above the chart. The chart has no text a
// screen reader can use, so `summary` (the panel's plain sentence) is its label.
import { useEffect, useRef, useState, type ReactElement } from 'react'
import type uPlot from 'uplot'
import 'uplot/dist/uPlot.min.css'

import { formatValue, type Series } from './grafanaRead'

const SERIES_VARS = [1, 2, 3, 4, 5, 6].map((n) => `--pg-ly-series-${n}`)

/** The colour of series `i` in the theme around `el`. */
export function seriesColor(el: Element | null, i: number): string {
  const style = el ? getComputedStyle(el) : null
  return style?.getPropertyValue(SERIES_VARS[i % SERIES_VARS.length]).trim() || '#888'
}

/** One time axis for every series (Grafana's frames may each have their own): the union of their times. */
export function align(series: readonly Series[]): uPlot.AlignedData {
  const times = [...new Set(series.flatMap((s) => s.times))].sort((a, b) => a - b)
  const at = new Map(times.map((t, i) => [t, i]))
  const columns = series.map((s) => {
    const column: Array<number | null> = new Array(times.length).fill(null)
    s.times.forEach((t, i) => { column[at.get(t)!] = s.values[i] })
    return column
  })
  return [times, ...columns] as uPlot.AlignedData
}

const clock = (ms: number): string => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })
const day = (ms: number): string => new Date(ms).toLocaleDateString([], { month: 'numeric', day: 'numeric' })

export function GrafanaChart(props: { series: readonly Series[]; unit: string | null; limit: number | null; summary: string; testId?: string }): ReactElement {
  const box = useRef<HTMLDivElement>(null)
  const [hover, setHover] = useState<number | null>(null)
  const [theme, setTheme] = useState(0)
  const data = align(props.series)

  // A theme change repaints the lines in its colours.
  useEffect(() => {
    const observer = new MutationObserver(() => setTheme((n) => n + 1))
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'], subtree: false })
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    const el = box.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const style = getComputedStyle(el)
    const muted = style.getPropertyValue('--color-muted-foreground').trim() || '#888'
    const grid = style.getPropertyValue('--pg-ly-grid').trim() || 'rgba(128,128,128,.15)'
    const bad = style.getPropertyValue('--color-destructive').trim() || '#d33'
    const { limit, unit } = props
    const values = data.slice(1).flat().filter((v): v is number => typeof v === 'number')
    const top = Math.max(limit ?? 0, ...values, 0)
    const label = (v: number): string => { const f = formatValue(v, unit); return `${f.number}${f.unit}` }
    const axis = { stroke: muted, grid: { stroke: grid, width: 1 }, ticks: { show: false }, font: '10px -apple-system, system-ui, sans-serif' }
    const opts: uPlot.Options = {
      width: Math.max(el.clientWidth, 120),
      height: Math.max(el.clientHeight, 80),
      ms: 1,
      legend: { show: false },
      cursor: { y: false, points: { size: 6 }, drag: { x: false, y: false } },
      scales: { x: { time: true }, y: { range: (_u, min, max) => [Math.min(0, min), limit !== null ? Math.max(limit, max) * 1.02 : (max || 1) * 1.1] } },
      // Times as the clock reads them (a date only for a range over a day), one line.
      axes: [{ ...axis, space: 80, size: 26, values: (_u, ticks) => ticks.map((t) => (data[0][data[0].length - 1]! - data[0][0]! > 86_400_000 ? `${day(t)} ${clock(t)}` : clock(t))) }, { ...axis, size: 46, values: (_u, ticks) => ticks.map(label) }],
      series: [{}, ...props.series.map((s, i) => ({ label: s.name, stroke: seriesColor(el, i), width: 1.5, fill: i === 0 ? `${seriesColor(el, i)}1f` : undefined, spanGaps: false, points: { show: false } }))],
      hooks: {
        setCursor: [(u) => setHover(u.cursor.idx ?? null)],
        draw: [(u) => {
          if (limit === null || limit > top * 1.5) return
          const y = u.valToPos(limit, 'y', true)
          const ctx = u.ctx
          ctx.save(); ctx.strokeStyle = bad; ctx.setLineDash([5, 4]); ctx.lineWidth = 1 * devicePixelRatio
          ctx.beginPath(); ctx.moveTo(u.bbox.left, y); ctx.lineTo(u.bbox.left + u.bbox.width, y); ctx.stroke(); ctx.restore()
        }],
      },
    }
    // Loaded on first use: the page opens without it, and where it cannot run (no canvas) there is just no chart.
    let plot: uPlot | null = null
    let resize: ResizeObserver | null = null
    let gone = false
    let frame = 0
    void import('uplot').then(({ default: UPlot }) => {
      if (gone) return
      plot = new UPlot(opts, data, el)
      // On the next frame: drawn inside the observer, the browser reports a "ResizeObserver loop", which fills the error log.
      const fit = (): void => plot!.setSize({ width: Math.max(el.clientWidth, 120), height: Math.max(el.clientHeight, 80) })
      resize = new ResizeObserver(() => { cancelAnimationFrame(frame); frame = requestAnimationFrame(fit) })
      resize.observe(el)
    }).catch(() => undefined)
    return () => { gone = true; cancelAnimationFrame(frame); resize?.disconnect(); plot?.destroy() }
    // The data is rebuilt from props.series each render; redraw when the series, limit, unit or theme change.
  }, [props.series, props.limit, props.unit, theme]) // eslint-disable-line react-hooks/exhaustive-deps

  const readout = hover !== null && data[0][hover] !== undefined
    ? [clock(data[0][hover] as number), ...props.series.map((s, i) => {
      const v = data[i + 1][hover]
      if (typeof v !== 'number') return null
      const f = formatValue(v, props.unit)
      return `${s.name} ${f.number}${f.unit}`
    }).filter(Boolean)].join(' · ')
    : null
  return (
    // min-w-0: a chart keeps to its card when the window gets narrower (its canvas would hold the old width).
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col" data-testid={props.testId}>
      {readout && <div className="pointer-events-none absolute right-1 top-0 z-10 rounded-tip bg-[var(--pg-ly-sheet)]/90 px-1.5 font-mono text-[11px] text-muted-foreground" data-testid="grafana-chart-readout">{readout}</div>}
      <div ref={box} role="img" aria-label={props.summary} className="min-h-0 flex-1" />
    </div>
  )
}
