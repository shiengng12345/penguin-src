// The build form (构建): a job's parameters as Jenkins' own build page shows them. It starts from each default, as
// Jenkins does (the last build's values only on request); Active Choices lists are read the way Jenkins' form reads
// them, and a list read again when a parameter it depends on changes. And 用同样参数再跑: a build run again with
// its parameters (RerunDialog), or with some changed first (the same form, filled with that build's values).
import { useCallback, useEffect, useRef, useState, type AnimationEvent, type ReactElement, type ReactNode } from 'react'
import { CircleCheck, Search, X } from 'lucide-react'

import { ConfirmDialog, FilterSelect, ICON_BUTTON, INPUT, PRIMARY_BUTTON, TEXT_BUTTON, notify, useModalFocus } from '../components/page'
import { cn } from '../features/workbench/cn'
import { t } from '../lib/i18n'
import { useSites } from '../sites/sitesApi'
import { errorCode, errorText, jenkinsBuilds, jenkinsTrigger, type JenkinsBuild, type JenkinsJobDetail, type JenkinsParam, type JenkinsRerun, type JenkinsRerunRow, type JenkinsRerunSent, type JenkinsRerunState } from './opsApi'
import { cached, keep, sharedRead } from './opsCache'
import { o } from './ops.strings'
import { useClosing, useSettle } from './motion'
import { usePaneShown } from './paneState'
import { Leaving, OpenInBrowser, ProblemNote, RefreshButton, Tick } from './parts'

/**
 * Plays an arrival (the class `on` names) once, when `shown` turns on; `first` false: not for what is there already.
 * The class comes off once played (App hides the module with display:none, and showing it again would replay every
 * animation still named); one shown while the page is out of sight is simply there when the page comes back.
 */
export function useArrival(shown: boolean, first = true): { on: boolean; end(event: AnimationEvent<HTMLElement>): void } {
  const paneShown = usePaneShown()
  const [armed, setArmed] = useState(first)
  if (shown ? armed && !paneShown : !armed) setArmed(!shown)
  return { on: shown && armed, end: (event) => { if (event.target === event.currentTarget) setArmed(false) } }
}

export const isActiveChoice = (kind: string): boolean => kind === 'ChoiceParameter' || kind === 'CascadeChoiceParameter' || kind === 'DynamicReferenceParameter'

type Control = NonNullable<JenkinsParam['control']>

/** How the form shows a parameter: as Penguin read it, else by its kind. */
function controlOf(p: JenkinsParam): Control {
  if (p.control) return p.control
  if (p.kind.includes('Password')) return 'password'
  if (p.kind.includes('Boolean')) return 'toggle'
  if (p.choices.length > 0) return p.multiple ? 'checklist' : 'select'
  return isActiveChoice(p.kind) ? 'unknown' : 'text'
}

/** The values a trigger starts from: each parameter's default, as Jenkins' own form starts. */
export function startingParams(detail: JenkinsJobDetail): Record<string, string> {
  return Object.fromEntries(detail.parameters.map((p) => [p.name, p.default ?? '']))
}

/** A job's Active Choices read is shared this long (the job opened, then its form: one read). */
const CHOICES_FRESH_MS = 15_000
/** The newest answer for the same values shows at once this long, while it is read again. */
const CHOICES_KEEP_MS = 10 * 60_000
const shapeKey = (job: string): string => `jenkins:choice-shapes:${job}`

/** The job's Active Choices lists are read with the build page (its own read does not have them). */
export const needsChoices = (detail: JenkinsJobDetail): boolean => detail.parameters.some((p) => controlOf(p) === 'unknown')

/** What a first read carries: the form's values, passwords and empty ones left out (an empty one: the list's own default). */
export const choiceValues = (params: JenkinsParam[], now: Record<string, string>): Record<string, string> =>
  Object.fromEntries(params.filter((p) => controlOf(p) !== 'password').map((p) => [p.name, now[p.name] ?? '']).filter(([, v]) => v !== ''))

/**
 * The Active Choices lists for `values`, as Jenkins' form reads them: `read` shared with one out or just answered
 * (the job opened reads them before 构建 is pressed), `last` the newest answer for these values, shown meanwhile.
 * A good answer also keeps each list's shape (select, checklist…), so the next form waits in that shape.
 */
export function readChoices(job: string, values: Record<string, string>, force = false): { last?: JenkinsJobDetail; read: Promise<JenkinsJobDetail> } {
  const good = (d: JenkinsJobDetail): boolean => !d.parameters.some((p) => isActiveChoice(p.kind) && controlOf(p) === 'unknown')
  return sharedRead(`jenkins:choices:${JSON.stringify([job, Object.entries(values).sort(([a], [b]) => a.localeCompare(b))])}`, CHOICES_FRESH_MS, CHOICES_KEEP_MS,
    () => jenkinsBuilds(job, { limit: 1, pageChoices: true, values }).then((d) => {
      if (good(d)) keep(shapeKey(job), Object.fromEntries(d.parameters.filter((p) => isActiveChoice(p.kind)).map((p) => [p.name, controlOf(p)])))
      return d
    }), good, force)
}

/** The shape a list waits in: as it was last read, else the most likely one for its kind. */
function shapeOf(job: string, p: JenkinsParam): Control {
  return cached<Record<string, Control>>(shapeKey(job))?.value[p.name] ?? (p.kind === 'DynamicReferenceParameter' ? 'text' : 'select')
}

/** A list being read, in the shape it will have (same cell, same height): the grid does not move when it lands. */
function ChoicesSkeleton(props: { name: string; shape: Control }): ReactElement {
  const tall = props.shape === 'checklist'
  return (
    <div role="status" aria-busy="true" data-testid={`jenkins-skeleton-${props.name}`} data-shape={props.shape}
      className={cn('flex animate-pulse rounded-control border border-input bg-muted/40 px-2.5 text-xs text-muted-foreground motion-reduce:animate-none', tall ? 'h-[76px] items-start pt-2.5' : props.shape === 'toggle' ? 'h-[26px] w-[120px] items-center' : 'h-[34px] items-center')}>
      {o('jenkins.choices_loading')}
    </div>
  )
}

const WHY: Record<string, Parameters<typeof o>[0]> = { timeout: 'jenkins.why_timeout', unreachable: 'jenkins.why_unreachable', absent: 'jenkins.why_absent', unreadable: 'jenkins.why_unreadable' }
const whyText = (why: string | undefined): string => (why && /^\d+$/.test(why) ? o('jenkins.why_status', { n: why }) : o(WHY[why ?? ''] ?? 'jenkins.why_unreadable'))

