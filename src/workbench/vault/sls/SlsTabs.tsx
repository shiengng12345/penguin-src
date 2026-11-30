// The log page's top row, as the SLS console's but with investigations: the case chip (排查, a dropdown of what is
// being looked into today), the tabs of that case (right click: rename, duplicate, pin, new-log mark, move, close
// others), and 切换: a centred project picker (env tabs, search, 地区); on a narrow window it goes on to the logstores.
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactElement, type ReactNode } from 'react'
import { ArrowLeft, Bell, Check, ChevronDown, Database, Pin, Plus, Search, Star, X } from 'lucide-react'

import { Segmented, Tag, useModalFocus } from '../../components/page'
import { cn } from '../../features/workbench/cn'
import { fuzzyFilter } from '../../lib/fuzzy'
import type { SlsProject, SlsRegion } from '../opsApi'
import type { SlsCase, SlsTab } from '../opsLocal'
import { o } from '../ops.strings'
import { motionWanted, useLeave, type RowMotion } from '../motion'
import { ProblemNote, Quiet } from '../parts'
import { CHOICE, FIND, GroupHead, Pop, arrows, narrow, useArrive } from './slsParts'
import { tabName } from './slsCases'

type Loaded<T> = { state: 'loading' } | { state: 'ok'; value: T } | { state: 'error'; error: unknown }

/** How long a closed tab's chip stays, fading out (motion.css: --pg-motion-out). */
const LEAVE_MS = 110

/**
 * The tabs to draw: the open ones in their order, and for a moment the ones just closed (`leaving`), each where it was,
 * so its chip fades out instead of vanishing. Another case's tabs are another row: nothing of the last one stays.
 */
export function useLeavingTabs(caseId: string, tabs: readonly SlsTab[]): Array<{ tab: SlsTab; leaving: boolean }> {
  const [seen, setSeen] = useState<{ caseId: string; tabs: readonly SlsTab[]; gone: ReadonlyArray<{ tab: SlsTab; at: number }> }>({ caseId, tabs, gone: [] })
  let now = seen
  if (seen.caseId !== caseId || seen.tabs.length !== tabs.length || seen.tabs.some((tab, i) => tab !== tabs[i])) {
    const open = new Set(tabs.map((tab) => tab.id))
    const closed = seen.caseId === caseId && motionWanted() ? seen.tabs.flatMap((tab, at) => (open.has(tab.id) ? [] : [{ tab, at }])) : []
    const still = seen.caseId === caseId ? seen.gone.filter((one) => !open.has(one.tab.id)) : []
    now = { caseId, tabs, gone: [...still, ...closed] }
    setSeen(now)
  }
  const waiting = now.gone.length > 0
  const last = now.gone.at(-1)?.tab.id
  useEffect(() => {
    if (!waiting) return
    const timer = window.setTimeout(() => setSeen((current) => ({ ...current, gone: [] })), LEAVE_MS)
    return () => window.clearTimeout(timer)
  }, [waiting, last])
  const drawn = tabs.map((tab) => ({ tab, leaving: false }))
  for (const one of [...now.gone].sort((a, b) => a.at - b.at)) drawn.splice(Math.min(one.at, drawn.length), 0, { tab: one.tab, leaving: true })
  return drawn
}

