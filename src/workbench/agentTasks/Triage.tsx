// The in-page AI 排查 buttons (approved 2026-11-29): 告警初诊 on a Grafana alert card, Pod 为什么挂 in the Argo pod popup,
// 发布卡在哪里 on an Argo app's status bar. One click starts a read-only run (no confirm), with the place and the thing
// looked at; its card shows next to the button and the run is kept in Agent 任务. Proposed actions are only dashed
// draft buttons that open Penguin's own confirm popups; nothing is done by the agent.
import { useEffect, useState, type ReactElement } from 'react'
import { Bot, CircleAlert, CircleCheck, ExternalLink, LoaderCircle, Square } from 'lucide-react'

import { ROW_BUTTON, StatusPill, TONE_TEXT } from '../components/page'
import { cn } from '../features/workbench/cn'
import { errorCode, listRuns, startRun, stopRun, type Agent, type Draft, type Run } from './api'
import { useCli, useRun } from './hooks'
import { lastSaid, outcome, steps } from './model'
import { showRun } from './nav'
import { AGENT_NAME, AgentMark, CertaintyTag, EvidenceList, IncompleteBlock, LINE, StepList } from './parts'
import { a } from './strings'
import { draftWord, errorWord, outcomeTitle } from './words'
import { BUILTIN, type TriageKind } from './triageKinds'
import { draftOffered } from './drafts'
import { DraftPopup, useDraftReady, type DraftWhere } from './DraftPopups'
import { agentTasksShown } from './shown'

export interface TriageTarget { site: string; env: string; name: string; detail?: string }

/** The run of one button for one thing: the one already going (from before, or another view), or the one it starts. */
export function useTriage(kind: TriageKind, target: TriageTarget | null): { run: Run | null; detailEvents: ReturnType<typeof useRun>['detail']; error: unknown; start(agent?: Agent, chosen?: TriageTarget): void; busy: boolean } {
  const [id, setId] = useState<string | null>(null)
  const [error, setError] = useState<unknown>(null)
  const [busy, setBusy] = useState(false)
  const key = target ? `${target.site}/${target.env}/${target.name}` : ''
  useEffect(() => {
    setId(null); setError(null)
    if (!target) return
    let live = true
    listRuns({ templateId: BUILTIN[kind], site: target.site, env: target.env, limit: 10 })
      .then((runs) => { const going = runs.find((run) => run.status === 'running' && run.target?.name === target.name); if (live && going) setId(going.id) })
      .catch(() => undefined)
    return () => { live = false }
  }, [kind, key]) // eslint-disable-line react-hooks/exhaustive-deps
  const { detail } = useRun(id)
  const start = (agent?: Agent, chosen?: TriageTarget): void => {
    const on = chosen ?? target
    if (busy) return
    if (!on) { setError('NO_PLACE'); return }
    setBusy(true); setError(null)
    startRun({ templateId: BUILTIN[kind], site: on.site, env: on.env, target: { kind: kind === 'release' ? 'app' : kind, name: on.name, detail: on.detail ?? '' }, agent: agent ?? null, origin: kind })
      .then((run) => setId(run.id)).catch(setError).finally(() => setBusy(false))
  }
  return { run: detail?.run ?? null, detailEvents: detail, error, start, busy }
}

const LABEL: Record<TriageKind, 'triage.alert' | 'triage.pod' | 'triage.release'> = { alert: 'triage.alert', pod: 'triage.pod', release: 'triage.release' }

