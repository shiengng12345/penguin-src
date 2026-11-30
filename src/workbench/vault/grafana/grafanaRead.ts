// What a Grafana panel's numbers say, in a form the page can put in one plain sentence: the series out of Grafana's
// data frames, a typical value, the highest point and when, the latest value, the limit if the panel has one, and a
// verdict (steady / spike / rising / near the limit / over it / no data). Pure and language-free: the page words it.

export interface Series { name: string; times: number[]; values: Array<number | null> }
export interface Table { columns: string[]; rows: Array<Array<string | number | null>> }
export interface PanelData { series: Series[]; tables: Table[]; error: string | null }

interface FrameField { name?: string; type?: string; labels?: Record<string, string>; config?: { displayNameFromDS?: string; displayName?: string } }
interface Frame { schema?: { name?: string; fields?: FrameField[] }; data?: { values?: unknown[][] } }
interface Result { status?: number; error?: string; frames?: Frame[] }

const seriesName = (field: FrameField, frame: Frame): string => {
  const config = field.config ?? {}
  if (config.displayNameFromDS) return config.displayNameFromDS
  if (config.displayName) return config.displayName
  const labels = Object.entries(field.labels ?? {})
  if (labels.length > 0) return labels.map(([k, v]) => `${k}=${v}`).join(', ')
  return frame.schema?.name || field.name || ''
}

/** The series and tables of one panel's query results (`results` of /api/ds/query), every refId together. */
export function readFrames(results: Record<string, Result> | undefined): PanelData {
  const out: PanelData = { series: [], tables: [], error: null }
  for (const result of Object.values(results ?? {})) {
    if (result.error && !out.error) out.error = result.error
    for (const frame of result.frames ?? []) {
      const fields = frame.schema?.fields ?? []
      const columns = frame.data?.values ?? []
      const timeAt = fields.findIndex((f) => f.type === 'time')
      if (timeAt >= 0) {
        const times = (columns[timeAt] ?? []).map(Number)
        fields.forEach((field, i) => {
          if (i === timeAt || field.type !== 'number') return
          out.series.push({ name: seriesName(field, frame), times, values: (columns[i] ?? []).map((v) => (typeof v === 'number' && Number.isFinite(v) ? v : null)) })
        })
      } else if (fields.length > 0) {
        const rows = (columns[0] ?? []).map((_, r) => columns.map((column) => {
          const value = column[r]
          return typeof value === 'number' || typeof value === 'string' ? value : value === null || value === undefined ? null : JSON.stringify(value)
        }))
        out.tables.push({ columns: fields.map((f) => seriesName(f, frame) || f.name || ''), rows })
      }
    }
  }
  return out
}

export type Verdict = 'nodata' | 'over' | 'near' | 'spike' | 'rising' | 'steady'

export interface Reading {
  verdict: Verdict
  typical: number
  peak: number
  /** When the peak was (ms). */
  peakAt: number
  latest: number
  /** The panel's limit: its max, its highest threshold, or 100 for a percentage. */
  limit: number | null
}

/** A threshold colour that warns: red, orange or yellow (Grafana's names, or a warm hex). Green / blue mark normal. */
export function warns(color: unknown): boolean {
  if (typeof color !== 'string' || color === '') return true // a step with no colour keeps counting, as before
  const c = color.trim().toLowerCase()
  // Warm: much red, little blue, at least as much red as green (red, orange, yellow; never green or blue).
  const warm = (r: number, g: number, b: number): boolean => r >= 0x99 && b <= 0x70 && r >= g
  const hex = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/.exec(c)
  if (hex) return warm(parseInt(hex[1], 16), parseInt(hex[2], 16), parseInt(hex[3], 16))
  // Older dashboards (singlestat): rgba(245, 54, 54, 0.9).
  const rgb = /^rgba?\(([^)]*)\)?/.exec(c)
  if (rgb) { const n = rgb[1].split(',').map((p) => Math.trunc(Number(p.trim()))).filter((v) => Number.isFinite(v)); if (n.length >= 3) return warm(n[0], n[1], n[2]) }
  return /red|orange|yellow/.test(c)
}

/** A panel with value mappings (1 = Ready, 0 = Not Ready…): it shows a state, it has no limit. */
export function isStatePanel(panel: unknown): boolean {
  const mappings = (panel as { fieldConfig?: { defaults?: { mappings?: Array<{ type?: unknown; options?: Record<string, unknown> }> } } } | null)?.fieldConfig?.defaults?.mappings ?? []
  return mappings.some((m) => m?.type === 'value' && Object.keys(m.options ?? {}).some((k) => k.trim() !== '' && Number.isFinite(Number(k))))
}

