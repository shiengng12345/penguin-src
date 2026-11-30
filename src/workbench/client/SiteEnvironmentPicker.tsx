// The one Site -> Environment picker every module uses: a single button showing both, opening a panel with the sites
// on the left and the looked-at site's environments on the right. Nothing changes until an environment is picked.
// A site or an environment can be added at the foot of its column, or renamed by the pencil on its row, right here;
// addresses and deleting stay in Settings.
import { useEffect, useId, useRef, useState, type FocusEvent, type KeyboardEvent, type ReactElement } from 'react'
import { createPortal } from 'react-dom'
import { Check, ChevronDown, ChevronRight, Pencil, Plus } from 'lucide-react'

import { LAYERED, Monogram, ROW_BUTTON, ROW_PRIMARY_BUTTON } from '../components/page'
import { cn } from '../features/workbench/cn'
import { edgeIndex, opensList, placeMenu, stepIndex, typeaheadIndex, type MenuPlacement } from '../features/workbench/Dropdown'
import { t } from '../lib/i18n'
import { s } from '../settings/settings.strings'
import { ErrorNote, saveFailed } from '../settings/parts'
import { renameSite, saveSiteEnv } from '../sites/siteCascade'
import { CODE, envProblems, findEnv, findSite, sameKey, siteHealth, upsertSite, useSites } from '../sites/sitesApi'
import { useLeave } from '../vault/motion'
import { environmentChoices, type SiteLists } from './siteLists'

export interface Place {
  site: string
  environment: string
}

const NONE: Place = { site: '', environment: '' }
const PANEL_WIDTH = 384
const PANEL_HEIGHT = 340

interface Row { value: string; label: string; disabled?: boolean }

type Editing = { kind: 'add-site' } | { kind: 'add-env' } | { kind: 'rename-site'; site: string } | { kind: 'rename-env'; env: string }

/** One name typed in place: a site code or an environment name, checked as Settings checks it. */
function NameForm(props: { label: string; isSite?: boolean; start: string; taken(name: string): boolean; onSave(name: string): Promise<void>; onCancel(): void; testId: string }): ReactElement {
  const [name, setName] = useState(props.start)
  const [error, setError] = useState<unknown>(null)
  const [busy, setBusy] = useState(false)
  const hint = useId()
  const trimmed = name.trim()
  const taken = trimmed !== '' && !sameKey(trimmed, props.start) && props.taken(trimmed)
  const valid = CODE.test(trimmed) && trimmed !== props.start && !taken
  const save = (): void => {
    if (!valid || busy) return
    setBusy(true)
    props.onSave(trimmed).catch((failure: unknown) => { setError(failure); setBusy(false) })
  }
  return (
    <form className="m-2 mt-1 flex flex-col gap-1.5 rounded-control border border-primary/60 bg-card p-2" data-testid={props.testId}
      onSubmit={(event) => { event.preventDefault(); save() }}
      onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); props.onCancel() } }}>
      <label className="flex flex-col gap-1 text-[11.5px] text-muted-foreground">{props.label}
        <input autoFocus spellCheck={false} autoComplete="off" value={name} onChange={(event) => setName(event.target.value)} aria-invalid={name !== '' && !valid && trimmed !== props.start} aria-describedby={hint}
          className="h-7 rounded-control border border-input bg-[var(--pg-ly-sheet)] px-2 font-mono text-[12.5px] text-foreground outline-none focus:border-primary" />
      </label>
      {/* Quiet until something is wrong: a taken name, or one the rules refuse. */}
      {(taken || (trimmed !== '' && !CODE.test(trimmed))) && (
        <span id={hint} className="text-[11px] text-destructive">{taken ? props.isSite ? s('sites.site_taken') : s('sites.env_taken') : s('sites.key_hint')}</span>
      )}
      <span className="flex justify-end gap-1.5">
        <button type="button" className={ROW_BUTTON} onClick={props.onCancel}>{s('common.cancel')}</button>
        <button type="submit" className={ROW_PRIMARY_BUTTON} disabled={!valid || busy}>{props.start ? s('common.save') : t('places.add')}</button>
      </span>
      {error !== null && <ErrorNote sentence={saveFailed(error)} />}
    </form>
  )
}

