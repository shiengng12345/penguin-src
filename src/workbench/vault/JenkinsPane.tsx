// Jenkins: one shared instance for every site, so no site picker here. Favourites, recent jobs and the whole
// folder tree on the left; a job's builds, its live console (with a jump to the first error) and trigger with the
// parameters used last time on the right. Trigger and abort ask first.
// What moves (motion.ts): rows rise when a list first shows, a job or build new on a re-read pops in, a state that
// changed pulses its mark; a trigger, an abort and a 重试 carry a moving light on what they work on until Jenkins
// answers; what takes another's place (a job picked, a console opened, a problem) arrives once; the build form and a
// console fade out as they close, and a read's problem once a read goes through.
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from 'react'
import { ChevronDown, ChevronRight, Play, RotateCcw, Search, Star } from 'lucide-react'

import { BELOW_PINS, ConfirmDialog, EmptyScene, PRIMARY_BUTTON, Tag, TEXT_BUTTON, notify, useFindDrop, type LayerTone } from '../components/page'
import { cn } from '../features/workbench/cn'
import {
  errorText, jenkinsAbort, jenkinsBuilds, jenkinsConsole, jenkinsJobs, onJenkinsChanged,
  type JenkinsBuild, type JenkinsDeploy, type JenkinsJob, type JenkinsJobDetail, type JenkinsParam, type JobStatus,
} from './opsApi'
import { tn } from '../lib/i18n'
import { o } from './ops.strings'
import { JenkinsSteps } from './JenkinsSteps'
import { RerunDialog, TriggerDialog, choiceValues, isActiveChoice, needsChoices, readChoices, startingParams, useArrival } from './JenkinsTrigger'
import { isErrorLine, isPipelineNoise, matchLines, openByDefault, rowsOf, shortCause, shownLines, stageOfLine, stagesOf, type Stage } from './jenkinsConsole'
import { appendConsole, readLocal, type ConsoleLog, rememberParams, toggleFavourite, touchRecent, type OpsLocal } from './opsLocal'
import { motionWanted, useClosing, useEntrance, useLeave, useListMotion, useSettle } from './motion'
import { cached, keep } from './opsCache'
import { usePaneShown, useStaleSignal } from './paneState'
import { DetailHeader, duration, GroupLabel, Leaving, ListColumn, ListRow, OpenInBrowser, ProblemNote, Quiet, RefreshButton, Skeleton, useNow } from './parts'
import { holdBusy } from '@/lib/update-gate/busy'

const JOB_TONE: Partial<Record<JobStatus, LayerTone>> = { failed: 'bad', unstable: 'warn', building: 'warn', aborted: 'neutral' }
const POLL_MS = 1500
const NO_JOBS: JenkinsJob[] = []
const NO_BUILDS: JenkinsBuild[] = []
/** The moving light of something in progress (motion.css), on a row or a quiet button. */
const WORKING = 'pg-working relative overflow-hidden'
/** A status word is too wide to pulse like a mark: when its job's state changed (`changed`, a list's `dot`) it pops in. */
const wordLook = (changed: string): string | undefined => (changed ? 'pg-item-new' : undefined)


/** A problem, arriving in place of what it is about. Its 重试 carries the light on the note while it reads, and the
 *  note shakes when that failed too (the note's own link shows neither). */
function Problem(props: { error: unknown; onRetry(): Promise<boolean> }): ReactElement {
  const arrive = useArrival(true)
  const [retry, setRetry] = useState({ busy: false, failed: false })
  const look = useSettle(retry.busy, retry.failed)
  const again = (): void => {
    if (retry.busy) return
    setRetry({ busy: true, failed: false })
    void props.onRetry().then((ok) => setRetry({ busy: false, failed: !ok }))
  }
  // Without motion the read on its way is a ring.
  return (
    <div className={cn('rounded-card', arrive.on && 'pg-swap-in', look, retry.busy && 'motion-reduce:ring-2 motion-reduce:ring-primary/50')} aria-busy={retry.busy || undefined} onAnimationEnd={arrive.end}>
      <ProblemNote error={props.error} onRetry={again} />
    </div>
  )
}

/** A read again that failed while what it read stays: one line on the builds' top edge, over the space around the
 *  line there and out of the page's flow, so the list and an open console stay where they are (all of it on hover;
 *  beside a console it keeps to the list's width). It fades out once a read goes through. */
function ReadProblem(props: { error: unknown; beside: boolean; onRetry(): Promise<boolean> }): ReactElement | null {
  const { shown, leaving } = useLeave(props.error !== undefined)
  // The problem said last, kept while it fades out.
  const [said, setSaid] = useState(props.error)
  if (props.error !== undefined && props.error !== said) setSaid(props.error)
  if (!shown) return null
  const error = props.error ?? said
  // The note made one line from outside: shortcut: tied to ProblemNote's markup, until it takes a compact form itself.
  return (
    <div inert={leaving} title={errorText(error)} data-testid="jenkins-read-problem"
      className={cn('absolute left-1.5 top-[-11px] z-[1] max-w-[calc(100%-12px)] [&_[role=alert]>span]:truncate [&_[role=alert]]:flex-nowrap [&_[role=alert]]:py-0.5 [&_[role=alert]]:text-xs',
        props.beside && 'lg:max-w-[248px]', leaving && 'pg-leave')}>
      <Problem error={error} onRetry={props.onRetry} />
    </div>
  )
}

function statusLabel(status: JobStatus): string | null {
  return status === 'failed' ? o('jenkins.failed') : status === 'building' ? o('jenkins.building') : status === 'unstable' ? o('jenkins.unstable') : status === 'aborted' ? o('jenkins.aborted') : null
}

function resultLabel(build: JenkinsBuild): { text: string; tone: LayerTone } {
  if (build.building) return { text: o('jenkins.building'), tone: 'warn' }
  switch (build.result) {
    case 'SUCCESS': return { text: o('jenkins.success'), tone: 'ok' }
    case 'FAILURE': return { text: o('jenkins.failed'), tone: 'bad' }
    case 'UNSTABLE': return { text: o('jenkins.unstable'), tone: 'warn' }
    case 'ABORTED': return { text: o('jenkins.aborted'), tone: 'neutral' }
    default: return { text: build.result ?? '—', tone: 'neutral' }
  }
}

