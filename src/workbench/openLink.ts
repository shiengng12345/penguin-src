// "Open in Penguin": `penguin://open/<module>?<params>` links that take the owner to the page an AI looked at — a click
// in the AI's answer (the OS hands the link to Penguin), or the AI's own `penguin_open`. Opening only navigates and
// pre-fills: nothing is sent, triggered, written or deleted (a page's own read on open, an SLS query or Grafana's
// panels, is fine). Every link is checked here, whoever built it: allowlisted modules and parameters, length limits,
// no script addresses, nothing that reads as a secret. The Rust side (src-tauri/src/ai_bridge/open_link.rs) builds
// links by the same rules and queues them for the page; `OpenLinkHost` drains that queue.
import { useEffect, useRef } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'

import { notify } from './components/page/noticeStore'
import { t } from './lib/i18n'
import { MODULE_HASH, moduleOfHash, type MainModule } from './shell/modules'

export type OpenModule = 'sls' | 'grafana' | 'jenkins' | 'vault' | 'argocd' | 'broker' | 'bots' | 'client' | 'rest'

export type OpenTarget =
  /** from / to: unix seconds; preset: a relative window (15m, 1h, 7d); case: the 排查 to open the tab in. log: one exact
   *  log, `<time>|<packId>|<packMeta>`, shown on top; mark: its field names to mark and put on its first line. */
  | { module: 'sls'; project?: string; logstore: string; query?: string; from?: number; to?: number; preset?: string; case?: string; find?: string; order?: 'newest' | 'oldest'; page?: number; size?: number; log?: string; mark?: string[]; site?: string; env?: string }
  /** Settings' 打开日志 (in the app only, never a link): the log page with that site · environment unfolded, no tab opened. */
  | { module: 'sls'; site: string; env: string; logstore?: undefined }
  /** from / to: Grafana's `now-6h` / `now` or epoch milliseconds; panel: the panel to scroll to and highlight. */
  | { module: 'grafana'; uid: string; vars: Record<string, string[]>; from?: string; to?: string; panel?: number; alert?: undefined }
  /** A pushed alert card's 「在 Penguin 里初诊」: Grafana's alerts at that alert (its fingerprint), 告警初诊 started. */
  | { module: 'grafana'; alert: string; uid?: undefined; vars?: undefined; from?: undefined; to?: undefined; panel?: undefined }
  | { module: 'jenkins'; job: string; build?: number }
  | { module: 'vault'; site: string; env: string; mount?: string; path?: string }
  | { module: 'argocd'; site: string; env: string; app?: string; kind?: string; name?: string; pod?: string; container?: string }
  /** view: the topic's main view to show (the queue tools' links name the queue view). */
  | { module: 'broker'; connection: string; topic?: string; message?: string; position?: number; from?: 'earliest' | 'latest'; view?: 'queue' }
  /** compose: the send studio pre-filled with template and its params (the owner sends; never automatic). */
  | { module: 'bots'; bot: string; entry?: number; compose?: boolean; template?: string; params: Record<string, string> }
  /** call: a Client / REST call the AI made through Penguin, opened in a new tab with its stored answer (not re-sent). */
  | { module: 'client'; call: string }
  | { module: 'rest'; call: string }
  /** repo: owner/name of a local repository's remote; pr: the pull request to light in the list. */

export type TargetOf<M extends OpenModule> = Extract<OpenTarget, { module: M }>
export type ParsedLink = { ok: true; target: OpenTarget } | { ok: false; error: string }
export type OpenSource = 'ai' | 'link'

export const OPEN_PREFIX = 'penguin://open/'
const MAX_LINK = 8192
const MAX_VALUE = 2048
const MAX_QUERY = 4096

