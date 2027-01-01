// Agent 任务's small pieces, shared by the page, the in-page AI 排查 cards and Settings › AI 接入.
import { useRef, type ReactElement, type ReactNode } from 'react'
import { AlertTriangle, Ban, ChartLine, CircleAlert, CircleCheck, ExternalLink, LoaderCircle, RadioTower, Rocket, ScrollText, Sparkle, Wrench, X } from 'lucide-react'

import { clientPage, DataTable, ICON_BUTTON, StatusPill, Tag, Tile, TONE_TEXT, useModalFocus, type Column, type LayerTone } from '../components/page'
import { cn } from '../features/workbench/cn'
import { openLink } from '../openLink'
import type { Agent, Certainty, Compare, Evidence, Finding, Report, Severity } from './api'
import { duration, myt, type StepRow } from './model'
import { a } from './strings'
import { certWord, cmpWord, sevWord } from './words'

export const LINE = 'border-[var(--pg-ly-line-soft)]'
export const MONO = 'font-mono text-[12px]'

export const AGENT_NAME: Record<Agent, string> = { claude: 'Claude Code', codex: 'Codex', gemini: 'Gemini CLI' } // i18n-ignore: product names
export const SEV_TONE: Record<Severity, LayerTone> = { P0: 'bad', P1: 'warn', P2: 'info', P3: 'neutral' }
const CMP_TONE: Record<Compare, LayerTone> = { new: 'bad', still: 'warn', fixed: 'ok' }
const CERT_TONE: Record<Certainty, LayerTone> = { confirmed: 'ok', likely: 'warn', insufficient: 'neutral' }

const MODULE: Record<string, { icon: ReactElement; tone: LayerTone }> = {
  argocd: { icon: <Rocket />, tone: 'violet' }, grafana: { icon: <ChartLine />, tone: 'warn' }, sls: { icon: <ScrollText />, tone: 'ok' },
  jenkins: { icon: <Wrench />, tone: 'info' }, broker: { icon: <RadioTower />, tone: 'accent' },
}

export function moduleName(module: string): string {
  return module === 'sls' ? a('module.sls') : module === 'other' ? a('module.other') : ({ argocd: 'Argo CD', grafana: 'Grafana', jenkins: 'Jenkins', broker: 'Broker' } as Record<string, string>)[module] ?? module // i18n-ignore: product names
}

export function ModuleTile(props: { module: string }): ReactElement {
  const m = MODULE[props.module] ?? { icon: <CircleAlert />, tone: 'neutral' as LayerTone }
  return <Tile icon={m.icon} tone={m.tone} size="sm" />
}

export function AgentMark(props: { agent: Agent; size?: number; dim?: boolean }): ReactElement {
  const size = props.size ?? 22
  const style = { width: size, height: size }
  const box = cn('inline-grid shrink-0 place-items-center rounded-tip', props.dim && 'opacity-35')
  if (props.agent === 'gemini') return <span aria-hidden="true" className={cn(box, 'bg-primary/15 text-primary')} style={style}><Sparkle style={{ width: size * 0.6, height: size * 0.6 }} /></span>
  return (
    <span aria-hidden="true" className={cn(box, props.agent === 'codex' ? 'bg-white' : 'bg-[#d97757]/15')} style={style}>
      <img src={props.agent === 'codex' ? '/brands/openai.png' : '/brands/claude.svg'} alt="" draggable={false} className="h-[66%] w-[66%]" />
    </span>
  )
}

export function AgentTag(props: { agent: Agent }): ReactElement {
  return <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-[12.5px]"><AgentMark agent={props.agent} size={18} />{AGENT_NAME[props.agent]}</span>
}

export function SevTag(props: { severity: Severity }): ReactElement {
  return <Tag tone={SEV_TONE[props.severity]} title={sevWord(props.severity)}>{props.severity}</Tag>
}