/** A checkbox list for a parameter that takes several choices (sent comma-separated), with a search, 全选 / 全不选 and the picks as chips. */
function ChecklistField(props: { name: string; choices: string[]; labels?: string[]; emptyText?: string; value: string; onChange(value: string): void }): ReactElement {
  const [find, setFind] = useState('')
  const picked = props.value.split(',').map((v) => v.trim()).filter(Boolean)
  // The picks the field opened with come with the form; a choice ticked after (again, too) pops its chip in.
  const [quiet] = useState(() => new Set(picked))
  const set = (next: string[]): void => {
    for (const v of quiet) if (!next.includes(v)) quiet.delete(v)
    props.onChange(props.choices.filter((c) => next.includes(c)).concat(next.filter((v) => !props.choices.includes(v))).join(','))
  }
  const label = (c: string): string => props.labels?.[props.choices.indexOf(c)] || c
  const shown = props.choices.filter((c) => `${c} ${label(c)}`.toLowerCase().includes(find.trim().toLowerCase()))
  // Nothing found: the line saying so arrives, as the job column's does.
  const noneIn = useArrival(shown.length === 0)
  if (props.choices.length === 0) {
    return <p className="rounded-control border border-input px-2.5 py-2 text-xs text-muted-foreground" data-testid={`jenkins-checklist-${props.name}`}>{props.emptyText ?? o('jenkins.no_choice')}</p>
  }
  return (
    <div className="overflow-hidden rounded-control border border-input" data-testid={`jenkins-checklist-${props.name}`}>
      <div className="flex items-center gap-2 border-b border-input px-2 py-1">
        <Search className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        <input type="search" value={find} onChange={(event) => setFind(event.target.value)} aria-label={o('jenkins.find_choice', { name: props.name })} className="h-7 min-w-0 flex-1 bg-transparent text-sm outline-none" />
        <span className="whitespace-nowrap text-xs text-muted-foreground"><Tick value={o('jenkins.picked', { n: picked.length, total: props.choices.length })} /></span>
        {/* 全选 takes what the search shows, as Jenkins' filter narrows the boxes one ticks. */}
        <button type="button" className="text-xs text-muted-foreground underline underline-offset-[3px] hover:text-foreground disabled:opacity-40" disabled={shown.every((c) => picked.includes(c))} onClick={() => set([...picked, ...shown.filter((c) => !picked.includes(c))])}>{o('jenkins.pick_all')}</button>
        <button type="button" className="text-xs text-muted-foreground underline underline-offset-[3px] hover:text-foreground disabled:opacity-40" disabled={picked.length === 0} onClick={() => set([])}>{o('jenkins.pick_none')}</button>
      </div>
      {picked.length > 0 && (
        <div className="flex flex-wrap gap-1.5 px-2 pt-2">
          {picked.map((v) => (
            <span key={v} className={cn(!quiet.has(v) && 'pg-item-new', 'inline-flex items-center gap-1 rounded-round bg-primary/15 py-px pl-2.5 pr-1 font-mono text-xs')}>{label(v)}
              <button type="button" aria-label={o('jenkins.unpick', { v })} className="px-1 text-muted-foreground hover:text-foreground" onClick={() => set(picked.filter((p) => p !== v))}>×</button>
            </span>
          ))}
        </div>
      )}
      <div className="grid max-h-[156px] grid-cols-3 gap-x-2 overflow-y-auto px-2 py-1.5 max-sm:grid-cols-2" role="group" aria-label={props.name}>
        {shown.length === 0 ? <p className={cn(noneIn.on && 'pg-swap-in', 'col-span-full py-1.5 text-xs text-muted-foreground')} onAnimationEnd={noneIn.end}>{o('jenkins.no_choice')}</p> : shown.map((c) => (
          <label key={c} className="flex min-w-0 cursor-pointer items-center gap-2 py-1 font-mono text-[12.5px]">
            <input type="checkbox" className="h-3.5 w-3.5 shrink-0 accent-[var(--color-primary)]" checked={picked.includes(c)} onChange={(event) => set(event.target.checked ? [...picked, c] : picked.filter((p) => p !== c))} />
            <span className="truncate" title={label(c)}>{label(c)}</span>
          </label>
        ))}
      </div>
    </div>
  )
}

/** A value against a list read again: picks and a choice the list no longer has let go; a hidden one is Jenkins'. */
function settle(p: JenkinsParam, value: string): string {
  const c = controlOf(p)
  if (c === 'hidden') return p.default ?? ''
  if (c === 'checklist') return value.split(',').map((v) => v.trim()).filter((v) => p.choices.includes(v)).join(',')
  if (c === 'select' && !p.choices.includes(value)) return p.default ?? p.choices[0] ?? ''
  return value
}

/** A rerun's values against its lists: a pick or a choice no longer offered lets go (an empty value stays), each said;
 *  so does a switch's value that is not true or false (Jenkins would read it as false). */
function letGo(params: JenkinsParam[], now: Record<string, string>): { values: Record<string, string>; gone: string[] } {
  const values = { ...now }
  const gone: string[] = []
  for (const p of params) {
    const c = controlOf(p)
    const was = now[p.name] ?? ''
    if (c === 'toggle' && was !== 'true' && was !== 'false') {
      values[p.name] = p.default === 'true' ? 'true' : 'false'
      gone.push(`${p.name}: ${was}`)
      continue
    }
    if ((c !== 'select' && c !== 'checklist') || was === '') continue
    values[p.name] = settle(p, was)
    const lost = c === 'checklist' ? was.split(',').map((v) => v.trim()).filter((v) => v !== '' && !p.choices.includes(v)) : values[p.name] === was ? [] : [was]
    gone.push(...lost.map((v) => `${p.name}: ${v}`))
  }
  return { values, gone }
}

/** `onDone` when Jenkins took the build (the form then closes itself, fading out); `onClose` once it is gone. `from`: a
 *  rerun of that build (its values as Jenkins gave them back), the form opened with them (`start`) and sent as one;
 *  `rows`, the popup's check (none when it did not finish). */
