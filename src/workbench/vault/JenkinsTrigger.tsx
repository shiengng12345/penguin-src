// The build form (构建): a job's parameters as Jenkins' own build page shows them. It starts from each default, as
// Jenkins does (the last build's values only on request); Active Choices lists are read the way Jenkins' form reads
// them, and a list read again when a parameter it depends on changes.
import { useEffect, useRef, useState, type AnimationEvent, type ReactElement, type ReactNode } from 'react'
import { Search, X } from 'lucide-react'

import { FilterSelect, ICON_BUTTON, INPUT, PRIMARY_BUTTON, TEXT_BUTTON, notify, useModalFocus } from '../components/page'
import { cn } from '../features/workbench/cn'
import { t } from '../lib/i18n'
import { useSites } from '../sites/sitesApi'
import { errorText, jenkinsBuilds, jenkinsTrigger, type JenkinsJobDetail, type JenkinsParam } from './opsApi'
import { cached, keep, sharedRead } from './opsCache'
import { o } from './ops.strings'
import { useClosing, useSettle } from './motion'
import { usePaneShown } from './paneState'
import { Tick } from './parts'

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
export function readChoices(job: string, values: Record<string, string>): { last?: JenkinsJobDetail; read: Promise<JenkinsJobDetail> } {
  const good = (d: JenkinsJobDetail): boolean => !d.parameters.some((p) => isActiveChoice(p.kind) && controlOf(p) === 'unknown')
  return sharedRead(`jenkins:choices:${JSON.stringify([job, Object.entries(values).sort(([a], [b]) => a.localeCompare(b))])}`, CHOICES_FRESH_MS, CHOICES_KEEP_MS,
    () => jenkinsBuilds(job, { limit: 1, pageChoices: true, values }).then((d) => {
      if (good(d)) keep(shapeKey(job), Object.fromEntries(d.parameters.filter((p) => isActiveChoice(p.kind)).map((p) => [p.name, controlOf(p)])))
      return d
    }), good)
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

/** `onDone` when Jenkins took the build (the form then closes itself, fading out); `onClose` once it is gone. */
export function TriggerDialog(props: { job: string; detail: JenkinsJobDetail; start: Record<string, string>; onClose(): void; onDone(used: Record<string, string>): void; /** Above the form: why it opened and what it will do (an AI triage's 重跑 Jenkins draft). */ lead?: ReactNode }): ReactElement {
  const needsPage = needsChoices(props.detail)
  // The lists for the values the form opens with, as last read: shown at once while they are read again.
  const [first] = useState(() => (needsPage ? readChoices(props.job, choiceValues(props.detail.parameters, props.start)).last : undefined))
  /** The Active Choices defaults an answer opens the form with: a field it opened empty, and the hidden ones. */
  const openedWith = (answer: JenkinsJobDetail): Record<string, string> =>
    Object.fromEntries(answer.parameters.filter((p) => isActiveChoice(p.kind) && (controlOf(p) === 'hidden' || !props.start[p.name])).map((p) => [p.name, p.default ?? '']))
  // What the form opened with (the defaults, or a re-run's build): changed fields are marked against it.
  const [start, setStart] = useState(() => (first ? { ...props.start, ...openedWith(first) } : props.start))
  const [values, setValues] = useState(start)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const [tried, setTried] = useState(false)
  // The button pressed: a moving light while Jenkins answers, a shake when it refused.
  const look = useSettle(busy, failed)
  const { leaving, close } = useClosing(props.onClose)
  const panel = useRef<HTMLElement>(null)
  useModalFocus(panel, close)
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
  const missing = params.filter((p) => p.required && !(values[p.name] ?? '').trim()).map((p) => p.name)
  const submit = (): void => {
    // Once: Enter in a field must not queue a second build while the first is asked for, or as the form fades out.
    if (busy || leaving) return
    setTried(true)
    if (missing.length > 0) { setFailed(true); return }
    setBusy(true); setFailed(false)
    // An empty password, or a list that could not be read left empty, is left out: Jenkins then uses its own default
    // (as its form sends it), never an empty value in its place.
    const used = Object.fromEntries(params.filter((p) => !(['password', 'unknown'].includes(controlOf(p)) && !values[p.name])).map((p) => [p.name, values[p.name] ?? '']))
    jenkinsTrigger(props.job, used).then((result) => {
      notify('success', result.queueId === null ? o('jenkins.queued') : o('jenkins.queued_n', { n: result.queueId }))
      props.onDone(used)
      close()
    }).catch((failure) => { setFailed(true); notify('error', errorText(failure)) }).finally(() => setBusy(false))
  }
  const last = props.detail.builds[0]
  const lastValues = props.detail.lastParameters
  const fillLast = (): void => setValues((now) => ({ ...now, ...Object.fromEntries(params.filter((p) => !['password', 'hidden'].includes(controlOf(p)) && p.name in lastValues).map((p) => [p.name, lastValues[p.name]!])) }))
  const changed = params.some((p) => controlOf(p) !== 'password' && (values[p.name] ?? '') !== (start[p.name] ?? ''))
  // The lists the form waited for: their fields arrive when the read answers.
  const waitedFor = (p: JenkinsParam): boolean => needsPage && controlOf(props.detail.parameters.find((one) => one.name === p.name) ?? p) === 'unknown'
  const title = o('jenkins.ask_build', { job: props.job.split('/').pop() ?? props.job })
  return (
    // Jenkins' main form opens as every Ops form does, a sheet that rises and settles (the kit's small confirmation
    // only lifts a little); the sheet and its scrim fade out as it closes (never the frame: it scrolls a tall form),
    // and on the way out no key or click reaches any of it.
    <div inert={leaving} className="fixed inset-0 z-50 grid place-items-center overflow-auto p-4" data-leaving={leaving}>
      <div className={cn('pg-scrim-in absolute inset-0 bg-black/30', leaving && 'pg-leave')} onClick={close} aria-hidden="true" />
      <section ref={panel} role="dialog" data-state="open" aria-modal="true" aria-label={title} className={cn('pg-sheet-in relative flex w-full max-w-[760px] flex-col border border-border bg-card shadow-xl', leaving && 'pg-leave')}>
        <header className="flex items-center gap-3 border-b border-border px-4 py-2.5">
          <h3 className="min-w-0 flex-1 truncate text-base font-semibold">{title}</h3>
          <button type="button" data-pg-close="" aria-label={t('common.closeNamed', { name: title })} onClick={close} className={ICON_BUTTON}><X className="h-4 w-4" /></button>
        </header>
        <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto px-4 py-3 text-sm">
          {props.lead}
          <form className="grid grid-cols-2 gap-x-4 gap-y-3.5 max-sm:grid-cols-1" onSubmit={(event) => { event.preventDefault(); submit() }} data-testid="jenkins-params">
            {props.detail.parameters.length === 0 && <p className="col-span-full -mt-1 text-xs text-muted-foreground">{o('jenkins.no_params')}</p>}
            {last && Object.keys(lastValues).length > 0 && (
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
              const wide = shape === 'checklist' || (c === 'unknown' && !reading) || value.length > 40
              const id = `jenkins-param-input-${p.name}`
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
                      : <input id={id} className={cn(INPUT, 'rounded-control font-mono text-[12.5px]', differs && 'border-primary ring-1 ring-primary', tried && missing.includes(p.name) && 'border-destructive')} type={c === 'password' ? 'password' : 'text'} autoComplete="off" spellCheck={false} value={value}
                        aria-required={p.required || undefined} list={/site/i.test(p.name) ? 'jenkins-sites' : undefined} onChange={(event) => set(p.name, event.target.value)} />
              return (
                <div key={p.name} className={cn('flex min-w-0 flex-col gap-1', wide && 'col-span-full')} data-testid={`jenkins-param-${p.name}`}>
                  <label htmlFor={id} className="font-mono text-xs font-medium text-muted-foreground">{p.name}{p.required && <span className="ml-1.5 font-sans text-[11px] text-warning">{o('jenkins.required')}</span>}</label>
                  {loading ? <ChoicesSkeleton name={p.name} shape={shape} />
                    // A fade only: a choice list opens out of this field, and nothing in motion may hold it.
                    : waitedFor(p) ? <div className="pg-message-in min-w-0">{control}</div> : control}
                  {differs && <span className="pg-message-in text-[11.5px] text-primary">{was ? o('jenkins.was', { v: was }) : o('jenkins.was_empty')}</span>}
                  {c === 'unknown' && !reading && <span className="pg-message-in text-[11.5px] text-warning">{o('jenkins.choices_missing', { why: whyText(p.choicesWhy) })}</span>}
                  {tried && missing.includes(p.name) && <span className="pg-message-in text-[11.5px] text-destructive">{o('jenkins.required_empty')}</span>}
                  {c === 'password' && <span className="text-[11.5px] text-muted-foreground">{o('jenkins.password_note')}</span>}
                  {p.description && <span className="text-[11.5px] leading-snug text-muted-foreground">{p.description}</span>}
                </div>
              )
            })}
            <datalist id="jenkins-sites">{sites.map((site) => <option key={site.key} value={site.key} />)}</datalist>
          </form>
        </div>
        <footer className="flex flex-wrap justify-end gap-2 border-t border-border px-4 py-2.5">
          <button type="button" className="mr-auto text-xs text-muted-foreground underline underline-offset-[3px] hover:text-foreground disabled:opacity-40" disabled={!changed} onClick={() => setValues(start)} data-testid="jenkins-reset">{o('jenkins.reset')}</button>
          <button type="button" className={TEXT_BUTTON} onClick={close}>{o('common.cancel')}</button>
          <button type="button" className={cn(PRIMARY_BUTTON, look)} disabled={busy} onClick={submit} data-testid="jenkins-trigger-confirm">{o('jenkins.start_build')}</button>
        </footer>
      </section>
    </div>
  )
}