export function CompareTag(props: { compare?: Compare | null }): ReactElement | null {
  if (!props.compare) return null
  return <StatusPill tone={CMP_TONE[props.compare]}>{cmpWord(props.compare)}</StatusPill>
}

export function CertaintyTag(props: { certainty: Certainty }): ReactElement {
  return <StatusPill tone={CERT_TONE[props.certainty]} dot>{certWord(props.certainty)}</StatusPill>
}

export function SevCounts(props: { counts: Record<Severity, number> }): ReactElement {
  const shown = (Object.keys(props.counts) as Severity[]).filter((s) => props.counts[s] > 0)
  if (shown.length === 0) return <span className="text-xs text-muted-foreground">{a('p.none_found')}</span>
  return <span className="inline-flex flex-wrap gap-1">{shown.map((s) => <Tag key={s} tone={SEV_TONE[s]}>{s} · {props.counts[s]}</Tag>)}</span>
}

export function took(ms: number): string {
  const d = duration(ms)
  return d.m > 0 ? a('p.took_ms', { m: d.m, s: d.s }) : a('p.took_s', { s: d.s })
}

export function costText(cost?: number | null): string | null {
  return cost === null || cost === undefined ? null : a('p.cost', { usd: cost.toFixed(2) })
}

/** One evidence line: a penguin:// link opens the page in Penguin; the request id is shown beside it. */
export function EvidenceList(props: { evidence: Evidence[] }): ReactElement {
  if (props.evidence.length === 0) return <span className="text-xs text-muted-foreground">{a('p.no_evidence')}</span>
  return (
    <span className="flex flex-col gap-1">
      {props.evidence.map((e, index) => {
        const body = <><span className="min-w-0 break-words">{e.text}</span>{e.requestId && <span className={cn(MONO, 'shrink-0 text-muted-foreground')}>{e.requestId}</span>}</>
        return e.link
          ? <button key={index} type="button" onClick={() => openLink(e.link!)} className="inline-flex min-h-0 min-w-0 items-start gap-1 text-left text-[12.5px] text-[var(--pg-ly-info)] hover:underline" title={a('p.open_in_penguin')}><ExternalLink className="mt-0.5 h-3 w-3 shrink-0" aria-hidden="true" />{body}</button>
          : <span key={index} className="inline-flex min-w-0 items-start gap-1 text-[12.5px]">{body}</span>
      })}
    </span>
  )
}

/** "数据不完整": Penguin's own record of what was missing. While it shows, nothing on the card says all is fine. */
export function IncompleteBlock(props: { items: string[] }): ReactElement | null {
  if (props.items.length === 0) return null
  return (
    <div role="status" className="flex gap-2.5 rounded-control border border-[var(--pg-ly-warn)] bg-[var(--pg-ly-warn-soft)] px-3.5 py-2.5 text-[13px]" data-testid="agent-incomplete">
      <AlertTriangle className={cn('mt-0.5 h-4 w-4 shrink-0', TONE_TEXT.warn)} aria-hidden="true" />
      <span className="min-w-0"><b className="block">{a('incomplete.title')}</b><span className="text-muted-foreground">{a('incomplete.lead')}</span>
        <ul className="mt-1 list-disc pl-4">{props.items.map((item) => <li key={item} className="break-words">{item}</li>)}</ul>
      </span>
    </div>
  )
}