/** One tab: its name (or a field to rename it), the new-log count, and × unless pinned. Middle click closes. */
export function TabChip(props: {
  tab: SlsTab; on: boolean; fresh: number; renaming: boolean; onShow(): void; onClose(): void; onMenu(x: number, y: number, anchor: HTMLElement): void; onRename(name: string | null): void
  /** Its row's marks (motion.ts): a tab just opened pops in. */
  motion?: RowMotion
  /** The count of new logs changed: its class (it rolls in once). */
  flash?: string
  /** The row draws one mark that slides to the tab shown: this tab does not draw its own. */
  slides?: boolean
  /** Closed, fading out: not seen by a screen reader, not clicked or focused. */
  leaving?: boolean
  /** Its project is not the one the side list shows: that project, in small muted type over its name. */
  from?: string
  /** Opened in another region (its region): greyed, kept; shown, it offers to switch back. */
  away?: string
}): ReactElement {
  const { tab } = props
  const name = tabName(tab)
  // Pinned or unpinned, it moves to the other end of the row: it pops in where it lands.
  const moved = useArrive(tab.pinned ? 'pinned' : 'free', 'pg-item-new')
  return (
    <div className={cn(props.motion?.className, moved, props.leaving && 'pg-leave', 'group relative flex max-w-[220px] shrink-0 items-center gap-1 border-r border-[var(--pg-ly-line-soft)] px-2.5 text-[12.5px] transition-colors', props.on ? 'bg-card font-semibold text-foreground' : 'text-muted-foreground hover:bg-card/40 hover:text-foreground', props.away && 'opacity-55')}
      style={props.motion?.style} inert={props.leaving} aria-hidden={props.leaving || undefined} data-on={props.on && !props.leaving ? '' : undefined}
      onContextMenu={(event) => { event.preventDefault(); props.onMenu(event.clientX, event.clientY, event.currentTarget) }}
      onAuxClick={(event) => { if (event.button === 1 && !tab.pinned) { event.preventDefault(); props.onClose() } }} data-testid={props.leaving ? undefined : 'sls-tab-cell'} data-pinned={tab.pinned ? 'true' : undefined}>
      {props.on && !props.slides && <span aria-hidden="true" className="absolute inset-x-0 top-0 h-[2px] bg-primary" />}
      {props.renaming ? (
        <input autoFocus defaultValue={tab.name ?? ''} aria-label={o('sls.tab.name')} data-testid="sls-tab-rename" className="h-6 w-[140px] rounded-control border border-[var(--pg-ly-line)] bg-card px-1.5 text-[12.5px] font-normal outline-none"
          onKeyDown={(event) => { if (event.key === 'Enter') props.onRename(event.currentTarget.value); if (event.key === 'Escape') props.onRename(null) }} onBlur={(event) => props.onRename(event.currentTarget.value)} />
      ) : (
        <button type="button" role="tab" aria-selected={props.on} title={`${props.away ? `${props.away} · ` : ''}${tab.project} / ${tab.logstore}${tab.query ? ` · ${tab.query}` : ''}`} aria-label={`${tab.project} / ${name}`} data-away={props.away ? 'true' : undefined} onClick={props.onShow} data-testid="sls-tab" className="flex h-full min-w-0 items-center gap-1 outline-none focus-visible:underline">
          {tab.pinned && <Pin className="h-3 w-3 shrink-0" aria-label={o('sls.tab.pinned')} />}
          {tab.notify && <Bell className="h-3 w-3 shrink-0 opacity-70" aria-label={o('sls.tab.notify')} />}
          {props.from || props.away ? (
            <span className="flex min-w-0 flex-col items-start leading-[1.15]">
              <span className="max-w-full truncate text-[10px] font-normal text-muted-foreground" data-testid="sls-tab-project">{props.away ? o('sls.tab.away', { region: props.away }) : props.from}</span>
              <span className="max-w-full truncate">{name}</span>
            </span>
          ) : <span className="truncate">{name}</span>}
        </button>
      )}
      {props.fresh > 0 && <span className={cn('shrink-0 rounded-tiny bg-destructive/15 px-1 text-[10.5px] font-semibold text-destructive', props.flash)} data-testid="sls-tab-fresh">{o('sls.tab.new_logs', { n: props.fresh > 999 ? '999+' : props.fresh })}</span>}
      {!tab.pinned && (
        <button type="button" className="grid h-4 w-4 shrink-0 place-items-center rounded-control opacity-50 hover:bg-[var(--pg-ly-well)] hover:opacity-100" aria-label={o('sls.tab_close', { name })} onClick={props.onClose} data-testid="sls-tab-close"><X className="h-3 w-3" aria-hidden="true" /></button>
      )}
    </div>
  )
}