export function TriggerDialog(props: { job: string; detail: JenkinsJobDetail; start: Record<string, string>; onClose(): void; onDone(used: Record<string, string>, queueId: number | null): void; /** Above the form: why it opened and what it will do (an AI triage's 重跑 Jenkins draft). */ lead?: ReactNode; from?: { build: number; values: Record<string, string>; rows: JenkinsRerunRow[] }; /** Focus goes back there as it closes (the rerun popup it took the place of had it). */ opener?: HTMLElement | null }): ReactElement {
  const { from } = props
  // From 「要先改」: a value that blocked the rerun (required and empty, over 64 KiB) is red until fixed, and the first
  // such field takes the focus and is scrolled into view.
  const blocked = (from?.rows ?? []).filter((r) => r.state === 'required' || r.state === 'too_big')
  const [firstBlocked] = useState(() => blocked[0]?.name)
  const needsPage = needsChoices(props.detail)
  // The lists for the values the form opens with, as last read: shown at once while they are read again.
  const [first] = useState(() => (needsPage ? readChoices(props.job, choiceValues(props.detail.parameters, props.start)).last : undefined))
  /** The Active Choices defaults an answer opens the form with: a field it opened empty (a rerun: one that build did
   *  not have, its empty values staying empty), and the hidden ones. */
  const openedWith = (answer: JenkinsJobDetail): Record<string, string> =>
    Object.fromEntries(answer.parameters.filter((p) => isActiveChoice(p.kind) && (controlOf(p) === 'hidden' || (from ? !(p.name in from.values) : !props.start[p.name]))).map((p) => [p.name, p.default ?? '']))
  // What the form opened with (the defaults, or a re-run's build): changed fields are marked against it.
  const [start, setStart] = useState(() => (first ? { ...props.start, ...openedWith(first) } : props.start))
  // A rerun's pick its list no longer has is taken off as the form opens, and said (as 刷新 does).
  const [opening] = useState(() => (from ? letGo(first?.parameters ?? props.detail.parameters, start) : null))
  const [values, setValues] = useState(opening?.values ?? start)
  useEffect(() => { if (opening?.gone.length) notify('info', o('jenkins.form_gone', { picks: opening.gone.join('，') })) }, [opening])
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const [tried, setTried] = useState(false)
  // The button pressed: a moving light while Jenkins answers, a shake when it refused.
  const look = useSettle(busy, failed)
  const { leaving, close } = useClosing(props.onClose)
  const panel = useRef<HTMLElement>(null)
  useModalFocus(panel, close, props.opener)
  // After the trap's own first focus (×), and after the popup this form replaced gave focus back on its way out.
  useEffect(() => {
    if (!firstBlocked) return
    const field = document.getElementById(`jenkins-param-input-${firstBlocked}`)
    field?.focus()
    field?.scrollIntoView?.({ block: 'nearest' })
  }, [firstBlocked])
  const [params, setParams] = useState(first?.parameters ?? props.detail.parameters)
  const [reading, setReading] = useState(needsPage && !first)
  // Lists being read again because a parameter they depend on changed.
  const [rereading, setRereading] = useState<string[]>([])
  const sites = useSites().sites
  const sent = (now: Record<string, string>): Record<string, string> =>
    Object.fromEntries(params.filter((p) => controlOf(p) !== 'password').map((p) => [p.name, now[p.name] ?? '']))
  // A changed parameter some list depends on: those lists are read again. A change stays pending until a read that
  // carries it has answered; a newer read supersedes an older one (its answer is dropped), never an unrelated edit.
  const before = useRef(values)
  const pending = useRef(new Set<string>())
  const latest = useRef(0)
  // The Active Choices defaults the form now shows (from `first`, then each answer).
  const shown = useRef(first ? openedWith(first) : {})
  // Active Choices lists, defaults and hidden values, read once when the form opens (usually answered already, read
  // when the job was opened): a field the form opened empty takes the default Jenkins' form shows.
  useEffect(() => {
    if (!needsPage) return
    let stopped = false
    // A re-run opens with that build's values: the lists are read for them (an empty one: the list's own default).
    readChoices(props.job, choiceValues(props.detail.parameters, props.start)).read.then((fresh) => {
      if (stopped) return
      setParams(fresh.parameters)
      const opened = openedWith(fresh)
      const was = shown.current
      shown.current = opened
      setStart((now) => ({ ...now, ...opened }))
      // Typed into while it was read: what was typed stays.
      const untouched = (p: JenkinsParam, now: Record<string, string>): boolean => controlOf(p) === 'hidden' || (now[p.name] ?? '') === (was[p.name] ?? props.start[p.name] ?? '')
      setValues((now) => {
        const next = { ...now, ...Object.fromEntries(fresh.parameters.filter((p) => p.name in opened && untouched(p, now)).map((p) => [p.name, opened[p.name]!])) }
        // The lists in this answer were read with these defaults already: filling them in is not a change to read again for.
        before.current = next
        return next
      })
    }).catch(() => undefined).finally(() => { if (!stopped) setReading(false) })
    return () => { stopped = true }
  }, [props.job, needsPage])
  useEffect(() => {
    for (const name of Object.keys(values)) if (values[name] !== before.current[name]) pending.current.add(name)
    before.current = values
    if (reading) return
    const names = params.filter((p) => p.referenced?.some((r) => pending.current.has(r))).map((p) => p.name)
    // Nothing depends on what changed (a change some list depends on keeps `names` non-empty until its read answers).
    if (names.length === 0) { pending.current.clear(); return }
    const timer = setTimeout(() => {
      const carried = [...pending.current]
      const id = ++latest.current
      const land = (fresh: JenkinsJobDetail): void => {
        for (const name of carried) pending.current.delete(name)
        const again = fresh.parameters.filter((p) => names.includes(p.name))
        setParams((now) => now.map((p) => again.find((one) => one.name === p.name) ?? p))
        setValues((now) => ({ ...now, ...Object.fromEntries(again.map((p) => [p.name, settle(p, now[p.name] ?? '')])) }))
      }
      // These values read before: their lists show at once, and change only if the read again finds them changed.
      const { last, read } = readChoices(props.job, sent(values))
      if (last) land(last)
      else setRereading(names)
      read.then((fresh) => { if (id === latest.current) land(fresh) }).catch(() => undefined).finally(() => { if (id === latest.current) setRereading([]) })
    }, 300)
    return () => clearTimeout(timer)
  }, [values, reading])
  const set = (name: string, value: string): void => setValues((now) => ({ ...now, [name]: value }))
  // 刷新: the parameters and every list read again from Jenkins for what the form holds now. What was typed or ticked
  // stays; a pick the fresh list no longer has is taken off and said (never dropped silently). Gives whether it was read.
  const refresh = (): Promise<boolean> => {
    const asked = values
    const read = params.some((p) => isActiveChoice(p.kind)) ? readChoices(props.job, sent(asked), true).read : jenkinsBuilds(props.job, { limit: 1 })
    return read.then((fresh) => {
      setParams(fresh.parameters)
      const gone: string[] = []
      setValues((now) => {
        const next = { ...now }
        for (const p of fresh.parameters) {
          const was = now[p.name]
          if (was === undefined) { next[p.name] = p.default ?? ''; continue }
          const kept = settle(p, was)
          const c = controlOf(p)
          if (c === 'checklist') gone.push(...was.split(',').map((v) => v.trim()).filter((v) => v !== '' && !p.choices.includes(v)).map((v) => `${p.name}: ${v}`))
          else if (c === 'select' && was !== '' && kept !== was) gone.push(`${p.name}: ${was}`)
          next[p.name] = kept
        }
        // Read for these values already: filling them in is not a change to read again for.
        before.current = next
        return next
      })
      if (gone.length > 0) notify('info', o('jenkins.form_gone', { picks: gone.join('，') }))
      return true
    }, (failure: unknown) => { notify('error', errorText(failure)); return false })
  }
  const missing = params.filter((p) => p.required && !(values[p.name] ?? '').trim()).map((p) => p.name)
  const unfixed = (name: string): JenkinsRerunRow | undefined => blocked.find((r) => r.name === name && (r.state === 'required'
    ? !(values[name] ?? '').trim() : new TextEncoder().encode(values[name] ?? '').length > 64 * 1024))
  const submit = (): void => {
    // Once: Enter in a field must not queue a second build while the first is asked for, or as the form fades out.
    if (busy || leaving) return
    setTried(true)
    if (missing.length > 0) { setFailed(true); return }
    setBusy(true); setFailed(false)
    // An empty password, or a list that could not be read left empty, is left out: Jenkins then uses its own default
    // (as its form sends it), never an empty value in its place. A rerun sends only what differs from what the form
    // opened with (a field marked 「#N 是 …」, a default changed) and a password typed: Rust copies the rest from that
    // build as the popup's check did, and works the hidden ones out again (never sent).
    const sends = (p: JenkinsParam): boolean => {
      const c = controlOf(p)
      if (from) return c === 'password' ? !!values[p.name] : c !== 'hidden' && (values[p.name] ?? '') !== (start[p.name] ?? '')
      return !((c === 'password' || c === 'unknown') && !values[p.name])
    }
    const used = Object.fromEntries(params.filter(sends).map((p) => [p.name, values[p.name] ?? '']))
    jenkinsTrigger(props.job, used, { fromBuild: from?.build }).then((result) => {
      notify('success', from ? rerunQueued(from.build, from.rows, result, Object.keys(used))
        : result.queueId === null ? o('jenkins.queued') : o('jenkins.queued_n', { n: result.queueId }))
      props.onDone(used, result.queueId)
      close()
    }).catch((failure) => { setFailed(true); notify('error', errorText(failure)) }).finally(() => setBusy(false))
  }
  const last = props.detail.builds[0]
  const lastValues = props.detail.lastParameters
  const fillLast = (): void => setValues((now) => ({ ...now, ...Object.fromEntries(params.filter((p) => !['password', 'hidden'].includes(controlOf(p)) && p.name in lastValues).map((p) => [p.name, lastValues[p.name]!])) }))
  const changed = params.some((p) => controlOf(p) !== 'password' && (values[p.name] ?? '') !== (start[p.name] ?? ''))
  // The lists the form waited for: their fields arrive when the read answers.
  const waitedFor = (p: JenkinsParam): boolean => needsPage && controlOf(props.detail.parameters.find((one) => one.name === p.name) ?? p) === 'unknown'
  const job = props.job.split('/').pop() ?? props.job
  const title = from ? o('jenkins.rerun_form_title', { n: from.build, job }) : o('jenkins.ask_build', { job })
  // A changed field says what it opened with: a rerun's, what that build had.
  const wasText = (name: string, was: string): string => (from && name in from.values
    ? (was ? o('jenkins.rerun_was', { n: from.build, v: was }) : o('jenkins.rerun_was_empty', { n: from.build }))
    : was ? o('jenkins.was', { v: was }) : o('jenkins.was_empty'))
  return (
    // Jenkins' main form opens as every Ops form does, a sheet that rises and settles (the kit's small confirmation
    // only lifts a little); the sheet and its scrim fade out as it closes (never the frame: it scrolls a tall form),
    // and on the way out no key or click reaches any of it.
    <div inert={leaving} className="fixed inset-0 z-50 grid place-items-center overflow-auto p-4" data-leaving={leaving}>
      <div className={cn('pg-scrim-in absolute inset-0 bg-[var(--pg-scrim)]', leaving && 'pg-leave')} onClick={close} aria-hidden="true" />
      <section ref={panel} role="dialog" data-state="open" data-pg-popup="" aria-modal="true" aria-label={title} className={cn('pg-sheet-in relative flex w-full max-w-[760px] flex-col rounded-popup border border-border bg-card shadow-[var(--pg-shadow-popup)]', leaving && 'pg-leave')}>
        <header className="flex items-center gap-3 border-b border-border px-4 py-2.5">
          <h3 className="min-w-0 flex-1 truncate text-base font-semibold">{title}</h3>
          <RefreshButton label testId="jenkins-form-refresh" onClick={refresh} busy={reading} />
          <button type="button" data-pg-close="" aria-label={t('common.closeNamed', { name: title })} onClick={close} className={ICON_BUTTON}><X className="h-4 w-4" /></button>
        </header>
        <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto px-4 py-3 text-sm">
          {from && <p className="text-xs text-muted-foreground" data-testid="jenkins-rerun-form-lead">{o('jenkins.rerun_form_lead', { n: from.build })}</p>}
          {props.lead}
          <form className="grid grid-cols-2 gap-x-4 gap-y-3.5 max-sm:grid-cols-1" onSubmit={(event) => { event.preventDefault(); submit() }} data-testid="jenkins-params">
            {props.detail.parameters.length === 0 && <p className="col-span-full -mt-1 text-xs text-muted-foreground">{o('jenkins.no_params')}</p>}
            {!from && last && Object.keys(lastValues).length > 0 && (
              <div className="col-span-full -mt-1 flex">
                <button type="button" className="text-xs text-muted-foreground underline underline-offset-[3px] hover:text-foreground" onClick={fillLast} data-testid="jenkins-fill-last">{o('jenkins.fill_last', { n: last.number })}</button>
              </div>
            )}
            {params.map((p) => {
              const c = controlOf(p)
              if (c === 'hidden') return null
              const value = values[p.name] ?? ''
              const was = start[p.name] ?? ''
              const differs = c !== 'password' && value !== was
              // Being read: it waits in the shape it will have, in the same cell.
              const loading = (c === 'unknown' && reading) || rereading.includes(p.name)
              const shape = c === 'unknown' && reading ? shapeOf(props.job, p) : c
              if (loading && shape === 'hidden') return null
              const wide = shape === 'checklist' || (c === 'unknown' && !reading) || value.length > 40 || p.multiline
              const id = `jenkins-param-input-${p.name}`
              const bad = unfixed(p.name)
              const red = (tried && missing.includes(p.name)) || bad !== undefined
              const options = p.choices.map((choice, i) => ({ value: choice, label: p.labels?.[i] || choice }))
              const control = c === 'checklist' ? <ChecklistField name={p.name} choices={p.choices} labels={p.labels} emptyText={p.emptyText} value={value} onChange={(v) => set(p.name, v)} />
                : c === 'select' && options.length === 0 ? <p className="py-2 text-xs text-muted-foreground">{p.emptyText ?? o('jenkins.no_choice')}</p>
                  : c === 'select' ? <FilterSelect label={p.name} value={value} searchLabel={options.length > 8 ? o('jenkins.find_choice', { name: p.name }) : undefined} className={cn('h-[34px] w-full', differs && 'ring-1 ring-primary')} onChange={(v) => set(p.name, v)} options={options} />
                    : c === 'toggle' ? (
                      <label className="inline-flex cursor-pointer items-center gap-2 py-1 text-sm">
                        <input type="checkbox" role="switch" aria-label={p.name} className="peer sr-only" checked={value === 'true'} onChange={(event) => set(p.name, String(event.target.checked))} />
                        <span aria-hidden="true" className="relative h-[18px] w-[30px] rounded-round bg-input transition-colors after:absolute after:left-0.5 after:top-0.5 after:h-3.5 after:w-3.5 after:rounded-round after:bg-white after:transition-transform peer-checked:bg-primary peer-checked:after:translate-x-3 peer-focus-visible:ring-2 peer-focus-visible:ring-ring" />
                        {value === 'true' ? o('jenkins.on') : o('jenkins.off')}
                      </label>)
                      // Several lines: an <input> would drop the line breaks (the value's own).
                      : c === 'text' && p.multiline ? <textarea id={id} rows={Math.min(8, Math.max(3, value.split('\n').length))} spellCheck={false} value={value} aria-required={p.required || undefined} aria-invalid={red || undefined} onChange={(event) => set(p.name, event.target.value)}
                        className={cn(INPUT, 'h-auto resize-y rounded-control py-1.5 font-mono text-[12.5px]', differs && 'border-primary ring-1 ring-primary', red && 'border-destructive')} />
                      : <input id={id} className={cn(INPUT, 'rounded-control font-mono text-[12.5px]', differs && 'border-primary ring-1 ring-primary', red && 'border-destructive')} type={c === 'password' ? 'password' : 'text'} autoComplete="off" spellCheck={false} value={value}
                        aria-required={p.required || undefined} aria-invalid={red || undefined} list={/site/i.test(p.name) ? 'jenkins-sites' : undefined} onChange={(event) => set(p.name, event.target.value)} />
              return (
                <div key={p.name} className={cn('flex min-w-0 flex-col gap-1', wide && 'col-span-full')} data-testid={`jenkins-param-${p.name}`}>
                  <label htmlFor={id} className="font-mono text-xs font-medium text-muted-foreground">{p.name}{p.required && <span className="ml-1.5 font-sans text-[11px] text-[var(--pg-ly-warn-ink)]">{o('jenkins.required')}</span>}</label>
                  {loading ? <ChoicesSkeleton name={p.name} shape={shape} />
                    // A fade only: a choice list opens out of this field, and nothing in motion may hold it.
                    : waitedFor(p) ? <div className="pg-message-in min-w-0">{control}</div> : control}
                  {differs && <span className="pg-message-in text-[11.5px] text-[var(--pg-ly-accent-ink)]">{wasText(p.name, was)}</span>}
                  {c === 'unknown' && !reading && <span className="pg-message-in text-[11.5px] text-warning">{o('jenkins.choices_missing', { why: whyText(p.choicesWhy) })}</span>}
                  {tried && missing.includes(p.name) ? <span className="pg-message-in text-[11.5px] text-[var(--pg-ly-bad-ink)]">{o('jenkins.required_empty')}</span>
                    : bad && from && <span className="pg-message-in text-[11.5px] text-[var(--pg-ly-bad-ink)]" data-testid={`jenkins-param-blocked-${p.name}`}>{whyRerun(bad, from.build)}</span>}
                  {c === 'password' && <span className="text-[11.5px] text-muted-foreground">{from ? o('jenkins.rerun_password_note', { n: from.build }) : o('jenkins.password_note')}</span>}
                  {p.description && <span className="text-[11.5px] leading-snug text-muted-foreground">{p.description}</span>}
                </div>
              )
            })}
            <datalist id="jenkins-sites">{sites.map((site) => <option key={site.key} value={site.key} />)}</datalist>
          </form>
        </div>
        <footer className="flex flex-wrap justify-end gap-2 border-t border-border px-4 py-2.5">
          <button type="button" className="mr-auto text-xs text-muted-foreground underline underline-offset-[3px] hover:text-foreground disabled:opacity-40" disabled={!changed} onClick={() => setValues(start)} data-testid="jenkins-reset">{from ? o('jenkins.rerun_reset', { n: from.build }) : o('jenkins.reset')}</button>
          <button type="button" className={TEXT_BUTTON} onClick={close}>{o('common.cancel')}</button>
          <button type="button" className={cn(PRIMARY_BUTTON, look)} disabled={busy} onClick={submit} data-testid="jenkins-trigger-confirm">{o('jenkins.start_build')}</button>
        </footer>
      </section>
    </div>
  )
}

