// 站点与环境: a tree of sites with their environments (its own surface, between the menu and the page), and the chosen
// environment on the canvas: its name, how it stands in a few words, the problem sentence, then its cards (EnvCards).
// Vault, Argo CD and Jenkins live in 连接与凭据. Nothing is filled in beforehand: sites and environments are the owner's.
import { useCallback, useEffect, useId, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactElement, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { AlertTriangle, ChevronDown, MoreHorizontal, Plus, Search } from 'lucide-react'
import type { BrokerConnection as PenguinConnection } from '@penguin/broker-contracts'

import { listConnections } from '@/lib/broker-client'
import { restVariablesFor } from '@/components/rest/rest-storage'
import { onRestStoreChange } from '@/components/rest/rest-store'
import { ICON_BUTTON, INPUT, PRIMARY_BUTTON, ROW_BUTTON, ROW_PRIMARY_BUTTON, TEXT_BUTTON, ConfirmDialog, DANGER_BUTTON, EmptyScene, Monogram, StatusPill, Tile, notify, usePinned } from '../../components/page'
import { cn } from '../../features/workbench/cn'
import { pulsarMoreHref } from '../../broker/brokerRoutes'
import { environmentValues, listedEnvironments, listedFor } from '../../client/penguinEnvironments'
import { useEnvironmentLists } from '../../client/siteLists'
import { removeSite, removeSiteEnv, renameSite, saveSiteEnv } from '../../sites/siteCascade'
import {
  CODE, envProblems, findEnv, findSite, isPulsarProblem, problemFirst, reorderSiteEnvs, reorderSites, sameKey, upsertSite, useSites,
  type EndpointStatus, type Site, type SiteEnv,
} from '../../sites/sitesApi'
import { ErrorNote, saveFailed } from '../parts'
import { s, type SettingsKey } from '../settings.strings'
import { settingsRouteHash } from '../settingsRoute'
import { ClientCards, PulsarCard, RestCard, statusWord } from './EnvCards'
import { SiteGrafanaCard } from './SiteGrafanaCard'
import { SiteSlsCard } from './SiteSlsCard'

export { saveClientValues, seenClientRow } from './EnvCards'

/** More environments than this in one site, and the tree gets a search field. */
const SEARCH_FROM = 8

/** Pulsar connections, read once per visit (only names, addresses and statuses: no credential). */
function usePulsars(): { pulsars: PenguinConnection[]; reload(): void } {
  const [pulsars, setPulsars] = useState<PenguinConnection[]>([])
  const [tick, setTick] = useState(0)
  useEffect(() => {
    let live = true
    listConnections().then((rows) => { if (live) setPulsars(rows) }).catch(() => { if (live) setPulsars([]) })
    return () => { live = false }
  }, [tick])
  return { pulsars, reload: () => setTick((value) => value + 1) }
}

/** `fix`: what the link next to the sentence does: update the credential, check the address, see the network check, open the
 *  Pulsar's settings, or just open that connection in 连接与凭据 (a check that failed for no named reason). */
export interface Problem { sentence: string; fix: 'credentials' | 'address' | 'sase' | 'pulsar' | 'open'; pulsarId?: string; system?: 'vault' | 'argocd' }

/** Every problem of one site × environment, in the order they are shown (the first one is the top sentence). */
export function problemsOf(site: string, env: SiteEnv, pulsars: readonly PenguinConnection[]): Problem[] {
  const problems: Problem[] = []
  const endpoint = (cell: 'vault' | 'argocd', system: string, status: EndpointStatus | null): void => {
    if (!status || status.status === 'ok') return
    const words = { system, site, env: env.env }
    const [key, fix]: [SettingsKey, Problem['fix']] = status.status === 'credentials_rejected' ? ['alert.credentials', 'credentials']
      : status.status === 'unreachable' ? ['alert.unreachable', 'address']
      : status.status === 'sase_off' ? ['alert.sase', 'sase']
      : ['alert.error', 'open']
    problems.push({ sentence: s(key, words), fix, system: cell })
  }
  endpoint('argocd', s('ops.argo'), env.argoStatus)
  endpoint('vault', s('ops.vault'), env.vaultStatus)
  for (const id of env.pulsars) {
    const pulsar = pulsars.find((one) => one.id === id)
    if (pulsar && isPulsarProblem(pulsar.lastStatus)) problems.push({ sentence: s('alert.pulsar', { name: pulsar.name, status: statusWord(pulsar.lastStatus) }), fix: 'pulsar', pulsarId: id })
  }
  return problems
}

/** What a ⋯ button opens: a few actions, the risky one last after a line. */
interface MenuItem { label: string; onSelect(): void; danger?: boolean; testId?: string }

const MENU_HEIGHT = 120 // three items and a line: enough to decide whether it opens upward

function Menu(props: { label: string; items: MenuItem[]; testId: string; large?: boolean }): ReactElement {
  // Where the menu sits on screen: it lives on document.body, so a scrolling list never clips it.
  const [at, setAt] = useState<CSSProperties | null>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const open = at !== null
  const close = (refocus: boolean): void => { setAt(null); if (refocus) trigger.current?.focus() }
  const toggle = (): void => {
    if (open || !trigger.current) { setAt(null); return }
    const rect = trigger.current.getBoundingClientRect()
    const right = window.innerWidth - rect.right
    setAt(rect.bottom + 4 + MENU_HEIGHT > window.innerHeight && rect.top > MENU_HEIGHT ? { right, bottom: window.innerHeight - rect.top + 4 } : { right, top: rect.bottom + 4 })
  }
  useEffect(() => {
    if (!open) return
    menu.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus()
    const outside = (event: MouseEvent): void => {
      const target = event.target as Node
      if (!menu.current?.contains(target) && !trigger.current?.contains(target)) setAt(null)
    }
    // A fixed menu would drift from its button when anything scrolls, so it closes instead.
    const scrolled = (event: Event): void => { if (!menu.current?.contains(event.target as Node)) setAt(null) }
    document.addEventListener('mousedown', outside)
    window.addEventListener('scroll', scrolled, true)
    window.addEventListener('resize', scrolled)
    return () => { document.removeEventListener('mousedown', outside); window.removeEventListener('scroll', scrolled, true); window.removeEventListener('resize', scrolled) }
  }, [open])
  const keys = (event: KeyboardEvent<HTMLDivElement>): void => {
    const items = [...(menu.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])]
    const index = items.indexOf(document.activeElement as HTMLElement)
    const go = { ArrowDown: (index + 1) % items.length, ArrowUp: (index - 1 + items.length) % items.length, Home: 0, End: items.length - 1 }[event.key]
    if (go !== undefined) { event.preventDefault(); items[go]?.focus() }
    else if (event.key === 'Escape') { event.preventDefault(); close(true) }
    // Tab would move focus past the portal at the end of <body>: hand it back to the ⋯ button instead.
    else if (event.key === 'Tab') { event.preventDefault(); close(true) }
  }
  return (
    <div className="relative shrink-0">
      <button ref={trigger} type="button" aria-label={props.label} aria-haspopup="menu" aria-expanded={open} onClick={toggle} data-testid={props.testId}
        className={cn(ICON_BUTTON, props.large ? 'h-8 w-8 bg-card shadow-[var(--pg-ly-shadow)]' : 'h-6 w-6', open ? 'bg-[var(--pg-ly-tree-on)] text-foreground' : !props.large && 'opacity-60 hover:opacity-100')}>
        <MoreHorizontal className={props.large ? 'h-4 w-4' : 'h-3.5 w-3.5'} aria-hidden="true" />
      </button>
      {/* On document.body, outside the page's scope: the scope's class again, so the menu is the same raised card. */}
      {at && createPortal(
        <div ref={menu} role="menu" aria-label={props.label} onKeyDown={keys} style={at} className="pg-layered pg-ly-open fixed z-50 w-[168px] rounded-card border border-border bg-card p-[5px] text-[12.5px] text-foreground shadow-[var(--pg-ly-shadow-pop)]">
          {props.items.map((item) => (
            <div key={item.label} role="none">
              {item.danger && <hr className="mx-0.5 my-1 border-border/60" />}
              <button type="button" role="menuitem" tabIndex={-1} data-testid={item.testId} onClick={() => { close(true); item.onSelect() }}
                className={cn('flex h-7 w-full items-center rounded-tiny px-2 text-left outline-none hover:bg-accent focus-visible:bg-accent', item.danger && 'text-destructive')}>
                {item.label}
              </button>
            </div>
          ))}
        </div>,
        document.body,
      )}
    </div>
  )
}

