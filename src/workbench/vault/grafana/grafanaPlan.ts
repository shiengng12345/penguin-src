// The Grafana page's plain decisions, kept apart from React so they can be tested on their own: which alerts are new
// and which are old, how a raw severity reads, what one panel sends to `grafana_query`, and a small limit on how many
// panel queries run at once. Pure and language-free (but for the default query_result() read through `grafana_query`):
// the page words everything.
import { DRAWN } from './grafanaRead'
import { ALL, applyRegex, interpolate, jsRegex, parseLabelValues, pickValues, resolveOrder, type GrafanaVar, type Values, type VarOption } from './grafanaVars'
import { grafanaQuery, type GrafanaAlert, type GrafanaSource } from '../opsApi'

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
/** `query_result(expr)`: each series of an instant query at `at` (epoch seconds), as Grafana lists it as text. */
export type QueryResult = (source: { uid: string; type: string }, expr: string, at: number) => Promise<string[]>

const QUERY_RESULT = /^\s*query_result\s*\(\s*(.*?)\s*\)\s*$/s

/** Each series of an instant query's answer (`results.A`) as `query_result` text: `name{a="x", b="y"} value time`,
 *  labels sorted (read.rs `query_result_texts`). */
export function queryResultTexts(answer: unknown): string[] {
  const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])
  const out: string[] = []
  for (const frame of list((answer as { results?: { A?: { frames?: unknown } } } | null)?.results?.A?.frames)) {
    const f = frame as { schema?: { fields?: unknown }; data?: { values?: unknown } } | null
    const fields = list(f?.schema?.fields) as Array<{ type?: unknown; labels?: unknown } | null>
    const columns = list(f?.data?.values)
    const first = (i: number): number | null => { const v = list(columns[i])[0]; return typeof v === 'number' ? v : null }
    const time = first(fields.findIndex((field) => field?.type === 'time')) ?? 0
    fields.forEach((field, i) => {
      if (field?.type !== 'number') return
      const raw = field.labels
      const labels = Object.entries(raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {})
        .map(([k, v]): [string, string] => [k, typeof v === 'string' ? v : JSON.stringify(v)]).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      const name = labels.find(([k]) => k === '__name__')?.[1] ?? ''
      const text = labels.filter(([k]) => k !== '__name__').map(([k, v]) => `${k}="${v}"`).join(', ')
      out.push(`${name}{${text}} ${first(i) ?? 0} ${time}`)
    })
  }
  return out
}

/** The page's query_result() read: one instant query through `grafana_query`, the Rust the AI's tools run. */
const grafanaQueryResult: QueryResult = async (source, expr, at) => {
  const ms = String(at * 1000)
  return queryResultTexts(await grafanaQuery(ms, ms, [{ refId: 'A', datasource: { uid: source.uid, type: source.type }, expr, instant: true, range: false }]))
}

/** Every variable's options and values, each after the ones it uses: a datasource variable lists the sources of its
 *  type (its regex on their names), a `label_values` query asks Grafana with its source and match interpolated, a
 *  `query_result` one lists the series of the chosen source, custom / constant / textbox / interval use their own
 *  options. A kind Penguin cannot read (or a query that fails) keeps its saved value and is `readOnly`. `chosen` wins
 *  over the saved value while it is an option; a name in `keep` keeps its chosen values even when they are not listed
 *  (an Argo CD app's namespace and name). */
export async function resolveVariables(vars: readonly GrafanaVar[], chosen: Readonly<Record<string, string[]>>, sources: readonly GrafanaSource[], span: { from: number; to: number },
  labelValues: LabelValues, keep: ReadonlySet<string> = new Set(), queryResult: QueryResult = grafanaQueryResult): Promise<{ values: Values; readOnly: string[] }> {
  const { order, cyclic } = resolveOrder(vars)
  const values: Values = {}
  const readOnly: string[] = []
  const asOptions = (list: readonly string[]): VarOption[] => list.filter((v) => v !== ALL).map((v) => ({ text: v, value: v }))
  for (const v of [...order, ...vars.filter((one) => cyclic.includes(one.name))]) {
    let options: VarOption[] | null = null
    if (cyclic.includes(v.name)) options = null
    else if (v.type === 'datasource') {
      // Grafana only tests each source's name with the regex (no group taken out), so a capturing one keeps whole names.
      const pattern = jsRegex(v.regex)
      options = sources.filter((s) => s.type === v.query && (!pattern || pattern.test(s.name))).map((s) => ({ text: s.name, value: s.uid }))
    } else if (v.type === 'query') {
      const parsed = parseLabelValues(v.query)
      const source = findSource(v.datasourceUid, values, sources)
      const expr = QUERY_RESULT.exec(v.query)?.[1]
      try {
        // query_result(): listed from the chosen data source like Grafana does (CP UAT 2026-11-29, read.rs).
        if (expr !== undefined && source?.type === 'prometheus') {
          options = applyRegex(asOptions(await queryResult(source, interpolate(expr, values), Math.floor(span.to / 1000))), v.regex)
        } else if (parsed && source?.type === 'prometheus') {
          const found = await labelValues(source.uid, parsed.label, parsed.match ? [interpolate(parsed.match, values)] : [], Math.floor(span.from / 1000), Math.floor(span.to / 1000))
          options = applyRegex(asOptions(found), v.regex)
        }
      } catch { options = null }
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

/** Runs tasks at most `max` at a time, in the order given, except that a waiting task whose `first()` says so (a card
 *  in view) starts before the waiting others (cards read ahead); `first` is asked each time a turn comes free, so a
 *  card that comes into view while it waits moves up. A running task is never stopped for one. Each call returns a
 *  cancel. A task cancelled while it waits is dropped. One cancelled while it runs gives its turn back at once, but its
 *  request still runs (it cannot be stopped), so it counts until it ends against a hard limit of 2 × `max` running in
 *  all; its end gives back nothing. */
export function makeLimiter(max: number): (task: () => Promise<unknown>, first?: () => boolean) => () => void {
  let active = 0
  /** Cancelled while running, not ended yet. */
  let zombies = 0
  const queue: Array<{ start: () => void; first?: () => boolean }> = []
  const next = (): void => {
    while (active < max && active + zombies < 2 * max && queue.length > 0) {
      active += 1
      queue.splice(Math.max(0, queue.findIndex((one) => one.first?.())), 1)[0]!.start()
    }
  }
  return (task, first) => {
    let running = false
    let dropped = false
    const start = (): void => {
      running = true
      // A task that throws before it returns a promise still gives its turn back.
      void new Promise<unknown>((ok) => ok(task())).catch(() => undefined).finally(() => { running = false; if (dropped) zombies -= 1; else active -= 1; next() })
    }
    queue.push({ start, first })
    next()
    return () => {
      const at = queue.findIndex((one) => one.start === start)
      if (at >= 0) queue.splice(at, 1)
      else if (running && !dropped) {
        dropped = true
        active -= 1
        zombies += 1
        // After every cancel of this round (a page's cards cancel together), not during it: a turn given back now could
        // start a waiting task that is about to be cancelled too.
        void Promise.resolve().then(next)
      }
    }
  }
}