/** A small menu at the pointer: arrow keys move, Escape or a click outside closes (focus back where it was). */
export function PointMenu(props: { x: number; y: number; label: string; anchor: HTMLElement | null; onClose(): void; children: ReactNode; testId: string; /** Closed, fading out: not clicked, focused or typed into. */ leaving?: boolean }): ReactElement {
  const box = useRef<HTMLDivElement>(null)
  const [at, setAt] = useState({ left: props.x, top: props.y })
  useLayoutEffect(() => {
    const width = box.current?.offsetWidth ?? 220
    const height = box.current?.offsetHeight ?? 300
    setAt({ left: Math.max(8, Math.min(props.x, window.innerWidth - width - 8)), top: Math.max(8, Math.min(props.y, window.innerHeight - height - 8)) })
  }, [props.x, props.y])
  const onClose = useRef(props.onClose)
  onClose.current = props.onClose
  const { leaving } = props
  // Opened (again, where it was still fading out): its first item takes the keyboard.
  useEffect(() => { if (!leaving) box.current?.querySelector<HTMLElement>('[role="menuitem"],[role="menuitemcheckbox"]')?.focus() }, [leaving])
  useEffect(() => {
    const away = (event: MouseEvent): void => { if (!box.current?.contains(event.target as Node)) onClose.current() }
    document.addEventListener('mousedown', away)
    return () => document.removeEventListener('mousedown', away)
  }, [])
  const keys = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); props.onClose(); props.anchor?.querySelector<HTMLElement>('[role="tab"]')?.focus(); return }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    const items = [...(box.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]') ?? [])]
    const index = items.indexOf(document.activeElement as HTMLElement)
    event.preventDefault()
    items[(index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus()
  }
  return (
    <div ref={box} role="menu" aria-label={props.label} onKeyDown={keys} data-testid={props.testId} style={{ left: at.left, top: at.top }} inert={leaving} aria-hidden={leaving || undefined}
      className={cn('pg-ly-sheet pg-ly-open fixed z-50 flex w-[220px] origin-top-left flex-col p-1.5', leaving && 'pg-leave')}>
      {props.children}
    </div>
  )
}

export function MenuItem(props: { children: ReactNode; onPick(): void; testId: string; checked?: boolean; danger?: boolean }): ReactElement {
  return (
    <button type="button" role={props.checked === undefined ? 'menuitem' : 'menuitemcheckbox'} aria-checked={props.checked} tabIndex={-1} onClick={props.onPick} data-testid={props.testId}
      className={cn(CHOICE, 'min-h-7 py-1 text-[12.5px]', props.danger && 'text-destructive')}>
      <span className="min-w-0 flex-1 truncate">{props.children}</span>
      {props.checked && <Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
    </button>
  )
}

/** The case chip: the case shown, and a dropdown to change, add, rename or end one. */
export function CaseMenu(props: { cases: readonly SlsCase[]; current: SlsCase; onPick(id: string): void; onAdd(): void; onRename(id: string, name: string): void; onEnd(id: string): void }): ReactElement {
  const [open, setOpen] = useState(false)
  const [renaming, setRenaming] = useState<string | null>(null)
  const [ending, setEnding] = useState<string | null>(null)
  const change = (next: boolean): void => { setOpen(next); if (!next) { setRenaming(null); setEnding(null) } }
  return (
    <Pop open={open} onOpenChange={change} testId="sls-case" label={o('sls.case.pick', { name: props.current.name })} title={o('sls.case.pick', { name: props.current.name })} panelClassName="w-[280px]"
      className="flex h-full max-w-[180px] items-center gap-1.5 border-r border-[var(--pg-ly-line-soft)] px-2.5 text-[12.5px] font-semibold hover:bg-card/40"
      trigger={<><span aria-hidden="true" className="h-2 w-2 shrink-0 rounded-round bg-[var(--pg-ly-warn-ink)]" /><span className="truncate" data-testid="sls-case-name">{props.current.name}</span><ChevronDown className="h-3 w-3 shrink-0" aria-hidden="true" /></>}>
      <GroupHead>{o('sls.case.list')}</GroupHead>
      {props.cases.map((one) => (
        <div key={one.id} className="flex flex-col" data-testid="sls-case-item">
          {renaming === one.id ? (
            <form className="flex gap-1 px-1 py-0.5" onSubmit={(event) => { event.preventDefault(); const name = new FormData(event.currentTarget).get('name'); if (typeof name === 'string' && name.trim()) props.onRename(one.id, name.trim()); setRenaming(null) }}>
              <input name="name" autoFocus defaultValue={one.name} aria-label={o('sls.case.name')} className={cn(FIND, 'h-7 text-[12.5px]')} data-testid="sls-case-rename-input" />
              <button type="submit" className="rounded-control px-2 text-[12.5px] font-semibold text-primary hover:bg-[var(--pg-ly-well)]">{o('sls.case.save')}</button>
            </form>
          ) : (
            <button type="button" data-choice onKeyDown={arrows} className={cn(CHOICE, one.id === props.current.id && 'font-semibold')} aria-current={one.id === props.current.id ? 'true' : undefined} onClick={() => { props.onPick(one.id); change(false) }} data-testid="sls-case-option">
              <span aria-hidden="true" className={cn('h-2 w-2 shrink-0 rounded-round', one.id === props.current.id ? 'bg-[var(--pg-ly-warn-ink)]' : 'bg-[var(--pg-ly-line)]')} />
              <span className="min-w-0 flex-1 truncate">{one.name}</span>
              <span className="shrink-0 text-[11.5px] font-normal text-muted-foreground">{o('sls.case.tabs', { n: one.tabs.length })}</span>
            </button>
          )}
          {one.id === props.current.id && renaming === null && (
            <div className="flex gap-1 px-2 pb-1 text-[11.5px]">
              <button type="button" className="rounded-control px-1.5 py-0.5 text-muted-foreground hover:bg-[var(--pg-ly-well)] hover:text-foreground" onClick={() => setRenaming(one.id)} data-testid="sls-case-rename">{o('sls.case.rename')}</button>
              <button type="button" className="rounded-control px-1.5 py-0.5 text-muted-foreground hover:bg-[var(--pg-ly-well)] hover:text-destructive" data-testid="sls-case-end"
                onClick={() => { if (ending === one.id) { props.onEnd(one.id); change(false) } else setEnding(one.id) }}>{ending === one.id ? o('sls.case.end_sure') : o('sls.case.end')}</button>
            </div>
          )}
        </div>
      ))}
      <div className="mt-1 border-t border-[var(--pg-ly-line-soft)] pt-1">
        <button type="button" data-choice onKeyDown={arrows} className={CHOICE} onClick={() => { props.onAdd(); change(false) }} data-testid="sls-case-new"><Plus className="h-3.5 w-3.5" aria-hidden="true" />{o('sls.case.new')}</button>
      </div>
    </Pop>
  )
}

/** A project name's words (split on - _ .; a number at a word's end left off: `uat2` is `uat`) that say its environment.
 *  Only these three get a tab; `preprod`, `test`, `dev`, `sit`, `stg` and no such word go to 「其他」. */
const ENV_WORD: Record<string, string> = { prod: 'PROD', production: 'PROD', uat: 'UAT', qat: 'QAT' }
export const ENVS = ['PROD', 'UAT', 'QAT'] as const
/** The environment a project's name says, or null (「其他」). Two of them in one name: PROD first (it must not hide). Only
 *  for finding a project, never for where a query goes. */
export function envOf(name: string): string | null {
  const said = new Set(name.toLowerCase().split(/[-_.]/).map((word) => ENV_WORD[word.replace(/\d+$/, '')]))
  return ENVS.find((env) => said.has(env)) ?? null
}
/** The env tabs: 全部 first, PROD / UAT / QAT with projects, 其他 last when it has any. */
export function envTabs(names: readonly string[]): Array<{ value: string; n: number }> {
  const count = new Map<string, number>()
  for (const name of names) { const env = envOf(name) ?? 'other'; count.set(env, (count.get(env) ?? 0) + 1) }
  return [{ value: 'all', n: names.length }, ...[...ENVS, 'other'].filter((one) => count.has(one)).map((value) => ({ value, n: count.get(value)! }))]
}

type PickerProps = {
  projects: readonly SlsProject[]
  current: string
  stores(project: string): Loaded<string[]> | undefined
  onLoad(project: string): void
  favourites: ReadonlySet<string>
  regions: Loaded<SlsRegion[]> | null
  endpoint: string
  onRegions(): void
  onRegion(region: SlsRegion): void
  /** A project picked: it becomes the one the side list shows. */
  onPick(project: string): void
  /** A narrow window (no side list): a logstore picked in the picker's second step. */
  onOpen(project: string, logstore: string): void
  defaultProject: string | null
  /** A default being saved: 设为默认 / 取消默认 wait for it. */
  defaultBusy?: boolean
  onDefault(project: string | null): void
  /** Asks it open from outside (⌘K's project, or 「Logstore」 on a narrow window): `step` its logstores, else the projects.
   *  A new `n` opens it again. */
  ask?: { step: string | null; n: number }
}

/** 切换: a centred picker of projects (env tabs, search, 地区). Picking one switches the page to it; its logstores are
 *  the side list. On a narrow window (no side list) the picker then shows that project's logstores. */
export function SwitchPanel(props: PickerProps): ReactElement {
  const [open, setOpen] = useState(false)
  const [startStep, setStartStep] = useState<string | null>(null)
  const { shown, leaving } = useLeave(open)
  const asked = props.ask?.n ?? 0
  useEffect(() => { if (asked > 0) { setStartStep(props.ask!.step); setOpen(true) } }, [asked]) // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <>
      <button type="button" aria-haspopup="dialog" aria-expanded={open} aria-label={o('sls.switch.title')} title={o('sls.switch.title')} onClick={() => { setStartStep(null); setOpen(true) }} data-testid="sls-switch"
        className="shrink-0 rounded-control px-1.5 py-0.5 text-[12px] font-semibold text-primary hover:bg-[var(--pg-ly-well)]">{o('sls.switch')}</button>
      {shown && <Picker {...props} startStep={startStep} leaving={leaving} onClose={() => setOpen(false)} />}
    </>
  )
}

export const envName = (value: string): string => (value === 'all' ? o('sls.switch.env_all') : value === 'other' ? o('sls.switch.env_other') : value)

function Picker(props: PickerProps & { startStep: string | null; leaving: boolean; onClose(): void }): ReactElement {
  const panel = useRef<HTMLElement>(null)
  useModalFocus(panel, props.onClose)
  const [find, setFind] = useState('')
  const [step, setStep] = useState<string | null>(props.startStep)
  // Always opens on 全部: a filter left on from last time would hide projects.
  const [env, setEnv] = useState('all')
  const [storeFind, setStoreFind] = useState('')
  const { onRegions, onLoad } = props
  // The project shown now is in sight as the picker opens.
  useEffect(() => { onRegions(); panel.current?.querySelector('[aria-current="true"]')?.scrollIntoView({ block: 'nearest' }) }, []) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (step) onLoad(step) }, [step, onLoad])
  const tabs = envTabs(props.projects.map((p) => p.name))
  const inTab = env === 'all' ? props.projects : props.projects.filter((p) => (envOf(p.name) ?? 'other') === env)
  const list = fuzzyFilter(inTab, find, (p) => p.name)
  const elsewhere = find && env !== 'all' ? fuzzyFilter(props.projects, find, (p) => p.name).length - list.length : 0
  const regions = props.regions?.state === 'ok' ? props.regions.value : []
  const regionsArrive = useArrive(regions.length > 1)
  const pick = (name: string): void => {
    props.onPick(name)
    // No side list on a narrow window: its logstores are picked here.
    if (narrow()) setStep(name)
    else props.onClose()
  }
  const stores = step ? props.stores(step) : undefined
  const names = stores?.state === 'ok' ? fuzzyFilter(stores.value, storeFind, (name) => name) : []
  const sorted = step ? [...names.filter((name) => props.favourites.has(`${step}/${name}`)), ...names.filter((name) => !props.favourites.has(`${step}/${name}`))] : []
  return (
    <div className="fixed inset-0 z-50 grid place-items-center p-6 max-md:p-3" inert={props.leaving}>
      <div className={cn('pg-scrim-in absolute inset-0 bg-black/30', props.leaving && 'pg-leave')} onClick={props.onClose} aria-hidden="true" />
      <section ref={panel} role="dialog" aria-modal="true" aria-label={o('sls.switch.title')} data-pop-panel data-testid="sls-switch-panel"
        className={cn('pg-sheet-in relative flex h-[min(600px,84vh)] w-[min(640px,100%)] flex-col rounded-card border border-[var(--pg-ly-line)] bg-card shadow-[0_30px_70px_-24px_rgb(0_0_0_/_60%)]', props.leaving && 'pg-leave')}>
        {/* Its own padding inside: under 768 px the kit makes every dialog the whole screen and takes a dialog's padding off. */}
        <div className="flex min-h-0 flex-1 flex-col gap-2 px-4 pb-3 pt-3.5 max-md:px-3">
        <div className="flex items-center gap-2">
          {step && <button type="button" className="grid h-8 w-8 place-items-center rounded-control text-muted-foreground hover:bg-[var(--pg-ly-well)]" aria-label={o('sls.switch.back')} onClick={() => { setStep(null); setStoreFind('') }} data-testid="sls-switch-back"><ArrowLeft className="h-4 w-4" aria-hidden="true" /></button>}
          <b className="min-w-0 flex-1 truncate text-[15px]">{step ? o('sls.switch.stores', { project: step }) : o('sls.switch.title')}</b>
          {!step && <span className="text-xs text-muted-foreground max-md:hidden">{o('sls.switch.lead')}</span>}
          <button type="button" data-pg-close="" className="grid h-8 w-8 place-items-center rounded-control text-muted-foreground hover:bg-[var(--pg-ly-well)]" aria-label={o('common.close')} onClick={props.onClose} data-testid="sls-switch-close"><X className="h-4 w-4" aria-hidden="true" /></button>
        </div>
        {step ? (
          <>
            <label className="relative block">
              <Search aria-hidden="true" className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
              <input type="search" autoFocus aria-label={o('sls.stores.find')} value={storeFind} onChange={(event) => setStoreFind(event.target.value)} onKeyDown={arrows} className={cn(FIND, 'pl-8')} data-testid="sls-switch-store-find" />
            </label>
            <div className="min-h-0 flex-1 overflow-y-auto">
              {stores === undefined || stores.state === 'loading' ? <Quiet>{o('common.loading')}</Quiet> : stores.state === 'error' ? <ProblemNote error={stores.error} onRetry={() => props.onLoad(step)} /> : (
                <>
                  <GroupHead>{o('sls.stores.all')} · {stores.value.length}</GroupHead>
                  {sorted.map((name) => (
                    <button key={name} type="button" data-choice onKeyDown={arrows} className={cn(CHOICE, 'min-h-8 font-mono text-[12.5px]')} title={name} onClick={() => { props.onOpen(step, name); props.onClose() }} data-testid="sls-switch-store">
                      {props.favourites.has(`${step}/${name}`) ? <Star className="h-3.5 w-3.5 shrink-0 fill-current text-[var(--pg-ly-gold)]" aria-hidden="true" /> : <Database className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />}<span className="truncate">{name}</span>
                    </button>
                  ))}
                  {names.length === 0 && <p className="px-2 text-xs text-muted-foreground">{o('sls.stores.none')}</p>}
                </>
              )}
            </div>
          </>
        ) : (
          <>
            <div className="flex items-center gap-2 max-md:flex-col max-md:items-stretch">
              <label className="relative block min-w-0 flex-1">
                <Search aria-hidden="true" className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                <input type="search" autoFocus aria-label={o('sls.switch.find')} value={find} onChange={(event) => setFind(event.target.value)} data-testid="sls-switch-find"
                  onKeyDown={(event) => { if (event.key === 'Enter' && list[0]) { event.preventDefault(); pick(list[0].name) } else arrows(event) }} className={cn(FIND, 'pl-8')} />
              </label>
              {regions.length > 1 && (
                <label className={cn('flex shrink-0 items-center gap-1.5 text-[12px] text-muted-foreground', regionsArrive)}>{o('sls.region.label')}
                  <select value={props.endpoint} onChange={(event) => { const next = regions.find((one) => one.endpoint === event.target.value); if (next) { props.onRegion(next); props.onClose() } }} data-testid="sls-region"
                    className="h-8 min-w-0 rounded-control border border-[var(--pg-ly-line)] bg-card px-1.5 text-[12.5px] text-foreground max-md:flex-1">
                    {regions.map((one) => <option key={one.endpoint} value={one.endpoint}>{o('sls.conn.region_projects', { region: one.region, n: one.projects })}</option>)}
                  </select>
                </label>
              )}
            </div>
            {tabs.length > 2 && (
              <div className="-mx-1 overflow-x-auto px-1 pb-0.5">
                <Segmented label={o('sls.switch.env')} value={env} onChange={setEnv} testId="sls-switch-env"
                  options={tabs.map((one) => ({ value: one.value, label: <>{envName(one.value)}<span className="ml-1 font-normal text-muted-foreground">{one.n}</span></> }))} />
              </div>
            )}
            <div className="min-h-0 flex-1 overflow-y-auto" role="list" aria-label={o('sls.switch.projects')}>
              {list.map((p) => {
                const isDefault = p.name === props.defaultProject
                const now = p.name === props.current
                return (
                  <div key={p.name} role="listitem" className="group flex items-center gap-1" data-testid="sls-switch-row">
                    <button type="button" data-choice onKeyDown={arrows} onClick={() => pick(p.name)} title={p.name} aria-current={now ? 'true' : undefined} data-testid="sls-switch-project"
                      className={cn(CHOICE, 'min-h-8 flex-1 py-1 text-[13px]', now && 'bg-[var(--pg-ly-well)] font-semibold')}>
                      <span className="grid w-3.5 shrink-0 place-items-center">{now && <Check className="h-3.5 w-3.5 text-primary" aria-label={o('sls.switch.current')} />}</span>
                      <span className="min-w-0 flex-1 truncate">{p.name}</span>
                      {isDefault && <Tag tone="accent">{o('sls.switch.default')}</Tag>}
                      <span className="shrink-0 text-[11.5px] font-normal text-muted-foreground max-md:hidden">{p.region}</span>
                    </button>
                    <button type="button" disabled={props.defaultBusy} onClick={() => props.onDefault(isDefault ? null : p.name)} data-testid="sls-switch-default"
                      className="w-[64px] shrink-0 rounded-control px-1.5 py-1 text-[11.5px] font-medium text-primary opacity-0 hover:bg-[var(--pg-ly-well)] focus-visible:opacity-100 group-hover:opacity-100 disabled:cursor-wait">
                      {o(isDefault ? 'sls.switch.default_clear' : 'sls.switch.default_set')}
                    </button>
                  </div>
                )
              })}
              {list.length === 0 && <p className="px-2 py-1 text-xs text-muted-foreground">{o('sls.switch.none')}</p>}
              {elsewhere > 0 && <button type="button" className="mx-2 mt-1 text-[12px] font-medium text-primary hover:underline" onClick={() => setEnv('all')} data-testid="sls-switch-elsewhere">{o('sls.switch.elsewhere', { n: elsewhere })}</button>}
            </div>
            <p className="border-t border-[var(--pg-ly-line-soft)] pt-2 text-[11.5px] text-muted-foreground">{o('sls.switch.keys')}</p>
          </>
        )}
        </div>
      </section>
    </div>
  )
}