/** Esc in a form is its 取消. */
const escapes = (cancel: () => void) => (event: KeyboardEvent<HTMLFormElement>): void => {
  if (event.key === 'Escape') { event.preventDefault(); cancel() }
}

const FORM_FIELD = cn(INPUT, 'bg-card font-mono font-normal')

/** The site code field: in the empty page, and in place of “+ 添加站点” at the bottom of the tree. */
function AddSiteForm(props: { sites: readonly Site[]; onDone(key: string | null): void; compact?: boolean }): ReactElement {
  const [key, setKey] = useState('')
  const [error, setError] = useState<unknown>(null)
  const hintId = useId()
  // Rust refuses a code that is taken, in any case: said here, before saving.
  const taken = findSite(props.sites, key.trim()) !== undefined
  const valid = CODE.test(key.trim()) && !taken
  const add = async (): Promise<void> => {
    if (!valid) return
    try { await upsertSite(key.trim()); props.onDone(key.trim()) } catch (failure) { setError(failure) }
  }
  return (
    <form className={cn('pg-ly-open flex flex-col text-left', props.compact ? 'gap-2 rounded-control bg-card p-2.5 shadow-[var(--pg-ly-shadow)]' : 'mx-auto w-[320px] max-w-full')} onSubmit={(event) => { event.preventDefault(); void add() }} onKeyDown={escapes(() => props.onDone(null))} data-testid="site-add-form">
      <label className="flex flex-col gap-1.5 text-xs font-semibold">{s('sites.add_label')}
        <input className={cn(FORM_FIELD, props.compact && 'h-8 text-sm')} autoFocus spellCheck={false} autoComplete="off" value={key} onChange={(event) => setKey(event.target.value)} aria-invalid={key !== '' && !valid} aria-describedby={hintId} />
      </label>
      <span id={hintId} className={cn('text-xs', taken ? 'text-destructive' : 'text-muted-foreground', !props.compact && 'mt-[7px]')} data-testid="site-add-hint">{s(taken ? 'sites.site_taken' : 'sites.key_hint')}</span>
      <div className={cn('flex gap-2', props.compact ? 'justify-end' : 'mt-[18px] justify-end')}>
        <button type="button" className={props.compact ? ROW_BUTTON : TEXT_BUTTON} onClick={() => props.onDone(null)}>{s('common.cancel')}</button>
        <button type="submit" className={props.compact ? ROW_PRIMARY_BUTTON : PRIMARY_BUTTON} disabled={!valid}>{s('common.save')}</button>
      </div>
      {error !== null && <div className="mt-2"><ErrorNote sentence={saveFailed(error)} /></div>}
    </form>
  )
}

const DOT = 'h-2 w-2 shrink-0 rounded-round'

/** `list` with `item` moved before (or after) `target`. */
export function moved(list: readonly string[], item: string, target: string, after: boolean): string[] {
  if (item === target) return [...list]
  const rest = list.filter((one) => one !== item)
  const at = rest.indexOf(target)
  if (at < 0) return [...list]
  rest.splice(after ? at + 1 : at, 0, item)
  return rest
}

