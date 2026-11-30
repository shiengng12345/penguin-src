// Settings › 站点与环境 › <site> › <env>: the 「SLS 日志」 card and its centred picker. The logstores of one site ×
// environment, across projects, in the owner's order: Ops › 日志 lists them on top (站点与环境), and the AI reads them in
// this order when asked about the place without a logstore. The page adds, moves and removes; the AI only adds.
import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { ArrowDown, ArrowLeft, ArrowUp, Check, Database, ScrollText, Search, X } from 'lucide-react'

import { ICON_BUTTON, PRIMARY_BUTTON, ROW_BUTTON, ROW_DANGER_BUTTON, Segmented, Sheet, SheetHead, Tag, TEXT_BUTTON, useModalFocus } from '../../components/page'
import { cn } from '../../features/workbench/cn'
import { fuzzyFilter } from '../../lib/fuzzy'
import { t } from '../../lib/i18n'
import { openTarget } from '../../openLink'
import { addSiteSls, setSiteSls, type Site, type SiteEnv, type SiteSlsLogstore } from '../../sites/sitesApi'
import { useLeave, useListMotion } from '../../vault/motion'
import { slsLogstores, slsProjects, slsSettings, type SlsProject } from '../../vault/opsApi'
import { envName, envOf, envTabs } from '../../vault/sls/SlsTabs'
import { FIND, narrow } from '../../vault/sls/slsParts'
import { ErrorNote, saveFailed } from '../parts'
import { s } from '../settings.strings'

const LINE = 'group flex min-h-[44px] items-center gap-3 border-t border-[var(--pg-ly-line-soft)] px-4 py-1.5 text-[12.5px]'
const keyOf = (one: Pick<SiteSlsLogstore, 'project' | 'logstore'>): string => `${one.project}/${one.logstore}`

export function SiteSlsCard(props: { site: Site; env: SiteEnv }): ReactElement | null {
  const list = props.env.slsLogstores ?? []
  const place = `${props.site.key} · ${props.env.env}`
  const [picking, setPicking] = useState(false)
  const pickerLeave = useLeave(picking)
  // The region SLS is connected to (a logstore whose project is elsewhere gets its region's tag); null: not set up.
  const [connected, setConnected] = useState<{ region: string | null } | null | undefined>(undefined)
  const [error, setError] = useState<unknown>(null)
  useEffect(() => {
    let live = true
    slsSettings().then((one) => { if (live) setConnected(one ? { region: one.region ?? null } : null) }).catch(() => { if (live) setConnected(null) })
    return () => { live = false }
  }, [])
  const run = async (action: () => Promise<unknown>): Promise<void> => {
    try { await action(); setError(null) } catch (failure) { setError(failure) }
  }
  const at = { site: props.site.key, env: props.env.env }
  const move = (index: number, by: number): void => {
    const next = [...list]
    const [one] = next.splice(index, 1)
    next.splice(index + by, 0, one!)
    void run(() => setSiteSls(at, next))
  }
  const motion = useListMotion(`site-sls:${props.site.key}/${props.env.env}`, list.map(keyOf))
  const projects = new Set(list.map((one) => one.project)).size
  // SLS not set up (连接与凭据): no card, there is nothing to pick from. One already filled stays, so it can be removed.
  if (connected == null && list.length === 0) return null
  return (
    <Sheet label={s('sls_block.title')} testId="sls-block">
      <SheetHead icon={<ScrollText />} tone="violet" title={s('sls_block.title')} sub={list.length > 0 ? s('sls_block.count', { count: list.length, projects }) : undefined}>
        {list.length > 0 && <button type="button" className={ROW_BUTTON} onClick={() => openTarget({ module: 'sls', site: props.site.key, env: props.env.env })} data-testid="sls-block-open">{s('sls_block.open')}</button>}
        {connected != null && <button type="button" className={ROW_BUTTON} onClick={() => setPicking(true)} data-testid="sls-block-add">{s('sls_block.add')}</button>}
      </SheetHead>
      {list.length === 0 && (
        <p className="border-t border-[var(--pg-ly-line-soft)] px-4 py-3 text-[12.5px] leading-[1.6] text-muted-foreground" data-testid="sls-block-empty">{s('sls_block.empty', { place })}</p>
      )}
      {list.map((one, index) => {
        const elsewhere = connected?.region != null && one.region != null && one.region !== connected.region
        const moves = motion.row(keyOf(one))
        return (
          <div key={keyOf(one)} className={cn(LINE, moves.className)} style={moves.style} data-testid="sls-block-row">
            <span className="w-4 shrink-0 text-right font-mono text-[11px] text-muted-foreground">{index + 1}</span>
            <span className="min-w-0 flex-1">
              <b className="block break-all font-mono text-[12.5px] font-semibold">{one.logstore}</b>
              <span className="block break-all font-mono text-[11.5px] text-muted-foreground">{one.project}</span>
            </span>
            {elsewhere && <span title={s('sls_block.region_elsewhere', { region: one.region!, now: connected!.region! })} data-testid="sls-block-region"><Tag tone="warn">{one.region}</Tag></span>}
            {/* ↑ ↓ on hover (always on a narrow window, which has no hover). */}
            <span className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100 max-md:opacity-100">
              <button type="button" className={cn(ICON_BUTTON, 'h-7 w-7')} aria-label={s('sls_block.up', { name: one.logstore })} disabled={index === 0} onClick={() => move(index, -1)} data-testid="sls-block-up"><ArrowUp className="h-3.5 w-3.5" aria-hidden="true" /></button>
              <button type="button" className={cn(ICON_BUTTON, 'h-7 w-7')} aria-label={s('sls_block.down', { name: one.logstore })} disabled={index === list.length - 1} onClick={() => move(index, 1)} data-testid="sls-block-down"><ArrowDown className="h-3.5 w-3.5" aria-hidden="true" /></button>
            </span>
            <button type="button" className={ROW_DANGER_BUTTON} aria-label={s('sls_block.remove_label', { name: one.logstore })} onClick={() => void run(() => setSiteSls(at, list.filter((other) => keyOf(other) !== keyOf(one))))} data-testid="sls-block-remove">{s('sls_block.remove')}</button>
          </div>
        )
      })}
      {error !== null && <div className="border-t border-[var(--pg-ly-line-soft)] px-4 py-3"><ErrorNote sentence={saveFailed(error)} /></div>}
      {pickerLeave.shown && (
        <SiteSlsPicker place={place} env={props.env.env} have={list} leaving={pickerLeave.leaving} onClose={() => setPicking(false)}
          onAdd={(added) => { setPicking(false); void run(() => addSiteSls(at, added)) }} />
      )}
    </Sheet>
  )
}