export function JenkinsPane(props: { jenkinsUrl: string | null; open?: { job: string; build?: number } | null }): ReactElement {
  // The job tree as last read, at once; the fresh one replaces it.
  const cacheKey = `jenkins:${props.jenkinsUrl ?? ''}`
  const [jobs, setJobs] = useState<{ state: 'loading' } | { state: 'ok'; value: JenkinsJob[] } | { state: 'error'; error: unknown }>(() => {
    const last = cached<JenkinsJob[]>(cacheKey)
    return last ? { state: 'ok', value: last.value } : { state: 'loading' }
  })
  const [fresh, setFresh] = useState(false)
  useStaleSignal(jobs.state === 'ok' && !fresh)
  const [find, setFind] = useState('')
  const [local, setLocal] = useState<OpsLocal>(readLocal)
  // 最近用过 keeps its order on screen while the page is open: a job picked from it stays under the pointer (storage
  // still puts it first, for next time); one new to it comes in at the top.
  const [recent, setRecent] = useState(() => local.recent ?? [])
  const [selected, setSelected] = useState<string | null>(() => props.open?.job ?? readLocal().recent?.[0] ?? null)
  // Whether the person has picked a job here: the job the page opens on comes with the page.
  const [picked, setPicked] = useState(false)
  // Narrow only: the folded job list opened to choose another.
  const [choosing, setChoosing] = useState(false)
  // The folders' place in the list, for 浏览全部文件夹 on the empty page.
  const folders = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState<Record<string, boolean>>({})
  // The tree three levels down, once: search covers every folder in it. Gives whether it was read (the refresh
  // button settles or shakes on it).
  const load = useCallback((): Promise<boolean> => jenkinsJobs('', 3).then((value) => { setJobs({ state: 'ok', value }); keep(cacheKey, value); return true })
    .catch((error: unknown) => { setJobs({ state: 'error', error }); return false }).finally(() => setFresh(true)), [cacheKey])
  useEffect(() => { void load() }, [load])
  // The jobs' status words (运行中…) follow Jenkins while the page is in sight: read again every minute, never hidden.
  const listShown = usePaneShown()
  useEffect(() => {
    if (!listShown) return
    const timer = window.setInterval(() => { if (!document.hidden) void load() }, JOBS_EVERY)
    return () => window.clearInterval(timer)
  }, [listShown, load])
  const all = jobs.state === 'ok' ? jobs.value : NO_JOBS
  const byName = useMemo(() => new Map(all.map((job) => [job.fullName, job])), [all])
  // Each folder's own rows in the tree's order, the top under ''.
  const childrenOf = useMemo(() => {
    const map = new Map<string, JenkinsJob[]>()
    for (const job of all) {
      const parent = job.fullName.includes('/') ? job.fullName.slice(0, job.fullName.lastIndexOf('/')) : ''
      const rows = map.get(parent)
      if (rows) rows.push(job)
      else map.set(parent, [job])
    }
    return map
  }, [all])
  const searchable = useMemo(() => all.filter((job) => job.kind === 'job').map((job) => `m-${job.fullName}`), [all])
  const pick = (job: string): void => {
    const next = touchRecent(job)
    if (!recent.includes(job)) setRecent([job, ...recent.filter((one) => next.recent?.includes(one))])
    setSelected(job); setLocal(next); setPicked(true); setChoosing(false)
  }
  const query = find.trim().toLowerCase()
  const matches = query === '' ? [] : all.filter((job) => job.kind === 'job' && job.fullName.toLowerCase().includes(query)).slice(0, 200)
  const favourites = local.favourites ?? []
  // Which list the column shows. Each rises when it takes the column (first sight, a search begun, back from one);
  // while it stays, a job starred or new to 最近用过 pops into its group (each time it comes in: the groups are no
  // filtered list, so a row back after it left is new to their marks), and typing in the search moves nothing (every
  // job is known to it). A job whose status was read or changed pops its word in ('none': no status read yet). A row's
  // key in the marks: its group (f, r, m), '-', the job.
  const view = jobs.state === 'error' ? 'error' : query !== '' ? 'find' : 'groups'
  const marksOf = (group: 'f' | 'r' | 'm', job: string): string => `${group}-${job}`
  const shown = view === 'find' ? matches.map((job) => marksOf('m', job.fullName))
    : view === 'groups' ? [...favourites.map((job) => marksOf('f', job)), ...recent.map((job) => marksOf('r', job))] : []
  const motion = useListMotion(`${cacheKey}:${view}`, shown, (key) => byName.get(key.slice(key.indexOf('-') + 1))?.status ?? 'none', view === 'find' ? searchable : shown)
  const noMatchIn = useArrival(view === 'find' && matches.length === 0)
  // The line for no favourites rises like a first row, each time it shows (the last star taken off, too).
  const noFavouritesIn = useArrival(view === 'groups' && favourites.length === 0)
  const row = (fullName: string, group: 'f' | 'r' | 'm'): ReactElement => {
    const job = byName.get(fullName)
    const label = job ? statusLabel(job.status) : null
    const marks = marksOf(group, fullName)
    return <ListRow key={`${group}-${fullName}`} selected={selected === fullName} onClick={() => pick(fullName)} title={fullName} testId="jenkins-job-row" motion={motion.row(marks)}
      trailing={label && job ? <Tag tone={JOB_TONE[job.status] ?? 'neutral'} className={wordLook(motion.dot(marks))}>{label}</Tag> : null}>{fullName.split('/').pop()}</ListRow>
  }
  const host = props.jenkinsUrl?.replace(/^https?:\/\//, '') ?? ''
  return (
    // Narrow, the list sits over the detail and the two scroll as one page: the detail is not a thin strip under the list.
    <div className="flex min-h-0 min-w-0 flex-1 max-md:flex-col max-md:overflow-y-auto">
      <ListColumn pinFind oneLine testId="jenkins-list" title={o('jenkins.list_title')} detail={host} find={{ value: find, label: o('jenkins.find'), onChange: setFind }}
        action={<RefreshButton onClick={load} busy={jobs.state === 'loading'} />}>
        {jobs.state === 'error' ? <div className="px-3 pt-2"><Problem error={jobs.error} onRetry={load} /></div>
          : query !== '' ? (matches.length === 0 ? <div className={noMatchIn.on ? 'pg-swap-in' : undefined} onAnimationEnd={noMatchIn.end}><Quiet>{o('jenkins.no_match')}</Quiet></div> : matches.map((job) => row(job.fullName, 'm')))
            : <>
              {/* Narrow, the list sits over the job: once one is open the list folds, or its builds start off the screen. */}
              {selected !== null && (
                <button type="button" aria-expanded={choosing} onClick={() => setChoosing(!choosing)} data-testid="jenkins-other-job"
                  className="flex h-11 w-full items-center justify-between px-5 text-[13px] text-muted-foreground hover:text-foreground md:hidden">
                  {o('jenkins.other_job')}<ChevronDown className={cn('h-4 w-4 transition-transform', choosing && 'rotate-180')} aria-hidden="true" />
                </button>
              )}
              <div className={cn(selected !== null && !choosing && 'max-md:hidden')} data-testid="jenkins-groups">
                {favourites.length === 0
                  ? <p data-testid="jenkins-star-tip" className={cn(noFavouritesIn.on && 'pg-rise-item', 'mx-1 mt-2 flex items-start gap-2 rounded-card border border-dashed border-border bg-card px-2.5 py-2 text-xs text-muted-foreground')} onAnimationEnd={noFavouritesIn.end}>
                    <Star aria-hidden="true" className="mt-px h-3.5 w-3.5 shrink-0 text-primary" /><span>{o('jenkins.no_favourites')}</span></p>
                  : <><GroupLabel>{o('jenkins.favourites')}</GroupLabel>{favourites.map((job) => row(job, 'f'))}</>}
                {recent.length > 0 && <><GroupLabel>{o('jenkins.recent')}</GroupLabel>{recent.map((job) => row(job, 'r'))}</>}
                {/* Every top folder, always: a first look has something to open (no favourites yet). */}
                <div ref={folders} className={BELOW_PINS} data-testid="jenkins-folders">
                  <GroupLabel>{o('jenkins.all_folders')}</GroupLabel>
                  {jobs.state === 'loading' ? <Skeleton kind="rows" />
                    : <Folder parent="" childrenOf={childrenOf} open={open} selected={selected} onToggle={(folder) => setOpen((now) => ({ ...now, [folder]: !now[folder] }))} onPick={pick} />}
                </div>
              </div>
            </>}
      </ListColumn>
      <main className="min-h-0 min-w-0 flex-1 overflow-y-auto border-[var(--pg-ly-line)] px-8 pb-6 pt-3.5 max-md:min-h-full max-md:flex-none max-md:border-t max-md:overflow-visible max-md:px-4">
        {selected === null ? <EmptyScene testId="jenkins-pick" title={o('jenkins.pick_title')} lead={o(favourites.length === 0 ? 'jenkins.pick' : 'jenkins.pick_favs')}
            steps={[{ title: o('jenkins.step_find'), text: o('jenkins.step_find_text') },
              ...(favourites.length === 0 ? [{ title: o('jenkins.step_star'), text: o('jenkins.step_star_text') }] : []),
              { title: o('jenkins.step_build'), text: o('jenkins.step_build_text') }]}>
            <div className="flex flex-wrap justify-center gap-2">
              <button type="button" className={PRIMARY_BUTTON} data-testid="jenkins-find-job" onClick={() => {
                const box = document.querySelector<HTMLInputElement>('[data-testid="jenkins-list"] input[type="search"]')
                box?.focus()
              }}><Search aria-hidden="true" />{o('jenkins.find_job')}</button>
              <button type="button" className={TEXT_BUTTON} data-testid="jenkins-browse" onClick={() => {
                folders.current?.scrollIntoView({ block: 'start', behavior: motionWanted() ? 'smooth' : 'auto' })
                folders.current?.querySelector<HTMLElement>('button')?.focus({ preventScroll: true })
              }}>{o('jenkins.browse_all')}</button>
            </div>
          </EmptyScene>
          : <JobDetail key={selected} job={selected} picked={picked} build={selected === props.open?.job ? props.open.build : undefined} jenkinsUrl={props.jenkinsUrl} favourite={favourites.includes(selected)} remembered={local.params?.[selected]} onRefreshJobs={load}
              onFavourite={() => setLocal(toggleFavourite(selected))} onRemember={(params, passwords) => setLocal(rememberParams(selected, params, passwords))} />}
      </main>
    </div>
  )
}

/** One folder's rows (the top of the tree when `parent` is empty), each open folder's own rows under it: shown when
 *  every folder above is open. A folder that is opened lets its rows rise; a job new on a refresh pops in. */
function Folder(props: { parent: string; childrenOf: ReadonlyMap<string, JenkinsJob[]>; open: Record<string, boolean>; selected: string | null; onToggle(folder: string): void; onPick(job: string): void }): ReactElement {
  const rows = props.childrenOf.get(props.parent) ?? NO_JOBS
  const status = new Map(rows.map((job) => [job.fullName, job.status]))
  const motion = useListMotion(`jenkins:tree:${props.parent}`, rows.map((job) => job.fullName), (name) => status.get(name))
  return (
    <>
      {rows.map((job) => {
        if (job.kind === 'folder') {
          return (
            <Fragment key={job.fullName}>
              <ListRow selected={false} indent={job.depth} testId="jenkins-tree-row" motion={motion.row(job.fullName)} onClick={() => props.onToggle(job.fullName)}
                trailing={<ChevronRight className={cn('h-3.5 w-3.5 text-muted-foreground transition-transform', props.open[job.fullName] && 'rotate-90')} aria-hidden="true" />}>{job.name}</ListRow>
              {props.open[job.fullName] && <Folder {...props} parent={job.fullName} />}
            </Fragment>
          )
        }
        const label = statusLabel(job.status)
        return <ListRow key={job.fullName} indent={job.depth} testId="jenkins-tree-row" motion={motion.row(job.fullName)} selected={props.selected === job.fullName} onClick={() => props.onPick(job.fullName)}
          trailing={label ? <Tag tone={JOB_TONE[job.status] ?? 'neutral'} className={wordLook(motion.dot(job.fullName))}>{label}</Tag> : null}>{job.name}</ListRow>
      })}
    </>
  )
}

const BUILDS_STEP = 25
const BUILDS_MAX = 200
/** After a trigger the builds are read again at these times until the build it queued shows (Jenkins holds a new
 *  build back a few seconds before it starts), and it is waited for no longer than FOLLOW_END. */
const FOLLOW_AT = [1_500, 4_000, 7_000, 11_000, 16_000, 22_000]
const FOLLOW_END = 30_000
/** While the page is in sight the builds are read again this often (a build someone else started shows), the job
 *  tree's status words every JOBS_EVERY; while a build runs, every RUNNING_EVERY. */
const IDLE_EVERY = 30_000
const JOBS_EVERY = 60_000
const RUNNING_EVERY = 5_000

type Tone = 'ok' | 'bad' | 'warn' | 'run' | 'stop' | 'skip'

function toneOf(build: JenkinsBuild): Tone {
  if (build.building) return 'run'
  return build.result === 'SUCCESS' ? 'ok' : build.result === 'FAILURE' ? 'bad' : build.result === 'UNSTABLE' ? 'warn' : 'stop'
}

/** One small mark per state: a tick, a cross, a warning, a spinner, a stop, and a dashed ring for a skipped stage. */
export function StateMark(props: { tone: Tone; className?: string }): ReactElement {
  const { tone } = props
  const colour = { ok: 'text-success', bad: 'text-destructive', warn: 'text-warning', run: 'text-sky-500', stop: 'text-muted-foreground', skip: 'text-muted-foreground' }[tone]
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" className={cn('h-4 w-4 shrink-0', colour, tone === 'run' && 'animate-spin motion-reduce:animate-none', props.className)} data-tone={tone}>
      {tone === 'run' ? <circle cx="8" cy="8" r="6.3" fill="none" stroke="currentColor" strokeWidth="1.8" strokeDasharray="28 12" strokeLinecap="round" />
        : tone === 'skip' ? <circle cx="8" cy="8" r="6.3" fill="none" stroke="currentColor" strokeWidth="1.5" strokeDasharray="2.5 2.5" />
          : <>
            <circle cx="8" cy="8" r="6.3" fill="none" stroke="currentColor" strokeWidth="1.6" />
            {tone === 'ok' && <path d="M5.2 8.3l1.9 1.9 3.8-4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />}
            {tone === 'bad' && <path d="M5.8 5.8l4.4 4.4M10.2 5.8l-4.4 4.4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />}
            {tone === 'warn' && <path d="M8 4.8v3.8M8 11v.2" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />}
            {tone === 'stop' && <path d="M5.5 10.5l5-5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />}
          </>}
    </svg>
  )
}

function causeText(by: string | null): string {
  const c = shortCause(by)
  return c.upstream ? o('jenkins.by_upstream', { job: c.upstream, n: c.build ?? '' }) : c.who ?? ''
}

/** Who started a build; a rerun also says which build it ran again (as text: #N is no link). */
function whoOf(build: JenkinsBuild): string {
  const who = causeText(build.by)
  if (!build.rerunOf) return who
  return who ? o('jenkins.by_rerun', { who, n: build.rerunOf.build }) : o('jenkins.rerun_of', { n: build.rerunOf.build })
}

/** How long a build ran; one still running (Jenkins says 0) counts on, by the second. */
function Took({ build }: { build: JenkinsBuild }): ReactElement {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!build.building) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [build.building])
  const ms = build.building ? now - build.timestamp : build.durationMs
  return <>{ms > 0 ? duration(ms) : ''}</>
}

const clock = (ms: number): string => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })

function dayOf(ms: number, now: number): string {
  const start = (t: number): number => new Date(new Date(t).toDateString()).getTime()
  const days = Math.round((start(now) - start(ms)) / 86_400_000)
  if (days <= 0) return o('jenkins.today')
  if (days === 1) return o('jenkins.yesterday')
  const d = new Date(ms)
  return o('jenkins.day', { m: d.getMonth() + 1, d: d.getDate() })
}

function JobDetail(props: { job: string; /** Picked by the person (not the job the page opened on): it arrives in place of the one before. */ picked: boolean
  build?: number; jenkinsUrl: string | null; favourite: boolean; remembered?: Record<string, string>; onFavourite(): void; onRemember(params: Record<string, string>, passwords: string[]): void; /** Reads the job tree again (刷新 here refreshes the list's status words too). */ onRefreshJobs(): Promise<boolean> }): ReactElement {
  // The job as last read, at once (parameters and recent builds; never a password's value); read again behind it.
  const jobKey = `jenkins:job:${props.jenkinsUrl ?? ''}:${props.job}`
  // `problem`: a read again failed. What was read stays, the problem said on the builds' top edge, until a read goes through.
  const [detail, setDetail] = useState<{ state: 'loading' } | { state: 'ok'; value: JenkinsJobDetail; problem?: unknown } | { state: 'error'; error: unknown }>(() => {
    const last = cached<JenkinsJobDetail>(jobKey)
    return last ? { state: 'ok', value: last.value } : { state: 'loading' }
  })
  const [limit, setLimit] = useState(BUILDS_STEP)
  // The longest list read so far: while it is short of `limit`, older builds are on their way.
  const [readTo, setReadTo] = useState(BUILDS_STEP)
  // Nothing is open until a build is picked. One opened here (not the one the page opened on) arrives beside the list.
  const [build, setBuild] = useState<number | null>(props.build ?? null)
  const [opened, setOpened] = useState(false)
  // The build whose console fades out after × (the list keeps its shape beside it until it is gone). Set with `build`,
  // in one render: useLeave's `shown` dips for a render as it starts leaving, and the list would fade at the press.
  const [fading, setFading] = useState<number | null>(null)
  useEffect(() => {
    if (fading === null) return
    const timer = window.setTimeout(() => setFading(null), 110) // motion.css' --pg-motion-out
    return () => window.clearTimeout(timer)
  }, [fading])
  const beside = build !== null || fading !== null
  // The list fades into its other shape (beside a console, or the whole width again) when the person changes it.
  const relaid = useEntrance(beside)
  const listBox = useRef<HTMLDivElement>(null)
  const [triggering, setTriggering] = useState(false)
  const [aborting, setAborting] = useState<number | null>(null)
  // 用同样参数再跑 asked for this build (`follow`: from its console, which then moves to the build it starts).
  const [rerun, setRerun] = useState<{ build: JenkinsBuild; follow: boolean } | null>(null)
  // A trigger that went through: the build it queued is waited for (the one that left queue item `queueId`, else one
  // newer than `after`), the Build button carrying a moving light until it has `landed`.
  const [queued, setQueued] = useState<{ after: number; queueId: number | null; landed: boolean; follow: boolean } | null>(null)
  // An abort asked for: that build's state carries the light until Jenkins says it stopped, then settles ('stopped': the
  // settle is all its changed result shows), or shakes if Jenkins refused.
  const [stop, setStop] = useState<{ build: number; phase: 'asking' | 'stopped' | 'refused' } | null>(null)
  const now = useNow()
  // When the builds shown were last read from Jenkins (not from what was kept): said beside the first day.
  const [readAt, setReadAt] = useState<number | null>(null)
  // Gives whether it was read (a 重试 settles or shakes on it). Only a job never read is replaced by its problem.
  const load = useCallback((): Promise<boolean> => jenkinsBuilds(props.job, { limit })
    .then((value) => { setDetail({ state: 'ok', value }); setReadAt(Date.now()); setReadTo((was) => Math.max(was, limit)); if (limit === BUILDS_STEP) keep(jobKey, value); return true })
    .catch((error: unknown) => { setDetail((now) => (now.state === 'ok' ? { ...now, problem: error } : { state: 'error', error })); return false }), [props.job, limit, jobKey])
  useEffect(() => { void load() }, [load])
  // The build form's Active Choices lists are read as soon as the job is open (once per job shown), so 构建 usually
  // opens on them; the form shares this read, or its answer.
  const choicesFor = detail.state === 'ok' && detail.value.buildable && needsChoices(detail.value) ? detail.value : null
  useEffect(() => {
    if (choicesFor) readChoices(props.job, choiceValues(choicesFor.parameters, startingParams(choicesFor))).read.catch(() => undefined)
  }, [props.job, choicesFor !== null])
  // Beside a console the list is a narrow box of its own: the build picked is kept in sight in it.
  useLayoutEffect(() => { listBox.current?.querySelector('[aria-current="true"]')?.scrollIntoView({ block: 'nearest' }) }, [build, detail.state])
  const builds = detail.state === 'ok' ? detail.value.builds : NO_BUILDS
  // While a build runs, the list follows it.
  const running = builds.some((b) => b.building)
  // Not while the page is hidden; once shown again it reads at once (a build may have ended meanwhile).
  const paneShown = usePaneShown()
  const wasHidden = useRef(false)
  useEffect(() => {
    if (!paneShown) { wasHidden.current = true; return }
    if (wasHidden.current) { wasHidden.current = false; load() }
    // Nothing runs: still read now and then, for a build someone else (or a PR) started. Not while the window is hidden.
    const timer = window.setInterval(() => { if (!document.hidden) void load() }, running ? RUNNING_EVERY : IDLE_EVERY)
    return () => window.clearInterval(timer)
  }, [running, load, paneShown])
  const newest = builds.reduce((most, b) => Math.max(most, b.number), 0)
  // Told by its queue item when Jenkins gives builds theirs; else the newest, as before.
  const arrived = !queued || queued.landed ? undefined
    : queued.queueId !== null && builds.some((b) => b.queueId !== undefined) ? builds.find((b) => b.queueId === queued.queueId)
      : newest > queued.after ? builds.find((b) => b.number === newest) : undefined
  if (queued && arrived) {
    setQueued({ ...queued, landed: true })
    if (queued.follow) { setBuild(arrived.number); setOpened(true) }
  }
  const waiting = queued !== null && !queued.landed
  // The wait, bounded. `queued` itself is watched: a second trigger while the first is waited for starts it again.
  useEffect(() => {
    if (!queued || queued.landed || !paneShown) return
    const timers = [...FOLLOW_AT.map((ms) => window.setTimeout(load, ms)), window.setTimeout(() => setQueued(null), FOLLOW_END)]
    return () => timers.forEach((id) => window.clearTimeout(id))
  }, [queued, load, paneShown])
  // A build of this job started elsewhere (an AI tool; this page's own trigger is told too, and is the one followed):
  // waited for the same way, by its queue item, and popped in when it lands; the console stays where it is.
  // Subscribed once per job (as the Argo page does): the handler reads the wait as it is now.
  const waitRef = useRef({ queued, newest })
  waitRef.current = { queued, newest }
  useEffect(() => {
    let off: (() => void) | null = null
    let gone = false
    void onJenkinsChanged((started) => {
      const { queued, newest } = waitRef.current
      if (started.job !== props.job || (queued !== null && queued.queueId === started.queueId)) return
      if (queued !== null && !queued.landed) void load()
      else setQueued({ after: newest, queueId: started.queueId, landed: false, follow: false })
    }).then((stop) => { if (gone) stop(); else off = stop })
    return () => { gone = true; off?.() }
  }, [props.job, load])
  if (stop?.phase === 'asking' && detail.state === 'ok' && !builds.some((b) => b.number === stop.build && b.building)) setStop({ ...stop, phase: 'stopped' })
  const buildLook = useSettle(waiting)
  // The star is a mark like a build's: pressed, it pulses (never on first sight).
  const star = useListMotion(`${jobKey}:star`, ['star'], () => (props.favourite ? 'on' : 'off'))
  // Builds rise when the job is first shown; one new on a re-read pops in; one whose result changed pulses its mark.
  const tones = new Map(builds.map((b) => [String(b.number), toneOf(b)]))
  const motion = useListMotion(jobKey, builds.map((b) => String(b.number)), (key) => tones.get(key))
  const detailIn = useArrival(detail.state === 'ok', props.picked)
  if (detail.state === 'loading') return <Skeleton kind="detail" />
  if (detail.state === 'error') return <Problem error={detail.error} onRetry={load} />
  const { value: job, problem } = detail
  const folder = props.job.includes('/') ? props.job.slice(0, props.job.lastIndexOf('/')) : ''
  const href = props.jenkinsUrl ? `${props.jenkinsUrl.replace(/\/$/, '')}/${props.job.split('/').map((part) => `job/${encodeURIComponent(part)}`).join('/')}/` : null
  const passwords = job.parameters.filter((p) => p.kind.includes('Password')).map((p) => p.name)
  const showing = build ?? fading
  const open = showing === null ? null : builds.find((b) => b.number === showing) ?? null
  const days: { day: string; rows: JenkinsBuild[] }[] = []
  for (const b of builds) {
    const day = dayOf(b.timestamp, now)
    if (days[days.length - 1]?.day === day) days[days.length - 1]!.rows.push(b)
    else days.push({ day, rows: [b] })
  }
  const older = limit > readTo
  const abort = (n: number): void => {
    setStop({ build: n, phase: 'asking' })
    jenkinsAbort(props.job, n).then(() => { notify('success', o('jenkins.aborted_ok')); load() })
      .catch((e) => { notify('error', errorText(e)); setStop((current) => (current?.build === n && current.phase === 'asking' ? { build: n, phase: 'refused' } : current)) })
  }
  const stopOf = (n: number): string | null => (stop?.build === n ? stop.phase : null)
  return (
    <>
      {/* The detail arrives in place of the one before it. The dialogs stay outside: a thing in motion would hold them. */}
      <section className={cn(detailIn.on && 'pg-swap-in', 'flex min-h-0 flex-col gap-3')} onAnimationEnd={detailIn.end} data-testid="jenkins-job">
        <DetailHeader oneLine
          title={<span className="inline-flex items-center gap-2">{props.job.split('/').pop()}
            <button type="button" aria-pressed={props.favourite} aria-label={o('jenkins.favourite')} title={o('jenkins.favourite')} onClick={props.onFavourite}>
              {/* The key starts the pulse again on a second press soon after: a small mark with nothing of its own to lose. */}
              <Star key={String(props.favourite)} className={cn('h-4 w-4', props.favourite ? 'fill-warning text-warning' : 'text-muted-foreground', star.dot('star'))} />
            </button></span>}
          where={folder ? o('jenkins.in_folder', { folder }) : undefined}
          actions={<>
            <RefreshButton label testId="jenkins-refresh" onClick={() => Promise.all([load(), props.onRefreshJobs()]).then(([read]) => read)} />
            <OpenInBrowser href={href} />
            {/* Without motion the wait for the queued build is a ring. */}
            <button type="button" className={cn(PRIMARY_BUTTON, 'px-4 font-semibold', queued !== null && buildLook, waiting && 'motion-reduce:ring-2 motion-reduce:ring-primary/50')} disabled={!job.buildable} aria-busy={waiting || undefined}
              onClick={() => setTriggering(true)} data-testid="jenkins-trigger"><Play className="fill-current" aria-hidden="true" />{o('jenkins.build')}</button>
          </>} />
        {/* A read again that failed is said on the builds' top edge, out of their flow: nothing under it moves. */}
        <div className="relative">
          <ReadProblem error={problem} beside={open !== null} onRetry={load} />
          {builds.length === 0 ? <Quiet>{o('jenkins.no_builds')}</Quiet> : (
            <div className={cn('grid items-start border-t border-[var(--pg-ly-line)] pt-1', open ? 'grid-cols-[260px_minmax(0,1fr)] gap-4 max-lg:grid-cols-1' : 'grid-cols-1')}>
              <div ref={listBox} className={cn('min-w-0', open && 'max-h-[calc(100vh-220px)] overflow-y-auto pr-1')} data-testid="jenkins-builds">
                {/* What fades into the list's other shape is inside it: never the box that scrolls. The two names take
                    turns, so a shape changed back at once fades again. */}
                <div className={relaid ? (beside ? 'pg-route-a' : 'pg-route-b') : undefined} data-testid="jenkins-builds-rows">
                  {days.map(({ day, rows }, i) => (
                    <div key={day}>
                      <p className="flex items-baseline justify-between gap-2 px-2.5 pb-1 pt-3 text-xs text-muted-foreground"><span>{day}</span>
                        {i === 0 && readAt !== null && <span data-testid="jenkins-read-at">{o('jenkins.read_at', { t: clock(readAt) })}</span>}</p>
                      {rows.map((b) => {
                        const key = String(b.number)
                        const look = motion.row(key)
                        // 再跑 beside the row (a button holds no button): it takes the time's place while the row is
                        // pointed at or has the focus, and only opens the popup.
                        return (
                          <div key={b.number} className="group relative">
                            <button type="button" onClick={() => { setBuild(b.number); setOpened(true) }} aria-current={build === b.number ? 'true' : undefined} data-testid="jenkins-build-row" data-tone={toneOf(b)}
                              aria-label={`#${b.number} ${resultLabel(b).text}`} style={look.style}
                              className={cn(look.className, b.building && WORKING, 'grid w-full items-center gap-x-2.5 rounded-control px-2.5 text-left text-sm transition-colors',
                                open ? 'grid-cols-[16px_1fr_auto] py-1.5' : 'grid-cols-[16px_60px_84px_minmax(0,1fr)_84px_74px] py-2 max-md:grid-cols-[16px_52px_70px_minmax(0,1fr)_76px_74px]',
                                build === b.number ? 'bg-[var(--pg-sel)]' : 'group-hover:bg-[var(--pg-hover)]')}>
                              <StateMark tone={toneOf(b)} className={cn(open && 'row-span-2', motion.dot(key))} />
                              <strong className="tabular-nums">#{b.number}</strong>
                              {!open && <span className={cn('truncate text-[12.5px]', WORD[toneOf(b)], wordLook(motion.dot(key)))}>{resultLabel(b).text}</span>}
                              <span className={cn('min-w-0 truncate text-muted-foreground', open && 'col-start-2 col-end-4 row-start-2 text-xs')}>{whoOf(b)}</span>
                              {!open && <span className="whitespace-nowrap text-right text-xs tabular-nums text-muted-foreground"><Took build={b} /></span>}
                              <span className={cn('whitespace-nowrap text-right text-xs tabular-nums text-muted-foreground', open && 'col-start-3 row-start-1', job.buildable && 'transition-opacity group-focus-within:opacity-0 group-hover:opacity-0')}>{clock(b.timestamp)}</span>
                            </button>
                            {job.buildable && (
                              <button type="button" onClick={() => setRerun({ build: b, follow: false })} aria-label={o('jenkins.rerun_row', { n: b.number })} data-testid="jenkins-rerun-row"
                                className={cn('absolute right-2 inline-flex h-[26px] items-center gap-1 rounded-control border border-border bg-card px-2 text-xs opacity-0 transition-opacity hover:bg-accent focus-visible:opacity-100 group-focus-within:opacity-100 group-hover:opacity-100', open ? 'top-[3px]' : 'top-1/2 -translate-y-1/2')}>
                                <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />{o('jenkins.rerun_short')}
                              </button>
                            )}
                          </div>
                        )
                      })}
                    </div>
                  ))}
                  {/* It stays, carrying the light, while the older builds it asked for are read; they pop in above it. If that
                      read failed, the problem on the list's top edge says so and its 重试 asks again. */}
                  {builds.length >= readTo && readTo < BUILDS_MAX && (
                    <button type="button" className={cn('block rounded-control px-2.5 py-2.5 text-xs text-muted-foreground hover:text-foreground disabled:opacity-60', older && problem === undefined && WORKING)} disabled={older}
                      onClick={() => setLimit(Math.min(BUILDS_MAX, limit + BUILDS_STEP))} data-testid="jenkins-older">{o('jenkins.older')}</button>
                  )}
                </div>
              </div>
              {open && <Console key={open.number} job={props.job} build={open} params={job.parameters} now={now} arrive={opened} leaving={build === null} buildable={job.buildable} onRerun={() => setRerun({ build: open, follow: true })}
                changed={stopOf(open.number) === 'stopped' ? '' : motion.dot(String(open.number))}
                stopping={stopOf(open.number) === 'asking'} stopFailed={stopOf(open.number) === 'refused'}
                onAbort={() => setAborting(open.number)} onClose={() => { setFading(motionWanted() ? open.number : null); setBuild(null) }} onEnded={load} />}
            </div>
          )}
        </div>
      </section>
      {triggering && <TriggerDialog job={props.job} detail={job} start={startingParams(job)} onClose={() => setTriggering(false)}
        onDone={(used, queueId) => { props.onRemember(used, passwords); setQueued({ after: newest, queueId, landed: false, follow: false }) }} />}
      {rerun && <RerunDialog job={props.job} build={rerun.build} detail={job} href={href && `${href}${rerun.build.number}/`} onClose={() => setRerun(null)}
        onDone={(queueId) => setQueued({ after: newest, queueId, landed: false, follow: rerun.follow })} />}
      {aborting !== null && <AbortDialog job={props.job} build={aborting} onClose={() => setAborting(null)} onConfirm={() => abort(aborting)} />}
    </>
  )
}