export function TriageButton(props: { kind: TriageKind; running: boolean; disabled?: boolean; onClick(): void; className?: string; small?: boolean }): ReactElement | null {
  if (!agentTasksShown()) return null
  return (
    <button type="button" onClick={(event) => { event.stopPropagation(); props.onClick() }} disabled={props.running || props.disabled} data-testid={`triage-${props.kind}`}
      className={cn('pg-ly-press inline-flex items-center gap-1 whitespace-nowrap rounded-control border border-[var(--pg-ly-violet)]/50 bg-[var(--pg-ly-violet-soft)] font-medium text-[var(--pg-ly-violet-ink)] transition-colors hover:bg-[var(--pg-ly-violet)]/20 disabled:opacity-70',
        props.small ? 'h-6 px-2 text-[11.5px]' : 'h-7 px-2.5 text-xs', props.className)}>
      {props.running ? <LoaderCircle className="h-3 w-3 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <Bot className="h-3 w-3" aria-hidden="true" />}
      {props.running ? a('triage.running') : a(LABEL[props.kind])}
    </button>
  )
}

function Bar(props: { value: number; max: number; label: string }): ReactElement {
  const ratio = Math.min(1, props.max > 0 ? props.value / props.max : 0)
  return (
    <span className="flex min-w-[140px] flex-1 flex-col gap-1 text-xs text-muted-foreground">
      <span>{props.label}</span>
      <span className="h-1.5 overflow-hidden rounded-round bg-[var(--pg-ly-well)]"><span className="block h-full rounded-round bg-[var(--pg-ly-violet)] transition-[width]" style={{ width: `${ratio * 100}%` }} /></span>
    </span>
  )
}

function Failed(props: { error: unknown; tried?: Agent; onRetry(agent: Agent): void }): ReactElement {
  const { cli } = useCli()
  const other = cli?.agents.find((s) => s.canRun && s.agent !== props.tried)
  const code = errorCode(props.error)
  return (
    <div className="flex flex-col gap-2 text-[13px]" data-testid="triage-failed">
      <b className={TONE_TEXT.bad}>{code === 'BUSY' ? errorWord(code) : a(code === 'NOT_READY' ? 'triage.failed_not_ready' : code === 'NO_PLACE' ? 'triage.no_place' : 'triage.failed')}</b>
      <ul className="flex flex-col gap-1">
        {(cli?.agents ?? []).map((s) => (
          <li key={s.agent} className="flex flex-wrap items-center gap-2"><AgentMark agent={s.agent} size={18} /><b>{AGENT_NAME[s.agent]}</b>
            <span className={s.canRun ? TONE_TEXT.ok : 'text-muted-foreground'}>{a(s.canRun ? 'cli.can_run' : !s.path ? 'cli.not_installed' : s.signedIn === false ? 'cli.not_signed_in' : 'cli.cannot_run')}</span>
            {s.signInCommand && <code className="rounded-tip bg-[var(--pg-ly-code)] px-1.5 py-0.5 text-[12px] text-[var(--pg-ly-code-ink)]">{s.signInCommand}</code>}
          </li>
        ))}
      </ul>
      <span className="text-muted-foreground">{a('triage.nothing_done')}</span>
      <span className="flex flex-wrap gap-2">
        <a href="#settings/ai" className={cn(ROW_BUTTON, 'no-underline')}>{a('p.go_ai_settings')}</a>
        {other && <button type="button" className={ROW_BUTTON} onClick={() => props.onRetry(other.agent)}>{a('triage.retry_with', { agent: AGENT_NAME[other.agent] })}</button>}
      </span>
    </div>
  )
}

/** The result card beside the button. `drafts`: the ones this card may offer; `paged`: those the page opens itself
 *  (`onDraft`); the rest open here (DraftPopups) once checked to work with what the owner already has. */
type TriageCardProps = { kind: TriageKind; target: TriageTarget | null; triage: ReturnType<typeof useTriage>; drafts: Draft['action'][]; paged?: Draft['action'][]; onDraft?(draft: Draft): void; where?: DraftWhere; className?: string }

export function TriageCard(props: TriageCardProps): ReactElement | null {
  return agentTasksShown() ? <ShownTriageCard {...props} /> : null
}

function ShownTriageCard(props: TriageCardProps): ReactElement | null {
  const { run, detailEvents, error, start } = props.triage
  const [opened, setOpened] = useState<Draft | null>(null)
  // A popup belongs to the run whose draft opened it.
  useEffect(() => { setOpened(null) }, [run?.id])
  const ended = run !== null && run.status !== 'running'
  const { ready, checked } = useDraftReady(ended ? props.where : undefined, run?.report?.drafts ?? [], props.drafts)
  if (!run && error === null) return null
  const events = detailEvents?.events ?? []
  const state = run ? outcome(run) : 'failed'
  const report = run?.report ?? null
  const took = run ? Math.round(run.usage.ms / 1000) : 0
  const isPaged = (d: Draft): boolean => Boolean(props.onDraft && props.paged?.includes(d.action))
  // One button per action (an agent may propose the same twice), only those that can work here.
  const offered = (report?.drafts ?? []).filter((d, i, all) => all.findIndex((one) => one.action === d.action) === i && draftOffered(d.action, props.drafts, ready, isPaged(d)))
  return (
    <section className={cn('pg-pop-in rounded-card border border-[var(--pg-ly-violet)]/50 bg-card p-3.5 shadow-[var(--pg-ly-shadow)]', props.className)} data-testid={`triage-card-${props.kind}`} data-state={state}>
      <div className="mb-2 flex flex-wrap items-center gap-2 text-[13px]">
        {state === 'running' ? <LoaderCircle className={cn('h-4 w-4 animate-spin motion-reduce:animate-none', TONE_TEXT.info)} aria-hidden="true" /> : state === 'partial' || state === 'failed' || state === 'stopped' ? <CircleAlert className={cn('h-4 w-4', TONE_TEXT.warn)} aria-hidden="true" /> : <CircleCheck className={cn('h-4 w-4', TONE_TEXT.violet)} aria-hidden="true" />}
        <b className="min-w-0 flex-1">{outcomeTitle(state)}</b>
        {run && <StatusPill tone="ok">{a('readonly.tag')}</StatusPill>}
        {run && state === 'running' && <button type="button" className={cn(ROW_BUTTON, 'gap-1 text-[var(--pg-ly-bad-ink)]')} onClick={() => void stopRun(run.id)} data-testid="triage-stop"><Square className="h-3 w-3" aria-hidden="true" />{a('p.stop')}</button>}
      </div>
      {props.target && <p className="mb-2 text-xs text-muted-foreground" data-testid="triage-carried">{a('triage.carried', { place: `${props.target.site} · ${props.target.env}`, what: props.target.name })}</p>}
      {!run ? <Failed error={error} onRetry={(agent) => start(agent)} /> : <>
        {run.status === 'failed' ? <Failed error={run.error ?? 'FAILED'} tried={run.agent} onRetry={(agent) => start(agent)} /> : <>
          <div className="mb-2.5 flex flex-wrap gap-3">
            <Bar value={took} max={run.maxMinutes * 60} label={a('triage.time', { s: took, max: run.maxMinutes })} />
            <Bar value={run.usage.toolCalls} max={run.maxToolCalls} label={a('p.tool_calls', { n: run.usage.toolCalls, max: run.maxToolCalls })} />
          </div>
          {state === 'running' ? <>
            <StepList rows={steps(events, true).slice(-6)} dense />
            {lastSaid(events) && <p className="mt-2 rounded-control bg-[var(--pg-ly-well)] px-3 py-2 text-[13px]"><span className="text-muted-foreground">{a('p.agent_says')}</span>{lastSaid(events)}</p>}
          </> : <>
            {report && report.incomplete.length > 0 && <div className="mb-2.5"><IncompleteBlock items={report.incomplete} /></div>}
            {report?.summary && <p className="mb-2 text-[13px]">{report.summary}</p>}
            <ul className="flex flex-col gap-2" data-testid="triage-conclusions">
              {(report?.findings ?? []).filter((f) => f.compare !== 'fixed').map((f) => (
                <li key={f.key} className={cn('flex flex-col gap-1 rounded-control border px-3 py-2', LINE)}>
                  <span className="flex flex-wrap items-center gap-2"><CertaintyTag certainty={f.certainty} /><b className="min-w-0 flex-1 break-words text-[13px]">{f.title}</b></span>
                  {f.evidence.length === 0 ? <span className="text-xs text-muted-foreground">{a('triage.no_evidence')}</span> : <EvidenceList evidence={f.evidence} />}
                  {f.suggestion && <span className="text-[12.5px] text-muted-foreground">{f.suggestion}</span>}
                </li>
              ))}
            </ul>
            {offered.length > 0 && (
              <div className="mt-2.5 flex flex-wrap items-center gap-2" data-testid="triage-drafts">
                <span className="text-xs text-muted-foreground">{a('triage.drafts')}</span>
                {offered.map((d) => (
                  <button key={d.action} type="button" className="pg-ly-press inline-flex h-7 items-center rounded-control border border-dashed border-muted-foreground/60 px-2.5 text-xs hover:bg-[var(--pg-ly-well)]" title={[d.label, d.reason].filter(Boolean).join(' · ')}
                    data-testid={`triage-draft-${d.action}`} onClick={() => (isPaged(d) ? props.onDraft!(d) : setOpened(d))}>{draftWord(d.action)}</button>
                ))}
              </div>
            )}
            {opened && props.where && <DraftPopup draft={opened} run={run} where={props.where} checked={checked} onClose={() => setOpened(null)} />}
          </>}
        </>}
        <div className={cn('mt-2.5 flex flex-wrap items-center gap-2 border-t pt-2 text-xs', LINE)}>
          <span className="inline-flex items-center gap-1.5 text-muted-foreground"><AgentMark agent={run.agent} size={16} />{AGENT_NAME[run.agent]}</span>
          <span className="flex-1" />
          <button type="button" className="inline-flex items-center gap-1 text-[var(--pg-ly-info)] hover:underline" onClick={() => showRun(run.id)}><ExternalLink className="h-3 w-3" aria-hidden="true" />{a('triage.see_in_tasks')}</button>
        </div>
      </>}
    </section>
  )
}
