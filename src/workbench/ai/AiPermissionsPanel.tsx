// Settings › AI 权限: every operation the AI can ask for, and what the owner lets it do: 禁止 / 先问我 / 允许. The
// whole table is drawn once at the top (how many of each), then a card per module. An operation tied to a site opens
// to its per-site and per-site × environment settings (the nearest one wins). A choice that is not the default is
// marked, with the way back. Only this page changes them: the AI reads them (ai_permissions_read) and cannot write.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactElement } from 'react'
import { Activity, ArrowUpRight, ChevronDown, Landmark, Layers, Link2, RadioTower, Rocket, RotateCcw, Search, SlidersHorizontal, Sparkles, Wrench, X } from 'lucide-react'

import { FOCUS, FilterSelect, ICON_BUTTON, ROW_BUTTON, Segmented, Sheet, usePinned } from '../components/page'
import { t } from '../lib/i18n'
import { cn } from '../features/workbench/cn'
import { useSites } from '../sites/sitesApi'
import { SettingsHead } from '../settings/parts'
import { a, capabilityLabel, moduleLabel, useAiLanguage } from './ai.strings'
import { listPermissions, resetPermission, setPermission, type CapabilityRow, type Perm } from './aiApi'

const PERMS: Perm[] = ['deny', 'ask', 'allow']
const WORD = { deny: 'perm.deny', ask: 'perm.ask', allow: 'perm.allow' } as const
/** The colour each choice keeps wherever it is drawn: a quiet tint behind the chosen one, its word, a count. */
const FILL: Record<Perm, string> = { deny: 'bg-[var(--pg-sel)]', ask: 'bg-[var(--pg-ly-warn-soft)]', allow: 'bg-[var(--pg-ly-ok-soft)]' }
const INK: Record<Perm, string> = { deny: 'text-foreground', ask: 'text-[var(--pg-ly-warn-ink)]', allow: 'text-[var(--pg-ly-ok-ink)]' }

const MODULE_MARK: Record<string, ReactElement> = {
  ai: <Sparkles />, client: <ArrowUpRight />, rest: <Link2 />, broker: <RadioTower />, vault: <Landmark />,
  argocd: <Rocket />, jenkins: <Wrench />, sites: <Layers />, settings: <SlidersHorizontal />,
}

/** 禁止 / 先问我 / 允许, the chosen one on a thumb of its own colour that slides to it. */
export function PermSwitch(props: { value: Perm; label: string; onChange(next: Perm): void; disabled?: boolean; testId?: string }): ReactElement {
  const ref = useRef<HTMLDivElement>(null)
  const [thumb, setThumb] = useState<{ left: number; width: number } | null>(null)
  useLayoutEffect(() => {
    const on = ref.current?.querySelector<HTMLElement>('[aria-checked="true"]')
    setThumb(on && on.offsetWidth > 0 ? { left: on.offsetLeft, width: on.offsetWidth } : null)
  }, [props.value])
  return (
    <div ref={ref} role="radiogroup" aria-label={props.label} data-testid={props.testId}
      className={cn('relative flex w-[216px] max-w-full shrink-0')}>
      {thumb && <span aria-hidden="true" className={cn('pg-ly-slide absolute inset-y-0 left-0 rounded-control', FILL[props.value])} style={{ width: thumb.width, transform: `translateX(${thumb.left}px)` }} />}
      {PERMS.map((perm) => {
        const on = props.value === perm
        return (
          <button key={perm} type="button" role="radio" aria-checked={on} disabled={props.disabled} data-perm={perm} onClick={() => { if (!on) props.onChange(perm) }}
            className={cn('relative z-[1] h-[26px] flex-1 rounded-control text-[12.5px] transition-colors disabled:opacity-50', on ? cn('font-semibold', INK[perm], !thumb && FILL[perm]) : 'text-muted-foreground hover:text-foreground')}>
            {a(WORD[perm])}
          </button>
        )
      })}
    </div>
  )
}

/** One site, or one environment of it, set apart for an operation: chosen from the sites the owner added. */
function OverrideAdder(props: { row: CapabilityRow; onAdd(site: string, env: string | null): void }): ReactElement {
  const { sites } = useSites()
  const [site, setSite] = useState('')
  const [env, setEnv] = useState('')
  const chosen = sites.find((one) => one.key === site)
  if (sites.length === 0) return <p className="text-xs text-muted-foreground" data-testid="ai-perm-no-sites">{a('perm.no_sites')}</p>
  return (
    <div className="flex flex-wrap items-center gap-2" data-testid={`ai-perm-add-${props.row.module}.${props.row.op}`}>
      <FilterSelect label={a('perm.site')} value={site} className="h-8 w-40" options={[{ value: '', label: a('perm.site') }, ...sites.map((one) => ({ value: one.key, label: one.key }))]} onChange={(next) => { setSite(next); setEnv('') }} />
      <FilterSelect label={a('perm.env')} value={env} className="h-8 w-40" disabled={!chosen} options={[{ value: '', label: a('perm.all_envs') }, ...(chosen?.environments ?? []).map((one) => ({ value: one.env, label: one.env }))]} onChange={setEnv} />
      <button type="button" className={ROW_BUTTON} disabled={!site} onClick={() => { props.onAdd(site, env || null); setSite(''); setEnv('') }}>{a('perm.add_override')}</button>
    </div>
  )
}