/** Asked first. Saying yes closes it at once: the build's state shows the abort from there on. The kit's small
 *  confirmation, fading out as it closes (`Leaving`: on the way out no key or click reaches it). */
function AbortDialog(props: { job: string; build: number; onClose(): void; onConfirm(): void }): ReactElement {
  const { leaving, close } = useClosing(props.onClose)
  return (
    <Leaving leaving={leaving}>
      <ConfirmDialog title={o('jenkins.ask_abort', { n: props.build })} onClose={close}
        footer={<><button type="button" className={TEXT_BUTTON} onClick={close}>{o('common.cancel')}</button>
          <button type="button" className={PRIMARY_BUTTON} onClick={() => { if (leaving) return; props.onConfirm(); close() }} data-testid="jenkins-abort-confirm">{o('jenkins.abort')}</button></>}>
        <p className="text-sm">{o('jenkins.ask_abort_text', { job: props.job })}</p>
      </ConfirmDialog>
    </Leaving>
  )
}

/** Every console row (stage header or line) is this tall; only the rows in view, and a margin, are in the page. */
const ROW_PX = 22
const MARGIN_ROWS = 40
const MIN_VIEW_ROWS = 60

/** A build's result in words, in its row: only what needs a look has a colour. */
const WORD: Record<Tone, string> = {
  ok: 'text-muted-foreground', bad: 'font-semibold text-destructive', warn: 'font-semibold text-warning',
  run: 'font-semibold text-sky-500', stop: 'text-muted-foreground', skip: 'text-muted-foreground',
}