/** What a state panel shows for `value` (as `judge::state_of` in Rust): its value mapping's text, bad when the
 *  mapping's colour (else the threshold step's) warns, else when the text says so; `ready` for a Ready mapping. */
export function stateOf(panel: unknown, value: number): { text: string; bad: boolean; ready: boolean } {
  const defaults = (panel as { fieldConfig?: { defaults?: { mappings?: Array<{ type?: unknown; options?: Record<string, { text?: unknown; color?: unknown }> }>; thresholds?: { steps?: Array<{ value?: unknown; color?: unknown }> } } } } | null)?.fieldConfig?.defaults ?? {}
  let text = formatValue(value, null).number
  let color: unknown = undefined
  let mapped = false
  for (const m of defaults.mappings ?? []) {
    if (m?.type !== 'value') continue
    const hit = Object.entries(m.options ?? {}).find(([k]) => k.trim() !== '' && Number(k) === value)
    if (hit) { text = typeof hit[1]?.text === 'string' && hit[1].text ? hit[1].text : hit[0]; color = hit[1]?.color; mapped = true; break }
  }
  // A mapping's own colour, else its text (Grafana's default steps put 0 on green: "Not Ready" must still be bad),
  // else, with no mapping, the threshold step's colour.
  if (!mapped) color = [...(defaults.thresholds?.steps ?? [])].reverse().find((s) => typeof s.value !== 'number' || s.value <= value)?.color
  const lower = text.toLowerCase()
  const bad = typeof color === 'string' && color ? warns(color) : ['not', 'fail', 'down', 'error', 'false', 'pending', 'unknown', 'crash', '未', '失败', '异常'].some((w) => lower.includes(w))
  return { text, bad, ready: lower.includes('ready') }
}

/** The panel's limit as Grafana draws it: `fieldConfig.defaults.max`, else the highest absolute threshold step that
 *  warns (red / orange / yellow; Grafana's untouched default 80, or 0.8, only on a percent / percentunit panel),
 *  else 100 for `percent` (and 1 for `percentunit`). A state panel (value mappings) has none. */
export function limitOf(panel: unknown): number | null {
  const defaults = (panel as { fieldConfig?: { defaults?: { max?: unknown; unit?: unknown; thresholds?: { mode?: unknown; steps?: Array<{ value?: unknown; color?: unknown }> } } } } | null)?.fieldConfig?.defaults ?? {}
  if (isStatePanel(panel)) return null
  if (typeof defaults.max === 'number') return defaults.max
  // A fraction left on a bytes or count panel (copied from a percent one) is no limit (UAT 1.16.0: 483 MB "over 0.65").
  const unit = typeof defaults.unit === 'string' ? defaults.unit : ''
  const exprs = ((panel as { targets?: Array<{ expr?: unknown }> } | null)?.targets ?? []).map((t) => (typeof t.expr === 'string' ? t.expr.trim() : ''))
  const whole = /bytes|bits/.test(unit) || (exprs.length > 0 && exprs.every((e) => /^count\s*(by\s*\([^)]*\)\s*)?\(/.test(e)))
  const meaningful = (v: number): boolean => (whole && v < 1 ? false : v === 80 ? defaults.unit === 'percent' : v === 0.8 ? defaults.unit === 'percentunit' : true)
  const steps = defaults.thresholds?.mode === 'percentage' ? [] : (defaults.thresholds?.steps ?? []).filter((s) => warns(s.color)).map((s) => s.value).filter((v): v is number => typeof v === 'number' && meaningful(v))
  if (steps.length > 0) return Math.max(...steps)
  if (defaults.unit === 'percent') return 100
  if (defaults.unit === 'percentunit') return 1
  return null
}