/** The findings: a table from 728 up, a card each below. */
export function FindingsTable(props: { rows: Finding[]; testId?: string }): ReactElement {
  const columns: Column<Finding>[] = [
    { key: 'sev', header: a('col.sev'), headerClassName: 'w-[64px]', cell: (f) => <SevTag severity={f.severity} /> },
    { key: 'module', header: a('col.module'), headerClassName: 'w-[110px]', cell: (f) => <span className="inline-flex items-center gap-1.5"><ModuleTile module={f.module} />{moduleName(f.module)}</span> },
    { key: 'finding', header: a('col.finding'), cell: (f) => <b className={cn('block min-w-[180px] max-w-[340px] whitespace-normal break-words', f.compare === 'fixed' && 'line-through')}>{f.title}</b> },
    { key: 'evidence', header: a('col.evidence'), headerClassName: 'w-[280px]', cell: (f) => <div className="min-w-[200px] max-w-[300px] whitespace-normal"><EvidenceList evidence={f.evidence} /></div> },
    { key: 'suggestion', header: a('col.suggestion'), headerClassName: 'w-[220px]', cell: (f) => <span className="block min-w-[160px] max-w-[240px] whitespace-normal break-words text-[12.5px]">{f.suggestion || '—'}</span> },
    { key: 'certainty', header: a('col.certainty'), headerClassName: 'w-[100px]', cell: (f) => <CertaintyTag certainty={f.certainty} /> },
    { key: 'compare', header: a('col.compare'), headerClassName: 'w-[90px]', cell: (f) => <CompareTag compare={f.compare} /> },
  ]
  if (props.rows.length === 0) return <p className="px-4 py-4 text-[13px] text-muted-foreground">{a('p.none_found')}</p>
  return (
    <>
      <div className="max-md:hidden" data-testid={props.testId ?? 'agent-findings'}>
        <DataTable<Finding> label={a('p.findings')} columns={columns} rowKey={(f) => `${f.key}/${f.compare ?? ''}`} load={(query) => clientPage(props.rows, query)} paging="offset"
          bare noSearch noReload reloadKey={props.rows.map((f) => `${f.key}/${f.compare ?? ''}`).join('|')} itemName={[a('p.finding_one'), a('p.finding_many')]}
          rowClassName={(f) => (f.compare === 'fixed' ? 'opacity-70' : undefined)} />
      </div>
      <div className="hidden flex-col max-md:flex">
        {props.rows.map((f) => (
          <div key={`${f.key}/${f.compare ?? ''}`} className={cn('flex flex-col gap-1.5 border-t px-3 py-3 text-[13px]', LINE)}>
            <div className="flex flex-wrap items-center gap-2"><SevTag severity={f.severity} /><ModuleTile module={f.module} /><b className="min-w-0 flex-1 break-words">{f.title}</b><CertaintyTag certainty={f.certainty} /><CompareTag compare={f.compare} /></div>
            <EvidenceList evidence={f.evidence} />
            {f.suggestion && <p className="text-[12.5px]"><span className="text-muted-foreground">{a('p.suggestion_prefix')}</span>{f.suggestion}</p>}
          </div>
        ))}
      </div>
    </>
  )
}

function StepIcon(props: { state: StepRow['state'] }): ReactElement {
  if (props.state === 'live') return <LoaderCircle className={cn('h-4 w-4 animate-spin motion-reduce:animate-none', TONE_TEXT.info)} aria-hidden="true" />
  if (props.state === 'denied') return <Ban className={cn('h-4 w-4', TONE_TEXT.warn)} aria-hidden="true" />
  if (props.state === 'error' || props.state === 'failed') return <CircleAlert className={cn('h-4 w-4', TONE_TEXT.bad)} aria-hidden="true" />
  if (props.state === 'raw' || props.state === 'open') return <CircleAlert className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
  return <CircleCheck className={cn('h-4 w-4', TONE_TEXT.ok)} aria-hidden="true" />
}

function stepText(row: StepRow): string {
  if (row.kind === 'denied') return a('step.denied', { tool: row.tool ?? '' })
  if (row.kind === 'raw') return a('step.raw')
  if (row.kind === 'failed') return a('step.failed')
  // In words: what it read (the system); the tool's own name follows in grey.
  const system = moduleName((row.tool ?? '').split('_')[0]!)
  return row.state === 'live' ? a('step.reading_now', { tool: system }) : a('step.read', { tool: system })
}