const PILL: Record<Tone, string> = {
  ok: 'bg-success/15 text-success', bad: 'bg-destructive/15 text-destructive', warn: 'bg-warning/15 text-warning',
  run: 'bg-sky-500/15 text-sky-500', stop: 'bg-muted text-muted-foreground', skip: 'bg-muted text-muted-foreground',
}

function marked(text: string, query: string): ReactNode {
  const q = query.trim().toLowerCase()
  if (!q) return text || ' '
  const out: ReactNode[] = []
  let at = 0
  for (let i = text.toLowerCase().indexOf(q); i >= 0; i = text.toLowerCase().indexOf(q, at)) {
    out.push(text.slice(at, i), <mark key={i} className="rounded-tiny bg-yellow-400/35 text-inherit">{text.slice(i, i + q.length)}</mark>)
    at = i + q.length
  }
  out.push(text.slice(at))
  return out
}

/**
 * A build's console beside the list: its pipeline stages folded (the one that failed, or is running, open), errors
 * tinted, a search that opens the stage of each hit, and how the build ended. The console is read from its start,
 * then each new piece while the build writes; the newest lines are kept (KEEP_CONSOLE_LINES) and only the rows in view
 * are rendered, so a 50 MB log stays light.
 * It arrives in place of the list's width, and its log as one block once read: no line moves by itself. A stage that
 * starts while the build is watched pops its name in; a state that changed pulses its mark. Closed, it fades out.
 */