/** How the rerun popup says a parameter: as it was; amber, it differs this time (or goes unchecked); grey, it is left
 *  out; red, it must be fixed first (the rerun cannot start). The summary counts the grey ones as differing too, and
 *  the unchecked ones on their own. */
type RowTone = 'same' | 'diff' | 'out' | 'bad'
const ROW_TONE: Record<JenkinsRerunState, RowTone> = {
  same: 'same', override: 'diff', added: 'diff', added_unknown: 'diff', hidden: 'diff', unread: 'diff',
  removed: 'out', password: 'out', lost: 'out', stale: 'bad', file: 'bad', required: 'bad', too_big: 'bad',
}
// The inks keep small text readable on the card in both themes (the plain status colours are too light for it).
const TONE_TEXT = { same: '', diff: 'text-[var(--pg-ly-warn-ink)]', out: 'text-muted-foreground', bad: 'text-[var(--pg-ly-bad-ink)]' }
const WHY_RERUN: Partial<Record<JenkinsRerunState, Parameters<typeof o>[0]>> = {
  password: 'jenkins.rerun_why_password', added: 'jenkins.rerun_why_added', added_unknown: 'jenkins.rerun_why_added_unknown', removed: 'jenkins.rerun_why_removed',
  hidden: 'jenkins.rerun_why_hidden', unread: 'jenkins.rerun_why_unread', lost: 'jenkins.rerun_why_lost', stale: 'jenkins.rerun_why_stale',
  file: 'jenkins.rerun_why_file', required: 'jenkins.rerun_why_required', too_big: 'jenkins.rerun_why_too_big',
}
/** Why a row is not sent as it was (none for one that is). */
function whyRerun(row: JenkinsRerunRow, n: number): string | null {
  const key = row.state === 'hidden' && row.send === undefined ? 'jenkins.rerun_why_hidden_later' : WHY_RERUN[row.state]
  return key ? o(key, { n, v: row.state === 'stale' ? (row.gone ?? []).join('，') : row.send || o('jenkins.empty_value'), why: whyText(row.why) }) : null
}

