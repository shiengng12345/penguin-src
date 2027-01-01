// 结构对比's view of one site: its missing services merged across namespaces, biggest first, each with its 补齐 tree
// (the engine's `fill`) less the 不用补 marks, filtered by service or key path. Pure: every layout draws from it.
import { tn } from '../../lib/i18n'
import { o } from '../ops.strings'
import type { StructureMark } from '../opsLocal'
import type { IdKey, KeyKind, StructureReport } from './structureApi'

export type Tree = Record<string, unknown>
export interface ViewKey { path: string[]; dotted: string; /** The top-level block it is under; '' at the top. */ group: string; leaf: string; kind: KeyKind }
export interface ViewService {
  /** `namespace/service`: unique across namespaces. */
  id: string; namespace: string; service: string
  /** `namespace / service` when the export has several namespaces, else the service. */
  label: string
  whole: boolean; n: number; tree: Tree; keys: ViewKey[]
  /** The service's whole 补齐 JSON less the marks, never cut by the filter: what 复制 and the exports send. */
  json: string
}
export interface SiteView { site: string; base: string; total: number; whole: number; services: ViewService[] }

/** A block (an object holding keys); an empty object is a key of its own, filled with `{}`. */
export const isBlock = (value: unknown): value is Tree => typeof value === 'object' && value !== null && !Array.isArray(value) && Object.keys(value).length > 0
const kindOf = (value: unknown): KeyKind => (Array.isArray(value) ? 'list' : typeof value === 'object' && value !== null ? 'object' : 'string')
const startsWith = (path: readonly string[], prefix: readonly string[]): boolean => prefix.length <= path.length && prefix.every((seg, i) => seg === path[i])

/** Whether a mark covers this key (or block) of this site's service. */
export const marked = (marks: readonly StructureMark[], site: string, service: string, path: readonly string[]): boolean =>
  marks.some((mark) => mark.site === site && mark.service === service && (!mark.path || startsWith(path, mark.path)))

export const sameMark = (a: StructureMark, b: StructureMark): boolean =>
  a.site === b.site && a.service === b.service && (a.path ?? []).join('\u0000') === (b.path ?? []).join('\u0000') && !a.path === !b.path

/** `tree` without what `drop` says, keeping only the leaves `keep` takes; the leaves kept are collected in `keys`. */
function prune(tree: Tree, prefix: string[], drop: (path: string[]) => boolean, keep: (key: ViewKey) => boolean, keys: ViewKey[]): Tree {
  const out: Tree = {}
  for (const [name, value] of Object.entries(tree)) {
    const path = [...prefix, name]
    if (drop(path)) continue
    if (isBlock(value)) {
      const sub = prune(value, path, drop, keep, keys)
      if (Object.keys(sub).length > 0) out[name] = sub
      continue
    }
    const key: ViewKey = { path, dotted: path.join('.'), group: path.length > 1 ? path[0]! : '', leaf: name, kind: kindOf(value) }
    if (keep(key)) { out[name] = value; keys.push(key) }
  }
  return out
}

/** The site's services that still lack keys, after the marks, filtered (case-insensitive) by service or dotted key path. */
export function siteView(report: StructureReport, site: string, marks: readonly StructureMark[], filter = ''): SiteView {
  const q = filter.trim().toLowerCase()
  const several = report.namespaces.length > 1
  const services: ViewService[] = []
  for (const ns of report.reports) {
    const own = ns.siteReports.find((one) => one.site === site)
    for (const gap of own?.missing ?? []) {
      if (marked(marks, site, gap.service, [])) continue
      const label = several ? `${ns.namespace} / ${gap.service}` : gap.service
      const hit = q === '' || label.toLowerCase().includes(q)
      const keys: ViewKey[] = []
      const drop = (path: string[]): boolean => marked(marks, site, gap.service, path)
      const tree = prune(gap.fill ?? {}, [], drop, (key) => hit || key.dotted.toLowerCase().includes(q), keys)
      if (keys.length === 0) continue
      const json = JSON.stringify(q === '' ? tree : prune(gap.fill ?? {}, [], drop, () => true, []), null, 2)
      services.push({ id: `${ns.namespace}/${gap.service}`, namespace: ns.namespace, service: gap.service, label, whole: gap.wholeService, n: keys.length, tree, json, keys })
    }
  }
  services.sort((a, b) => b.n - a.n)
  return { site, base: report.base, total: services.reduce((sum, one) => sum + one.n, 0), whole: services.filter((one) => one.whole).length, services }
}

/** The sites compared with the base, in the export's order. */
export const otherSites = (report: StructureReport): string[] => report.sites.filter((site) => site !== report.base)

/** 复制给 SRE: a summary, then each service's 补齐 JSON (values empty). */
export function sreText(view: SiteView): string {
  const lines = [tn('ops.structure.sre_head', view.total, { base: view.base, site: view.site }), o('structure.sre_lead', { site: view.site }), '']
  for (const one of view.services) {
    lines.push(tn(one.whole ? 'ops.structure.sre_service_whole' : 'ops.structure.sre_service', one.n, { service: one.label }), one.json, '')
  }
  return lines.join('\n')
}