function Console(props: { job: string; build: JenkinsBuild; params: JenkinsParam[]; now: number; /** Opened by the person (not with the page): it arrives. */ arrive: boolean
  /** Closed: fading out, out of reach. */ leaving: boolean
  /** The class this build's mark pulses with when its result changed by itself (the list's). */ changed: string;
  /** An abort of this build is on its way, or Jenkins refused it. */ stopping: boolean; stopFailed: boolean; onAbort(): void; onClose(): void; onEnded(): void
  /** 用同样参数再跑 (greyed, saying why, when the job cannot be built now). */ buildable: boolean; onRerun(): void }): ReactElement {
  const { build } = props
  const [log, setLog] = useState<ConsoleLog>({ lines: [''], dropped: 0 })
  const [error, setError] = useState<unknown>(null)
  const [more, setMore] = useState(true)
  // A long log comes in cut pieces read back to back: until the first whole one it is only catching up on what was
  // there, and none of that is news.
  const [caughtUp, setCaughtUp] = useState(false)
  // The line a jump (the first error, a search step) landed on, by its place in the whole log, marked so the eye finds it.
  const [landed, setLanded] = useState<number | null>(null)
  const root = useRef<HTMLDivElement>(null)
  const [view, setView] = useState({ top: 0, height: 0 })
  const [toggled, setToggled] = useState<Record<number, boolean>>({})
  const [query, setQuery] = useState('')
  const [hit, setHit] = useState(0)
  const [tab, setTab] = useState<'console' | 'params'>('console')
  const next = useRef(0)
  const box = useRef<HTMLDivElement>(null)
  const atBottom = useRef(true)
  const { onEnded } = props
  useEffect(() => {
    let stopped = false
    let timer = 0
    // 强制更新 lists a follow still reading (「停止它们并更新」 ends it; the build on Jenkins goes on).
    const release = holdBusy('jenkins_follow', () => { stopped = true; window.clearTimeout(timer) })
    const read = async (): Promise<void> => {
      try {
        const chunk = await jenkinsConsole(props.job, build.number, next.current)
        if (stopped) return
        next.current = chunk.next
        if (chunk.text) setLog((now) => appendConsole(now, chunk.text))
        setMore(chunk.more)
        if (!chunk.cut) setCaughtUp(true)
        if (chunk.more) timer = window.setTimeout(() => void read(), chunk.cut ? 0 : POLL_MS)
        else { release(); onEnded() }
      } catch (failure) {
        release()
        if (!stopped) setError(failure)
      }
    }
    void read()
    return () => { stopped = true; window.clearTimeout(timer); release() }
  }, [props.job, build.number, onEnded])
  const { lines } = log
  const stages = useMemo(() => stagesOf(lines, build.result, more), [lines, build.result, more])
  const hits = useMemo(() => matchLines(lines, query, stages), [lines, query, stages])
  const hitStages = useMemo(() => new Set(hits.map((line) => stageOfLine(stages, line))), [hits, stages])
  const rows = useMemo(() => rowsOf(lines, stages, (k) => hitStages.has(k) || (toggled[k] ?? openByDefault(stages[k]!))), [stages, toggled, hitStages])
  const firstError = useMemo(() => lines.findIndex(isErrorLine), [lines])
  const arrived = lines.length > 1 || lines[0] !== ''
  // The stages with a header, each known by where its header is in the whole log (the oldest lines dropped move none).
  // 'log' stands for the log itself: the stages there when it was opened, read to its end, are known, not new (the log
  // arrives as one block); one that starts later pops in, and one whose state changed pulses its mark. The part before
  // the first stage is 'start'; once the oldest lines are dropped it may be what is left of a stage, and it marks nothing.
  const stageKey = (stage: Stage): string => (stage.name === '' ? 'start' : String(log.dropped + stage.from))
  const stageStates = new Map(stages.filter((stage) => stage.name !== null && (stage.name !== '' || log.dropped === 0)).map((stage) => [stageKey(stage), stage.state]))
  const stageMotion = useListMotion('jenkins:stages', caughtUp ? ['log', ...stageStates.keys()] : [], (key) => stageStates.get(key))
  const stopLook = useSettle(props.stopping, props.stopFailed)
  const consoleIn = useArrival(true, props.arrive)
  // The log's tab shown again: its search, the first-error jump and how the build ended arrive with its rows.
  const tabIn = useArrival(tab === 'console', false)
  const logIn = useArrival(arrived && tab === 'console')
  const paramsIn = useArrival(tab === 'params')
  const errorIn = useArrival(error !== null)
  const droppedIn = useArrival(log.dropped > 0)
  // The jump to the first error pops in when the log first has one; after that it comes with its tab.
  const firstErrorIn = useArrival(firstError >= 0)
  // In a narrow window the console opens under the list, perhaps out of sight: opened here, it is brought into view.
  useEffect(() => {
    const el = root.current
    const list = el?.previousElementSibling
    if (props.arrive && el && list && el.getBoundingClientRect().top >= list.getBoundingClientRect().bottom) el.scrollIntoView({ block: 'nearest', behavior: motionWanted() ? 'smooth' : 'auto' })
  }, [props.arrive])
  const shown = Math.max(MIN_VIEW_ROWS, Math.ceil(view.height / ROW_PX)) + 2 * MARGIN_ROWS
  const from = Math.max(0, Math.floor(view.top / ROW_PX) - MARGIN_ROWS)
  const to = Math.min(rows.length, from + shown)
  const reveal = (line: number): void => {
    const k = stageOfLine(stages, line)
    setToggled((now) => ({ ...now, [k]: true }))
    setLanded(log.dropped + line)
    // Moved away from the newest line: a piece written meanwhile does not take it back there.
    atBottom.current = false
    // After the stage opens, its row exists: scroll it to the middle, gliding there with motion (the rows in view
    // follow the scroll).
    window.requestAnimationFrame(() => {
      const el = box.current
      const index = rowsOf(lines, stages, (j) => j === k || hitStages.has(j) || (toggled[j] ?? openByDefault(stages[j]!))).findIndex((r) => r.kind === 'line' && r.line === line)
      if (!el || index < 0) return
      const top = Math.max(0, index * ROW_PX - el.clientHeight / 2)
      if (motionWanted()) { el.scrollTo({ top, behavior: 'smooth' }); return }
      el.scrollTop = top
      setView({ top: el.scrollTop, height: el.clientHeight })
    })
  }
  const go = (next: number): void => {
    setHit(next)
    reveal(hits[next]!)
  }
  // While the build writes, stay at the newest line unless the reader scrolled up.
  useEffect(() => {
    const el = box.current
    if (!el || !more || !atBottom.current) return
    el.scrollTop = el.scrollHeight
    setView({ top: el.scrollTop, height: el.clientHeight })
  }, [rows.length, more])
  const tone = toneOf(build)
  const ended = !more && !build.building
  const endIn = useArrival(ended && Boolean(build.result))
  // A finished build: how each step went and what it covered, read whole from its console by Rust.
  const [outcome, setOutcome] = useState<JenkinsDeploy | null>(null)
  useEffect(() => {
    if (!ended) return
    let stopped = false
    jenkinsBuilds(props.job, { limit: 1, deployOf: [build.number] })
      .then((found) => { const one = found.deploys?.[String(build.number)]?.deploy; if (!stopped && one) setOutcome(one) })
      .catch(() => undefined)
    return () => { stopped = true }
  }, [ended, props.job, build.number])
  const meta = [whoOf(build), clock(build.timestamp), build.building ? o('jenkins.running') : o('jenkins.took', { t: duration(build.durationMs) })].filter(Boolean).join('，')
  const step = (by: number): void => { if (hits.length > 0) go((hit + by + hits.length) % hits.length) }
  const currentHit = hits[hit]
  const drop = useFindDrop({ query, total: hits.length, current: Math.min(hit, hits.length - 1), onMove: go,
    hit: (i) => ({ at: log.dropped + hits[i]! + 1, text: (lines[hits[i]!] ?? '').trim(), note: stages[stageOfLine(stages, hits[i]!)]?.name || undefined }) })
  return (
    <div ref={root} inert={props.leaving} className={cn(consoleIn.on && 'pg-swap-in', props.leaving && 'pg-leave', '@container flex min-w-0 flex-col overflow-hidden rounded-card bg-[#121317] text-[#d7dae0] shadow-[inset_0_0_0_1px_rgb(255_255_255_/_6%)]')} onAnimationEnd={consoleIn.end} data-testid="jenkins-console">
      <div className="flex flex-wrap items-start gap-x-3 gap-y-2 border-b border-white/[0.08] px-3.5 py-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2.5">
            <strong className="text-[15px] tabular-nums text-white">#{build.number}</strong>
            {/* What an abort works on: a moving light while Jenkins stops the build (a ring without motion), then a
                settle, or a shake when it refused. A result that changed by itself pulses the mark instead. */}
            <span className={cn('inline-flex items-center gap-1.5 rounded-round py-px pl-1.5 pr-2.5 text-xs font-semibold', PILL[tone], stopLook, props.stopping && 'motion-reduce:ring-1 motion-reduce:ring-current')} data-testid="jenkins-console-state"><StateMark tone={tone} className={cn('h-3.5 w-3.5', props.changed)} />{resultLabel(build).text}</span>
          </div>
          <p className="mt-0.5 truncate text-xs text-[#9aa0aa]">{meta}</p>
        </div>
        {/* Not wide enough for both: these go under the build's name, which they would cover. */}
        <div className="flex flex-wrap items-center gap-2 @max-3xl:order-1 @max-3xl:basis-full">
          {tab === 'console' && firstError >= 0 && <button type="button" className={cn(firstErrorIn.on ? 'pg-item-new' : tabIn.on && 'pg-swap-in', 'rounded-tip border border-white/15 px-2.5 py-1 text-xs hover:bg-white/5')}
            onAnimationEnd={(event) => { firstErrorIn.end(event); tabIn.end(event) }} onClick={() => reveal(firstError)} data-testid="jenkins-first-error">{o('jenkins.first_error')}</button>}
          {/* Not `disabled`: greyed, it still shows why on hover. Narrow, it says 再跑. */}
          <button type="button" className="inline-flex items-center gap-1.5 rounded-tip border border-white/15 px-2.5 py-1 text-xs hover:bg-white/5 aria-disabled:cursor-default aria-disabled:opacity-40 aria-disabled:hover:bg-transparent"
            aria-disabled={!props.buildable || undefined} title={props.buildable ? undefined : o('jenkins.rerun_off')} aria-label={o('jenkins.rerun')} onClick={() => { if (props.buildable) props.onRerun() }} data-testid="jenkins-rerun">
            <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" /><span className="max-md:hidden">{o('jenkins.rerun')}</span><span className="md:hidden">{o('jenkins.rerun_short')}</span>
          </button>
          {build.building && <button type="button" className="rounded-tip border border-white/15 px-2.5 py-1 text-xs text-[#ff8f80] hover:bg-white/5" onClick={props.onAbort} data-testid="jenkins-abort">{o('jenkins.abort')}</button>}
        </div>
        <button type="button" className="px-1 text-lg leading-none text-[#9aa0aa] hover:text-white" aria-label={o('jenkins.close_console')} onClick={props.onClose} data-testid="jenkins-console-close">×</button>
        <div role="tablist" className="order-2 flex basis-full gap-1">
          {(['console', 'params'] as const).map((one) => (
            <button key={one} type="button" role="tab" aria-selected={tab === one} onClick={() => setTab(one)} data-testid={`jenkins-tab-${one}`}
              className={cn('rounded-tip px-2.5 py-1 text-xs font-medium transition-colors', tab === one ? 'bg-white/10 text-white' : 'text-[#9aa0aa] hover:text-white')}>
              {one === 'console' ? o('jenkins.tab_console') : o('jenkins.params_n', { n: Object.keys(build.parameters).length })}
            </button>
          ))}
        </div>
        {tab === 'console' && <label ref={drop.anchor} className={cn(tabIn.on && 'pg-swap-in', 'order-2 flex basis-full items-center gap-1.5 rounded-tip border border-white/15 px-2 py-1 focus-within:border-sky-400')} onAnimationEnd={tabIn.end}>
          <Search className="h-3.5 w-3.5 shrink-0 text-[#9aa0aa]" aria-hidden="true" />
          <input type="search" {...drop.input} aria-label={o('jenkins.find_console')} value={query} className="min-w-0 flex-1 bg-transparent text-xs text-white outline-none" data-testid="jenkins-find"
            onChange={(event) => { setQuery(event.target.value); setHit(0); setLanded(null); const first = matchLines(lines, event.target.value, stages)[0]; if (first !== undefined) reveal(first) }}
            onKeyDown={(event) => { if (!drop.key(event) && event.key === 'Enter') { event.preventDefault(); step(event.shiftKey ? -1 : 1) } }} />
          {query.trim() !== '' && <span className="text-[11.5px] tabular-nums text-[#9aa0aa]" data-testid="jenkins-find-count">{hits.length === 0 ? o('jenkins.found_none') : o('jenkins.found', { i: hit + 1, n: hits.length })}</span>}
          <button type="button" className="px-1 text-xs text-[#c0c4cc] disabled:opacity-40" aria-label={o('jenkins.previous')} disabled={hits.length === 0} onClick={() => step(-1)}>↑</button>
          <button type="button" className="px-1 text-xs text-[#c0c4cc] disabled:opacity-40" aria-label={o('jenkins.next')} disabled={hits.length === 0} onClick={() => step(1)}>↓</button>
        </label>}
        {tab === 'console' && drop.drop}
      </div>
      {/* A tab's content arrives in place of the other's (the log's rows do the same when it is shown again). */}
      {tab === 'params' && <div className={paramsIn.on ? 'pg-swap-in' : undefined} onAnimationEnd={paramsIn.end}><BuildParams params={props.params} values={build.parameters} /></div>}
      {error !== null && <div className={cn(errorIn.on && 'pg-swap-in', 'p-3')} onAnimationEnd={errorIn.end}><ProblemNote error={error} /></div>}
      {tab === 'console' && outcome && <JenkinsSteps deploy={outcome} />}
      {log.dropped > 0 && <p className={cn(droppedIn.on && 'pg-swap-in', 'px-4 pt-2 text-xs text-[#9aa0aa]')} onAnimationEnd={droppedIn.end} data-testid="jenkins-dropped">{tn('ops.jenkins.dropped_lines', log.dropped)}</p>}
      <div ref={box} data-testid="jenkins-log" hidden={tab !== 'console'}
        onScroll={(event) => { const el = event.currentTarget; atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40; setView({ top: el.scrollTop, height: el.clientHeight }) }}
        className="max-h-[calc(100vh-300px)] min-h-[280px] overflow-auto py-1.5 font-mono text-[12px] [scrollbar-width:thin]">
        <div style={{ height: from * ROW_PX }} aria-hidden="true" />
        {/* The rows in view, one block: it arrives when the log is first read and when its tab is shown again (never the
            scrolling box, never a line). */}
        <div className={logIn.on ? 'pg-swap-in' : undefined} onAnimationEnd={logIn.end} data-testid="jenkins-log-rows">
          {rows.slice(from, to).map((row) => {
            if (row.kind === 'stage') {
              const stage = stages[row.stage]!
              const isOpen = hitStages.has(row.stage) || (toggled[row.stage] ?? openByDefault(stage))
              const key = stageKey(stage)
              return (
                <button key={`s${row.stage}`} type="button" aria-expanded={isOpen} data-testid="jenkins-stage" data-state={stage.state}
                  onClick={() => setToggled((now) => ({ ...now, [row.stage]: !isOpen }))}
                  style={{ height: ROW_PX }} className={cn('flex w-full items-center gap-2 px-3 text-left font-sans text-[12.5px] font-semibold hover:bg-white/5', stage.state === 'skip' ? 'text-[#8a909a]' : 'text-white', stage.state === 'bad' && isOpen && 'bg-destructive/[0.07]')}>
                  <StateMark tone={stage.state === 'skip' ? 'skip' : stage.state} className={cn('h-3.5 w-3.5', stageMotion.dot(key))} />
                  {/* The name, not the row: a row as wide as the log would reach past it as it settles. */}
                  <span className={cn('min-w-0 flex-1 truncate', stageMotion.row(key).className === 'pg-item-new' && 'pg-item-new')}>{stage.name || o('jenkins.start')}</span>
                  <span className="text-[11.5px] font-normal text-[#8a909a]">{stage.state === 'skip' ? o('jenkins.skipped') : tn('ops.jenkins.lines_n', shownLines(lines, stage).length)}</span>
                  <ChevronRight className={cn('h-3.5 w-3.5 text-[#8a909a] transition-transform', isOpen && 'rotate-90')} aria-hidden="true" />
                </button>
              )
            }
            const line = lines[row.line] ?? ''
            const bad = isErrorLine(line)
            return (
              <div key={`l${row.line}`} data-line={row.line} style={{ height: ROW_PX, lineHeight: `${ROW_PX}px` }}
                className={cn('grid grid-cols-[52px_max-content] whitespace-pre pr-4', bad && 'bg-destructive/[0.14] shadow-[inset_2px_0_0_var(--color-destructive)] text-[#ffb3a8]', row.line === currentHit && 'bg-yellow-400/10',
                  log.dropped + row.line === landed && 'ring-1 ring-inset ring-yellow-400/60')}>
                <span className={cn('select-none pr-3 text-right', bad ? 'text-[#ff8f80]' : 'text-[#5c616b]')}>{log.dropped + row.line + 1}</span>
                <span className={cn(isPipelineNoise(line) && !bad && 'text-[#7d838e]')}>{marked(line, query)}</span>
              </div>
            )
          })}
        </div>
        <div style={{ height: (rows.length - to) * ROW_PX }} aria-hidden="true" />
        {ended && build.result && (
          <div className={cn((endIn.on || tabIn.on) && 'pg-swap-in', 'mx-3 mb-1.5 mt-2 flex items-center gap-2 rounded-control px-3 py-2 font-sans text-[12.5px] font-semibold', PILL[tone])}
            onAnimationEnd={(event) => { endIn.end(event); tabIn.end(event) }} data-testid="jenkins-end">
            <StateMark tone={tone} className="h-3.5 w-3.5" />{o(`jenkins.end_${tone === 'ok' ? 'ok' : tone === 'bad' ? 'bad' : tone === 'warn' ? 'warn' : 'stop'}`)}
            <span className="ml-auto font-mono text-[11.5px] font-normal opacity-70">Finished: {build.result}</span>
          </div>
        )}
      </div>
    </div>
  )
}