/** A value as the rerun popup shows it: （空）, 开 / 关, picks as chips (the ones no longer offered struck), a long one
 *  folded to three lines (pressed, whole). */
function ParamValue(props: { value: string; param?: JenkinsParam; gone?: string[] }): ReactElement {
  const [whole, setWhole] = useState(false)
  const { value } = props
  const c = props.param ? controlOf(props.param) : 'text'
  if (value === '') return <span className="font-sans text-muted-foreground">{o('jenkins.empty_value')}</span>
  // A toggle's own value only: one it cannot take (a stale pick) is shown as it is, struck.
  if (c === 'toggle' && (value === 'true' || value === 'false')) {
    const on = value === 'true'
    return (
      <span className={cn('inline-flex items-center gap-1.5 rounded-round px-2 font-sans text-xs font-semibold leading-5', on ? 'bg-[var(--pg-ly-ok-soft)] text-[var(--pg-ly-ok-ink)]' : 'bg-[var(--pg-ly-well)] text-muted-foreground')}>
        <span className="h-1.5 w-1.5 rounded-round bg-current" aria-hidden="true" />{on ? o('jenkins.on') : o('jenkins.off')}
      </span>
    )
  }
  if (c === 'checklist' || (props.gone?.length ?? 0) > 0) {
    return (
      <span className="inline-flex flex-wrap gap-1.5 align-top">
        {value.split(',').map((v) => v.trim()).filter(Boolean).map((v) => <span key={v} className={cn('rounded-tip bg-[var(--pg-ly-well)] px-2 text-xs leading-[18px]', props.gone?.includes(v) && 'text-[var(--pg-ly-bad-ink)] line-through')}>{v}</span>)}
      </span>
    )
  }
  if (value.includes('\n') || value.length > 160) {
    return <button type="button" aria-expanded={whole} onClick={() => setWhole(!whole)} className={cn('block w-full whitespace-pre-wrap break-all text-left', !whole && 'line-clamp-3')}>{value}</button>
  }
  return <span className="break-all">{value}</span>
}

