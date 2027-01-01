// One run: while it runs, its steps and what the agent says; once it ends, the report (one-line summary, P0–P3,
// against the previous run, the findings), the raw record, and what went wrong if it did not run.
import { useState, type ReactElement } from 'react'
import { ArrowLeft, CircleAlert, CircleCheck, CircleX, Copy, FileText, History, LoaderCircle, MessageSquareQuote, RefreshCw, Sparkles, Square, Trash2 } from 'lucide-react'

import { DANGER_OUTLINE_BUTTON, QUIET_DANGER_BUTTON, ROW_BUTTON, ROW_PRIMARY_BUTTON, Segmented, Sheet, SheetHead, StatusPill, TONE_TEXT, usePinned, type LayerTone } from '../components/page'
import { cn } from '../features/workbench/cn'
import { deleteRun, stopRun, type Compare, type Run, type Stamped } from './api'
import { useRun } from './hooks'
import { compareCounts, lastSaid, myt, outcome, SEVERITIES, severityCounts, steps } from './model'
import { AgentTag, costText, FindingsTable, IncompleteBlock, LINE, MONO, reportText, SEV_TONE, StepList, took } from './parts'
import { a } from './strings'
import { draftWord, knownDraft, sevWord } from './words'

export function runTitle(run: Run, name: string): string {
  return [name, `${run.site} · ${run.env}`, run.target?.name].filter(Boolean).join(' · ')
}

const HEAD_TONE: Record<ReturnType<typeof outcome>, LayerTone> = { running: 'info', failed: 'bad', stopped: 'neutral', partial: 'warn', found: 'bad', clear: 'accent' }

function headIcon(state: ReturnType<typeof outcome>): ReactElement {
  if (state === 'running') return <LoaderCircle className="animate-spin motion-reduce:animate-none" />
  if (state === 'failed' || state === 'found') return <CircleX />
  if (state === 'partial' || state === 'stopped') return <CircleAlert />
  return <CircleCheck />
}

export function usageLine(run: Run): string {
  const parts = [
    run.status === 'running' ? a('p.started_at', { at: myt(run.startedAt) }) : a('p.ran_from', { from: myt(run.startedAt), to: run.endedAt ? myt(run.endedAt, true).slice(0, 5) : '' }),
    took(run.usage.ms),
    a('p.tool_calls', { n: run.usage.toolCalls, max: run.maxToolCalls }),
    costText(run.usage.costUsd),
  ]
  return parts.filter(Boolean).join(' · ')
}

/** What the CLI said, in order: its words, its raw lines and the tool answers (all redacted before they were kept). */
function RawRecord(props: { events: Stamped[] }): ReactElement {
  return (
    <ol className={cn(MONO, 'flex max-h-[480px] flex-col gap-1 overflow-y-auto px-4 py-3')} data-testid="agent-raw">
      {props.events.map(({ seq, at, event }) => (
        <li key={seq} className="grid grid-cols-[64px_minmax(0,1fr)] gap-2"><span className="text-muted-foreground">{myt(at, true)}</span>
          <span className="whitespace-pre-wrap break-all">{event.kind === 'step' ? `→ ${event.tool} ${JSON.stringify(event.args)}` : event.kind === 'stepDone' ? `← ${event.ok ? '' : '✗ '}${event.text}` : event.kind === 'denied' ? `⊘ ${event.tool}` : event.kind === 'said' || event.kind === 'final' ? event.text : event.kind === 'raw' ? event.line : event.kind === 'failed' ? `✗ ${event.message}` : JSON.stringify(event)}</span>
        </li>
      ))}
    </ol>
  )
}

export function FailedNote(props: { run: Run }): ReactElement {
  return (
    <div className="flex flex-col gap-1.5 px-4 pb-4 text-[13px]" data-testid="agent-failed">
      <span>{a(props.run.error === 'APP_CLOSED' ? 'failed.app_closed' : 'failed.lead')}</span>
      {props.run.errorDetail && <pre className={cn(MONO, 'max-h-[160px] overflow-auto whitespace-pre-wrap rounded-control bg-[var(--pg-ly-well)] px-3 py-2')}>{props.run.errorDetail}</pre>}
      <span className="text-muted-foreground">{a('failed.nothing_changed')}</span>
      <a href="#settings/ai" className="self-start">{a('p.go_ai_settings')}</a>
    </div>
  )
}

