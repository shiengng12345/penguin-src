// Ops › Agent 任务 (direction A, approved 2026-11-29): what runs now, the templates as equal cards, the latest runs.
// A run opens its own page (steps while it runs, the report once it ends).
import { useEffect, useState, type ReactElement } from 'react'
import { Bot, ChevronRight, LoaderCircle, Pencil, Play, Plus, Sparkles, Square } from 'lucide-react'

import { PageHead, PRIMARY_BUTTON, ROW_BUTTON, ROW_PRIMARY_BUTTON, Sheet, SheetHead, StatusPill, TEXT_BUTTON, Tile, type LayerTone } from '../components/page'
import { cn } from '../features/workbench/cn'
import { stopRun, type Run, type RunStatus, type Template } from './api'
import { NewRun, TemplateEditor } from './Forms'
import { statusWord, targetWord, templateLead, templateName } from './words'
import { useRuns, useTemplates } from './hooks'
import { compareCounts, myt, severityCounts } from './model'
import { onShowRun, takePending } from './nav'
import { AgentTag, LINE, ModuleTile, SevCounts, took } from './parts'
import { RunPage, runTitle, usageLine } from './RunPage'
import { a, useAgentTasksLanguage } from './strings'

const STATUS_TONE: Record<RunStatus, LayerTone> = { running: 'info', done: 'ok', partial: 'warn', failed: 'bad', stopped: 'neutral' }

function RunPill(props: { status: RunStatus }): ReactElement {
  return <StatusPill tone={STATUS_TONE[props.status]} live={props.status === 'running'} dot={props.status !== 'running'}>{statusWord(props.status)}</StatusPill>
}

const modulesOf = (t: Template): string[] => [...new Set(t.tools.map((tool) => tool.split('_')[0]!))].filter((m) => ['argocd', 'grafana', 'sls', 'jenkins', 'broker'].includes(m))

function TemplateCard(props: { t: Template; last?: Run; onRun(): void; onEdit(): void }): ReactElement {
  const { t, last } = props
  return (
    <div className="pg-ly-sheet pg-ly-lift flex min-h-[232px] flex-col gap-2.5 p-4" data-testid={`agents-tpl-${t.id}`}>
      <div className="flex items-start gap-2.5">
        <Tile icon={t.builtin ? <Sparkles /> : <Pencil />} tone={t.builtin ? 'accent' : 'violet'} />
        <div className="min-w-0 flex-1"><b className="block break-words text-[14.5px]">{templateName(t)}</b><span className="text-xs text-muted-foreground">{a(t.builtin ? 'p.builtin' : 'p.mine_template')} · {t.target === 'none' ? a('p.needs_place') : a('p.needs_place_and', { what: targetWord(t.target) })}</span></div>
      </div>
      <p className="line-clamp-2 text-[13px] leading-[1.5] text-muted-foreground">{templateLead(t)}</p>
      <div className="flex items-center gap-1">{modulesOf(t).map((m) => <ModuleTile key={m} module={m} />)}<span className="ml-1 text-xs text-muted-foreground">{a('p.limits', { m: t.maxMinutes, n: t.maxToolCalls })}</span></div>
      <div className={cn('mt-auto flex flex-wrap items-center gap-2 border-t pt-2.5 text-xs', LINE)}>
        {last ? <><span className="text-muted-foreground">{a('p.last_run', { at: myt(last.startedAt), place: `${last.site} · ${last.env}` })}</span>{last.status === 'done' || last.status === 'partial' ? <SevCounts counts={severityCounts(last.report)} /> : <RunPill status={last.status} />}</>
          : <span className="text-muted-foreground">{a('p.never_run')}</span>}
      </div>
      <div className="flex justify-end gap-2">
        <button type="button" className={ROW_BUTTON} onClick={props.onEdit}>{a(t.builtin ? 'p.view_edit' : 'p.edit')}</button>
        <button type="button" className={cn(ROW_PRIMARY_BUTTON, 'gap-1')} onClick={props.onRun} data-testid={`agents-run-${t.id}`}><Play className="h-3 w-3" aria-hidden="true" />{a('p.run')}</button>
      </div>
    </div>
  )
}