export interface Findings {
  extra: Array<{ label: string; path: string; whole: boolean }>; extraTotal: number
  near: Array<{ label: string; keys: string[] }>
  shapes: Array<{ label: string; path: string; kinds: Array<[string, KeyKind]> }>
  idKeyed: Array<IdKey & { label: string }>
}

/** 其他发现 for one site: what only it has, and (for every site) near-duplicate names and shape differences. */
export function findingsOf(report: StructureReport, site: string): Findings {
  const several = report.namespaces.length > 1
  const label = (ns: string, service: string): string => (several ? `${ns} / ${service}` : service)
  const out: Findings = { extra: [], extraTotal: 0, near: [], shapes: [], idKeyed: [] }
  for (const ns of report.reports) {
    const own = ns.siteReports.find((one) => one.site === site)
    out.extraTotal += own?.extraTotal ?? 0
    for (const gap of own?.extra ?? []) for (const item of gap.items) out.extra.push({ label: label(ns.namespace, gap.service), path: item.path.join('.'), whole: item.wholeBlock })
    for (const key of own?.idKeyed ?? []) out.idKeyed.push({ ...key, label: label(ns.namespace, key.service) })
    for (const dup of ns.nearDuplicates) out.near.push({ label: label(ns.namespace, dup.service), keys: dup.keys.map((key) => `${key.path.join('.')} (${key.sites.join(', ')})`) })
    for (const shape of ns.shapeDifferences) out.shapes.push({ label: label(ns.namespace, shape.service), path: shape.path.join('.'), kinds: Object.entries(shape.kinds) })
  }
  return out
}

export interface FindingCard { title: string; desc: string; count: string; items: Array<{ key: string; side: string }> }

const kindName = (kind: KeyKind): string => o(kind === 'list' ? 'structure.kind_list' : kind === 'object' ? 'structure.kind_object' : 'structure.kind_string')

/** 其他发现 as the page and the Markdown show it: 反向差异, 疑似重名 (in groups), 类型不一样, 按平台 ID 分. */
export function findingCards(found: Findings, site: string, base: string): FindingCard[] {
  return [
    { title: o('structure.findings_extra'), desc: o('structure.findings_extra_desc', { site, base }), count: o('structure.findings_count', { n: found.extraTotal }),
      items: found.extra.map((one) => ({ key: `${one.label} · ${one.path}`, side: one.whole ? o('structure.findings_whole_block') : o('structure.findings_has', { site }) })) },
    { title: o('structure.findings_near'), desc: o('structure.findings_near_desc'), count: tn('ops.structure.findings_groups', found.near.length),
      items: found.near.map((one) => ({ key: one.keys.join(' ↔ '), side: one.label })) },
    { title: o('structure.findings_shape'), desc: o('structure.findings_shape_desc'), count: o('structure.findings_count', { n: found.shapes.length }),
      items: found.shapes.map((one) => ({ key: `${one.label} · ${one.path}`, side: one.kinds.map(([at, kind]) => `${at} ${kindName(kind)}`).join(' · ') })) },
    { title: o('structure.findings_idkey'), desc: o('structure.findings_idkey_desc'), count: o('structure.findings_count', { n: found.idKeyed.length }),
      items: found.idKeyed.map((one) => ({ key: `${one.label} · ${one.path.join('.')}`, side: one.baseHas ? o('structure.findings_lacks', { site }) : o('structure.findings_only', { site }) })) },
  ]
}

/** The 补齐清单 as Markdown in the app's language: what the HTML/PDF document holds, then 其他发现. */
export function structureMarkdown(report: StructureReport, marks: readonly StructureMark[]): string {
  const views = otherSites(report).map((site) => siteView(report, site, marks))
  const md = [`# ${o('structure.document_title', { base: report.base })}`, '', o('structure.document_meta', { sites: views.map((view) => `${view.site} ${view.total}`).join(' · '), base: report.base }), '', o('structure.doc_values')]
  for (const hint of report.renameHints) md.push('', `> ${o('structure.hint_rename', { folder: hint.folder, site: hint.maybeSite })}`)
  for (const view of views) {
    md.push('', `## ${view.total === 0 ? o('structure.document_none', { site: view.site }) : o('structure.document_site', { site: view.site, n: view.total, services: view.services.length })}`)
    for (const one of view.services) {
      md.push('', `### ${one.label} · ${tn('ops.structure.doc_keys', one.n)}${one.whole ? ` · ${o('structure.whole_service')}` : ''}`, '', '```json', one.json, '```')
    }
  }
  // Each site's own findings (反向差异, 按平台 ID 分), then those that span the sites (疑似重名, 类型不一样) once.
  const section = (card: FindingCard, head: string): string[] => (card.items.length === 0 ? [] : ['', `### ${head} · ${card.count}`, '', card.desc, '', ...card.items.map((item) => `- \`${item.key}\` · ${item.side}`)])
  const found = views.map((view) => findingCards(findingsOf(report, view.site), view.site, report.base))
  const lines = [
    ...found.flatMap((cards, i) => [cards[0]!, cards[3]!].flatMap((card) => section(card, `${views[i]!.site} · ${card.title}`))),
    ...(found[0] ? [found[0][1]!, found[0][2]!].flatMap((card) => section(card, card.title)) : []),
  ]
  if (lines.length > 0) md.push('', `## ${o('structure.findings')}`, ...lines)
  return `${md.join('\n')}\n`
}