type Loaded<T> = { state: 'loading' } | { state: 'ok'; value: T } | { state: 'error'; error: unknown }

/** The centred picker: projects (search, env tabs) on the left, the picked project's logstores to tick on the right,
 *  what is ticked (across projects) at the bottom. A narrow window shows one side at a time. */
function SiteSlsPicker(props: { place: string; env: string; have: readonly SiteSlsLogstore[]; leaving: boolean; onClose(): void; onAdd(added: SiteSlsLogstore[]): void }): ReactElement {
  const panel = useRef<HTMLElement>(null)
  useModalFocus(panel, props.onClose)
  const [projects, setProjects] = useState<Loaded<SlsProject[]>>({ state: 'loading' })
  const [stores, setStores] = useState<Record<string, Loaded<string[]>>>({})
  const [find, setFind] = useState('')
  const [storeFind, setStoreFind] = useState('')
  const [project, setProject] = useState<string | null>(null)
  const [step, setStep] = useState<'projects' | 'stores'>('projects')
  const [picked, setPicked] = useState<SiteSlsLogstore[]>([])
  useEffect(() => {
    let live = true
    slsProjects().then((one) => { if (live) setProjects({ state: 'ok', value: one.projects }) }).catch((error: unknown) => { if (live) setProjects({ state: 'error', error }) })
    return () => { live = false }
  }, [])
  const all = projects.state === 'ok' ? projects.value : []
  const tabs = envTabs(all.map((p) => p.name))
  // Opens on the tab named like the environment (QAT on a QAT environment) when there is one, else 全部.
  const [chosenEnv, setEnv] = useState<string | null>(null)
  const named = envOf(props.env)
  const shownEnv = chosenEnv ?? (named && tabs.some((one) => one.value === named) ? named : 'all')
  const inTab = shownEnv === 'all' ? all : all.filter((p) => (envOf(p.name) ?? 'other') === shownEnv)
  const list = fuzzyFilter(inTab, find, (p) => p.name)
  const load = (name: string): void => {
    if (stores[name]?.state === 'ok' || stores[name]?.state === 'loading') return
    setStores((now) => ({ ...now, [name]: { state: 'loading' } }))
    slsLogstores(name).then((one) => setStores((now) => ({ ...now, [name]: { state: 'ok', value: one.logstores } })))
      .catch((error: unknown) => setStores((now) => ({ ...now, [name]: { state: 'error', error } })))
  }
  const open = (name: string): void => { setProject(name); setStoreFind(''); load(name); setStep('stores') }
  // A wide window shows the first project of the tab on the right as the picker opens.
  useEffect(() => { if (!project && list[0] && !narrow()) { setProject(list[0].name); load(list[0].name) } }, [list[0]?.name]) // eslint-disable-line react-hooks/exhaustive-deps
  const had = useMemo(() => new Set(props.have.map(keyOf)), [props.have])
  const on = new Set(picked.map(keyOf))
  const toggle = (logstore: string): void => {
    if (!project) return
    // The project's own region (what the card compares with the region in use), not the one in use now.
    const one = { project, logstore, region: all.find((p) => p.name === project)?.region ?? null }
    setPicked((now) => (on.has(keyOf(one)) ? now.filter((other) => keyOf(other) !== keyOf(one)) : [...now, one]))
  }
  const shown = project ? stores[project] : undefined
  const names = shown?.state === 'ok' ? fuzzyFilter(shown.value, storeFind, (name) => name) : []
  const countIn = (name: string): number => picked.filter((one) => one.project === name).length + props.have.filter((one) => one.project === name).length
  const projectsSide = (
    <div className={cn('flex min-h-0 min-w-0 flex-col gap-2 md:w-[360px] md:shrink-0 md:border-r md:border-[var(--pg-ly-line-soft)] md:pr-3', step === 'stores' && 'max-md:hidden')}>
      <label className="relative block">
        <Search aria-hidden="true" className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
        <input type="search" autoFocus aria-label={s('sls_block.find_project')} value={find} onChange={(event) => setFind(event.target.value)} className={cn(FIND, 'pl-8')} data-testid="site-sls-find" />
      </label>
      {tabs.length > 2 && (
        <div className="-mx-1 overflow-x-auto px-1 pb-0.5">
          <Segmented label={s('sls_block.by_env')} value={shownEnv} onChange={setEnv} testId="site-sls-env"
            options={tabs.map((one) => ({ value: one.value, label: <>{envName(one.value)}<span className="ml-1 font-normal text-muted-foreground">{one.n}</span></> }))} />
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto" role="list" aria-label={s('sls_block.projects')}>
        {projects.state === 'loading' && <p className="px-2 py-1 text-xs text-muted-foreground">{s('sls_block.reading_projects')}</p>}
        {projects.state === 'error' && <div className="p-1"><ErrorNote sentence={saveFailed(projects.error)} /></div>}
        {list.map((p) => {
          const n = countIn(p.name)
          return (
            <button key={p.name} type="button" role="listitem" onClick={() => open(p.name)} title={p.name} aria-current={p.name === project ? 'true' : undefined} data-testid="site-sls-project"
              className={cn('flex min-h-8 w-full items-center gap-2 rounded-control px-2 py-1 text-left text-[12.5px] hover:bg-[var(--pg-ly-well)]', p.name === project && 'bg-[var(--pg-ly-well)] font-semibold')}>
              <Database className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate">{p.name}</span>
              {n > 0 && <span className="shrink-0 rounded-round bg-primary px-1.5 text-[10.5px] font-semibold leading-4 text-primary-foreground" data-testid="site-sls-project-count">{n}</span>}
            </button>
          )
        })}
        {projects.state === 'ok' && list.length === 0 && <p className="px-2 py-1 text-xs text-muted-foreground">{s('sls_block.no_project')}</p>}
      </div>
    </div>
  )
  const storesSide = (
    <div className={cn('flex min-h-0 min-w-0 flex-1 flex-col gap-2', step === 'projects' && 'max-md:hidden')}>
      <div className="flex items-center gap-1.5">
        <button type="button" className={cn(ICON_BUTTON, 'h-7 w-7 md:hidden')} aria-label={s('sls_block.back')} onClick={() => setStep('projects')} data-testid="site-sls-back"><ArrowLeft className="h-4 w-4" aria-hidden="true" /></button>
        <b className="min-w-0 flex-1 truncate font-mono text-[12.5px]" title={project ?? ''}>{project ?? s('sls_block.pick_project')}</b>
        {shown?.state === 'ok' && <span className="shrink-0 text-[11.5px] text-muted-foreground">{s('sls_block.store_count', { count: shown.value.length })}</span>}
      </div>
      <label className="relative block">
        <Search aria-hidden="true" className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
        <input type="search" aria-label={s('sls_block.find_store')} value={storeFind} onChange={(event) => setStoreFind(event.target.value)} className={cn(FIND, 'pl-8')} data-testid="site-sls-store-find" />
      </label>
      <div className="min-h-0 flex-1 overflow-y-auto" role="group" aria-label={s('sls_block.stores')}>
        {shown?.state === 'loading' && <p className="px-2 py-1 text-xs text-muted-foreground">{s('sls_block.reading_stores', { project: project ?? '' })}</p>}
        {shown?.state === 'error' && <div className="p-1"><ErrorNote sentence={saveFailed(shown.error)} /></div>}
        {names.map((name) => {
          const already = had.has(`${project}/${name}`)
          const ticked = already || on.has(`${project}/${name}`)
          return (
            <label key={name} className={cn('flex min-h-8 cursor-pointer items-center gap-2.5 rounded-control px-2 py-1 font-mono text-[12.5px] hover:bg-[var(--pg-ly-well)]', already && 'cursor-default opacity-60')} data-testid="site-sls-store">
              <input type="checkbox" className="h-3.5 w-3.5 accent-[var(--color-primary)]" checked={ticked} disabled={already} onChange={() => toggle(name)} />
              <span className="min-w-0 flex-1 truncate" title={name}>{name}</span>
              {already && <span className="shrink-0 font-sans text-[11px] text-muted-foreground">{s('sls_block.already')}</span>}
            </label>
          )
        })}
        {shown?.state === 'ok' && names.length === 0 && <p className="px-2 py-1 text-xs text-muted-foreground">{shown.value.length === 0 ? s('sls_block.no_stores') : s('sls_block.no_match')}</p>}
      </div>
    </div>
  )
  return (
    <div className="fixed inset-0 z-50 grid place-items-center p-6 max-md:p-3" inert={props.leaving}>
      <div className={cn('pg-scrim-in absolute inset-0 bg-black/30', props.leaving && 'pg-leave')} onClick={props.onClose} aria-hidden="true" />
      <section ref={panel} role="dialog" aria-modal="true" aria-label={s('sls_block.picker_title', { place: props.place })} data-pop-panel data-testid="site-sls-picker"
        className={cn('pg-sheet-in relative flex h-[min(620px,86vh)] w-[min(900px,100%)] flex-col rounded-card border border-[var(--pg-ly-line)] bg-card shadow-[0_30px_70px_-24px_rgb(0_0_0_/_60%)]', props.leaving && 'pg-leave')}>
        {/* Its own padding inside: under 768 px the kit makes every dialog the whole screen and takes a dialog's padding off. */}
        <div className="flex min-h-0 flex-1 flex-col gap-2.5 px-4 pb-3 pt-3.5 max-md:px-3">
          <div className="flex items-center gap-2">
            <b className="min-w-0 flex-1 truncate text-[15px]">{s('sls_block.picker_title', { place: props.place })}</b>
            <span className="text-xs text-muted-foreground max-md:hidden">{s('sls_block.picker_lead')}</span>
            <button type="button" data-pg-close="" className={ICON_BUTTON} aria-label={t('common.close')} onClick={props.onClose} data-testid="site-sls-close"><X className="h-4 w-4" aria-hidden="true" /></button>
          </div>
          <div className="flex min-h-0 flex-1 gap-3">{projectsSide}{storesSide}</div>
          <div className="flex flex-wrap items-center gap-2 border-t border-[var(--pg-ly-line-soft)] pt-2.5" data-testid="site-sls-picked">
            <span className="shrink-0 text-[12px] font-semibold">{s('sls_block.picked', { count: picked.length })}</span>
            <div className="flex min-w-0 flex-1 flex-wrap gap-1.5 max-md:order-3 max-md:basis-full">
              {picked.length === 0 && <span className="text-[12px] text-muted-foreground">{s('sls_block.picked_none')}</span>}
              {picked.map((one) => (
                <span key={keyOf(one)} className="pg-pop-in inline-flex max-w-full items-center gap-1 rounded-control border border-[var(--pg-ly-line)] bg-[var(--pg-ly-well)] py-0.5 pl-2 pr-0.5 font-mono text-[11.5px]" title={keyOf(one)} data-testid="site-sls-chip">
                  <Check className="h-3 w-3 shrink-0 text-primary" aria-hidden="true" /><span className="truncate">{one.logstore}</span>
                  <span className="truncate font-sans text-[10.5px] text-muted-foreground max-md:hidden">{one.project}</span>
                  <button type="button" className="grid h-5 w-5 place-items-center rounded-control text-muted-foreground hover:bg-card" aria-label={s('sls_block.unpick', { name: one.logstore })} onClick={() => setPicked((now) => now.filter((other) => keyOf(other) !== keyOf(one)))}><X className="h-3 w-3" aria-hidden="true" /></button>
                </span>
              ))}
            </div>
            <span className="flex shrink-0 gap-2 max-md:ml-auto">
              <button type="button" className={TEXT_BUTTON} onClick={props.onClose}>{s('common.cancel')}</button>
              <button type="button" className={PRIMARY_BUTTON} disabled={picked.length === 0} onClick={() => props.onAdd(picked)} data-testid="site-sls-add">{picked.length > 0 ? s('sls_block.add_n', { count: picked.length }) : s('sls_block.add_none')}</button>
            </span>
          </div>
        </div>
      </section>
    </div>
  )
}