function Diff(props: { run: Run }): ReactElement | null {
  const report = props.run.report
  if (!report?.parsed) return null
  if (!report.previousRun) return <span className="text-xs text-muted-foreground">{a('p.first_run')}</span>
  const c = compareCounts(report)
  return <span className="inline-flex flex-wrap gap-x-2 text-xs"><span className="text-[var(--pg-ly-bad-ink)]">{a('cmp.new_n', { n: c.new })}</span><span className="text-[var(--pg-ly-ok-ink)]">{a('cmp.fixed_n', { n: c.fixed })}</span><span className="text-muted-foreground">{a('cmp.still_n', { n: c.still })}</span></span>
}

export function AgentTasksPane(): ReactElement {
  useAgentTasksLanguage()
  const { templates, reload: reloadTemplates } = useTemplates()
  const { runs, reload } = useRuns({ limit: 30 })
  // A run asked for from an in-page AI card opens here.
  const [open, setOpen] = useState<string | null>(() => takePending())
  useEffect(() => onShowRun(() => setOpen(takePending())), [])
  const [pop, setPop] = useState<{ kind: 'new'; first?: Template } | { kind: 'editor'; template?: Template } | null>(null)
  const nameOf = (run: Run): string => { const t = templates?.find((one) => one.id === run.templateId); return t ? templateName(t) : run.templateName }
  const running = (runs ?? []).filter((run) => run.status === 'running')
  const recent = (runs ?? []).filter((run) => run.status !== 'running')
  const lastOf = (id: string): Run | undefined => recent.find((run) => run.templateId === id)
  const popups = <>
    {pop?.kind === 'new' && templates && <NewRun templates={templates} first={pop.first} onClose={() => setPop(null)} onStarted={(run) => { setPop(null); reload(); setOpen(run.id) }} />}
    {pop?.kind === 'editor' && <TemplateEditor template={pop.template} onClose={() => setPop(null)} onSaved={() => { setPop(null); reloadTemplates() }} />}
  </>
  if (open) {
    return (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="agents-pane">
        <RunPage key={open} id={open} name={nameOf} onBack={() => { setOpen(null); reload() }} onDeleted={() => { setOpen(null); reload() }}
          onAgain={(run) => setPop({ kind: 'new', first: templates?.find((t) => t.id === run.templateId) })} />
        {popups}
      </div>
    )
  }
  const actions = (
    <>
      <button type="button" className={TEXT_BUTTON} onClick={() => setPop({ kind: 'editor' })}><Plus aria-hidden="true" />{a('p.new_template')}</button>
      <button type="button" className={PRIMARY_BUTTON} onClick={() => setPop({ kind: 'new' })} disabled={!templates} data-testid="agents-new-btn"><Play aria-hidden="true" />{a('p.new_run')}</button>
    </>
  )
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="agents-pane">
      <main className="pg-ly-canvas flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto">
        <div className="mx-auto w-full max-w-[1240px] px-6 pb-10 pt-5 max-md:px-3">
          <PageHead icon={<Bot />} tone="violet" title={a('p.title')} lead={a('p.lead')}><div className="flex shrink-0 gap-2 max-md:hidden">{actions}</div></PageHead>
          <div className="mb-3 hidden gap-2 max-md:flex">{actions}</div>

          <h2 className="mb-2 mt-5 text-[13px] font-semibold text-muted-foreground">{a('p.running')}</h2>
          {running.length === 0 ? <p className="pg-ly-sheet mb-3.5 px-4 py-3 text-[13px] text-muted-foreground" data-testid="agents-none-running">{a('p.none_running')}</p> : running.map((run) => (
            <Sheet key={run.id} testId="agents-live">
              <SheetHead icon={<LoaderCircle className="animate-spin motion-reduce:animate-none" />} tone="neutral" title={runTitle(run, nameOf(run))} sub={<span className="inline-flex flex-wrap items-center gap-2"><AgentTag agent={run.agent} /><span>{usageLine(run)}</span></span>}>
                <StatusPill tone="ok">{a('readonly.tag')}</StatusPill>
                <button type="button" className={ROW_PRIMARY_BUTTON} onClick={() => setOpen(run.id)}>{a('p.see_progress')}</button>
                <button type="button" className={ROW_BUTTON} onClick={() => void stopRun(run.id).then(reload)}><Square className="mr-1 h-3 w-3" aria-hidden="true" />{a('p.stop')}</button>
              </SheetHead>
            </Sheet>
          ))}

          <div className="mb-2 mt-5 flex items-center gap-2"><h2 className="text-[13px] font-semibold text-muted-foreground">{a('p.templates')}</h2><span className="flex-1" />
            {templates && <span className="text-xs text-muted-foreground">{a('p.templates_count', { builtin: templates.filter((t) => t.builtin).length, mine: templates.filter((t) => !t.builtin).length })}</span>}</div>
          <div className="grid grid-cols-3 gap-3 max-[1180px]:grid-cols-2 max-md:grid-cols-1">
            {(templates ?? []).map((t) => <TemplateCard key={t.id} t={t} last={lastOf(t.id)} onRun={() => setPop({ kind: 'new', first: t })} onEdit={() => setPop({ kind: 'editor', template: t })} />)}
            <button type="button" onClick={() => setPop({ kind: 'editor' })} className="pg-ly-press flex min-h-[232px] flex-col items-start gap-2 rounded-card border border-dashed border-muted-foreground/40 p-4 text-left text-muted-foreground hover:bg-card/50">
              <span className="inline-grid h-[30px] w-[30px] place-items-center rounded-control border border-dashed border-muted-foreground/40"><Plus className="h-4 w-4" aria-hidden="true" /></span>
              <b className="text-[14.5px] text-foreground">{a('p.new_template')}</b><span className="text-[13px]">{a('p.new_template_lead')}</span>
            </button>
          </div>

          <h2 className="mb-2 mt-5 text-[13px] font-semibold text-muted-foreground">{a('p.recent')}</h2>
          <Sheet testId="agents-recent">
            {recent.length === 0 ? <p className="px-4 py-3 text-[13px] text-muted-foreground">{a('p.no_runs')}</p> : (
              <div className="divide-y [&>*]:border-[var(--pg-ly-line-soft)]">
                {recent.map((run) => (
                  <button key={run.id} type="button" onClick={() => setOpen(run.id)} className="flex w-full flex-wrap items-center gap-x-3 gap-y-1.5 px-4 py-3 text-left text-[13px] hover:bg-[var(--pg-ly-well)]" data-testid="agents-recent-row">
                    <RunPill status={run.status} />
                    <span className="min-w-[200px] flex-1 break-words"><b>{nameOf(run)}</b><span className="text-muted-foreground"> · {run.site} · {run.env}{run.target ? ` · ${run.target.name}` : ''}</span></span>
                    <AgentTag agent={run.agent} />
                    <span className="w-[200px] max-md:w-auto">{run.report?.parsed ? <SevCounts counts={severityCounts(run.report)} /> : <span className="text-xs text-muted-foreground">—</span>}</span>
                    <span className="w-[130px] max-md:w-auto"><Diff run={run} /></span>
                    <span className="w-[150px] text-right text-xs text-muted-foreground max-md:w-auto">{a('p.at_myt', { at: myt(run.startedAt) })} · {took(run.usage.ms)}</span>
                    <ChevronRight className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
                  </button>
                ))}
              </div>
            )}
          </Sheet>
          <p className="text-xs text-muted-foreground">{a('p.keep_note')}</p>
        </div>
      </main>
      {popups}
    </div>
  )
}