const median = (values: number[]): number => {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

/** One verdict for the whole panel: the worst its series give. Ties go to the busiest series. */
export function readPanel(series: readonly Series[], limit: number | null): Reading {
  const rank: Record<Verdict, number> = { nodata: 0, steady: 1, rising: 2, spike: 3, near: 4, over: 5 }
  let best: Reading = { verdict: 'nodata', typical: 0, peak: 0, peakAt: 0, latest: 0, limit }
  for (const one of series) {
    const points = one.values.flatMap((v, i) => (v === null ? [] : [{ v, t: one.times[i] }]))
    if (points.length === 0) continue
    const values = points.map((p) => p.v)
    const typical = median(values)
    const top = points.reduce((a, b) => (b.v > a.v ? b : a))
    const latest = points[points.length - 1].v
    const spread = Math.max(...values) - Math.min(...values)
    const third = Math.max(1, Math.floor(values.length / 3))
    const early = median(values.slice(0, third))
    const late = median(values.slice(-third))
    // A rise worth saying: well above the typical value, by more than a tenth of the limit (or of the range seen).
    const scale = limit ?? Math.max(Math.abs(typical), spread, 1e-9)
    let verdict: Verdict = 'steady'
    if (limit !== null && latest >= limit) verdict = 'over'
    else if (limit !== null && top.v >= limit * 0.85) verdict = 'near'
    else if (values.length >= 6 && late - early > scale * 0.1 && late > early * 1.2) verdict = 'rising'
    // A spike is short: few points sit in its upper half, or it is a climb, not a spike.
    else if (top.v - typical > scale * 0.1 && top.v > typical * 1.5 && values.filter((v) => v > (typical + top.v) / 2).length <= values.length * 0.15) verdict = 'spike'
    const reading: Reading = { verdict, typical, peak: top.v, peakAt: top.t, latest, limit }
    if (rank[verdict] > rank[best.verdict] || (rank[verdict] === rank[best.verdict] && top.v > best.peak)) best = reading
  }
  return best
}

/** How a value is written for a Grafana unit: `percent` 25%, `s` 1.2 s, bytes in KB / MB / GB… Units Penguin does
 *  not know are written as the number with the unit after it. */
export function formatValue(value: number, unit: string | null | undefined): { number: string; unit: string } {
  const round = (n: number): string => {
    const abs = Math.abs(n)
    const digits = abs >= 100 ? 0 : abs >= 10 ? 1 : abs >= 1 ? 2 : 3
    return Number(n.toFixed(digits)).toLocaleString()
  }
  const scaled = (n: number, steps: string[], base: number): { number: string; unit: string } => {
    let i = 0
    while (Math.abs(n) >= base && i < steps.length - 1) { n /= base; i += 1 }
    return { number: round(n), unit: steps[i] }
  }
  switch (unit) {
    case 'percent': return { number: round(value), unit: '%' }
    case 'percentunit': return { number: round(value * 100), unit: '%' }
    case 'bytes': case 'decbytes': return scaled(value, ['B', 'KB', 'MB', 'GB', 'TB'], unit === 'bytes' ? 1024 : 1000)
    case 'bps': return scaled(value, ['bps', 'Kbps', 'Mbps', 'Gbps'], 1000) // i18n-ignore: unit symbols
    case 'Bps': return scaled(value, ['B/s', 'KB/s', 'MB/s', 'GB/s'], 1000)
    case 'ns': return value >= 1e6 ? formatValue(value / 1e6, 'ms') : { number: round(value), unit: 'ns' }
    case 'µs': case 'us': return value >= 1000 ? formatValue(value / 1000, 'ms') : { number: round(value), unit: 'µs' }
    case 'ms': return value >= 1000 ? formatValue(value / 1000, 's') : { number: round(value), unit: 'ms' }
    case 's': return { number: round(value), unit: 's' }
    case 'm': return { number: round(value), unit: 'min' }
    case 'h': return { number: round(value), unit: 'h' }
    case undefined: case null: case '': case 'none': case 'short':
      return value >= 1e6 ? scaled(value, ['', 'K', 'M', 'B'], 1000) : { number: round(value), unit: '' }
    default: return { number: round(value), unit }
  }
}

/** The panels a dashboard holds, rows opened up, in Grafana's order (top to bottom, left to right). */
export function panelsOf(dashboard: unknown): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = []
  const walk = (list: unknown): void => {
    for (const panel of Array.isArray(list) ? list : []) {
      const p = panel as Record<string, unknown>
      if (p.type === 'row') { walk(p.panels); continue }
      out.push(p)
    }
  }
  walk((dashboard as { panels?: unknown } | null)?.panels)
  const at = (p: Record<string, unknown>): [number, number] => {
    const g = (p.gridPos ?? {}) as { x?: number; y?: number }
    return [g.y ?? 0, g.x ?? 0]
  }
  return out.sort((a, b) => at(a)[0] - at(b)[0] || at(a)[1] - at(b)[1])
}

/** The panel types Penguin draws; others are named with "open in the browser". */
export const DRAWN = new Set(['timeseries', 'graph', 'stat', 'gauge', 'bargauge', 'table'])