/** (parameters a module takes, the ones it needs). `bots` also takes `p.<name>` (a template's values). */
const RULES: Record<OpenModule, { params: readonly string[]; required: readonly string[] }> = {
  sls: { params: ['project', 'logstore', 'query', 'from', 'to', 'preset', 'case', 'find', 'order', 'page', 'size', 'log', 'mark', 'site', 'env'], required: ['logstore'] },
  // A link needs uid or alert (checked when parsed).
  grafana: { params: ['uid', 'var', 'from', 'to', 'panel', 'alert'], required: [] },
  jenkins: { params: ['job', 'build'], required: ['job'] },
  vault: { params: ['site', 'env', 'mount', 'path'], required: ['site', 'env'] },
  argocd: { params: ['site', 'env', 'app', 'kind', 'name', 'pod', 'container'], required: ['site', 'env'] },
  broker: { params: ['connection', 'topic', 'message', 'position', 'from', 'view'], required: ['connection'] },
  bots: { params: ['bot', 'entry', 'compose', 'template'], required: ['bot'] },
  client: { params: ['call'], required: ['call'] },
  rest: { params: ['call'], required: ['call'] },
}
const REPEATABLE = new Set(['var', 'mark'])
/** SLS marks one link may carry. */
const MAX_MARKS = 5

// What reads as a credential (the same patterns as the Rust side's `redact::secret_like`): an authorization scheme with
// its value, a secret-sounding key with a value, a JWT, a Vault token, user:password@ in an address. A long hex run (a
// trace id) is no secret.
const SECRET_PATTERNS: readonly RegExp[] = [
  /\b(bearer|basic|token)\s+[A-Za-z0-9._~+/=-]{8,}/i,
  /("?[A-Za-z0-9_-]*(token|secret|password|passwd|pwd|api[_-]?key|private[_-]?key|credential|cookie|session|authorization|hmac[_-]?key|signing[_-]?key)[A-Za-z0-9_-]*"?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;&}]+)/i,
  /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/,
  /\b(hvs|hvb|hvr|s)\.[A-Za-z0-9]{16,}/,
  /(https?:\/\/)[^/\s:@]+:[^/\s@]+@/i,
]

export function looksSecret(value: string): boolean {
  return SECRET_PATTERNS.some((pattern) => pattern.test(value))
}

// eslint-disable-next-line no-control-regex -- the check is for control characters
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/

/** Why `value` cannot be parameter `key` of `module`, or null when it can. */
function refuse(module: OpenModule, key: string, value: string): string | null {
  const limit = key === 'query' || key === 'find' ? MAX_QUERY : MAX_VALUE
  if (value.trim() === '') return t('openLink.why.empty', { key })
  if ([...value].length > limit) return t('openLink.why.tooLong', { key, limit })
  if (CONTROL.test(value)) return t('openLink.why.control', { key })
  if (/^\s*(javascript|vbscript|data|file):/i.test(value)) return t('openLink.why.script', { key })
  if (looksSecret(value)) return t('openLink.why.secret', { key })
  const ok = ((): boolean => {
    if (['build', 'panel', 'entry', 'position'].includes(key)) return /^[0-9]{1,12}$/.test(value)
    switch (`${module}.${key}`) {
      case 'sls.from': case 'sls.to': return /^[0-9]{1,12}$/.test(value)
      case 'sls.preset': return /^[0-9]{1,4}[mhd]$/.test(value)
      case 'sls.case': return [...value].length <= 64
      // `<time>|<packId>|<packMeta>`: a packId never holds `|`, a packMeta does (`shard|base64|size|index`).
      case 'sls.log': return /^[0-9]{1,12}\|[\x21-\x7b\x7d\x7e]{1,512}\|[\x21-\x7e]{1,512}$/.test(value)
      case 'sls.mark': return /^[A-Za-z0-9_.@:-]{1,64}$/.test(value)
      case 'sls.order': return value === 'newest' || value === 'oldest'
      case 'sls.page': return /^[1-9][0-9]{0,5}$/.test(value)
      case 'sls.size': return /^[0-9]{1,3}$/.test(value) && Number(value) >= 1 && Number(value) <= 100
      // The place the logstore was read for (its tab says CP · QAT): Settings' codes.
      case 'sls.site': case 'sls.env': return /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(value)
      case 'grafana.uid': return value.length <= 128 && /^[A-Za-z0-9._-]+$/.test(value) && value !== '.' && value !== '..'
      case 'grafana.from': case 'grafana.to': return /^(now(-[0-9]{1,6}[smhdw])?|[0-9]{1,16})$/.test(value)
      case 'grafana.var': return /^[A-Za-z0-9_.-]{1,128}=/.test(value) && value.length <= 640
      case 'grafana.alert': return /^[A-Za-z0-9]{1,64}$/.test(value)
      case 'vault.path': case 'vault.mount': return !value.split('/').some((part) => part === '..' || part === '.')
      case 'broker.topic': return /^(persistent|non-persistent):\/\/[^/\s]+\/[^/\s]+\/\S+$/.test(value)
      case 'broker.message': return /^[0-9]{1,19}:[0-9]{1,19}(:-?[0-9]{1,9}){0,2}$/.test(value)
      case 'broker.from': return value === 'earliest' || value === 'latest'
      case 'broker.view': return value === 'queue'
      case 'bots.compose': return value === '1'
      case 'bots.bot': case 'bots.template': return /^[A-Za-z0-9_-]{1,64}$/.test(value)
      case 'client.call': case 'rest.call': return /^[A-Za-z0-9-]{1,64}$/.test(value)
      default: return true
    }
  })()
  return ok ? null : t('openLink.why.notValid', { key, module })
}