export function RunPage(props: { id: string; name(run: Run): string; onBack(): void; onAgain(run: Run): void; onDeleted(): void }): ReactElement {
  const { detail, reload } = useRun(props.id)
  const [filter, setFilter] = useState<'all' | Compare>('all')
  const findingsHead = usePinned<HTMLElement>(filter)
  const [raw, setRaw] = useState(false)
  const [sure, setSure] = useState(false)
  if (!detail) return <main className="pg-ly-canvas flex-1" data-testid="agents-run-loading" />
  const { run, events } = detail
  const state = outcome(run)
  const report = run.report ?? null
  const counts = severityCounts(report)
  const cmp = compareCounts(report)
  const rows = (report?.findings ?? []).filter((f) => filter === 'all' || f.compare === filter)
  const drafts = report?.drafts.filter(knownDraft) ?? []
  const said = lastSaid(events)
  const title = runTitle(run, props.name(run))
  const copy = (): void => { if (report) void navigator.clipboard?.writeText(reportText(title, report)) }
  return (
    <main className="pg-ly-canvas flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto" data-testid="agents-run" data-state={state}>
      <div className="mx-auto w-full max-w-[1240px] px-6 pb-10 pt-5 max-md:px-3">
        <button type="button" onClick={props.onBack} className="mb-3 inline-flex items-center gap-1 text-[13px] text-muted-foreground hover:text-foreground"><ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />{a('p.title')}</button>
        <Sheet testId="agents-run-head">
          <SheetHead icon={headIcon(state)} tone={HEAD_TONE[state]} title={title}
            sub={<span className="inline-flex flex-wrap items-center gap-x-2.5 gap-y-1"><AgentTag agent={run.agent} /><span>{usageLine(run)}</span></span>}>
            <StatusPill tone="ok">{a('readonly.tag')}</StatusPill>
            {state === 'running' ? (
              <button type="button" className={cn(DANGER_OUTLINE_BUTTON, 'h-7 text-xs')} onClick={() => void stopRun(run.id).then(reload)} data-testid="agents-stop"><Square className="h-3 w-3" aria-hidden="true" />{a('p.stop')}</button>
            ) : <>
              <button type="button" className={cn(ROW_BUTTON, 'gap-1')} aria-pressed={raw} onClick={() => setRaw(!raw)}><FileText className="h-3 w-3" aria-hidden="true" />{a('p.raw')}</button>
              {report?.parsed && <button type="button" className={cn(ROW_BUTTON, 'gap-1')} onClick={copy}><Copy className="h-3 w-3" aria-hidden="true" />{a('p.copy_report')}</button>}
              <button type="button" className={cn(ROW_PRIMARY_BUTTON, 'gap-1')} onClick={() => props.onAgain(run)}><RefreshCw className="h-3 w-3" aria-hidden="true" />{a('p.again')}</button>
              <button type="button" className={cn(QUIET_DANGER_BUTTON, 'h-7 text-xs')} onClick={() => (sure ? void deleteRun(run.id).then(props.onDeleted) : setSure(true))} data-testid="agents-delete-run"><Trash2 className="h-3 w-3" aria-hidden="true" />{a(sure ? 'p.delete_sure' : 'p.delete')}</button>
            </>}
          </SheetHead>
          {state === 'failed' && <FailedNote run={run} />}
        </Sheet>

        {state === 'running' ? (
          <div className="grid grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)] gap-3.5 max-[1100px]:grid-cols-1">
            <Sheet><SheetHead icon={<History />} tone="neutral" title={a('p.steps')} sub={a('p.steps_lead')} /><div className={cn('border-t px-3 py-2', LINE)}><StepList rows={steps(events, true)} /></div></Sheet>
            <div className="flex flex-col">
              <Sheet><SheetHead icon={<MessageSquareQuote />} tone="neutral" title={a('p.thinking')} /><div className="px-4 pb-4 text-[13px]">{said ?? <span className="text-muted-foreground">{a('p.thinking_none')}</span>}</div></Sheet>
              <Sheet><SheetHead icon={<Sparkles />} tone="neutral" title={a('p.report_after')} sub={a('p.report_after_lead')} /></Sheet>
            </div>
          </div>
        ) : <>
          {report?.summary && <div className="pg-ly-sheet mb-3.5 flex gap-2.5 px-4 py-3 text-[13.5px] leading-[1.55]" data-testid="agents-summary"><Sparkles className={cn('mt-0.5 h-4 w-4 shrink-0', TONE_TEXT.violet)} aria-hidden="true" /><span>{report.summary}</span></div>}
          {report && report.incomplete.length > 0 && <div className="mb-3.5"><IncompleteBlock items={report.incomplete} /></div>}
          {report?.parsed && <>
            <div className="grid grid-cols-[repeat(4,minmax(0,1fr))_minmax(0,1.6fr)] gap-2.5 max-md:grid-cols-4">
              {SEVERITIES.map((s) => (
                <div key={s} className="pg-ly-sheet flex flex-col gap-0.5 px-3.5 py-3"><span className={cn('text-[22px] font-bold leading-7', counts[s] > 0 ? TONE_TEXT[SEV_TONE[s]] : 'text-muted-foreground')}>{counts[s]}</span><span className="text-xs text-muted-foreground">{s} · {sevWord(s)}</span></div>
              ))}
              <div className="pg-ly-sheet flex flex-col justify-center gap-1 px-3.5 py-3 max-md:col-span-4">
                <span className="text-xs text-muted-foreground">{report.previousRun ? a('p.vs_previous') : a('p.first_run')}</span>
                {report.previousRun && <span className="flex flex-wrap gap-1.5"><StatusPill tone="bad">{a('cmp.new_n', { n: cmp.new })}</StatusPill><StatusPill tone="ok">{a('cmp.fixed_n', { n: cmp.fixed })}</StatusPill><StatusPill tone="warn">{a('cmp.still_n', { n: cmp.still })}</StatusPill></span>}
              </div>
            </div>
            {/* Its head (the filter) stays at the top while the findings scroll (owner 2026-12-06): clipped, not hidden, so
                the card is no scroll box of its own and the head can stick to the page's. */}
            <Sheet className="mt-3.5 overflow-clip" testId="agents-report">
              <SheetHead ref={findingsHead} className="sticky top-0 z-10 bg-[var(--pg-ly-sheet)]" icon={<CircleX />} tone={report.findings.length > 0 ? 'bad' : 'accent'} title={a('p.findings')} sub={a('p.findings_lead')}>
                {report.previousRun && <Segmented<'all' | Compare> label={a('p.filter')} value={filter} onChange={setFilter} options={[
                  { value: 'all', label: a('p.filter_all', { n: report.findings.length }) }, { value: 'new', label: a('cmp.new_n', { n: cmp.new }) },
                  { value: 'still', label: a('cmp.still_n', { n: cmp.still }) }, { value: 'fixed', label: a('cmp.fixed_n', { n: cmp.fixed }) },
                ]} />}
              </SheetHead>
              <FindingsTable rows={rows} />
            </Sheet>
            {drafts.length > 0 && (
              <Sheet>
                <SheetHead icon={<Sparkles />} tone="neutral" title={a('p.drafts')} sub={a('p.drafts_lead')} />
                <ul className={cn('border-t px-4 py-2.5 text-[13px]', LINE)}>{drafts.map((d, i) => <li key={i} className="py-0.5"><b>{draftWord(d.action)}</b>{[d.label, d.reason].filter(Boolean).map((words) => <span key={words} className="text-muted-foreground"> · {words}</span>)}</li>)}</ul>
              </Sheet>
            )}
          </>}
          <Sheet><SheetHead icon={<History />} tone="neutral" title={a('p.steps')} sub={a('p.steps_count', { n: run.usage.toolCalls, denied: run.denied })} /><div className={cn('border-t px-3 py-2', LINE)}><StepList rows={steps(events, false)} dense /></div></Sheet>
          {raw && <Sheet testId="agents-raw"><SheetHead icon={<FileText />} tone="neutral" title={a('p.raw')} sub={a('p.raw_lead')} /><div className={cn('border-t', LINE)}><RawRecord events={events} /></div></Sheet>}
        </>}
      </div>
    </main>
  )
}