/** The toast a started rerun gets. What its answer says differs from #N or was not copied is held against the rows the
 *  popup showed (`shown`, none when its check did not finish), the names the form changed (`given`) aside: the ones
 *  that do not match are named. A hidden or password value comes back masked, so only its state is compared. */
function rerunQueued(n: number, shown: JenkinsRerunRow[], result: { changed?: JenkinsRerunSent[]; notCopied?: JenkinsRerunSent[] }, given: string[] = []): string {
  const said = [...(result.changed ?? []), ...(result.notCopied ?? [])]
  const listed = shown.filter((r) => ROW_TONE[r.state] === 'out' || (ROW_TONE[r.state] === 'diff' && r.state !== 'unread'))
  const names = [...new Set([...said, ...listed].map((r) => r.name))].filter((name) => !given.includes(name))
  const off = shown.length === 0 ? [] : names.filter((name) => {
    const answer = said.find((r) => r.name === name)
    const row = shown.find((r) => r.name === name)
    if (!answer || !row || answer.state !== row.state) return true
    return answer.state !== 'hidden' && answer.state !== 'password' && (answer.sent ?? answer.old) !== (row.send ?? row.old)
  })
  if (off.length > 0) return o('jenkins.rerun_queued_differs', { n, list: off.join('，') })
  const k = result.changed?.filter((r) => r.state === 'override').length ?? 0
  return k > 0 ? o('jenkins.rerun_queued_changed', { n, k }) : o('jenkins.rerun_queued', { n })
}

/** Before the check answers: what the build ran with, in the job's order (its passwords said as such), then the rest. */
function ranWith(detail: JenkinsJobDetail, build: JenkinsBuild): JenkinsRerunRow[] {
  const rows: JenkinsRerunRow[] = detail.parameters.filter((p) => p.name in build.parameters || controlOf(p) === 'password')
    .map((p) => (controlOf(p) === 'password' ? { name: p.name, state: 'password' } : { name: p.name, state: 'same', old: build.parameters[p.name] }))
  return [...rows, ...Object.entries(build.parameters).filter(([name]) => !rows.some((r) => r.name === name)).map(([name, old]): JenkinsRerunRow => ({ name, state: 'same', old }))]
}

/**
 * 用同样参数再跑: build #N run again with the values it ran with. It opens at once with them while Rust checks them
 * against the job as it is now (the same check `jenkins_trigger` makes as it starts); 开始 sends the build's number
 * (Rust copies the values itself) and the values it showed for what Jenkins fills in, 先改一下 opens the build form
 * filled with that build's values. A centred
 * popup that fades out as it closes; a job without parameters is simply built once more.
 */