type Show = 'all' | Perm | 'changed'

/** How the whole table stands: the count of each, in its colour. */
function Standing(props: { rows: readonly CapabilityRow[] }): ReactElement {
  const count = (perm: Perm): number => props.rows.filter((row) => row.perm === perm).length
  return (
    <div className="flex shrink-0 gap-3 text-[13px]" data-testid="ai-perm-standing">
      {PERMS.map((perm) => <span key={perm} className={perm === 'deny' ? 'text-muted-foreground' : INK[perm]} data-testid={`ai-perm-count-${perm}`}><b className="mr-1 font-semibold">{count(perm)}</b>{a(WORD[perm])}</span>)}
    </div>
  )
}

export function AiPermissionsPanel(): ReactElement {
  useAiLanguage()
  const [rows, setRows] = useState<CapabilityRow[] | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [open, setOpen] = useState<string | null>(null)
  const [show, setShow] = useState<Show>('all')
  const [text, setText] = useState('')
  const tools = usePinned<HTMLDivElement>(text, show)
  const load = useCallback(async () => {
    try {
      setRows(await listPermissions())
      setLoadFailed(false)
    } catch {
      setLoadFailed(true)
    }
  }, [])
  useEffect(() => { void load() }, [load])
  const save = async (run: () => Promise<void>): Promise<void> => {
    setSaveError(null)
    try {
      await run()
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      // Rust refuses Allow for an operation that always asks (every AI send): said in the page's own words.
      setSaveError(reason.startsWith('ALWAYS_ASKS') ? a('perm.always_asks') : a('perm.save_failed', { reason }))
    }
    await load()
  }
  if (loadFailed) {
    return (
      <div data-testid="ai-permissions-failed">
        <SettingsHead title={a('perm.title')} lead={a('perm.intro')} />
        <div role="alert" className="pg-ly-sheet flex items-center gap-3 px-4 py-3 text-sm text-destructive">
          <span className="flex-1">{a('perm.load_failed')}</span>
          <button type="button" className={ROW_BUTTON} onClick={() => void load()}>{t('common.retry')}</button>
        </div>
      </div>
    )
  }
  if (!rows) return <p className="text-sm text-muted-foreground">…</p>
  const needle = text.trim().toLowerCase()
  const matches = (row: CapabilityRow): boolean => {
    const id = `${row.module}.${row.op}`
    const { label, hint } = capabilityLabel(id)
    const state = show === 'all' || (show === 'changed' ? row.perm !== row.default || row.overrides.length > 0 : row.perm === show)
    return state && (needle === '' || [label, hint ?? '', moduleLabel(row.module), ...row.tools].some((word) => word.toLowerCase().includes(needle)))
  }
  const modules = [...new Set(rows.map((row) => row.module))].map((module) => ({ module, shown: rows.filter((row) => row.module === module && matches(row)) })).filter((group) => group.shown.length > 0)
  return (
    <div data-testid="ai-permissions">
      <SettingsHead title={a('perm.title')} lead={a('perm.intro')}><Standing rows={rows} /></SettingsHead>
      {/* Pinned at the top of the page as the list scrolls under it (owner 2026-12-06). A save that failed is said in
          it: the row pressed may be far down the page, and this bar is what stays in sight. */}
      <div ref={tools} className="sticky top-0 z-10 -mx-7 -mt-2 mb-1.5 flex flex-wrap items-center gap-2.5 bg-[var(--pg-ly-canvas)] px-7 py-2 max-md:-mx-4 max-md:px-4" data-testid="ai-perm-tools">
        <label className="relative min-w-[200px] flex-1">
          <Search aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          {/* No hint text inside the field: the magnifier says what it is, its name is for a screen reader. */}
          <input type="search" value={text} aria-label={a('perm.search')} onChange={(event) => setText(event.target.value)} data-testid="ai-perm-search"
            className="h-[34px] w-full rounded-control border border-[var(--pg-ly-line)] bg-card pl-9 pr-3 text-sm shadow-[var(--pg-ly-shadow)] outline-none focus-visible:ring-2 focus-visible:ring-ring/30" />
        </label>
        <Segmented<Show> label={a('perm.show')} value={show} onChange={setShow} testId="ai-perm-show"
          options={[{ value: 'all', label: a('perm.show_all') }, ...PERMS.map((perm) => ({ value: perm, label: a(WORD[perm]) })), { value: 'changed' as const, label: a('perm.show_changed') }]} />
        {saveError && <p role="alert" className="basis-full rounded-control bg-destructive/10 px-3 py-2 text-sm text-destructive">{saveError}</p>}
      </div>
      {modules.length === 0 && <Sheet className="px-4 py-6 text-center text-sm text-muted-foreground" testId="ai-perm-none">{a('perm.none_match')}</Sheet>}
      {modules.map(({ module, shown }) => {
        const mark = MODULE_MARK[module] ?? <Activity />
        return (
          <section key={module} aria-label={moduleLabel(module)} data-testid={`ai-perm-module-${module}`} className="mb-4">
            <h3 className="flex h-[38px] items-center gap-[9px] text-sm font-semibold [&>svg]:h-4 [&>svg]:w-4 [&>svg]:text-muted-foreground">{mark}{moduleLabel(module)}
              <span className="text-[12.5px] font-normal text-muted-foreground">{a('perm.ops', { count: shown.length })}</span></h3>
            {shown.map((row) => {
              const id = `${row.module}.${row.op}`
              const { label, hint } = capabilityLabel(id)
              const changed = row.perm !== row.default
              const expanded = open === id
              return (
                <div key={id} className="border-t border-[var(--pg-ly-line-soft)]" data-testid={`ai-perm-${id}`}>
                  <div className="flex min-h-10 flex-wrap items-center gap-x-3 gap-y-1 py-1">
                    {/* The hint beside the name; it drops under it where there is no room, and is never cut. */}
                    <div className="flex min-w-[200px] flex-1 flex-wrap items-baseline gap-x-3">
                      <span className="text-sm font-medium">{label}</span>
                      {changed && <span className="rounded-tip border border-border px-1.5 text-[11.5px] leading-[18px] text-muted-foreground" title={a('perm.default_is', { perm: a(WORD[row.default]) })}>{a('perm.changed')}</span>}
                      {hint && <span className="text-[12.5px] text-muted-foreground">{hint}</span>}
                      {row.invalid && <span role="alert" className="basis-full text-xs text-destructive">{a('perm.invalid')}</span>}
                    </div>
                    {changed && <button type="button" className={ICON_BUTTON} aria-label={a('perm.reset', { op: label, perm: a(WORD[row.default]) })} title={a('perm.reset', { op: label, perm: a(WORD[row.default]) })} onClick={() => void save(() => resetPermission(row.module, row.op))} data-testid={`ai-perm-reset-${id}`}><RotateCcw className="h-4 w-4" aria-hidden="true" /></button>}
                    <PermSwitch value={row.perm} label={label} testId={`ai-perm-switch-${id}`} onChange={(perm) => void save(() => setPermission(row.module, row.op, perm))} />
                    <button type="button" aria-expanded={expanded} aria-label={a('perm.more', { op: label })} onClick={() => setOpen(expanded ? null : id)} data-testid={`ai-perm-open-${id}`}
                      className={cn('inline-flex h-7 w-[104px] shrink-0 items-center justify-end gap-1 whitespace-nowrap rounded-control text-[12.5px] hover:text-foreground', FOCUS, row.overrides.length > 0 ? 'font-medium text-foreground' : 'text-muted-foreground')}>
                      {row.needsSite ? (row.overrides.length > 0 ? a('perm.by_site_count', { count: row.overrides.length }) : a('perm.by_site')) : a('perm.details')}
                      <ChevronDown aria-hidden="true" className={cn('h-3.5 w-3.5 transition-transform motion-reduce:transition-none', expanded && 'rotate-180')} />
                    </button>
                  </div>
                  {expanded && (
                    <div className="pg-ly-open flex flex-col gap-2 mb-2 rounded-control bg-[var(--pg-ly-well)] px-4 py-3" data-testid={`ai-perm-detail-${id}`}>
                      <p className="text-xs text-muted-foreground">{a('perm.default_is', { perm: a(WORD[row.default]) })}<span className="mx-2">·</span>{a('perm.tools', { list: row.tools.join('、') })}</p>
                      {row.needsSite && (
                        <>
                          <p className="text-xs text-muted-foreground">{a('perm.by_site_help')}</p>
                          {row.overrides.map((one) => {
                            const place = one.env ? `${one.site} × ${one.env}` : one.site
                            return (
                              <div key={place} className="flex flex-wrap items-center gap-2" data-testid={`ai-perm-override-${id}-${place}`}>
                                <span className="min-w-0 flex-1 text-sm font-medium">{a('perm.override_for', { place })}</span>
                                <PermSwitch value={one.perm} label={`${label} ${place}`} onChange={(perm) => void save(() => setPermission(row.module, row.op, perm, one.site, one.env))} />
                                <button type="button" className={ICON_BUTTON} aria-label={a('perm.remove_for', { place })} title={a('perm.remove_for', { place })} onClick={() => void save(() => resetPermission(row.module, row.op, one.site, one.env))}><X className="h-4 w-4" aria-hidden="true" /></button>
                              </div>
                            )
                          })}
                          <OverrideAdder row={row} onAdd={(site, env) => void save(() => setPermission(row.module, row.op, row.perm, site, env))} />
                        </>
                      )}
                    </div>
                  )}
                </div>
              )
            })}
          </section>
        )
      })}
    </div>
  )
}
