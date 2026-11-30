// Settings › AI 权限: every operation the AI can ask for, and what the owner lets it do: 禁止 / 先问我 / 允许. The
// whole table is drawn once at the top (how many of each), then a card per module. An operation tied to a site opens
// to its per-site and per-site × environment settings (the nearest one wins). A choice that is not the default is
// marked, with the way back. Only this page changes them: the AI reads them (ai_permissions_read) and cannot write.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactElement } from 'react'
import { Activity, ArrowUpRight, ChevronDown, Landmark, Layers, Link2, RadioTower, Rocket, RotateCcw, Search, ShieldCheck, SlidersHorizontal, Sparkles, Wrench, X } from 'lucide-react'

import { FilterSelect, ICON_BUTTON, Monogram, PageHead, ROW_BUTTON, Segmented, Sheet, SheetHead, Tag, type LayerTone } from '../components/page'
import { cn } from '../features/workbench/cn'
import { useSites } from '../sites/sitesApi'
import { a, capabilityLabel, moduleLabel, useAiLanguage } from './ai.strings'
import { listPermissions, resetPermission, setPermission, type CapabilityRow, type Perm } from './aiApi'

const PERMS: Perm[] = ['deny', 'ask', 'allow']
const WORD = { deny: 'perm.deny', ask: 'perm.ask', allow: 'perm.allow' } as const
/** The colour each choice keeps wherever it is drawn: the thumb of a switch, the bar at the top, a count. */
const FILL: Record<Perm, string> = { deny: 'bg-muted-foreground/70', ask: 'bg-warning', allow: 'bg-success' }
const INK: Record<Perm, string> = { deny: 'text-foreground', ask: 'text-[var(--pg-ly-warn-ink)]', allow: 'text-[var(--pg-ly-ok-ink)]' }

const MODULE_MARK: Record<string, [ReactElement, LayerTone]> = {
  ai: [<Sparkles />, 'accent'], client: [<ArrowUpRight />, 'accent'], rest: [<Link2 />, 'info'], broker: [<RadioTower />, 'ok'], vault: [<Landmark />, 'accent'],
  argocd: [<Rocket />, 'violet'], jenkins: [<Wrench />, 'info'], sites: [<Layers />, 'neutral'], settings: [<SlidersHorizontal />, 'neutral'],
}

