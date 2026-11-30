// 新建运行 and 编辑模板: centred popups. Nothing is pre-filled with a host, site or app: the site · environment
// choices are the owner's own sites, and the target is typed (no hint text).
import { useEffect, useMemo, useState, type ReactElement, type ReactNode } from 'react'
import { Lock, Play, ShieldCheck, Trash2 } from 'lucide-react'

import { INPUT, PRIMARY_BUTTON, QUIET_DANGER_BUTTON, Tag, TEXT_BUTTON, TONE_TEXT } from '../components/page'
import { cn } from '../features/workbench/cn'
import { useSites } from '../sites/sitesApi'
import { deleteTemplate, errorCode, readOnlyTools, saveTemplate, startRun, type Agent, type Run, type TargetKind, type Template } from './api'
import { useCli } from './hooks'
import { AGENT_NAME, AgentMark, LINE, moduleName, Popup } from './parts'
import { a } from './strings'
import { errorWord, targetWord, templateLead, templateName } from './words'

function FormRow(props: { label: string; children: ReactNode; sub?: string }): ReactElement {
  return (
    <div className="grid grid-cols-[112px_minmax(0,1fr)] items-start gap-3 py-2 text-[13px] max-md:grid-cols-1 max-md:gap-1.5">
      <span className="pt-1.5 text-muted-foreground">{props.label}</span>
      <div className="flex min-w-0 flex-col gap-1.5">{props.children}{props.sub && <span className="text-xs text-muted-foreground">{props.sub}</span>}</div>
    </div>
  )
}

function Choice(props: { on?: boolean; off?: boolean; onClick?(): void; children: ReactNode; className?: string; testId?: string }): ReactElement {
  return (
    <button type="button" aria-pressed={props.on} disabled={props.off} onClick={props.onClick} data-testid={props.testId}
      className={cn('pg-ly-press inline-flex min-h-[32px] items-center gap-2 rounded-control border px-3 py-1.5 text-left text-[13px] transition-colors disabled:opacity-45',
        props.on ? 'border-primary bg-[var(--pg-ly-accent-soft)] font-semibold' : 'border-[var(--pg-ly-line)] bg-card hover:bg-accent', props.className)}>
      {props.children}
    </button>
  )
}


const errorWords = (error: unknown): string => {
  const code = errorCode(error)
  return errorWord(code) ?? a('error.other', { detail: String(error) })
}

