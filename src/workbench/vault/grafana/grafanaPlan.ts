// The Grafana page's plain decisions, kept apart from React so they can be tested on their own: which alerts are new
// and which are old, how a raw severity reads, what one panel sends to `grafana_query`, and a small limit on how many
// panel queries run at once. Pure and language-free: the page words everything.
import { DRAWN } from './grafanaRead'
import { ALL, applyRegex, interpolate, parseLabelValues, pickValues, resolveOrder, type GrafanaVar, type Values, type VarOption } from './grafanaVars'
import type { GrafanaAlert, GrafanaSource } from '../opsApi'

// --- alerts ---------------------------------------------------------------------------------------

export type Severity = 'critical' | 'warning' | 'info' | 'other'

/** A severity label as alert rules write it (Zabbix's "Disaster", "critical", "P1", "warning"…), in four words. */
export function severityOf(raw: string | null | undefined): Severity {
  const s = (raw ?? '').trim().toLowerCase()
  if (/^(disaster|critical|crit|fatal|emergency|high|error|p0|p1|sev ?[01])$/.test(s)) return 'critical'
  if (/^(warning|warn|average|medium|p2|p3|sev ?[23])$/.test(s)) return 'warning'
  if (/^(info|information|informational|low|notice|p4|p5|sev ?[45])$/.test(s)) return 'info'
  return 'other'
}

const RANK: Record<Severity, number> = { critical: 0, warning: 1, other: 2, info: 3 }
const DAY = 86_400_000

/** New and old alerts. Old: silenced, or started more than a day ago and already firing at this session's first
 *  successful look (`firstSeen`). Everything else firing is new. New ones worst first, then newest first. */
export function sortAlerts(alerts: readonly GrafanaAlert[], firstSeen: ReadonlySet<string>, now: number): { fresh: GrafanaAlert[]; old: GrafanaAlert[] } {
  const started = (a: GrafanaAlert): number => Date.parse(a.startsAt) || now
  const isOld = (a: GrafanaAlert): boolean => a.silenced || (now - started(a) > DAY && firstSeen.has(a.fingerprint))
  const fresh = alerts.filter((a) => !isOld(a)).sort((a, b) => RANK[severityOf(a.severity)] - RANK[severityOf(b.severity)] || started(b) - started(a))
  const old = alerts.filter(isOld).sort((a, b) => started(a) - started(b))
  return { fresh, old }
}

// --- panel queries --------------------------------------------------------------------------------

/** The data source types Rust queries (others are refused, so they are never sent). i18n-ignore */
export const QUERIED = new Set(['prometheus', 'loki', 'elasticsearch', 'tempo', 'aliyun-log-service-datasource'])
const EXPRESSION = '__expr__'
const MIXED = '-- Mixed --'

export type PanelPlan =
  | { kind: 'query'; queries: Array<Record<string, unknown>> }
  | { kind: 'unsupported' }
  | { kind: 'source'; name: string }
  | { kind: 'empty' }

type DsRef = string | { uid?: unknown; type?: unknown } | null | undefined

/** The data source a panel or target names (by uid, by name in old dashboards, `${ds}`, or none: the default). */
export function findSource(ref: DsRef, values: Values, sources: readonly GrafanaSource[]): GrafanaSource | { uid: typeof EXPRESSION; type: typeof EXPRESSION } | null {
  const raw = typeof ref === 'string' ? ref : typeof ref?.uid === 'string' ? ref.uid : ''
  const id = interpolate(raw, values)
  if (id === EXPRESSION) return { uid: EXPRESSION, type: EXPRESSION }
  if (id === '' || id === 'default') return sources.find((s) => s.isDefault) ?? null
  return sources.find((s) => s.uid === id) ?? sources.find((s) => s.name === id) ?? null
}

/** What one panel sends to `grafana_query`: each shown target with its data source resolved (a `${datasource}` uid
 *  becomes the chosen one; a Mixed panel's targets keep their own) and its text fields interpolated. A panel Penguin
 *  does not draw, or one reading a data source Rust does not query, is not sent. */
