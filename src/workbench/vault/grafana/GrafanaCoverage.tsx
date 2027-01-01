// P3 (owner-approved 2026-11-29): when Grafana shows no data, which of four it is — cannot connect (red), the data
// source does not cover this place (yellow: no data proves nothing), covers it but truly nothing in this window
// (blue), there is data (green, not drawn: the charts show it; owner 2026-12-07). One line above the cards (with the
// place: CP · PROD), and each empty card says its own. The place is the one whose Grafana labels (Settings › 站点与环境)
// all equal this dashboard's variables; with no such place there is no line: Penguin does not guess. The check is
// grafana_coverage, the same Rust the AI reads.
import { createContext, useContext, useEffect, useState, type ReactElement } from 'react'
import { LineChart } from 'lucide-react'

import { ROW_BUTTON, StatusPill, TONE_TEXT, type LayerTone } from '../../components/page'
import { cn } from '../../features/workbench/cn'
import { getLanguage } from '../../lib/i18n'
import { settingsRouteHash } from '../../settings/settingsRoute'
import { grafanaCoverage, wantGrafanaCard, type Coverage, type CoverageSource } from '../originApi'
import { o } from '../ops.strings'
import type { PanelPlan } from './grafanaPlan'
import type { ReadKind } from './GrafanaPanel'
import type { Values } from './grafanaVars'

export interface CoverageView { place: string; byUid: Record<string, CoverageSource>; sls: Record<string, CoverageSource> }

/** What the page's check found, for the cards (null: no place known, or not read yet). */
export const CoverageContext = createContext<CoverageView | null>(null)
export const useCoverage = (): CoverageView | null => useContext(CoverageContext)

const text = (v: unknown): string => (typeof v === 'string' ? v : '')
const uidOf = (q: Record<string, unknown>): string => text((q.datasource as { uid?: unknown } | undefined)?.uid)
const slsKey = (uid: string, project: string, logstore: string): string => `${uid}|${project}|${logstore}`
const queryKey = (q: Record<string, unknown>): string => slsKey(uidOf(q), text(q.project), text(q.logstore))

/** The data sources a panel's queries name. */
export function uidsOf(plan: PanelPlan): string[] {
  if (plan.kind !== 'query') return []
  return [...new Set(plan.queries.map(uidOf).filter((u) => u !== ''))]
}

/** What the check found for each query of a panel: its data source's answer, or for an SLS source (Rust said
 *  by_logstore) the answer for the logstore that query reads. */
export function panelSources(view: CoverageView, plan: PanelPlan): CoverageSource[] {
  if (plan.kind !== 'query') return []
  return plan.queries.map((q) => {
    const one = view.byUid[uidOf(q)]
    return one?.state === 'by_logstore' ? view.sls[queryKey(q)] : one
  }).filter((one): one is CoverageSource => one !== undefined)
}

const RANK: Record<string, number> = { down: 0, not_covered: 1, unknown: 2, covered: 3 }

/** What most limits what an empty panel can say. */
export function worstOf(sources: ReadonlyArray<CoverageSource | undefined>): CoverageSource | null {
  return sources.filter((s): s is CoverageSource => s !== undefined && s.state in RANK).sort((a, b) => RANK[a.state]! - RANK[b.state]!)[0] ?? null
}

export type LineState = 'down' | 'not_covered' | 'unknown' | 'empty' | 'data'

/** The page's one case, by the same rule the AI's answer uses (grafana/coverage.rs for_panels): only the panels with no
 *  data (or a failed read) are judged, by their sources; none empty and some read is "data"; empty ones whose source
 *  is not known are "unknown", never "data". */
export function lineOf(view: CoverageView, plans: readonly PanelPlan[], reads: Record<string, ReadKind>): { state: LineState; source: CoverageSource | null } | null {
  const read = plans.map((_, i) => reads[i]).filter((k): k is ReadKind => k !== undefined)
  if (read.length === 0) return null
  const empty = plans.filter((_, i) => reads[i] === 'nodata' || reads[i] === 'error')
  // Numbers read: a chart's verdict or a table (a panel Penguin cannot draw says nothing either way). Cards read as they
  // scroll into view, so the line follows what has been read so far.
  const numbers = read.some((k) => k !== 'nodata' && k !== 'error' && k !== 'unsupported')
  if (empty.length === 0) return numbers ? { state: 'data', source: null } : null
  const worst = worstOf(empty.flatMap((plan) => panelSources(view, plan)))
  if (!worst) return { state: 'unknown', source: null }
  if (worst.state !== 'covered') return { state: worst.state as LineState, source: worst }
  return { state: numbers ? 'data' : 'empty', source: worst }
}