export function NewRun(props: { templates: Template[]; first?: Template; onClose(): void; onStarted(run: Run): void }): ReactElement {
  const { sites } = useSites()
  const { cli } = useCli()
  const [chosen, setChosen] = useState<Template | undefined>(props.first ?? props.templates[0])
  const places = useMemo(() => sites.flatMap((site) => site.environments.map((env) => ({ site: site.key, env: env.env }))), [sites])
  const [place, setPlace] = useState<{ site: string; env: string } | null>(null)
  const [target, setTarget] = useState('')
  const [agent, setAgent] = useState<Agent | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  useEffect(() => { if (agent === null && cli) setAgent(cli.defaultAgent ?? cli.agents.find((s) => s.canRun)?.agent ?? null) }, [cli, agent])
  const needsTarget = chosen !== undefined && chosen.target !== 'none'
  const ready = chosen !== undefined && place !== null && (!needsTarget || target.trim() !== '') && agent !== null && !busy
  const start = async (): Promise<void> => {
    if (!chosen || !place || !agent) return
    setBusy(true); setError(null)
    try {
      const run = await startRun({ templateId: chosen.id, site: place.site, env: place.env, target: needsTarget ? { kind: chosen.target, name: target.trim(), detail: '' } : null, agent, origin: 'tasks' })
      props.onStarted(run)
    } catch (failure) { setError(failure); setBusy(false) }
  }
  return (
    <Popup title={a('new.title')} onClose={props.onClose} testId="agents-new" width={680}
      foot={<>
        <span className="min-w-0 flex-1 text-xs text-muted-foreground">{a('new.background')}</span>
        <button type="button" className={TEXT_BUTTON} onClick={props.onClose}>{a('p.cancel')}</button>
        <button type="button" className={PRIMARY_BUTTON} disabled={!ready} onClick={() => void start()} data-testid="agents-start"><Play aria-hidden="true" />{a('new.start')}</button>
      </>}>
      <FormRow label={a('new.template')}>
        <div className="flex flex-wrap gap-1.5">{props.templates.map((t) => <Choice key={t.id} on={chosen?.id === t.id} onClick={() => setChosen(t)}>{templateName(t)}{!t.builtin && <Tag tone="violet">{a('p.mine')}</Tag>}</Choice>)}</div>
        {chosen && <span className="line-clamp-3 text-xs text-muted-foreground">{templateLead(chosen)}</span>}
      </FormRow>
      <FormRow label={a('new.place')} sub={places.length === 0 ? a('new.no_sites') : undefined}>
        <div className="flex flex-wrap gap-1.5">{places.map((p) => <Choice key={`${p.site}/${p.env}`} on={place?.site === p.site && place.env === p.env} onClick={() => setPlace(p)}>{p.site} · {p.env}</Choice>)}</div>
      </FormRow>
      {needsTarget && chosen && (
        <FormRow label={targetWord(chosen.target)} sub={a('new.target_help')}>
          <input aria-label={targetWord(chosen.target)} className={cn(INPUT, 'rounded-control')} value={target} onChange={(event) => setTarget(event.target.value)} data-testid="agents-target" />
        </FormRow>
      )}
      <FormRow label={a('new.agent')}>
        <div className="grid grid-cols-3 gap-2 max-md:grid-cols-1">
          {(cli?.agents ?? []).map((s) => (
            <Choice key={s.agent} on={agent === s.agent} off={!s.canRun} onClick={() => setAgent(s.agent)} className="flex-col items-start gap-1">
              <span className="flex items-center gap-2"><AgentMark agent={s.agent} size={22} /><b className="text-[13px]">{AGENT_NAME[s.agent]}</b></span>
              <span className={cn('text-xs font-normal', s.canRun ? 'text-muted-foreground' : TONE_TEXT.bad)}>{a(s.canRun ? 'cli.can_run' : !s.path ? 'cli.not_installed' : s.signedIn === false ? 'cli.not_signed_in' : 'cli.cannot_run')}</span>
            </Choice>
          ))}
        </div>
      </FormRow>
      <FormRow label={a('new.permission')}>
        <div className="flex flex-col gap-1.5 rounded-card bg-[var(--pg-ly-ok-soft)] px-3.5 py-2.5">
          <span className="flex items-center gap-2 font-semibold"><ShieldCheck className={cn('h-4 w-4', TONE_TEXT.ok)} aria-hidden="true" />{a('readonly.title')}</span>
          <span className="text-xs text-muted-foreground">{a('readonly.lead')}</span>
        </div>
      </FormRow>
      {chosen && <FormRow label={a('new.limits')}><span>{a('p.limits', { m: chosen.maxMinutes, n: chosen.maxToolCalls })}</span><span className="text-xs text-muted-foreground">{a('new.quota')}</span></FormRow>}
      {error !== null && <p role="alert" className={cn('mt-2 text-[13px]', TONE_TEXT.bad)}>{errorWords(error)}{errorCode(error) === 'NOT_READY' && <> <a href="#settings/ai">{a('p.go_ai_settings')}</a></>}</p>}
    </Popup>
  )
}

const TARGETS: TargetKind[] = ['none', 'app', 'pod', 'alert']
const MINUTES = [3, 5, 15, 30]
const CALLS = [30, 60, 100]