export function planPanel(panel: Record<string, unknown>, values: Values, sources: readonly GrafanaSource[], span: { from: number; to: number }): PanelPlan {
  if (!DRAWN.has(String(panel.type))) return { kind: 'unsupported' }
  const targets = (Array.isArray(panel.targets) ? panel.targets : []).filter((t): t is Record<string, unknown> => typeof t === 'object' && t !== null && t.hide !== true)
  if (targets.length === 0) return { kind: 'empty' }
  const panelDs = panel.datasource as DsRef
  const mixed = (typeof panelDs === 'string' ? panelDs : panelDs?.uid) === MIXED
  const intervalMs = Math.max(1000, Math.round((span.to - span.from) / 600))
  const queries: Array<Record<string, unknown>> = []
  for (const [i, target] of targets.entries()) {
    const ref = (target.datasource as DsRef) ?? (mixed ? null : panelDs)
    const source = findSource(ref, values, sources)
    if (!source) {
      const name = typeof ref === 'string' ? ref : typeof ref?.uid === 'string' ? interpolate(ref.uid, values) : ''
      return { kind: 'source', name }
    }
    if (source.type !== EXPRESSION && !QUERIED.has(source.type)) return { kind: 'source', name: source.type }
    const query: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(target)) query[key] = typeof value === 'string' && key !== 'refId' ? interpolate(value, values) : value
    queries.push({ ...query, refId: typeof target.refId === 'string' ? target.refId : String.fromCharCode(65 + i), datasource: { uid: source.uid, type: source.type }, intervalMs, maxDataPoints: 600 })
  }
  return { kind: 'query', queries }
}

// --- variables ------------------------------------------------------------------------------------

export type LabelValues = (datasourceUid: string, label: string, match: string[], start: number, end: number) => Promise<string[]>

/** Every variable's options and values, each after the ones it uses: a datasource variable lists the sources of its
 *  type (its regex on their names), a `label_values` query asks Grafana with its source and match interpolated,
 *  custom / constant / textbox / interval use their own options. A kind Penguin cannot read (or a query that fails)
 *  keeps its saved value and is `readOnly`. `chosen` wins over the saved value while it is an option; a name in
 *  `keep` keeps its chosen values even when they are not listed (an Argo CD app's namespace and name). */
export async function resolveVariables(vars: readonly GrafanaVar[], chosen: Readonly<Record<string, string[]>>, sources: readonly GrafanaSource[], span: { from: number; to: number },
  labelValues: LabelValues, keep: ReadonlySet<string> = new Set()): Promise<{ values: Values; readOnly: string[] }> {
  const { order, cyclic } = resolveOrder(vars)
  const values: Values = {}
  const readOnly: string[] = []
  const asOptions = (list: readonly string[]): VarOption[] => list.filter((v) => v !== ALL).map((v) => ({ text: v, value: v }))
  for (const v of [...order, ...vars.filter((one) => cyclic.includes(one.name))]) {
    let options: VarOption[] | null = null
    if (cyclic.includes(v.name)) options = null
    else if (v.type === 'datasource') {
      const names = new Set(applyRegex(sources.filter((s) => s.type === v.query).map((s) => ({ text: s.name, value: s.name })), v.regex).map((one) => one.value))
      options = sources.filter((s) => names.has(s.name)).map((s) => ({ text: s.name, value: s.uid }))
    } else if (v.type === 'query') {
      const parsed = parseLabelValues(v.query)
      const source = findSource(v.datasourceUid, values, sources)
      if (parsed && source && source.type === 'prometheus') {
        try {
          const found = await labelValues(source.uid, parsed.label, parsed.match ? [interpolate(parsed.match, values)] : [], Math.floor(span.from / 1000), Math.floor(span.to / 1000))
          options = applyRegex(asOptions(found), v.regex)
        } catch { options = null }
      }
    } else if (['custom', 'constant', 'textbox', 'interval'].includes(v.type)) options = v.options
    if (options === null) { readOnly.push(v.name); options = asOptions(v.saved) }
    // A datasource variable may be saved (or chosen) by the source's name: its value is the uid.
    const byUid = (list: readonly string[]): string[] => (v.type === 'datasource' ? list.map((one) => sources.find((s) => s.name === one)?.uid ?? one) : [...list])
    const wanted = chosen[v.name] ? byUid(chosen[v.name]) : byUid(v.saved)
    if (keep.has(v.name)) for (const one of wanted) if (one !== ALL && !options.some((o) => o.value === one)) options = [...options, { text: one, value: one }]
    values[v.name] = { values: pickValues(v, options, wanted), options, allValue: v.allValue }
  }
  return { values, readOnly }
}

// --- at most N queries at a time --------------------------------------------------------------------

/** Runs tasks at most `max` at a time; each call returns a cancel that drops the task while it still waits. */
export function makeLimiter(max: number): (task: () => Promise<unknown>) => () => void {
  let active = 0
  const queue: Array<() => void> = []
  const next = (): void => {
    while (active < max && queue.length > 0) {
      active += 1
      queue.shift()!()
    }
  }
  return (task) => {
    const start = (): void => { void task().catch(() => undefined).finally(() => { active -= 1; next() }) }
    queue.push(start)
    next()
    return () => { const at = queue.indexOf(start); if (at >= 0) queue.splice(at, 1) }
  }
}