const TONE: Record<LineState, LayerTone> = { down: 'bad', not_covered: 'warn', unknown: 'neutral', empty: 'info', data: 'ok' }

/** Reads coverage for this page's variables, sources and SLS queries, again when they or the range change. */
export function usePageCoverage(values: Values | null, plans: readonly PanelPlan[], range: { from: string; to: string }, again: number): CoverageView | null {
  const [view, setView] = useState<CoverageView | null>(null)
  const vars = values ? Object.fromEntries(Object.entries(values).map(([k, e]) => [k, e.values])) : null
  const uids = [...new Set(plans.flatMap(uidsOf))]
  const sls = [...new Map(plans.flatMap((p) => (p.kind === 'query' ? p.queries : [])).filter((q) => text(q.logstore) && uidOf(q))
    .map((q) => [queryKey(q), { uid: uidOf(q), ...(text(q.project) ? { project: text(q.project) } : {}), logstore: text(q.logstore) }])).values()]
  const ask = JSON.stringify([vars, uids, sls, range])
  useEffect(() => {
    if (!vars || uids.length === 0) { setView(null); return }
    let live = true
    grafanaCoverage({ vars, datasource_uids: uids.slice(0, 30), sls_queries: sls.slice(0, 60), from: range.from, to: range.to })
      .then((c: Coverage) => {
        if (!live) return
        setView(c.place ? { place: `${c.place.site} · ${c.place.env}`, byUid: Object.fromEntries(c.datasources.map((d) => [d.uid, d])),
          sls: Object.fromEntries((c.slsQueries ?? []).map((q) => [slsKey(q.uid, text(q.project), text(q.logstore)), q])) } : null)
      })
      // A check that fails leaves the page as it was without one.
      .catch(() => { if (live) setView(null) })
    return () => { live = false }
  }, [ask, again]) // eslint-disable-line react-hooks/exhaustive-deps
  return view
}

export function CoverageLine(props: { view: CoverageView; line: { state: LineState; source: CoverageSource | null }; rangeWord: string; onRetry(): void }): ReactElement | null {
  const { view, line } = props
  // The green 「有数据」 case is not drawn: the charts show it (owner 2026-12-07).
  if (line.state === 'data') return null
  const [site, env] = view.place.split(' · ')
  const sentence = line.state === 'empty' ? o('grafana.cov.text_empty', { name: line.source?.name ?? '', place: view.place, range: props.rangeWord })
    : line.source ? (getLanguage() === 'en' ? line.source.en : line.source.zh) : o('grafana.cov.text_unknown', { place: view.place })
  return (
    <section role="status" className="pg-ly-sheet pg-swap-in flex flex-wrap items-center gap-x-3 gap-y-1.5 px-3.5 py-2.5" data-testid="grafana-coverage" data-state={line.state}>
      <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground"><LineChart className="h-3.5 w-3.5" aria-hidden="true" />{view.place}</span>
      <StatusPill tone={TONE[line.state]} dot>{o(`grafana.cov.${line.state}`, { place: view.place }) /* i18n-ignore: a catalog key */}</StatusPill>
      <span className={cn('min-w-[min(260px,100%)] flex-1 text-[13px]', line.state === 'down' ? TONE_TEXT.bad : 'text-foreground')}>{sentence}</span>
      {line.state === 'down' && <button type="button" className={ROW_BUTTON} onClick={props.onRetry} data-testid="grafana-coverage-retry">{o('grafana.cov.retry')}</button>}
      {(line.state === 'not_covered' || line.state === 'unknown') && site && env && (
        <a className={cn(ROW_BUTTON, 'no-underline')} href={settingsRouteHash({ section: 'sites', site, env })} onClick={wantGrafanaCard} data-testid="grafana-coverage-labels">{o('grafana.cov.labels', { place: view.place })}</a>
      )}
    </section>
  )
}