export function SiteEnvironmentPicker(props: {
  lists: SiteLists
  value: Place
  onChange(next: Place): void
  /** Offered under the sites: no place at all, in these words. */
  none?: string
  /** The accessible name, when "site, environment" does not say what the place is of. */
  label?: string
  className?: string
  testId?: string
}): ReactElement {
  const { lists, value } = props
  const known = useSites().sites
  const id = useId()
  const [open, setOpen] = useState(false)
  // The panel fades out when it closes, and answers nothing meanwhile.
  const list = useLeave(open)
  const [placement, setPlacement] = useState<MenuPlacement | null>(null)
  /** The site whose environments are shown: looking at it chooses nothing. */
  const [looked, setLooked] = useState('')
  const [column, setColumn] = useState<'site' | 'environment'>('site')
  const [at, setAt] = useState(-1)
  /** The keyboard's place is drawn only once a key moved it. */
  const [keys, setKeys] = useState(false)
  const [editing, setEditing] = useState<Editing | null>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const siteList = useRef<HTMLDivElement>(null)
  const environmentList = useRef<HTMLDivElement>(null)

  const sites: Row[] = lists.sites.map(({ code, name }) => ({ value: code, label: name }))
  const environments: Row[] = looked === '' ? [] : environmentChoices(lists, [looked])
  const environmentName = lists.pairs.find((pair) => pair.site === value.site && pair.environment === value.environment)?.environment_name ?? value.environment
  const siteName = sites.find((site) => site.value === value.site)?.label ?? value.site
  const rowId = (which: string, index: number): string => `${id}-${which}-${index}`

  const measure = (): MenuPlacement | null => {
    const rect = trigger.current?.getBoundingClientRect()
    if (!rect) return null
    return placeMenu(rect, { width: window.innerWidth, height: window.innerHeight }, PANEL_WIDTH, rect.left + rect.width / 2 > window.innerWidth / 2 ? 'end' : 'start', PANEL_HEIGHT)
  }
  const show = (): void => {
    const start = sites.find((site) => site.value === value.site) ?? sites[0]
    setLooked(start?.value ?? '')
    // A chosen place opens on its environment (the usual change); otherwise the site comes first.
    const current = start === undefined ? -1 : environmentChoices(lists, [start.value]).findIndex((one) => one.value === value.environment)
    setColumn(current >= 0 ? 'environment' : 'site')
    setAt(current >= 0 ? current : start === undefined ? -1 : sites.indexOf(start))
    setKeys(false)
    setEditing(null)
    setPlacement(measure())
    setOpen(true)
  }
  const close = (): void => { setOpen(false); trigger.current?.focus() }
  const pick = (next: Place): void => {
    close()
    if (next.site !== value.site || next.environment !== value.environment) props.onChange(next)
  }
  const lookAt = (index: number): void => {
    const site = sites[index]
    if (site) { setLooked(site.value); setColumn('site'); setAt(index) }
  }

  useEffect(() => {
    if (!open) return
    const place = (): void => setPlacement(measure())
    const onScroll = (event: Event): void => { if (!(event.target instanceof Node && panel.current?.contains(event.target))) place() }
    const outside = (event: MouseEvent): void => {
      const target = event.target as Node
      if (!trigger.current?.contains(target) && !panel.current?.contains(target)) setOpen(false)
    }
    window.addEventListener('resize', place)
    window.addEventListener('scroll', onScroll, true)
    document.addEventListener('mousedown', outside)
    return () => {
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', onScroll, true)
      document.removeEventListener('mousedown', outside)
    }
  }, [open])
  useEffect(() => {
    if (!open) return
    ;(column === 'site' ? siteList : environmentList).current?.focus({ preventScroll: true })
    if (at >= 0) document.getElementById(rowId(column, at))?.scrollIntoView?.({ block: 'nearest' })
  }, [open, column, at])

  // No next element is not leaving (Safari blurs to nothing when a button inside is pressed).
  const onBlur = (event: FocusEvent): void => {
    const next = event.relatedTarget as Node | null
    if (next !== null && !panel.current?.contains(next) && next !== trigger.current) setOpen(false)
  }
  const onKey = (event: KeyboardEvent): void => {
    // Nothing typed here reaches the page's own shortcuts.
    event.stopPropagation()
    // A name being typed in place is the form's own.
    if ((event.target as HTMLElement).tagName === 'INPUT') return
    setKeys(true)
    const onButton = (event.target as HTMLElement).tagName === 'BUTTON'
    if (event.key === 'Escape') {
      event.preventDefault()
      event.nativeEvent.stopImmediatePropagation()
      return close()
    }
    if (event.key === 'Tab') {
      const noneButton = panel.current?.querySelector('button')
      if (!onButton && !event.shiftKey && noneButton) { event.preventDefault(); return noneButton.focus() }
      if (onButton && event.shiftKey) { event.preventDefault(); return siteList.current?.focus() }
      // Focus back on the trigger first, so the browser's own Tab moves on from it.
      return close()
    }
    if (onButton) return
    const rows = column === 'site' ? sites : environments
    const move = (index: number): void => { if (index < 0) return; if (column === 'site') lookAt(index); else setAt(index) }
    const toEnvironments = (): void => {
      if (environments.length === 0) return
      setColumn('environment')
      setAt(looked === value.site ? Math.max(0, environments.findIndex((one) => one.value === value.environment)) : 0)
    }
    switch (event.key) {
      case 'ArrowDown': event.preventDefault(); return move(stepIndex(rows, at, 1))
      case 'ArrowUp': event.preventDefault(); return move(stepIndex(rows, at, -1))
      case 'Home': event.preventDefault(); return move(edgeIndex(rows, false))
      case 'End': event.preventDefault(); return move(edgeIndex(rows, true))
      case 'ArrowRight': event.preventDefault(); if (column === 'site') toEnvironments(); return
      case 'ArrowLeft': event.preventDefault(); if (column === 'environment') lookAt(sites.findIndex((site) => site.value === looked)); return
      case 'Enter':
      case ' ': {
        event.preventDefault()
        // ⌘↵ / Ctrl+Enter is the page's Send: here it does nothing.
        if (event.metaKey || event.ctrlKey || event.altKey) return
        if (column === 'site') return toEnvironments()
        const row = environments[at]
        if (row) pick({ site: looked, environment: row.value })
        return
      }
      default:
        if (event.key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey) move(typeaheadIndex(rows, at, event.key))
    }
  }

  const lookedSite = findSite(known, looked)
  const addSite = async (name: string): Promise<void> => {
    await upsertSite(name)
    // A new site has no environment yet: its first one is asked next.
    setLooked(name); setColumn('environment'); setAt(-1); setEditing({ kind: 'add-env' })
  }
  const addEnv = async (name: string): Promise<void> => {
    await saveSiteEnv({ site: looked, env: name })
    setEditing(null)
    pick({ site: looked, environment: name })
  }
  const renameSiteTo = (from: string) => async (name: string): Promise<void> => {
    await renameSite(from, name)
    setEditing(null)
    setLooked(name)
    if (sameKey(value.site, from)) props.onChange({ site: name, environment: value.environment })
  }
  const renameEnvTo = (from: string) => async (name: string): Promise<void> => {
    const old = findEnv(lookedSite, from)
    await saveSiteEnv({ site: looked, env: name, previousEnv: from, vaultUrl: old?.vaultUrl ?? null, argoUrl: old?.argoUrl ?? null })
    setEditing(null)
    if (sameKey(value.site, looked) && sameKey(value.environment, from)) props.onChange({ site: value.site, environment: name })
  }
  const pencil = (label: string, edit: Editing, testId: string): ReactElement => (
    <button type="button" aria-label={t('places.rename', { name: label })} title={t('places.rename', { name: label })} data-testid={testId}
      onMouseDown={(event) => event.preventDefault()} onClick={(event) => { event.stopPropagation(); setEditing(edit) }}
      className="grid h-6 w-6 shrink-0 place-items-center rounded-tip text-muted-foreground opacity-0 transition-opacity hover:bg-[var(--pg-ly-well)] hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100">
      <Pencil className="h-3 w-3" aria-hidden="true" />
    </button>
  )
  const addLine = (label: string, edit: Editing, testId: string): ReactElement => (
    <button type="button" data-testid={testId} onMouseDown={(event) => event.preventDefault()} onClick={() => setEditing(edit)}
      className="m-2 mt-1 flex max-w-[calc(100%-1rem)] items-start gap-2 rounded-control border border-dashed border-[var(--pg-ly-line)] px-2.5 py-1.5 text-left text-[12.5px] text-muted-foreground transition-colors hover:border-muted-foreground/60 hover:text-foreground">
      <Plus className="mt-[2px] h-3.5 w-3.5 shrink-0" aria-hidden="true" /><span className="min-w-0 break-words">{label}</span>
    </button>
  )

  const rowClass = (on: boolean, active: boolean): string => cn('group flex h-9 w-full shrink-0 cursor-pointer items-center gap-2.5 rounded-control px-2 text-left text-[13px] transition-colors',
    on ? 'bg-[var(--pg-ly-well)] font-semibold' : 'hover:bg-[color-mix(in_srgb,var(--pg-ly-well)_60%,transparent)]', active && keys && 'ring-1 ring-inset ring-ring')
  const heading = 'px-2 pb-1.5 pt-1 text-[11.5px] text-muted-foreground'
  const column_ = 'h-full overflow-y-auto p-2 focus:outline-none'
  const bad = (text: string): ReactElement => <span className="ml-auto shrink-0 text-[11.5px] font-medium text-destructive">{text}</span>
  const target = typeof document === 'undefined' ? null : trigger.current?.closest('.pg-workbench') ?? document.body

  return (
    <div data-pg-field="" className={cn('h-8 max-w-full', props.className)} data-testid={props.testId}>
      <button
        ref={trigger}
        type="button"
        aria-label={`${props.label ?? `${t('places.site')} / ${t('places.environment')}`}: ${value.site === '' ? props.none ?? t('places.chooseSite') : `${siteName} / ${environmentName || t('places.chooseEnvironment')}`}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => (open ? close() : show())}
        onKeyDown={(event) => { if (!open && opensList(event.key)) { event.preventDefault(); show() } }}
        className={cn('pg-ly-press flex h-full max-w-full items-center gap-2 rounded-control border border-border bg-card pl-1.5 pr-2.5 text-[13px] font-semibold text-foreground transition-colors hover:border-primary',
          'focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring', open && 'border-primary', props.className?.includes('w-full') && 'w-full')}
      >
        {value.site === ''
          ? <span className="truncate pl-1 font-medium text-muted-foreground">{props.none ?? t('places.chooseSite')}</span>
          : (
            <>
              <Monogram name={value.site} size="xs" />
              <span className="min-w-0 truncate">{siteName}</span>
              <span aria-hidden="true" className="h-4 w-px shrink-0 bg-border" />
              <span className={cn('min-w-0 truncate', value.environment === '' ? 'font-medium text-muted-foreground' : 'text-primary')}>{environmentName || t('places.chooseEnvironment')}</span>
            </>
          )}
        <ChevronDown className={cn('ml-auto h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform', open && 'rotate-180')} aria-hidden="true" />
      </button>
      {list.shown && target && createPortal(
        <div
          ref={panel}
          inert={list.leaving}
          data-pg-overlay=""
          role="dialog"
          aria-label={props.label ?? `${t('places.site')} / ${t('places.environment')}`}
          data-testid={props.testId === undefined ? undefined : `${props.testId}-panel`}
          onKeyDown={onKey}
          onBlur={onBlur}
          style={placement ? {
            position: 'fixed', left: placement.left, width: placement.width, maxHeight: placement.maxHeight,
            ...(placement.above ? { bottom: window.innerHeight - placement.top } : { top: placement.top }),
          } : { position: 'fixed', visibility: 'hidden' }}
          className={cn(LAYERED, 'pg-pop-in z-[105] flex flex-col overflow-hidden rounded-card border border-[var(--pg-ly-line)] bg-[var(--pg-ly-sheet)] text-foreground shadow-[var(--pg-ly-shadow-pop)]', list.leaving && 'pg-leave')}
        >
          {sites.length === 0
            ? (
              <div className="flex flex-col items-center gap-2 px-4 py-6 text-[13px] text-muted-foreground" data-testid="places-no-sites">
                {t('places.noSites')}
                {editing?.kind === 'add-site'
                  ? <div className="w-full"><NameForm isSite label={t('places.siteName')} start="" taken={(name) => findSite(known, name) !== undefined} onSave={addSite} onCancel={() => setEditing(null)} testId="places-add-site-form" /></div>
                  : addLine(t('places.addSiteHere'), { kind: 'add-site' }, 'places-add-site')}
              </div>
            )
            : (
              <div className="grid min-h-0 flex-1 grid-cols-2 grid-rows-[minmax(0,1fr)]">
                <div className="min-h-0">
                <div ref={siteList} role="listbox" tabIndex={-1} aria-label={t('places.site')} aria-activedescendant={column === 'site' && at >= 0 ? rowId('site', at) : undefined} className={column_}>
                  <div className={heading} aria-hidden="true">{t('places.site')}</div>
                  {sites.map((site, index) => {
                    const found = findSite(known, site.value)
                    const problems = found ? siteHealth(found).problems : 0
                    const on = site.value === looked
                    if (editing?.kind === 'rename-site' && editing.site === site.value) {
                      return <NameForm key={site.value} isSite label={t('places.siteName')} start={site.value} taken={(name) => findSite(known, name) !== undefined} onSave={renameSiteTo(site.value)} onCancel={() => setEditing(null)} testId="places-rename-site-form" />
                    }
                    return (
                      <div key={site.value} id={rowId('site', index)} role="option" aria-selected={on} data-value={site.value} title={site.label} onMouseDown={(event) => event.preventDefault()} onClick={() => lookAt(index)}
                        className={rowClass(on, column === 'site' && index === at)}>
                        <Monogram name={site.value} size="xs" />
                        <span className="min-w-0 truncate">{site.label}</span>
                        <span className="ml-auto flex shrink-0 items-center gap-1">
                          {found && pencil(site.label, { kind: 'rename-site', site: site.value }, 'places-rename-site')}
                          {problems > 0 ? bad(s('picker.problem_count', { count: problems })) : on && <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />}
                        </span>
                      </div>
                    )
                  })}
                  {editing?.kind === 'add-site'
                    ? <NameForm isSite label={t('places.siteName')} start="" taken={(name) => findSite(known, name) !== undefined} onSave={addSite} onCancel={() => setEditing(null)} testId="places-add-site-form" />
                    : addLine(t('places.addSiteHere'), { kind: 'add-site' }, 'places-add-site')}
                </div>
                </div>
                <div className="min-h-0 border-l border-[var(--pg-ly-line)]">
                <div ref={environmentList} role="listbox" tabIndex={-1} aria-label={t('places.environment')} aria-activedescendant={column === 'environment' && at >= 0 ? rowId('environment', at) : undefined} className={column_}>
                  <div className={heading} aria-hidden="true">{t('places.environment')}</div>
                  {environments.length === 0 && <div className="px-2 py-1.5 text-[13px] text-muted-foreground">{t('places.noEnvironments')}</div>}
                  {environments.map((one, index) => {
                    const on = looked === value.site && one.value === value.environment
                    const found = findEnv(findSite(known, looked), one.value)
                    const problems = found ? envProblems(found) : 0
                    if (editing?.kind === 'rename-env' && editing.env === one.value) {
                      return <NameForm key={one.value} label={t('places.envName')} start={one.value} taken={(name) => findEnv(lookedSite, name) !== undefined} onSave={renameEnvTo(one.value)} onCancel={() => setEditing(null)} testId="places-rename-env-form" />
                    }
                    return (
                      <div key={one.value} id={rowId('environment', index)} role="option" aria-selected={on} data-value={one.value} title={one.label} onMouseDown={(event) => event.preventDefault()} onClick={() => pick({ site: looked, environment: one.value })}
                        className={rowClass(on, column === 'environment' && index === at)}>
                        <span className="min-w-0 truncate">{one.label}</span>
                        <span className="ml-auto flex shrink-0 items-center gap-1">
                          {found && pencil(one.label, { kind: 'rename-env', env: one.value }, 'places-rename-env')}
                          {problems > 0 && bad(s('picker.problem_count', { count: problems }))}
                          {on && <Check className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />}
                        </span>
                      </div>
                    )
                  })}
                  {lookedSite && (editing?.kind === 'add-env'
                    ? <NameForm label={t('places.envName')} start="" taken={(name) => findEnv(lookedSite, name) !== undefined} onSave={addEnv} onCancel={() => setEditing(null)} testId="places-add-env-form" />
                    : addLine(t('places.addEnvHere', { site: lookedSite.key }), { kind: 'add-env' }, 'places-add-env'))}
                </div>
                </div>
              </div>
            )}
          {props.none !== undefined && value.site !== '' && (
            <div className="shrink-0 border-t border-[var(--pg-ly-line)] p-2">
              <button type="button" className={cn(rowClass(false, false), 'text-muted-foreground')} onClick={() => pick(NONE)}>{props.none}</button>
            </div>
          )}
        </div>,
        target,
      )}
    </div>
  )
}