const isModule = (name: string): name is OpenModule => Object.prototype.hasOwnProperty.call(RULES, name)

/** The link's target, or why it cannot be opened. Pure: no page is touched. */
export function parseOpenLink(url: string): ParsedLink {
  const fail = (error: string): ParsedLink => ({ ok: false, error })
  if (typeof url !== 'string' || !url.startsWith(OPEN_PREFIX)) return fail(t('openLink.why.notPenguin'))
  if (url.length > MAX_LINK) return fail(t('openLink.why.linkTooLong', { limit: MAX_LINK }))
  const rest = url.slice(OPEN_PREFIX.length)
  const cut = rest.search(/[?#]/)
  const module = cut === -1 ? rest : rest.slice(0, cut)
  if (cut !== -1 && rest[cut] === '#') return fail(t('openLink.why.fragment'))
  if (!isModule(module)) return fail(t('openLink.why.unknownPage', { name: module.slice(0, 40) }))
  const query = cut === -1 ? '' : rest.slice(cut + 1)
  if (query.includes('#')) return fail(t('openLink.why.fragment'))
  let pairs: Array<[string, string]>
  try {
    pairs = [...new URLSearchParams(query).entries()]
  } catch {
    return fail(t('openLink.why.unreadable'))
  }
  const rule = RULES[module]
  const values = new Map<string, string[]>()
  for (const [key, value] of pairs) {
    const templateValue = module === 'bots' && /^p\.[A-Za-z0-9_.-]{1,64}$/.test(key)
    if (!templateValue && !rule.params.includes(key)) return fail(t('openLink.why.takesNo', { module, key: key.slice(0, 40) }))
    const seen = values.get(key) ?? []
    if (seen.length > 0 && !REPEATABLE.has(key)) return fail(t('openLink.why.twice', { key }))
    const why = refuse(module, templateValue ? 'p' : key, value)
    if (why !== null) return fail(why)
    values.set(key, [...seen, value])
  }
  const missing = rule.required.find((key) => !values.has(key))
  if (missing) return fail(t('openLink.why.needs', { module, key: missing }))
  const one = (key: string): string | undefined => values.get(key)?.[0]
  const num = (key: string): number | undefined => (values.has(key) ? Number(one(key)) : undefined)
  const defined = <T extends object>(value: T): T => Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T
  switch (module) {
    case 'sls': {
      const mark = values.get('mark')
      if (mark && !values.has('log')) return fail(t('openLink.why.markWithLog'))
      if (mark && mark.length > MAX_MARKS) return fail(t('openLink.why.tooManyMarks', { n: MAX_MARKS }))
      if (values.has('log') && values.has('find')) return fail(t('openLink.why.logNotWithFind'))
      if (values.has('site') !== values.has('env')) return fail(t('openLink.why.placeTogether'))
      return { ok: true, target: defined({ module, project: one('project'), logstore: one('logstore')!, query: one('query'), from: num('from'), to: num('to'), preset: one('preset'), case: one('case'), find: one('find'), order: one('order') as 'newest' | 'oldest' | undefined, page: num('page'), size: num('size'), log: one('log'), mark, site: one('site'), env: one('env') }) }
    }
    case 'grafana': {
      if (!values.has('uid')) return values.has('alert') ? { ok: true, target: { module, alert: one('alert')! } } : fail(t('openLink.why.needs', { module, key: 'uid' }))
      const vars: Record<string, string[]> = {}
      for (const pair of values.get('var') ?? []) {
        const at = pair.indexOf('=')
        const name = pair.slice(0, at)
        vars[name] = [...(vars[name] ?? []), pair.slice(at + 1)]
      }
      return { ok: true, target: defined({ module, uid: one('uid')!, vars, from: one('from'), to: one('to'), panel: num('panel') }) }
    }
    case 'jenkins':
      return { ok: true, target: defined({ module, job: one('job')!, build: num('build') }) }
    case 'vault':
      return { ok: true, target: defined({ module, site: one('site')!, env: one('env')!, mount: one('mount'), path: one('path') }) }
    case 'argocd':
      return { ok: true, target: defined({ module, site: one('site')!, env: one('env')!, app: one('app'), kind: one('kind'), name: one('name'), pod: one('pod'), container: one('container') }) }
    case 'broker':
      return { ok: true, target: defined({ module, connection: one('connection')!, topic: one('topic'), message: one('message'), position: num('position'), from: one('from') as 'earliest' | 'latest' | undefined, view: one('view') as 'queue' | undefined }) }
    case 'bots': {
      if (values.has('template') && !values.has('compose')) return fail(t('openLink.why.templateCompose'))
      const params: Record<string, string> = {}
      for (const [key, list] of values) if (key.startsWith('p.')) params[key.slice(2)] = list[0]!
      return { ok: true, target: defined({ module, bot: one('bot')!, entry: num('entry'), compose: values.has('compose') ? true : undefined, template: one('template'), params }) }
    }
    case 'client':
    case 'rest':
      return { ok: true, target: { module, call: one('call')! } }
  }
}

/** The link that opens `target` (the inverse of `parseOpenLink`). */
export function openLinkFor(target: OpenTarget): string {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(target)) {
    if (key === 'module' || value === undefined) continue
    if (key === 'vars') for (const [name, list] of Object.entries(value as Record<string, string[]>)) for (const one of list) params.append('var', `${name}=${one}`)
    else if (key === 'params') for (const [name, one] of Object.entries(value as Record<string, string>)) params.append(`p.${name}`, one)
    else if (key === 'compose') { if (value) params.append('compose', '1') }
    else if (Array.isArray(value)) for (const one of value) params.append(key, String(one))
    else params.append(key, String(value))
  }
  const query = params.toString()
  return `${OPEN_PREFIX}${target.module}${query ? `?${query}` : ''}`
}

// --- the dispatcher --------------------------------------------------------------------------------

/** The workbench module that shows a target. */
export function mainModuleOf(module: OpenModule): MainModule {
  switch (module) {
    case 'sls': case 'grafana': case 'jenkins': case 'vault': case 'argocd': return 'vault'
    case 'broker': return 'broker'
    case 'bots': return 'bots'
    case 'client': return 'client'
    case 'rest': return 'rest'
  }
}

// The latest target of each module, until that module's page takes it (it may mount only after the switch).
const pending = new Map<OpenModule, OpenTarget>()
const listeners = new Set<() => void>()

/** One line for the toast: the page and what on it. */
export function describeTarget(target: OpenTarget): string {
  const page = t(`openLink.page.${target.module}` as const)
  const what = (() => {
    switch (target.module) {
      case 'sls': return target.logstore === undefined ? `${target.site} · ${target.env}` : target.case ? `${target.logstore} · ${target.case}` : target.logstore
      case 'grafana': return target.uid ?? target.alert
      case 'jenkins': return target.build ? `${target.job} #${target.build}` : target.job
      case 'vault': return [target.site, target.env, target.mount, target.path].filter(Boolean).join(' / ')
      case 'argocd': return [target.site, target.env, target.app, target.pod ?? target.name].filter(Boolean).join(' / ')
      case 'broker': return target.topic ?? target.connection
      case 'bots': return target.bot
      case 'client': case 'rest': return t('openLink.aiCall')
    }
  })()
  return `${page} · ${what}`
}

/** Switches to the target's module and hands the target to its page (now, or once it mounts). Never sends anything. */
export function openTarget(target: OpenTarget, source: OpenSource = 'link'): void {
  pending.set(target.module, target)
  const main = mainModuleOf(target.module)
  // A hash on the module already (`#broker/c1/…`) stays: the page takes the target itself.
  if (moduleOfHash(window.location.hash) !== main) window.location.hash = MODULE_HASH[main]
  for (const listener of [...listeners]) listener()
  notify('info', t(source === 'ai' ? 'openLink.byAi' : 'openLink.byLink', { what: describeTarget(target) }))
}

/** Parses and opens one link; a link that cannot be opened is said in a toast, and nothing else happens. */
export function openLink(url: string, source: OpenSource = 'link'): boolean {
  const parsed = parseOpenLink(url)
  if (!parsed.ok) {
    notify('error', t('openLink.invalid'), parsed.error)
    return false
  }
  openTarget(parsed.target, source)
  return true
}

/** The waiting target of one of `modules`, taken (each target is handed out once). */
export function takeOpenTarget<M extends OpenModule>(modules: readonly M[]): TargetOf<M> | null {
  for (const module of modules) {
    const target = pending.get(module)
    if (target) {
      pending.delete(module)
      return target as TargetOf<M>
    }
  }
  return null
}

/** A page's part: `onOpen` gets every target of `modules`, the one waiting when it mounts and each one after. */
export function useOpenTarget<M extends OpenModule>(modules: readonly M[], onOpen: (target: TargetOf<M>) => void): void {
  const latest = useRef(onOpen)
  latest.current = onOpen
  const key = modules.join(',')
  useEffect(() => {
    const list = key.split(',') as M[]
    const drain = (): void => {
      const target = takeOpenTarget(list)
      if (target) latest.current(target)
    }
    drain()
    listeners.add(drain)
    return () => { listeners.delete(drain) }
  }, [key])
}

/** Tests: forget waiting targets. */
export function resetOpenTargets(): void {
  pending.clear()
}

interface Delivery { link: string; source: OpenSource }

/** Drains the app's queue of links (a click, a cold start's link, the AI's penguin_open) on load and on each event. */
export function OpenLinkHost(): null {
  useEffect(() => {
    let live = true
    let stop: (() => void) | undefined
    const drain = (): void => {
      void invoke<Delivery[]>('open_link_take').then((links) => {
        if (!live) return
        for (const one of links ?? []) openLink(one.link, one.source === 'ai' ? 'ai' : 'link')
      }).catch(() => undefined)
    }
    drain()
    void listen('penguin-open', drain).then((unlisten) => { if (live) stop = unlisten; else unlisten() }).catch(() => undefined)
    return () => { live = false; stop?.() }
  }, [])
  return null
}