export function RerunDialog(props: { job: string; build: JenkinsBuild; detail: JenkinsJobDetail; /** The build's page on Jenkins. */ href?: string | null
  /** Above the popup's words, and the form's (an AI triage's 重跑 Jenkins draft). */ lead?: ReactNode; onClose(): void; onDone(queueId: number | null): void }): ReactElement {
  const n = props.build.number
  const job = props.job.split('/').pop() ?? props.job
  // What opened the popup: the form 先改一下 opens gives focus back to it too.
  const [opener] = useState(() => (typeof document === 'undefined' ? null : document.activeElement as HTMLElement | null))
  // Nothing to copy: the job takes no parameters, and the build had none.
  const plain = props.detail.parameters.length === 0 && Object.keys(props.build.parameters).length === 0
  const [check, setCheck] = useState<{ state: 'checking' } | { state: 'done'; detail: JenkinsJobDetail; rerun: JenkinsRerun } | { state: 'failed'; error: unknown }>({ state: 'checking' })
  const [tries, setTries] = useState(0)
  useEffect(() => {
    if (plain) return
    let stopped = false
    setCheck({ state: 'checking' })
    jenkinsBuilds(props.job, { limit: 1, rerunOf: n }).then(
      (detail) => { if (!stopped) setCheck({ state: 'done', detail, rerun: detail.rerun ?? { fromBuild: n, blocked: false, rows: [] } }) },
      (error: unknown) => { if (!stopped) setCheck({ state: 'failed', error }) })
    return () => { stopped = true }
  }, [props.job, n, plain, tries])
  // 开始 refused because the job changed meanwhile (RERUN_BLOCKED): the rows Rust checked again replace the shown ones;
  // a value Jenkins fills in or a password (masked there, never blocking) keeps what the popup read.
  const [late, setLate] = useState<JenkinsRerunRow[] | null>(null)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<unknown>(null)
  const look = useSettle(busy, failure !== null)
  const { leaving, close } = useClosing(props.onClose)
  // 先改一下: the popup fades out and the form opens on the job as the check read it (else as the page read it).
  const [form, setForm] = useState<JenkinsJobDetail | null>(null)
  const formDetail = check.state === 'done' ? check.detail : props.detail
  const toForm = useClosing(() => setForm(formDetail))
  const checked = plain || check.state === 'done'
  const paramOf = (name: string): JenkinsParam | undefined => formDetail.parameters.find((p) => p.name === name)
  // Jenkins fills it in: `hidden`, or `same` when Rust found it worked out as #N had it.
  const filledIn = (r: JenkinsRerunRow): boolean => paramOf(r.name)?.control === 'hidden'
  const shown = check.state === 'done' ? check.rerun.rows : ranWith(props.detail, props.build)
  const rows = late ? late.map((r) => (r.state === 'hidden' || r.state === 'password' || filledIn(r) ? shown.find((one) => one.name === r.name) ?? r : r)) : shown
  const tones = rows.map((r) => ROW_TONE[r.state])
  const bad = tones.filter((t) => t === 'bad').length
  // Sent as it was, its list unread: counted on its own (the answer's `unchecked`).
  const unchecked = rows.filter((r) => r.state === 'unread').length
  const differ = tones.filter((t) => t === 'diff' || t === 'out').length - unchecked
  const file = rows.some((r) => r.state === 'file')
  const ready = checked && bad === 0
  // A table taller than its box says so at its foot until it is scrolled to the end (as the AI's confirm card does).
  const table = useRef<HTMLDivElement>(null)
  const [below, setBelow] = useState(false)
  const measure = useCallback((): void => {
    const el = table.current
    setBelow(el !== null && el.scrollTop + el.clientHeight < el.scrollHeight - 4)
  }, [])
  useEffect(() => {
    measure()
    if (typeof ResizeObserver === 'undefined' || !table.current) return
    const observer = new ResizeObserver(measure)
    observer.observe(table.current)
    return () => observer.disconnect()
  }, [measure, rows.length, checked])
  const go = (): void => {
    if (busy || leaving || !ready) return
    setBusy(true); setFailure(null)
    // The values shown for what Jenkins fills in: worked out otherwise as 开始 is pressed, nothing starts (RERUN_CHANGED).
    const hidden: Record<string, string> = Object.fromEntries(rows.filter((r) => filledIn(r) && r.send !== undefined).map((r) => [r.name, r.send!]))
    jenkinsTrigger(props.job, {}, { fromBuild: n, shown: hidden }).then((result) => {
      notify('success', rerunQueued(n, check.state === 'done' ? rows : [], result))
      props.onDone(result.queueId)
      close()
    }, (error: unknown) => {
      // Its `details.rows`: every row, as Rust checked them again.
      if (errorCode(error) === 'RERUN_BLOCKED') setLate((error as { details?: { rows?: JenkinsRerunRow[] } }).details?.rows ?? null)
      // The popup checks again, so the new value is what it shows (its note says why nothing started).
      if (errorCode(error) === 'RERUN_CHANGED') { setLate(null); setTries((k) => k + 1) }
      setFailure(error)
    }).finally(() => setBusy(false))
  }
  if (form) {
    // Every value as that build had it: a password empty (Jenkins never gives one back), a hidden one as Jenkins works it out.
    const start = Object.fromEntries(form.parameters.map((p) => {
      const c = controlOf(p)
      return [p.name, c === 'password' ? '' : c !== 'hidden' && p.name in props.build.parameters ? props.build.parameters[p.name]! : p.default ?? '']
    }))
    // Jenkins no longer has #N: nothing to copy from, so the form is a plain build of those values (no 照 #N 重跑).
    const gone = check.state === 'failed' && errorCode(check.error) === 'NOT_FOUND'
    return <TriggerDialog job={props.job} detail={form} start={start} from={gone ? undefined : { build: n, values: props.build.parameters, rows: check.state === 'done' ? rows : [] }} lead={props.lead} opener={opener} onClose={props.onClose} onDone={(_, queueId) => props.onDone(queueId)} />
  }
  const [head, ...tail] = o('jenkins.rerun_lead', { n, job }).split(job)
  const summary = plain ? null
    : check.state === 'checking' ? o('jenkins.rerun_checking')
      : check.state === 'failed' ? o('jenkins.rerun_check_failed')
        : differ + unchecked + bad === 0 ? o('jenkins.rerun_all_same') : null
  return (
    <Leaving leaving={leaving || toForm.leaving}>
      <ConfirmDialog wide popup title={plain ? o('jenkins.rerun_title_plain') : o('jenkins.rerun_title', { n })} onClose={close}
        footer={<>
          {!plain && <button type="button" className={cn(TEXT_BUTTON, 'mr-auto')} disabled={file} onClick={() => { if (!leaving) toForm.close() }} data-testid="jenkins-rerun-edit">{o('jenkins.rerun_edit')}</button>}
          <button type="button" className={TEXT_BUTTON} onClick={close}>{o('common.cancel')}</button>
          <button type="button" className={cn(PRIMARY_BUTTON, look)} disabled={!ready || busy} onClick={go} data-testid="jenkins-rerun-start">{o('jenkins.rerun_start')}</button>
        </>}>
        <div className="flex min-h-0 flex-col gap-2.5" data-testid="jenkins-rerun-dialog">
          {props.lead}
          {plain ? <p>{o('jenkins.rerun_no_params', { job })}</p> : <p>{head}<b className="font-semibold" title={props.job}>{job}</b>{tail.join(job)}</p>}
          {!plain && (
            <div className={cn('flex min-h-9 flex-wrap items-center gap-1.5 rounded-control bg-[var(--pg-ly-well)] px-3 py-[7px]', check.state === 'checking' && 'pg-working relative overflow-hidden')} data-testid="jenkins-rerun-summary">
              <span key={check.state} className={cn('inline-flex flex-wrap items-center gap-1.5', check.state !== 'checking' && 'pg-swap-in')}>
                {summary === null
                  ? [rows.length - differ - unchecked - bad > 0 && <span key="same">{o('jenkins.rerun_sum_same', { n: rows.length - differ - unchecked - bad })}</span>,
                    differ > 0 && <span key="diff" className="font-semibold text-[var(--pg-ly-warn-ink)]">{o('jenkins.rerun_sum_diff', { n: differ })}</span>,
                    unchecked > 0 && <span key="unchecked" className="font-semibold text-[var(--pg-ly-warn-ink)]">{o('jenkins.rerun_sum_unchecked', { n: unchecked })}</span>,
                    bad > 0 && <span key="bad" className="font-semibold text-[var(--pg-ly-bad-ink)]">{o('jenkins.rerun_sum_bad', { n: bad })}</span>]
                    .filter(Boolean).flatMap((part, i) => (i === 0 ? [part] : [<span key={`s${i}`} className="text-muted-foreground">{' · '}</span>, part]))
                  : <>{check.state === 'done' && <CircleCheck className="h-4 w-4 text-success" aria-hidden="true" />}{summary}</>}
              </span>
            </div>
          )}
          {rows.length > 0 && (
            <div className="relative flex min-h-0 flex-col">
              <div ref={table} onScroll={measure} className="max-h-[60vh] min-h-0 overflow-auto rounded-control border border-border" data-testid="jenkins-rerun-table">
                {rows.map((r, i) => {
                  const tone = checked ? tones[i]! : 'same'
                  const why = tone === 'same' ? null : whyRerun(r, n)
                  const param = paramOf(r.name)
                  const special = r.state === 'password' ? o('jenkins.rerun_password_value') : r.state === 'file' ? o('jenkins.rerun_file_value')
                    : checked && (r.state === 'added_unknown' || r.state === 'lost') ? o('jenkins.rerun_jenkins_default') : null
                  const now = r.state === 'added' ? r.send ?? '' : r.old ?? ''
                  const moved = checked && (r.state === 'override' || (r.state === 'hidden' && r.send !== undefined && r.send !== (r.old ?? '')))
                  return (
                    <div key={r.name} data-testid="jenkins-rerun-param" data-name={r.name} data-state={checked ? r.state : 'checking'}
                      className={cn('grid grid-cols-[minmax(150px,34%)_minmax(0,1fr)] gap-x-4 border-t border-[var(--pg-ly-line-soft)] px-3 py-2 first:border-t-0 max-sm:grid-cols-1', tone === 'bad' && 'shadow-[inset_3px_0_0_var(--color-destructive)]')}>
                      <span className={cn('min-w-0 break-all font-mono text-xs leading-5 text-muted-foreground', r.state === 'removed' && 'line-through')}>{r.name}</span>
                      <span key={checked ? r.state : 'ran'} className={cn('min-w-0 font-mono text-[12.5px] leading-5', tone !== 'same' && 'pg-swap-in', r.state === 'removed' && 'text-muted-foreground line-through', tone === 'bad' && 'text-[var(--pg-ly-bad-ink)]')}>
                        {special !== null ? <span className="font-sans text-muted-foreground">{special}</span>
                          : moved ? <><ParamValue value={r.old ?? ''} param={param} /><span className="px-1.5 font-sans text-muted-foreground">{'→'}</span><ParamValue value={r.send ?? ''} param={param} /></>
                            : <ParamValue value={now} param={param} gone={r.gone} />}
                      </span>
                      {why && <span className={cn('pg-message-in col-start-2 mt-0.5 font-sans text-[11.5px] leading-normal max-sm:col-start-1', TONE_TEXT[tone])}>{why}</span>}
                    </div>
                  )
                })}
              </div>
              {below && (
                <div aria-hidden="true" className="pointer-events-none absolute inset-x-px bottom-px flex h-10 items-end justify-center rounded-control bg-gradient-to-t from-card to-transparent pb-1.5" data-testid="jenkins-rerun-more-below">
                  <span className="rounded-round border border-border bg-card px-2 text-[11px] leading-[18px] text-muted-foreground">{t('aiBridge.confirm.more_below')}</span>
                </div>
              )}
            </div>
          )}
          {bad > 0 && (file
            ? <div className="flex flex-wrap items-center gap-x-3"><p className="pg-message-in text-[12.5px] font-semibold text-[var(--pg-ly-bad-ink)]" data-testid="jenkins-rerun-blocked">{o('jenkins.rerun_file_blocked')}</p><OpenInBrowser href={props.href ?? null} label={o('jenkins.rerun_open_jenkins', { n })} /></div>
            : <p className="pg-message-in text-[12.5px] font-semibold text-[var(--pg-ly-bad-ink)]" data-testid="jenkins-rerun-blocked">{o('jenkins.rerun_blocked', { n: bad })}</p>)}
          {check.state === 'failed' && <ProblemNote error={check.error} testId="jenkins-rerun-problem" onRetry={errorCode(check.error) === 'NOT_FOUND' ? undefined : () => setTries((k) => k + 1)} />}
          {failure !== null && errorCode(failure) !== 'RERUN_BLOCKED' && <ProblemNote error={failure} testId="jenkins-rerun-failed" />}
        </div>
      </ConfirmDialog>
    </Leaving>
  )
}