export function StepList(props: { rows: StepRow[]; dense?: boolean }): ReactElement {
  if (props.rows.length === 0) return <p className="py-2 text-[13px] text-muted-foreground">{a('step.none')}</p>
  return (
    <ol className="flex flex-col gap-0.5" data-testid="agent-steps">
      {props.rows.map((row) => (
        <li key={row.key} className={cn('grid grid-cols-[64px_20px_minmax(0,1fr)] gap-x-2 rounded-control px-1 text-[13px]', props.dense ? 'py-0.5' : 'py-1.5', row.state === 'denied' && 'bg-[var(--pg-ly-warn-soft)]', row.state === 'live' && 'bg-[var(--pg-ly-info-soft)]')}>
          <span className={cn(MONO, 'pt-px text-muted-foreground')}>{myt(row.at, true)}</span>
          <span className="flex justify-center pt-px"><StepIcon state={row.state} /></span>
          <span className="min-w-0">
            <span className={cn(row.state === 'live' && 'font-semibold', row.state === 'denied' && TONE_TEXT.warn)}>{stepText(row)}</span>
            {row.tool && row.kind === 'tool' && <span className={cn(MONO, 'ml-2 text-muted-foreground')}>{row.tool}</span>}
            {row.text && <span className={cn(MONO, 'mt-0.5 block break-all text-muted-foreground')}>{row.text.slice(0, 400)}</span>}
          </span>
        </li>
      ))}
    </ol>
  )
}

/** A centred popup (never a side drawer); full screen below md (728). */
export function Popup(props: { title: string; onClose(): void; children: ReactNode; foot?: ReactNode; width?: number; testId: string }): ReactElement {
  const panel = useRef<HTMLElement>(null)
  useModalFocus(panel, props.onClose)
  return (
    // One row as tall as the window: the panel's `100%` is then the window's height, so a long body scrolls inside it.
    <div className="fixed inset-0 z-50 grid grid-rows-[minmax(0,1fr)] place-items-center p-6 max-md:p-0">
      <div className="pg-scrim-in absolute inset-0 bg-[var(--pg-scrim)]" onClick={props.onClose} aria-hidden="true" />
      <section ref={panel} role="dialog" aria-modal="true" aria-label={props.title} data-testid={props.testId} style={{ width: `min(${props.width ?? 640}px, 100%)` }}
        className="pg-sheet-in relative flex max-h-[min(860px,100%)] flex-col rounded-popup border border-[var(--pg-ly-line)] bg-card shadow-[var(--pg-shadow-popup)] max-md:h-full max-md:max-h-none max-md:!w-full max-md:rounded-tiny max-md:border-0">
        <div className="flex shrink-0 items-center gap-2 px-5 pb-2 pt-4 max-md:px-3">
          <b className="min-w-0 flex-1 text-[15px]">{props.title}</b>
          <button type="button" data-pg-close="" className={ICON_BUTTON} aria-label={a('p.close')} onClick={props.onClose}><X className="h-4 w-4" aria-hidden="true" /></button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-4 max-md:px-3">{props.children}</div>
        {props.foot && <div className={cn('flex shrink-0 flex-wrap items-center gap-2 border-t px-5 py-3 max-md:px-3', LINE)}>{props.foot}</div>}
      </section>
    </div>
  )
}

/** The report as text, for 复制报告. */
export function reportText(title: string, report: Report): string {
  const lines = [title, report.summary, ...report.incomplete.map((item) => `! ${item}`), '']
  for (const f of report.findings) {
    lines.push(`[${f.severity}] ${moduleName(f.module)} · ${f.title} (${certWord(f.certainty)}${f.compare ? ` · ${cmpWord(f.compare)}` : ''})`)
    for (const e of f.evidence) lines.push(`  - ${e.text}${e.requestId ? ` ${e.requestId}` : ''}${e.link ? ` ${e.link}` : ''}`)
    if (f.suggestion) lines.push(`  ${a('p.suggestion_prefix')}${f.suggestion}`)
  }
  return lines.join('\n')
}