export function TemplateEditor(props: { template?: Template; onClose(): void; onSaved(): void }): ReactElement {
  const from = props.template
  const copy = from?.builtin === true
  const [name, setName] = useState(from ? (copy ? a('p.copy_name', { name: templateName(from) }) : from.name) : '')
  const [target, setTarget] = useState<TargetKind>(from?.target ?? 'none')
  const [instructions, setInstructions] = useState(from?.instructions ?? '')
  const [tools, setTools] = useState<string[]>(from?.tools ?? [])
  const [all, setAll] = useState<string[]>([])
  const [minutes, setMinutes] = useState(from?.maxMinutes ?? 15)
  const [calls, setCalls] = useState(from?.maxToolCalls ?? 60)
  const [error, setError] = useState<unknown>(null)
  const [busy, setBusy] = useState(false)
  const [sure, setSure] = useState(false)
  useEffect(() => { readOnlyTools().then(setAll).catch(() => setAll([])) }, [])
  const groups = useMemo(() => {
    const out = new Map<string, string[]>()
    for (const tool of all) { const group = tool.split('_')[0]!; out.set(group, [...(out.get(group) ?? []), tool]) }
    return [...out.entries()]
  }, [all])
  const toggle = (list: string[], on: boolean): void => setTools((now) => (on ? [...new Set([...now, ...list])] : now.filter((t) => !list.includes(t))))
  const save = async (): Promise<void> => {
    setBusy(true); setError(null)
    try {
      await saveTemplate({ id: copy || !from ? '' : from.id, name, builtin: false, kind: 'custom', instructions, target, tools, maxMinutes: minutes, maxToolCalls: calls, updatedAt: 0 })
      props.onSaved()
    } catch (failure) { setError(failure); setBusy(false) }
  }
  const remove = async (): Promise<void> => {
    if (!from || from.builtin) return
    if (!sure) { setSure(true); return }
    setBusy(true)
    try { await deleteTemplate(from.id); props.onSaved() } catch (failure) { setError(failure); setBusy(false) }
  }
  return (
    <Popup title={a(from ? 'editor.title' : 'editor.new_title')} onClose={props.onClose} testId="agents-editor" width={760}
      foot={<>
        {from && !from.builtin && <button type="button" className={QUIET_DANGER_BUTTON} disabled={busy} onClick={() => void remove()}><Trash2 aria-hidden="true" />{a(sure ? 'p.delete_sure' : 'editor.delete')}</button>}
        <span className="flex-1" />
        <button type="button" className={TEXT_BUTTON} onClick={props.onClose}>{a('p.cancel')}</button>
        <button type="button" className={PRIMARY_BUTTON} disabled={busy || !name.trim() || !instructions.trim() || tools.length === 0} onClick={() => void save()} data-testid="agents-editor-save">{a(copy ? 'editor.save_copy' : 'editor.save')}</button>
      </>}>
      {copy && <div className="mb-2 rounded-card bg-[var(--pg-ly-well)] px-3.5 py-2.5 text-[12.5px] text-muted-foreground">{a('editor.builtin_note')}</div>}
      <FormRow label={a('editor.name')}><input aria-label={a('editor.name')} className={cn(INPUT, 'rounded-control')} value={name} onChange={(event) => setName(event.target.value)} /></FormRow>
      <FormRow label={a('editor.target')} sub={a('editor.target_help')}>
        <div className="flex flex-wrap gap-1.5">{TARGETS.map((kind) => <Choice key={kind} on={target === kind} onClick={() => setTarget(kind)}>{targetWord(kind)}</Choice>)}</div>
      </FormRow>
      <FormRow label={a('editor.instructions')} sub={a('editor.instructions_help')}>
        <textarea aria-label={a('editor.instructions')} rows={8} className={cn(INPUT, 'h-auto rounded-control py-2 text-[13px] leading-[1.55]')} value={instructions} onChange={(event) => setInstructions(event.target.value)} />
      </FormRow>
      <FormRow label={a('editor.tools')} sub={a('editor.tools_help', { n: tools.length })}>
        <div className="grid grid-cols-2 gap-2 max-md:grid-cols-1">
          {groups.map(([group, list]) => {
            const on = list.filter((t) => tools.includes(t)).length
            return (
              <label key={group} className={cn('flex items-center gap-2.5 rounded-control border px-3 py-2 text-[13px]', LINE)}>
                <input type="checkbox" checked={on === list.length} ref={(box) => { if (box) box.indeterminate = on > 0 && on < list.length }} onChange={(event) => toggle(list, event.target.checked)} aria-label={moduleName(group)} />
                <span className="min-w-0 flex-1"><b>{moduleName(group)}</b><span className="block text-xs text-muted-foreground">{a('editor.tools_count', { on, n: list.length })}</span></span>
                <Tag tone="ok">{a('readonly.tag')}</Tag>
              </label>
            )
          })}
          <div className={cn('col-span-2 flex items-center gap-2.5 rounded-control border border-dashed px-3 py-2 text-[12.5px] text-muted-foreground max-md:col-span-1', LINE)}>
            <Lock className="h-4 w-4 shrink-0" aria-hidden="true" />{a('editor.writes_closed')}
          </div>
        </div>
      </FormRow>
      <FormRow label={a('editor.minutes')}><div className="flex flex-wrap gap-1.5">{MINUTES.map((m) => <Choice key={m} on={minutes === m} onClick={() => setMinutes(m)}>{a('p.minutes', { m })}</Choice>)}</div></FormRow>
      <FormRow label={a('editor.calls')}><div className="flex flex-wrap gap-1.5">{CALLS.map((n) => <Choice key={n} on={calls === n} onClick={() => setCalls(n)}>{a('p.calls', { n })}</Choice>)}</div></FormRow>
      {error !== null && <p role="alert" className={cn('mt-2 text-[13px]', TONE_TEXT.bad)}>{errorWords(error)}</p>}
    </Popup>
  )
}