/** 禁止 / 先问我 / 允许, the chosen one on a thumb of its own colour that slides to it. */
export function PermSwitch(props: { value: Perm; label: string; onChange(next: Perm): void; disabled?: boolean; testId?: string; compact?: boolean }): ReactElement {
  const ref = useRef<HTMLDivElement>(null)
  const [thumb, setThumb] = useState<{ left: number; width: number } | null>(null)
  useLayoutEffect(() => {
    const on = ref.current?.querySelector<HTMLElement>('[aria-checked="true"]')
    setThumb(on && on.offsetWidth > 0 ? { left: on.offsetLeft, width: on.offsetWidth } : null)
  }, [props.value])
  return (
    <div ref={ref} role="radiogroup" aria-label={props.label} data-testid={props.testId}
      className={cn('relative flex max-w-full shrink-0 rounded-control border border-[var(--pg-ly-line-soft)] bg-[var(--pg-ly-well)] p-[3px]', props.compact ? 'w-[228px]' : 'w-[264px]')}>
      {thumb && <span aria-hidden="true" className={cn('pg-ly-slide absolute bottom-[3px] left-0 top-[3px] rounded-tip shadow-[0_1px_2px_rgb(0_0_0_/_20%)]', FILL[props.value])} style={{ width: thumb.width, transform: `translateX(${thumb.left}px)` }} />}
      {PERMS.map((perm) => {
        const on = props.value === perm
        return (
          <button key={perm} type="button" role="radio" aria-checked={on} disabled={props.disabled} data-perm={perm} onClick={() => { if (!on) props.onChange(perm) }}
            className={cn('relative z-[1] flex-1 rounded-tip py-1 text-xs font-medium transition-colors disabled:opacity-50', on ? cn('text-white', !thumb && FILL[perm]) : 'text-muted-foreground hover:text-foreground')}>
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

/** How the whole table stands: one bar in the three colours, and the count of each. */
function Standing(props: { rows: readonly CapabilityRow[] }): ReactElement {
  const count = (perm: Perm): number => props.rows.filter((row) => row.perm === perm).length
  return (
    <div className="w-[236px] shrink-0 max-md:hidden" data-testid="ai-perm-standing">
      <div className="flex h-2.5 overflow-hidden rounded-round bg-[var(--pg-ly-line)]" aria-hidden="true">
        {PERMS.map((perm) => <span key={perm} className={cn('transition-[flex-grow] duration-300 motion-reduce:transition-none', FILL[perm])} style={{ flexGrow: count(perm), flexBasis: 0 }} />)}
      </div>
      <div className="mt-1.5 flex justify-between text-xs">
        {PERMS.map((perm) => <span key={perm} className="text-muted-foreground" data-testid={`ai-perm-count-${perm}`}><b className={cn('pg-ly-display mr-1 text-[15px] font-bold', INK[perm])}>{count(perm)}</b>{a(WORD[perm])}</span>)}
      </div>
    </div>
  )
}

export function AiPermissionsPanel(): ReactElement {
  useAiLanguage()
  const [rows, setRows] = useState<CapabilityRow[] | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  // Said above the modules, far from a row pressed near the page's end: the page goes to it.
  const saveErrorAt = useRef<HTMLParagraphElement>(null)
  useEffect(() => { if (saveError) saveErrorAt.current?.scrollIntoView({ block: 'nearest' }) }, [saveError])
  const [open, setOpen] = useState<string | null>(null)
  const [show, setShow] = useState<Show>('all')
  const [text, setText] = useState('')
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
        <PageHead icon={<ShieldCheck />} title={a('perm.title')} lead={a('perm.intro')} />
        <div role="alert" className="pg-ly-sheet flex items-center gap-3 px-4 py-3 text-sm text-destructive">
          <span className="flex-1">{a('perm.load_failed')}</span>
          <button type="button" className={ROW_BUTTON} onClick={() => void load()}>{a('gate.recheck')}</button>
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
      <PageHead icon={<ShieldCheck />} title={a('perm.title')} lead={a('perm.intro')}><Standing rows={rows} /></PageHead>
      <div className="mb-3.5 flex flex-wrap items-center gap-2.5">
        <label className="relative min-w-[200px] flex-1">
          <Search aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          {/* No hint text inside the field: the magnifier says what it is, its name is for a screen reader. */}
          <input type="search" value={text} aria-label={a('perm.search')} onChange={(event) => setText(event.target.value)} data-testid="ai-perm-search"
            className="h-[34px] w-full rounded-control border border-[var(--pg-ly-line)] bg-card pl-9 pr-3 text-sm shadow-[var(--pg-ly-shadow)] outline-none focus-visible:ring-2 focus-visible:ring-ring/30" />
        </label>
        <Segmented<Show> label={a('perm.show')} value={show} onChange={setShow} testId="ai-perm-show"
          options={[{ value: 'all', label: a('perm.show_all') }, ...PERMS.map((perm) => ({ value: perm, label: a(WORD[perm]) })), { value: 'changed' as const, label: a('perm.show_changed') }]} />
      </div>
      {saveError && <p ref={saveErrorAt} role="alert" className="mb-3 rounded-control bg-destructive/10 px-3 py-2 text-sm text-destructive">{saveError}</p>}
      {modules.length === 0 && <Sheet className="px-4 py-6 text-center text-sm text-muted-foreground" testId="ai-perm-none">{a('perm.none_match')}</Sheet>}
      {modules.map(({ module, shown }) => {
        const [mark, tone] = MODULE_MARK[module] ?? [<Activity />, 'neutral' as LayerTone]
        return (
          <Sheet key={module} label={moduleLabel(module)} testId={`ai-perm-module-${module}`}>
            <SheetHead icon={mark} tone={tone} title={moduleLabel(module)} sub={a('perm.ops', { count: shown.length })}>
              <span className="flex gap-1" aria-hidden="true">{shown.map((row) => <i key={row.op} className={cn('h-2 w-2 rounded-round', FILL[row.perm])} />)}</span>
            </SheetHead>
            {shown.map((row) => {
              const id = `${row.module}.${row.op}`
              const { label, hint } = capabilityLabel(id)
              const changed = row.perm !== row.default
              const expanded = open === id
              return (
                <div key={id} className="border-t border-[var(--pg-ly-line-soft)]" data-testid={`ai-perm-${id}`}>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2.5">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2 text-sm font-medium">{label}
                        {changed && <Tag tone="accent" title={a('perm.default_is', { perm: a(WORD[row.default]) })}>{a('perm.changed')}</Tag>}
                      </div>
                      {hint && <div className="mt-px text-xs text-muted-foreground">{hint}</div>}
                      {row.invalid && <div role="alert" className="mt-px text-xs text-destructive">{a('perm.invalid')}</div>}
                    </div>
                    {changed && <button type="button" className={ICON_BUTTON} aria-label={a('perm.reset', { op: label, perm: a(WORD[row.default]) })} title={a('perm.reset', { op: label, perm: a(WORD[row.default]) })} onClick={() => void save(() => resetPermission(row.module, row.op))} data-testid={`ai-perm-reset-${id}`}><RotateCcw className="h-4 w-4" aria-hidden="true" /></button>}
                    <PermSwitch value={row.perm} label={label} testId={`ai-perm-switch-${id}`} onChange={(perm) => void save(() => setPermission(row.module, row.op, perm))} />
                    <button type="button" aria-expanded={expanded} aria-label={a('perm.more', { op: label })} onClick={() => setOpen(expanded ? null : id)} data-testid={`ai-perm-open-${id}`}
                      className={cn(ROW_BUTTON, 'w-[92px] justify-between gap-1 px-2', row.overrides.length > 0 && 'border-primary/40 text-[var(--pg-ly-accent-ink)]')}>
                      {row.needsSite ? (row.overrides.length > 0 ? a('perm.by_site_count', { count: row.overrides.length }) : a('perm.by_site')) : a('perm.details')}
                      <ChevronDown aria-hidden="true" className={cn('h-3.5 w-3.5 transition-transform motion-reduce:transition-none', expanded && 'rotate-180')} />
                    </button>
                  </div>
                  {expanded && (
                    <div className="pg-ly-open flex flex-col gap-2 border-t border-dashed border-[var(--pg-ly-line)] bg-[var(--pg-ly-well)] px-4 py-3" data-testid={`ai-perm-detail-${id}`}>
                      <p className="text-xs text-muted-foreground">{a('perm.default_is', { perm: a(WORD[row.default]) })}<span className="mx-2">·</span>{a('perm.tools', { list: row.tools.join('、') })}</p>
                      {row.needsSite && (
                        <>
                          <p className="text-xs text-muted-foreground">{a('perm.by_site_help')}</p>
                          {row.overrides.map((one) => {
                            const place = one.env ? `${one.site} × ${one.env}` : one.site
                            return (
                              <div key={place} className="flex flex-wrap items-center gap-2 rounded-control border border-[var(--pg-ly-line-soft)] bg-card px-2.5 py-1.5" data-testid={`ai-perm-override-${id}-${place}`}>
                                <Monogram name={one.site} size="xs" />
                                <span className="min-w-0 flex-1 text-sm font-medium">{a('perm.override_for', { place })}</span>
                                <PermSwitch compact value={one.perm} label={`${label} ${place}`} onChange={(perm) => void save(() => setPermission(row.module, row.op, perm, one.site, one.env))} />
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
          </Sheet>
        )
      })}
    </div>
  )
}
