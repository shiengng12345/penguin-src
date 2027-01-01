// A Grafana dashboard's variables (its 下拉选项), read from the dashboard JSON and resolved the way Grafana does for
// the kinds Penguin supports: datasource, query (Prometheus `label_values`), custom, constant, textbox, interval.
// Pure: what to fetch is returned to the caller (GrafanaPane asks Rust for label values), nothing is fetched here.

export interface VarOption { text: string; value: string }

export interface GrafanaVar {
  name: string
  /** What the dashboard calls it (falls back to the name). */
  label: string
  type: string
  /** datasource variables: the plugin type to list (`prometheus`); query variables: their datasource uid or `${x}`. */
  query: string
  datasourceUid: string | null
  regex: string | null
  multi: boolean
  includeAll: boolean
  allValue: string | null
  /** Hidden from the bar (hide: 2), or label hidden (hide: 1) — still resolved. */
  hidden: boolean
  /** What the dashboard was saved with. */
  saved: string[]
  /** Options known without asking Grafana (custom, constant, interval, textbox). */
  options: VarOption[]
}

export const ALL = '$__all'

const text = (value: unknown): string => (typeof value === 'string' ? value : typeof value === 'number' ? String(value) : '')
const list = (value: unknown): string[] => (Array.isArray(value) ? value.map(text) : value === undefined || value === null ? [] : [text(value)])

/** Splits `a, b, Mongos : s-` into options; `\,` keeps a comma; `text : value` names a value. */
export function customOptions(query: string): VarOption[] {
  const parts: string[] = []
  let current = ''
  for (let i = 0; i < query.length; i += 1) {
    if (query[i] === '\\' && query[i + 1] === ',') { current += ','; i += 1; continue }
    if (query[i] === ',') { parts.push(current); current = ''; continue }
    current += query[i]
  }
  parts.push(current)
  return parts.map((part) => part.trim()).filter(Boolean).map((part) => {
    const at = part.indexOf(' : ')
    return at < 0 ? { text: part, value: part } : { text: part.slice(0, at).trim(), value: part.slice(at + 3).trim() }
  })
}

export function readVariables(dashboard: unknown): GrafanaVar[] {
  const raw = (dashboard as { templating?: { list?: unknown[] } } | null)?.templating?.list ?? []
  return raw.flatMap((entry): GrafanaVar[] => {
    const v = entry as Record<string, unknown>
    const name = text(v.name)
    if (!name) return []
    const type = text(v.type)
    const queryField = v.query
    const query = typeof queryField === 'object' && queryField !== null ? text((queryField as Record<string, unknown>).query) : text(queryField)
    const ds = v.datasource as { uid?: unknown } | string | null | undefined
    const datasourceUid = typeof ds === 'string' ? ds : ds && typeof ds === 'object' ? text(ds.uid) || null : null
    const current = (v.current ?? {}) as { value?: unknown }
    const options = type === 'custom' ? customOptions(query)
      : type === 'constant' || type === 'textbox' ? [{ text: query, value: query }]
        : type === 'interval' ? customOptions(query)
          : []
    return [{
      name,
      label: text(v.label) || name,
      type,
      query,
      datasourceUid,
      regex: text(v.regex) || null,
      multi: v.multi === true,
      includeAll: v.includeAll === true,
      allValue: text(v.allValue) || null,
      hidden: v.hide === 2,
      saved: list(current.value),
      options,
    }]
  })
}

const REF = /\$\{(\w+)(?::[^}]*)?\}|\[\[(\w+)(?::[^\]]*)?\]\]|\$(\w+)/g

/** The variable names `text` refers to (`$x`, `${x}`, `${x:fmt}`, `[[x]]`), Grafana's own `$__…` aside. */
export function references(source: string): string[] {
  const found = new Set<string>()
  for (const match of source.matchAll(REF)) {
    const name = match[1] ?? match[2] ?? match[3]
    if (name && !name.startsWith('__')) found.add(name)
  }
  return [...found]
}

/** Resolving order: each variable after the ones its query or datasource uses. A cycle is returned, not resolved. */
export function resolveOrder(vars: readonly GrafanaVar[]): { order: GrafanaVar[]; cyclic: string[] } {
  const names = new Set(vars.map((v) => v.name))
  const needs = new Map(vars.map((v) => [v.name, references(`${v.query} ${v.datasourceUid ?? ''}`).filter((n) => names.has(n) && n !== v.name)]))
  const order: GrafanaVar[] = []
  const done = new Set<string>()
  let progressed = true
  while (progressed) {
    progressed = false
    for (const v of vars) {
      if (done.has(v.name) || !(needs.get(v.name) ?? []).every((n) => done.has(n))) continue
      order.push(v); done.add(v.name); progressed = true
    }
  }
  return { order, cyclic: vars.filter((v) => !done.has(v.name)).map((v) => v.name) }
}