type Drag = { kind: 'site'; key: string } | { kind: 'env'; site: string; env: string }

/** The handle a site or an environment is dragged by; ↑ / ↓ move it one place from the keyboard. */
function Grip(props: { label: string; onStart(): void; onEnd(): void; onStep(by: -1 | 1): void; testId: string }): ReactElement {
  return (
    <span role="button" tabIndex={0} draggable aria-label={props.label} title={props.label} data-testid={props.testId}
      onDragStart={(event) => { event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', props.label); props.onStart() }}
      onDragEnd={props.onEnd}
      onKeyDown={(event) => { if (event.key === 'ArrowUp' || event.key === 'ArrowDown') { event.preventDefault(); props.onStep(event.key === 'ArrowUp' ? -1 : 1) } }}
      className="grid h-6 w-3.5 shrink-0 cursor-grab place-items-center rounded-tiny text-muted-foreground opacity-0 transition-opacity focus-visible:opacity-100 group-hover:opacity-100 active:cursor-grabbing">
      <svg width="8" height="12" viewBox="0 0 8 12" aria-hidden="true"><g fill="currentColor"><circle cx="2" cy="2" r="1.1" /><circle cx="6" cy="2" r="1.1" /><circle cx="2" cy="6" r="1.1" /><circle cx="6" cy="6" r="1.1" /><circle cx="2" cy="10" r="1.1" /><circle cx="6" cy="10" r="1.1" /></g></svg>
    </span>
  )
}

const DROP_LINE = 'pointer-events-none absolute inset-x-1 h-0.5 rounded-round bg-primary'
const TREE_ROW = 'flex h-8 w-full items-center gap-2 rounded-control px-2.5 text-left text-sm text-foreground transition-colors'

/** The tree: each site a group that folds, its environments under it, “添加站点” at the bottom. */
function SiteList(props: {
  sites: readonly Site[]; site: string | null; env: string | null; pulsars: readonly PenguinConnection[]
  onEnv(site: string, env: string): void; onAddEnv(site: string): void; onRenameSite(site: string): void; onDeleteSite(site: string): void
  onSiteAdded(site: string): void
}): ReactElement {
  const [query, setQuery] = useState('')
  const searchBar = usePinned<HTMLDivElement>(query)
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set())
  // A group the owner just unfolded opens with a short fall; nothing moves on first paint.
  const [unfolded, setUnfolded] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  const [drag, setDrag] = useState<Drag | null>(null)
  const [over, setOver] = useState<{ key: string; after: boolean } | null>(null)
  // The form closed (saved or cancelled): focus goes back to “+ 添加站点”, not to <body>.
  const addButton = useRef<HTMLButtonElement>(null)
  const refocusAdd = useRef(false)
  useEffect(() => { if (refocusAdd.current) { refocusAdd.current = false; addButton.current?.focus() } })
  // A fade at the bottom while more of the list is below.
  const list = useRef<HTMLElement>(null)
  const [more, setMore] = useState(false)
  const measure = useCallback((): void => { const nav = list.current; setMore(nav !== null && nav.scrollTop + nav.clientHeight < nav.scrollHeight - 1) }, [])
  useEffect(measure)
  useEffect(() => { window.addEventListener('resize', measure); return () => window.removeEventListener('resize', measure) }, [measure])
  // The selected site is always open, so its environment is in view.
  useEffect(() => {
    if (props.site) setCollapsed((current) => (current.has(props.site!) ? new Set([...current].filter((one) => one !== props.site)) : current))
  }, [props.site])
  const pulsarStatus = (id: string): string | undefined => props.pulsars.find((one) => one.id === id)?.lastStatus
  // An environment whose name is not one plain word shows it after its code (测试 is env__).
  const lists = useEnvironmentLists()
  const listedNames = useMemo(() => listedEnvironments(lists), [lists])
  const nameOf = (site: string, code: string): string | null => {
    const name = listedNames.find((one) => sameKey(one.site, site) && sameKey(one.code, code))?.name
    return name !== undefined && name !== code ? name : null
  }
  // The search appears once one site has more than SEARCH_FROM environments.
  const searchable = props.sites.some((site) => site.environments.length > SEARCH_FROM)
  const needle = searchable ? query.trim().toLowerCase() : ''
  // The owner's own order (dragged here): nothing re-sorts it.
  const groups = props.sites
    // A search matches what a row shows: the code, its listed name, or the site (then all of that site's environments).
    .map((site) => ({ site, envs: !needle || site.key.toLowerCase().includes(needle) ? site.environments
      : site.environments.filter((one) => one.env.toLowerCase().includes(needle) || (nameOf(site.key, one.env) ?? '').toLowerCase().includes(needle)) }))
    .filter((group) => !needle || group.envs.length > 0)
  const draggable = needle === ''
  const save = (run: () => Promise<unknown>): void => { run().catch((failure: unknown) => notify('error', saveFailed(failure))) }
  const keys = props.sites.map((one) => one.key)
  const moveSite = (key: string, target: string, after: boolean): void => {
    const next = moved(keys, key, target, after)
    if (next.join() !== keys.join()) save(() => reorderSites(next))
  }
  const moveEnv = (site: Site, env: string, target: string, after: boolean): void => {
    const names = site.environments.map((one) => one.env)
    const next = moved(names, env, target, after)
    if (next.join() !== names.join()) save(() => reorderSiteEnvs(site.key, next))
  }
  const stepSite = (key: string, by: -1 | 1): void => {
    const at = keys.indexOf(key)
    const target = keys[at + by]
    if (target !== undefined) moveSite(key, target, by > 0)
  }
  const stepEnv = (site: Site, env: string, by: -1 | 1): void => {
    const names = site.environments.map((one) => one.env)
    const target = names[names.indexOf(env) + by]
    if (target !== undefined) moveEnv(site, env, target, by > 0)
  }
  const end = (): void => { setDrag(null); setOver(null) }
  const half = (event: React.DragEvent<HTMLElement>): boolean => {
    const rect = event.currentTarget.getBoundingClientRect()
    return event.clientY > rect.top + Math.min(rect.height / 2, 18)
  }
  const toggle = (key: string): void => setCollapsed((current) => {
    const next = new Set(current)
    if (next.has(key)) { next.delete(key); setUnfolded(key) } else next.add(key)
    return next
  })
  return (
    <aside className="pg-ly-tree flex w-[236px] shrink-0 flex-col border-r border-border px-2.5 pb-3 pt-4 max-md:w-full max-md:border-b max-md:border-r-0" aria-label={s('nav.sites')}>
      <h2 className="pg-ly-display mx-2 mb-2.5 mt-0.5 text-[15px] font-bold">{s('nav.sites')}</h2>
      {searchable && (
        // Narrow, the tree scrolls with the page: the search stays at the top while the tree is in view (owner 2026-12-06).
        <div ref={searchBar} className="max-md:sticky max-md:top-0 max-md:z-10 max-md:-mx-2.5 max-md:-mt-2 max-md:bg-[var(--pg-ly-tree)] max-md:px-2.5 max-md:pt-2" data-testid="env-search-bar">
        <label className="relative mb-2.5 block">
          <Search aria-hidden="true" className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
          {/* No hint text inside the field: the magnifier says what it is, its name is for a screen reader. */}
          <input className="h-8 w-full rounded-control border border-[var(--pg-ly-line)] bg-card pl-8 pr-2.5 text-[12.5px] text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/30"
            aria-label={s('sites.search_envs')} value={query} onChange={(event) => setQuery(event.target.value)} data-testid="env-search" />
        </label>
        </div>
      )}
      <div className="relative flex min-h-0 flex-1 flex-col">
        <nav ref={list} onScroll={measure} className="min-h-0 flex-1 overflow-y-auto" data-testid="site-list">
          {groups.map(({ site, envs }) => {
            const open = needle !== '' || !collapsed.has(site.key)
            const problems = site.environments.reduce((sum, one) => sum + envProblems(one, pulsarStatus), 0)
            return (
              <div key={site.key} className={cn('relative mb-2', drag?.kind === 'site' && drag.key === site.key && 'opacity-40')} role="group" aria-label={site.key} data-testid={`site-group-${site.key}`}
                onDragOver={(event) => { if (drag?.kind !== 'site') return; event.preventDefault(); setOver({ key: `site:${site.key}`, after: half(event) }) }}
                onDrop={(event) => { if (drag?.kind !== 'site') return; event.preventDefault(); moveSite(drag.key, site.key, half(event)); end() }}>
                {over?.key === `site:${site.key}` && drag?.kind === 'site' && drag.key !== site.key && <span className={cn(DROP_LINE, over.after ? '-bottom-1' : '-top-1')} data-testid="site-drop-line" />}
                {/* min-h: narrow, its buttons are 44 tall (page.css touch size); a 36 tall row let the first run up under the pinned search. */}
                <div className="group flex min-h-9 items-center gap-0.5">
                  {draggable && <Grip label={s('sites.move', { name: site.key })} onStart={() => setDrag({ kind: 'site', key: site.key })} onEnd={end} onStep={(by) => stepSite(site.key, by)} testId={`site-grip-${site.key}`} />}
                  {/* While searching every site is shown open, so a click there would only fold it out of sight for later. */}
                  <button type="button" aria-expanded={open} aria-disabled={needle !== '' || undefined} onClick={() => { if (!needle) toggle(site.key) }} data-testid={`site-${site.key}`}
                    className="flex h-9 min-w-0 flex-1 items-center gap-2 rounded-control pl-1 pr-1.5 text-left text-sm font-semibold hover:bg-[var(--pg-ly-tree-hover)]">
                    <ChevronDown aria-hidden="true" className={cn('h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none', !open && '-rotate-90')} />
                    <Monogram name={site.key} />
                    <span className="truncate">{site.key}</span>
                    {site.environments.length > 0 && <span className="whitespace-nowrap text-xs font-normal text-muted-foreground" data-testid="site-count">{s('sites.envs_count', { count: site.environments.length })}</span>}
                    {problems > 0 && <><span aria-hidden="true" className={cn(DOT, 'bg-destructive')} /><span className="sr-only">{s('sites.problems', { env: site.key, count: problems })}</span></>}
                  </button>
                  <Menu label={s('sites.site_menu', { site: site.key })} testId={`site-menu-${site.key}`} items={[
                    { label: s('sites.add_env'), onSelect: () => props.onAddEnv(site.key), testId: 'site-menu-add-env' },
                    { label: s('sites.rename_site'), onSelect: () => props.onRenameSite(site.key), testId: 'site-menu-rename' },
                    { label: s('sites.delete_site_item'), onSelect: () => props.onDeleteSite(site.key), danger: true, testId: 'site-menu-delete' },
                  ]} />
                </div>
                {open && (
                  // The line down the left ties the environments to their site.
                  <div className={cn('ml-[13px] border-l border-[var(--pg-ly-line)] pl-2', unfolded === site.key && 'pg-ly-open')}>
                    {site.environments.length === 0 && (
                      <>
                        <p className="px-2.5 pb-1 pt-1 text-[12.5px] text-muted-foreground">{s('sites.no_envs')}</p>
                        <button type="button" className={cn(TREE_ROW, 'text-[12.5px] text-muted-foreground hover:bg-[var(--pg-ly-tree-hover)] hover:text-foreground')} onClick={() => props.onAddEnv(site.key)} data-testid={`env-add-${site.key}`}>
                          <Plus className="h-3.5 w-3.5" aria-hidden="true" />{s('sites.add_env')}
                        </button>
                      </>
                    )}
                    {envs.map((one) => {
                      const current = sameKey(site.key, props.site) && sameKey(one.env, props.env)
                      const count = envProblems(one, pulsarStatus)
                      const here = `env:${site.key}:${one.env}`
                      // An environment moves only within its own site.
                      const mine = drag?.kind === 'env' && sameKey(drag.site, site.key)
                      return (
                        <div key={one.env} className={cn('group relative flex items-center', drag?.kind === 'env' && mine && drag.env === one.env && 'opacity-40')}
                          onDragOver={(event) => { if (!mine) return; event.preventDefault(); event.stopPropagation(); setOver({ key: here, after: half(event) }) }}
                          onDrop={(event) => { if (!mine || drag?.kind !== 'env') return; event.preventDefault(); event.stopPropagation(); moveEnv(site, drag.env, one.env, half(event)); end() }}>
                        {over?.key === here && mine && drag?.kind === 'env' && drag.env !== one.env && <span className={cn(DROP_LINE, over.after ? '-bottom-px' : 'top-0')} data-testid="env-drop-line" />}
                        {draggable && <span className="absolute -left-[14px] top-1.5"><Grip label={s('sites.move', { name: one.env })} onStart={() => setDrag({ kind: 'env', site: site.key, env: one.env })} onEnd={end} onStep={(by) => stepEnv(site, one.env, by)} testId={`env-grip-${site.key}-${one.env}`} /></span>}
                        <button type="button" aria-current={current ? 'true' : undefined} onClick={() => props.onEnv(site.key, one.env)} data-testid={`env-${site.key}-${one.env}`}
                          className={cn(TREE_ROW, 'mt-0.5', current ? 'bg-[var(--pg-sel)] font-semibold' : 'hover:bg-[var(--pg-hover)]')}>
                          <span className="min-w-0 flex-1 truncate">{one.env}{nameOf(site.key, one.env) !== null && <span className="ml-1.5 font-normal text-muted-foreground" data-testid="env-list-name">{nameOf(site.key, one.env)}</span>}</span>
                          {count > 0
                            ? <><span aria-hidden="true" className={cn(DOT, 'bg-destructive')} data-testid="env-problem-dot" /><span className="sr-only">{s('sites.problems', { env: one.env, count })}</span></>
                            : one.pulsars.length > 0 && <><span aria-hidden="true" className={cn(DOT, 'bg-success')} /><span className="sr-only">{s('sites.sum_bound')}</span></>}
                        </button>
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>
            )
          })}
          {needle !== '' && groups.length === 0 && <p className="px-2.5 text-[12.5px] text-muted-foreground">{s('sites.search_none')}</p>}
        </nav>
        {more && <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 bottom-0 h-14 bg-gradient-to-b from-transparent to-[var(--pg-ly-tree)]" data-testid="site-list-fade" />}
      </div>
      <div className="mt-auto pt-2.5">
        {adding
          ? <AddSiteForm compact sites={props.sites} onDone={(key) => { setAdding(false); refocusAdd.current = true; if (key) props.onSiteAdded(key) }} />
          : (
            <button ref={addButton} type="button" className="flex h-9 w-full items-center justify-center gap-1.5 rounded-control border border-dashed border-muted-foreground/45 text-[12.5px] text-muted-foreground transition-colors hover:border-muted-foreground hover:bg-card/60 hover:text-foreground" onClick={() => setAdding(true)} data-testid="site-add">
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />{s('sites.add')}
            </button>
          )}
      </div>
    </aside>
  )
}

const FORM_CARD = 'pg-ly-sheet pg-ly-open mb-3.5 flex max-w-[420px] flex-col gap-2 p-4 text-left'

/** Add or rename an environment of a site. */
function EnvForm(props: { site: Site; env?: SiteEnv; onDone(env: string | null): void }): ReactElement {
  const [name, setName] = useState(props.env?.env ?? '')
  const [error, setError] = useState<unknown>(null)
  const hintId = useId()
  // Saving onto a name the site already has would overwrite that environment (Rust matches names in any case).
  const taken = (!props.env || !sameKey(name.trim(), props.env.env)) && findEnv(props.site, name.trim()) !== undefined
  const valid = CODE.test(name.trim()) && name.trim() !== props.env?.env && !taken
  const save = async (): Promise<void> => {
    if (!valid) return // never write a refused name, however the form was submitted
    try {
      await saveSiteEnv({ site: props.site.key, env: name.trim(), previousEnv: props.env?.env ?? null, vaultUrl: props.env?.vaultUrl ?? null, argoUrl: props.env?.argoUrl ?? null })
      props.onDone(name.trim())
    } catch (failure) { setError(failure) }
  }
  return (
    <form className={FORM_CARD} onSubmit={(event) => { event.preventDefault(); void save() }} onKeyDown={escapes(() => props.onDone(props.env?.env ?? null))} data-testid="env-form">
      <label className="flex flex-col gap-1.5 text-xs font-semibold">{props.env ? s('sites.rename_env') : s('sites.env_name')}
        <input className={FORM_FIELD} autoFocus spellCheck={false} autoComplete="off" value={name} onChange={(event) => setName(event.target.value)} aria-invalid={name !== '' && (!CODE.test(name.trim()) || taken)} aria-describedby={hintId} />
      </label>
      <span id={hintId} className={cn('text-xs', taken ? 'text-destructive' : 'text-muted-foreground')} data-testid="env-form-hint">{s(taken ? 'sites.env_taken' : 'sites.key_hint')}</span>
      <div className="mt-2 flex justify-end gap-2">
        <button type="button" className={TEXT_BUTTON} onClick={() => props.onDone(props.env?.env ?? null)}>{s('common.cancel')}</button>
        <button type="submit" className={PRIMARY_BUTTON} disabled={!valid}>{s('common.save')}</button>
      </div>
      {error !== null && <ErrorNote sentence={saveFailed(error)} />}
    </form>
  )
}

/** Rename a site. */
function SiteForm(props: { site: Site; sites: readonly Site[]; onDone(key: string | null): void }): ReactElement {
  const [key, setKey] = useState(props.site.key)
  const [error, setError] = useState<unknown>(null)
  const hintId = useId()
  // Another site's code, in any case (its own in another case is a rename).
  const taken = props.sites.some((one) => sameKey(one.key, key.trim()) && !sameKey(one.key, props.site.key))
  const valid = CODE.test(key.trim()) && key.trim() !== props.site.key && !taken
  const save = async (): Promise<void> => {
    if (!valid) return
    try { await renameSite(props.site.key, key.trim()); props.onDone(key.trim()) } catch (failure) { setError(failure) }
  }
  return (
    <form className={FORM_CARD} onSubmit={(event) => { event.preventDefault(); void save() }} onKeyDown={escapes(() => props.onDone(props.site.key))} data-testid="site-form">
      <label className="flex flex-col gap-1.5 text-xs font-semibold">{s('sites.rename_site')}
        <input className={FORM_FIELD} autoFocus spellCheck={false} autoComplete="off" value={key} onChange={(event) => setKey(event.target.value)} aria-invalid={!CODE.test(key.trim()) || taken} aria-describedby={hintId} />
      </label>
      <span id={hintId} className={cn('text-xs', taken ? 'text-destructive' : 'text-muted-foreground')} data-testid="site-form-hint">{s(taken ? 'sites.site_taken' : 'sites.key_hint')}</span>
      <div className="mt-2 flex justify-end gap-2">
        <button type="button" className={TEXT_BUTTON} onClick={() => props.onDone(props.site.key)}>{s('common.cancel')}</button>
        <button type="submit" className={PRIMARY_BUTTON} disabled={!valid}>{s('common.save')}</button>
      </div>
      {error !== null && <ErrorNote sentence={saveFailed(error)} />}
    </form>
  )
}

/** The link after a problem's sentence: to the place where that problem is fixed. */
function FixLink(props: { problem: Problem; site: string; env: string }): ReactElement {
  const { problem } = props
  const [href, label]: [string, SettingsKey] = problem.fix === 'pulsar' ? [pulsarMoreHref(problem.pulsarId ?? '', 'settings'), 'alert.fix_pulsar']
    : problem.fix === 'sase' ? [settingsRouteHash({ section: 'sase' }), 'alert.fix_sase']
    : [settingsRouteHash({ section: 'connections', site: props.site, env: props.env, system: problem.system }),
      problem.fix === 'credentials' ? 'alert.fix_credentials' : problem.fix === 'address' ? 'alert.fix_address' : 'alert.fix_open']
  return <a className="shrink-0 font-semibold text-destructive underline-offset-2 hover:underline" href={href}>{s(label)}</a>
}

/** One environment: its site and name, how it stands in a few words, the problem sentence, then its cards. */
function EnvDetail(props: { site: Site; env: SiteEnv; sites: readonly Site[]; pulsars: readonly PenguinConnection[]; form: ReactNode; onRename(): void; onDelete(): void }): ReactElement {
  const lists = useEnvironmentLists()
  const listed = listedFor(lists, { site: props.site.key, environment: props.env.env })
  const values = listed ? environmentValues(lists, listed) : []
  const [restTick, setRestTick] = useState(0)
  // REST's store is read again on its own (app start, an AI change, a cascade): follow it, or a save would write stale rows.
  useEffect(() => onRestStoreChange(() => setRestTick((value) => value + 1)), [])
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `restTick` re-reads REST's storage after a save.
  const projects = useMemo(() => restVariablesFor(props.site.key, props.env.env), [props.site.key, props.env.env, restTick])
  const problems = problemsOf(props.site.key, props.env, props.pulsars)
  const first = problems[0]
  const bound = props.env.pulsars.length > 0
  const slsCount = props.env.slsLogstores?.length ?? 0
  const restVariables = projects.reduce((sum, one) => sum + one.variables.length + one.secrets.length, 0)
  // Orange only for the one thing missing: Client values first, then a Pulsar.
  const clientMissing = values.length === 0
  const nothing = clientMissing && restVariables === 0 && !bound
  return (
    <>
      <header className="mb-[18px] flex items-center gap-3.5">
        <Monogram name={props.site.key} size="lg" />
        <div className="min-w-0 flex-1">
          <div className="text-xs text-muted-foreground">{s('sites.crumb', { site: props.site.key })}</div>
          <h1 className="pg-ly-display break-all text-2xl font-bold leading-tight">{props.env.env}
            {listed && listed.name !== props.env.env && <span className="ml-2 text-[15px] font-normal text-muted-foreground" data-testid="env-name">{listed.name}</span>}</h1>
          <p className="mt-0.5 text-xs text-muted-foreground" data-testid="env-summary">
            {[s('sites.sum_client', { count: values.length }), restVariables === 0 ? s('sites.sum_rest_none') : s('sites.sum_rest', { total: restVariables }), bound ? s('sites.sum_bound') : s('sites.sum_unbound'), ...(slsCount > 0 ? [s('sites.sum_sls', { count: slsCount })] : [])].join(' · ')}
          </p>
        </div>
        <StatusPill testId="env-pill" tone={problems.length > 0 ? 'bad' : nothing ? 'neutral' : 'ok'} live={problems.length === 0 && !nothing} dot>
          {problems.length > 0 ? s('sites.pill_problems', { count: problems.length }) : s(nothing ? 'sites.pill_empty' : 'sites.pill_ok')}
        </StatusPill>
        <Menu large label={s('sites.env_menu')} testId="env-menu" items={[
          { label: s('sites.rename_env'), onSelect: props.onRename, testId: 'env-menu-rename' },
          { label: s('sites.delete_env_item'), onSelect: props.onDelete, danger: true, testId: 'env-menu-delete' },
        ]} />
      </header>
      {props.form}
      {first && (
        <div role="status" className="pg-ly-arrive mb-3.5 flex items-start gap-3 rounded-card border border-destructive/30 bg-[var(--pg-ly-bad-soft)] px-4 py-3 text-sm text-destructive" data-testid="site-env-alert">
          <Tile icon={<AlertTriangle />} tone="bad" className="bg-card" />
          <div className="min-w-0 flex-1 pt-1">
            <div className="flex items-center gap-2"><span className="min-w-0 flex-1">{first.sentence}</span><FixLink problem={first} site={props.site.key} env={props.env.env} /></div>
            {/* Every other problem named with its own fix, one click away. */}
            {problems.length > 1 && (
              <details className="mt-1" data-testid="site-env-alert-more">
                <summary className="cursor-pointer">{s('alert.more', { count: problems.length - 1 })}</summary>
                <ul className="mt-1 flex flex-col gap-1">{problems.slice(1).map((one) => (
                  <li key={`${one.system ?? one.pulsarId}`} className="flex items-center gap-2"><span className="min-w-0 flex-1">{one.sentence}</span><FixLink problem={one} site={props.site.key} env={props.env.env} /></li>
                ))}</ul>
              </details>
            )}
          </div>
        </div>
      )}
      <ClientCards site={props.site.key} env={props.env.env} values={values} />
      <RestCard site={props.site.key} env={props.env.env} projects={projects} onSaved={() => setRestTick((value) => value + 1)} />
      <PulsarCard site={props.site} env={props.env} pulsars={props.pulsars} sites={props.sites} missing={!clientMissing && !bound} />
      <SiteSlsCard site={props.site} env={props.env} />
      <SiteGrafanaCard site={props.site} env={props.env} />
    </>
  )
}

// At narrow widths the tree sits above the detail and the whole section scrolls as one column (the root's
// max-md:overflow-y-auto): the detail takes its own height, so neither is squeezed out of reach.
const DETAIL = 'min-w-0 flex-1 overflow-y-auto max-md:flex-none max-md:overflow-visible'

type Form = { kind: 'newEnv'; site: string } | { kind: 'renameEnv'; site: string; env: string } | { kind: 'renameSite'; site: string }

export function SitesSection(props: { site: string | null; env: string | null; onPlace(site: string | null, env: string | null): void }): ReactElement {
  const { sites, loaded, error, reload } = useSites()
  const { pulsars } = usePulsars()
  const [addingFirst, setAddingFirst] = useState(false)
  const [form, setForm] = useState<Form | null>(null)
  const [deleting, setDeleting] = useState<{ site: string; env?: string } | null>(null)
  const [deleteError, setDeleteError] = useState<unknown>(null)
  // A second click while the first delete runs would delete what is already gone, and report a failure.
  const [removing, setRemoving] = useState(false)
  // A form closes into what it made (a new environment, a renamed site's ⋯), else back to the control that opened it:
  // both are rendered anew, so they are found by test id once the form is gone. Never left on <body>.
  const opener = useRef<string | null>(null)
  const focusNext = useRef<Array<string | null> | null>(null)
  const shown = useRef<{ site: string; env: string | null } | null>(null)
  useEffect(() => {
    const wanted = focusNext.current
    if (!wanted) return
    focusNext.current = null
    for (const id of wanted) {
      const target = id ? document.querySelector<HTMLElement>(`[data-testid="${id}"]`) : null
      if (target) { target.focus(); return }
    }
  })
  const opening = (): void => { opener.current = document.activeElement instanceof HTMLElement ? document.activeElement.dataset.testid ?? null : null }
  const returning = (made: string | null): void => { focusNext.current = [made, opener.current, 'site-add']; opener.current = null }
  const pulsarStatus = (id: string): string | undefined => pulsars.find((one) => one.id === id)?.lastStatus
  const ordered = problemFirst(sites, pulsarStatus)
  // Where the route names no place, the one shown is the one shown before (while it exists): a problem that clears by
  // itself (the re-check of stale addresses) must not move the page to another place under the person's hands.
  const site = (props.site ? findSite(sites, props.site) : shown.current ? findSite(sites, shown.current.site) : undefined) ?? ordered[0]
  const before = site && shown.current && sameKey(shown.current.site, site.key) && shown.current.env ? findEnv(site, shown.current.env)?.env : undefined
  // The environment shown: the one asked for, else the one shown before, else the first with a problem, else the first.
  const envName = site && (props.env && findEnv(site, props.env) ? props.env
    : before ?? site.environments.find((one) => envProblems(one, pulsarStatus) > 0)?.env ?? site.environments[0]?.env ?? null)
  const env = site && envName ? findEnv(site, envName) : undefined
  if (loaded && site) shown.current = { site: site.key, env: envName ?? null }
  if (!loaded) return <p className="p-6 text-sm text-muted-foreground">{s('common.loading')}</p>
  if (error !== null && sites.length === 0) return <div className="p-6"><ErrorNote sentence={s('sites.load_failed')} error={error} onRetry={() => void reload()} /></div>

  if (!site) {
    return (
      <main className="flex min-w-0 flex-1 overflow-y-auto" data-testid="sites-empty">
        <div className="m-auto w-full max-w-[560px]">
          {addingFirst ? (
            <div className="pg-ly-sheet pg-ly-open mx-auto w-[380px] max-w-full p-6">
              <h2 className="pg-ly-display mb-4 text-xl font-bold">{s('sites.add')}</h2>
              <AddSiteForm sites={sites} onDone={(key) => { setAddingFirst(false); returning(key ? 'env-add' : null); if (key) props.onPlace(key, null) }} />
            </div>
          ) : (
            <EmptyScene title={s('sites.empty_title')} lead={s('sites.empty_hint')}>
              <button type="button" className={cn(PRIMARY_BUTTON, 'pg-ly-press h-10 px-4')} onClick={() => { opening(); setAddingFirst(true) }} data-testid="site-add-first"><Plus aria-hidden="true" />{s('sites.add_first')}</button>
            </EmptyScene>
          )}
        </div>
      </main>
    )
  }

  const here = form !== null && sameKey(form.site, site.key) ? form : null
  const close = (): void => setForm(null)
  const formView = here?.kind === 'renameSite' ? <SiteForm site={site} sites={sites} onDone={(key) => { close(); returning(key && key !== site.key ? `site-menu-${key}` : null); if (key && key !== site.key) props.onPlace(key, envName) }} />
    : here?.kind === 'newEnv' ? <EnvForm site={site} onDone={(next) => { close(); returning(next ? `env-${site.key}-${next}` : null); if (next) props.onPlace(site.key, next) }} />
    : here?.kind === 'renameEnv' && env && sameKey(here.env, env.env) ? <EnvForm site={site} env={env} onDone={(next) => { close(); returning(next && next !== env.env ? `env-${site.key}-${next}` : null); if (next) props.onPlace(site.key, next) }} />
    : null
  const open = (next: Form): void => { opening(); setForm(next) }
  const goTo = (key: string, next: Form): void => { open(next); if (!sameKey(key, site.key)) props.onPlace(key, null) }
  const remove = async (): Promise<void> => {
    if (!deleting || removing) return
    setRemoving(true)
    try {
      // The ⋯ that opened this dialog goes with what it deletes: focus goes to the next environment still listed
      // (of that site first), else to “+ 添加站点”, never to <body>.
      const next = (rest: readonly Site[]): string | null => {
        const left = deleting.env ? rest.find((one) => sameKey(one.key, deleting.site))?.environments[0] : undefined
        const place = left ? { site: deleting.site, env: left.env } : rest.flatMap((one) => one.environments.map((e) => ({ site: one.key, env: e.env })))[0]
        return place ? `env-${place.site}-${place.env}` : null
      }
      const rest = deleting.env ? await removeSiteEnv(deleting.site, deleting.env) : await removeSite(deleting.site)
      focusNext.current = [next(rest), 'site-add']
      if (deleting.env) props.onPlace(deleting.site, null)
      else if (sameKey(deleting.site, site.key)) props.onPlace(null, null)
      setDeleting(null); setDeleteError(null); close()
    } catch (failure) { setDeleteError(failure) } finally { setRemoving(false) }
  }
  return (
    <div className="flex min-h-0 min-w-0 flex-1 max-md:flex-col max-md:overflow-y-auto" data-testid="settings-sites">
      <SiteList sites={sites} site={site.key} env={env?.env ?? null} pulsars={pulsars}
        onEnv={(key, next) => { close(); props.onPlace(key, next) }}
        onAddEnv={(key) => goTo(key, { kind: 'newEnv', site: key })}
        onRenameSite={(key) => goTo(key, { kind: 'renameSite', site: key })}
        onDeleteSite={(key) => { setDeleteError(null); setDeleting({ site: key }) }}
        onSiteAdded={(key) => props.onPlace(key, null)} />
      {env ? (
        <main className={DETAIL} data-testid="site-env-view">
          {/* Keyed so an open editor never carries one environment's rows into another's save, and so the page
              arrives with a short rise when another environment is picked. */}
          <div key={`${site.key}\u0000${env.env}`} className="pg-ly-page w-full px-7 pb-10 pt-6 max-md:px-4">
            <EnvDetail site={site} env={env} sites={sites} pulsars={pulsars} form={formView}
              onRename={() => open({ kind: 'renameEnv', site: site.key, env: env.env })}
              onDelete={() => { setDeleteError(null); setDeleting({ site: site.key, env: env.env }) }} />
          </div>
        </main>
      ) : (
        <main className={cn(DETAIL, 'flex')} data-testid="site-env-view">
          <div className="m-auto flex w-full max-w-[560px] flex-col items-center px-6 py-8">
            {formView
              ? <div className="w-full max-w-[420px]"><h2 className="pg-ly-display mb-3 text-xl font-bold">{here?.kind === 'renameSite' ? s('sites.rename_site') : s('sites.add_env')}</h2>{formView}</div>
              : (
                <div data-testid="site-no-envs">
                  <EmptyScene compact title={s('sites.env_empty', { site: site.key })} lead={s('sites.pick_env')}>
                    <button type="button" className={cn(PRIMARY_BUTTON, 'pg-ly-press')} onClick={() => open({ kind: 'newEnv', site: site.key })} data-testid="env-add"><Plus aria-hidden="true" />{s('sites.add_env')}</button>
                  </EmptyScene>
                </div>
              )}
          </div>
        </main>
      )}
      {deleting && (
        <ConfirmDialog title={deleting.env ? s('sites.delete_env', { env: deleting.env }) : s('sites.delete_site', { site: deleting.site })} onClose={() => { if (!removing) setDeleting(null) }}
          footer={<><button type="button" className={TEXT_BUTTON} disabled={removing} onClick={() => setDeleting(null)}>{s('common.cancel')}</button><button type="button" className={DANGER_BUTTON} disabled={removing} aria-busy={removing} onClick={() => void remove()} data-testid="confirm-delete">{s('common.confirm_delete')}</button></>}>
          <p>{deleting.env ? s('sites.delete_env_hint') : s('sites.delete_site_hint')}</p>
          {deleteError !== null && <div className="mt-2"><ErrorNote sentence={saveFailed(deleteError)} /></div>}
        </ConfirmDialog>
      )}
    </div>
  )
}