/** What a build ran with, in the job's parameter order (then any the job no longer defines); passwords are never shown. */
function BuildParams(props: { params: JenkinsParam[]; values: Record<string, string> }): ReactElement {
  const known = new Set(props.params.map((p) => p.name))
  const rows = [
    ...props.params.map((p) => ({ name: p.name, kind: p.kind, description: p.description, value: p.kind.includes('Password') ? null : props.values[p.name] ?? '' })),
    ...Object.keys(props.values).filter((name) => !known.has(name)).map((name) => ({ name, kind: '', description: '', value: props.values[name] ?? '' })),
  ]
  if (rows.length === 0) return <p className="px-4 py-6 text-sm text-[#9aa0aa]">{o('jenkins.no_params_used')}</p>
  // A list (several services) shows each item; a switch shows on or off; the rest is the text it was.
  const show = (r: (typeof rows)[number]): ReactNode => {
    if (r.value === null) return <span className="text-xs text-[#7d838e]">{o('jenkins.password_hidden')}</span>
    if (r.value === '') return <span className="text-xs text-[#7d838e]">{o('jenkins.empty_value')}</span>
    if (r.kind.includes('Boolean') || r.value === 'true' || r.value === 'false') {
      const on = r.value === 'true'
      return <span className={cn('inline-flex items-center gap-1.5 rounded-round px-2 py-px font-sans text-xs font-semibold', on ? 'bg-success/15 text-success' : 'bg-white/[0.08] text-[#9aa0aa]')}>
        <span className={cn('h-1.5 w-1.5 rounded-round', on ? 'bg-success' : 'bg-[#7d838e]')} aria-hidden="true" />{on ? o('jenkins.on') : o('jenkins.off')}</span>
    }
    const items = r.value.split(',').map((v) => v.trim()).filter(Boolean)
    if (items.length > 1 || isActiveChoice(r.kind)) {
      return <span className="flex flex-wrap gap-1.5" data-testid={`jenkins-param-items-${r.name}`}>
        {items.map((v) => <span key={v} className="rounded-tip bg-white/[0.08] px-2 py-0.5 font-mono text-xs text-white">{v}</span>)}
        <span className="self-center font-sans text-[11.5px] text-[#7d838e]">{o('jenkins.items_n', { n: items.length })}</span>
      </span>
    }
    return <span className="font-mono text-[12.5px] text-white">{r.value}</span>
  }
  return (
    <dl className="max-h-[calc(100vh-300px)] overflow-auto px-2 py-2 [scrollbar-width:thin]" data-testid="jenkins-build-params">
      {rows.map((r) => (
        <div key={r.name} className="grid grid-cols-[minmax(130px,30%)_1fr] items-baseline gap-x-5 rounded-control px-2.5 py-2.5 hover:bg-white/[0.03]">
          <dt className="min-w-0 break-all font-mono text-xs text-[#9aa0aa]" title={r.description || undefined}>{r.name}</dt>
          <dd className="min-w-0 break-all">{show(r)}
            {/* Always there, one line (all of it on hover): shown on hover only, it pushed every row under it down. */}
            {r.description && <span className="mt-1 block truncate text-[11.5px] leading-snug text-[#7d838e]" title={r.description}>{r.description}</span>}
          </dd>
        </div>
      ))}
    </dl>
  )
}