/** `label_values(metric{…}, label)` or `label_values(label)`: the series match and the label to list. */
export function parseLabelValues(query: string): { match: string | null; label: string } | null {
  const m = /^\s*label_values\s*\(\s*(.*)\)\s*$/s.exec(query)
  if (!m) return null
  const inner = m[1]
  // The label is after the last comma outside braces.
  let depth = 0
  let cut = -1
  for (let i = 0; i < inner.length; i += 1) {
    if (inner[i] === '{') depth += 1
    else if (inner[i] === '}') depth -= 1
    else if (inner[i] === ',' && depth === 0) cut = i
  }
  const label = (cut < 0 ? inner : inner.slice(cut + 1)).trim()
  const match = cut < 0 ? null : inner.slice(0, cut).trim()
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(label) ? { match: match || null, label } : null
}

/** A JavaScript pattern (`/…/flags` or bare) as a RegExp; null when there is none or it does not compile. */
export function jsRegex(regex: string | null): RegExp | null {
  if (!regex) return null
  const m = /^\/(.*)\/([gimsuy]*)$/s.exec(regex.trim())
  try { return m ? new RegExp(m[1], m[2].replace('g', '')) : new RegExp(regex) } catch { return null }
}

/** A variable's `regex` (`/^gateway-singapore/`, flags allowed) applied to option values; a named group `text` /
 *  `value` picks them out as Grafana does. A bad pattern keeps every option. */
export function applyRegex(options: readonly VarOption[], regex: string | null): VarOption[] {
  const pattern = jsRegex(regex)
  if (!pattern) return [...options]
  return options.flatMap((option) => {
    const found = pattern.exec(option.value)
    if (!found) return []
    const groups = found.groups ?? {}
    if (groups.text || groups.value) return [{ text: groups.text ?? groups.value, value: groups.value ?? groups.text }]
    return [found[1] !== undefined ? { text: found[1], value: found[1] } : option]
  })
}

/** What a variable is set to: the saved choice when it is still an option, else the first option (All for an
 *  "include All" variable saved as All). */
export function pickValues(v: GrafanaVar, options: readonly VarOption[], chosen?: readonly string[]): string[] {
  const wanted = chosen ?? v.saved
  if (wanted.includes(ALL) && v.includeAll) return [ALL]
  const known = wanted.filter((value) => options.some((o) => o.value === value))
  if (known.length > 0) return v.multi ? known : [known[0]]
  if (v.type === 'textbox' || v.type === 'constant') return [v.query]
  return options.length > 0 ? [options[0].value] : []
}

// Inside a PromQL string a regex escape is written twice (`\\.`), as Grafana's Prometheus datasource does.
const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\\\$&')

export interface Values { [name: string]: { values: string[]; options: VarOption[]; allValue: string | null } }

/** Puts the chosen values into a query the way Grafana's Prometheus datasource does: one value as is; several (or
 *  All) as a regex alternation; `${x:raw}` / `${x:csv}` / `${x:pipe}` / `${x:regex}` / `${x:text}` as asked.
 *  `$__…` (interval, range) is left for Grafana's backend. */
export function interpolate(source: string, values: Values): string {
  return source.replace(REF, (whole, a: string | undefined, b: string | undefined, c: string | undefined) => {
    const name = a ?? b ?? c ?? ''
    if (name.startsWith('__')) return whole
    const entry = values[name]
    if (!entry) return whole
    const format = /:(\w+)[}\]]$/.exec(whole)?.[1]
    const all = entry.values.includes(ALL)
    if (all && entry.allValue !== null && !format) return entry.allValue
    const chosen = all ? entry.options.map((o) => o.value) : entry.values
    if (format === 'text') return chosen.map((value) => entry.options.find((o) => o.value === value)?.text ?? value).join(' + ')
    if (format === 'raw' || format === 'csv') return chosen.join(',')
    if (format === 'pipe') return chosen.join('|')
    if (chosen.length === 1 && format !== 'regex') return chosen[0]
    const alternation = chosen.map(escapeRegex).join('|')
    return chosen.length === 0 ? '' : `(${alternation})`
  })
}
