// The sites column (ui-premium/RULES.md): every site in the owner's order, its name bold, each environment a row with its
// colour dot; one click picks a site × environment, and the grey block slides to it. It draws its own heading (and, in
// Avren, the line above it), so the whole thing comes and goes with the frame's slot. Keyboard: ↑↓ Home End, a letter
// jumps, Enter or Space picks.
import { useId, useRef, useState, type KeyboardEvent, type ReactElement } from 'react'
import { Plus } from 'lucide-react'

import type { AppLayout } from '@/lib/theme'
import { cn } from '../../features/workbench/cn'
import { edgeIndex, stepIndex, typeaheadIndex } from '../../features/workbench/Dropdown'
import { t } from '../../lib/i18n'
import { envDotColour } from '../../sites/envColour'
import { SlideMark, useThumb } from './layered'

export interface SitesListPlace { site: string; env: string }

/** What a row says on its right: `bad` a red dot and the word (连不上), `off` a grey word (未设置). */
export interface SitesListState { kind: 'bad' | 'off'; word: string }

export interface SitesListSite { key: string; environments: ReadonlyArray<{ env: string }> }

const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()

export function SitesList(props: {
  sites: readonly SitesListSite[]
  value: SitesListPlace | null
  onPick(place: SitesListPlace): void
  stateOf?(site: string, env: string): SitesListState | null
  /** The list is still being read the first time. */
  loading?: boolean
  /** It could not be read (and nothing was before): one line and 重试. */
  error?: string | null
  onReload?(): void
  testId?: string
  /** Which left side it sits in: Tako's column (its own heading row, scrolling) or Avren's sidebar (a line above). */
  layout?: AppLayout
}): ReactElement {
  const avren = props.layout === 'avren'
  const id = useId()
  const list = useRef<HTMLDivElement>(null)
  const rows = props.sites.flatMap((site) => site.environments.map((one) => ({ site: site.key, env: one.env, label: one.env, disabled: false })))
  const isValue = (row: SitesListPlace): boolean => props.value !== null && same(row.site, props.value.site) && same(row.env, props.value.env)
  const [active, setActive] = useState(-1)
  const at = active >= 0 && active < rows.length ? active : Math.max(0, rows.findIndex(isValue))
  const thumb = useThumb(list, '[aria-selected="true"]', props.value ? `${props.value.site}/${props.value.env}/${rows.length}` : null, 'y')
  const rowId = (index: number): string => `${id}-${index}`

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (rows.length === 0 || event.metaKey || event.ctrlKey || event.altKey) return
    const move = (index: number): void => { setActive(index); document.getElementById(rowId(index))?.scrollIntoView?.({ block: 'nearest' }) }
    switch (event.key) {
      case 'ArrowDown': event.preventDefault(); return move(stepIndex(rows, at, 1))
      case 'ArrowUp': event.preventDefault(); return move(stepIndex(rows, at, -1))
      case 'Home': event.preventDefault(); return move(edgeIndex(rows, false))
      case 'End': event.preventDefault(); return move(edgeIndex(rows, true))
      case 'Enter':
      case ' ': { event.preventDefault(); const row = rows[at]; if (row) props.onPick({ site: row.site, env: row.env }); return }
      default: if (event.key.length === 1 && event.key !== ' ') move(typeaheadIndex(rows, at, event.key))
    }
  }

  const head = (
    <div className={cn('flex shrink-0 items-center justify-between', avren ? 'px-[9px] pb-1.5' : 'h-[var(--pg-head-h)] px-[18px]')}>
      <h2 id={`${id}-title`} className={cn('font-semibold', avren ? 'text-[12px] text-muted-foreground' : 'text-[13px] text-foreground')}>{t('shell.sites')}</h2>
      {/* Adding a site is Settings' (站点与环境): the 「+」 goes there. */}
      <a href="#settings/sites" aria-label={t('shell.addSite')} title={t('shell.addSite')} data-testid="sites-add"
        className="inline-flex h-[22px] w-[22px] items-center justify-center rounded-tip text-muted-foreground no-underline transition-colors hover:bg-[var(--pg-hover-side)] hover:text-foreground">
        <Plus aria-hidden="true" className="h-3.5 w-3.5" />
      </a>
    </div>
  )

  let body: ReactElement
  // A failed read with nothing read before: one line and 重试 (a list already read stays on screen).
  if (props.error && props.sites.length === 0) {
    body = (
      <div className="flex flex-col items-start gap-1.5 px-[10px] py-2 text-[12.5px]" data-testid="sites-error">
        <span className="text-destructive">{t('shell.sitesFailed')}</span>
        {props.onReload && <button type="button" className="text-[12.5px] font-medium text-foreground underline underline-offset-2" onClick={props.onReload}>{t('common.retry')}</button>}
      </div>
    )
  } else if (props.loading && props.sites.length === 0) {
    body = (
      <div aria-busy="true" aria-label={t('common.loading')} className="flex flex-col gap-1.5 px-[10px] py-2" data-testid="sites-loading">
        {[64, 88, 72].map((width) => <span key={width} className="block h-3 rounded-tip bg-[var(--pg-hover)]" style={{ width: `${width}%` }} />)}
      </div>
    )
  } else if (props.sites.length === 0) {
    body = (
      <div className="flex flex-col items-start gap-1.5 px-[10px] py-2 text-[12.5px] text-muted-foreground" data-testid="sites-none">
        <span>{t('shell.noSites')}</span>
        <a href="#settings/sites" className="font-medium text-foreground underline underline-offset-2">{t('shell.addSite')}</a>
      </div>
    )
  } else {
    let index = -1
    body = (
      <div ref={list} role="listbox" tabIndex={0} aria-labelledby={`${id}-title`} aria-activedescendant={rows.length ? rowId(at) : undefined} onKeyDown={onKeyDown}
        className="group/sites relative flex flex-col pb-3 focus-visible:outline-none" data-testid={props.testId}>
        <SlideMark thumb={thumb} className="pointer-events-none absolute inset-x-0 top-0 rounded-control bg-[var(--pg-sel)]" />
        {props.sites.map((site, siteIndex) => (
          <div key={site.key} role="group" aria-labelledby={`${id}-site-${siteIndex}`} data-testid="sites-site">
            <div id={`${id}-site-${siteIndex}`} className={cn('flex h-[var(--pg-site-row-h)] items-center px-[10px] text-[14.5px] font-semibold text-foreground', siteIndex > 0 && 'mt-2.5')}>
              <span className="truncate" title={site.key}>{site.key}</span>
            </div>
            {site.environments.length === 0 && <div className="flex h-[var(--pg-site-row-h)] items-center px-[10px] text-[12.5px] text-muted-foreground" data-testid="sites-no-envs">{t('shell.noEnvs')}</div>}
            {site.environments.map((one) => {
              index += 1
              const mine = index
              const row = { site: site.key, env: one.env }
              const chosen = isValue(row)
              const state = props.stateOf?.(site.key, one.env) ?? null
              return (
                <div key={one.env} id={rowId(mine)} role="option" aria-selected={chosen} data-active={mine === at ? '' : undefined} data-testid="sites-env" data-site={site.key} data-env={one.env}
                  onClick={() => { setActive(mine); props.onPick(row) }}
                  className={cn('relative z-[1] flex h-[var(--pg-site-row-h)] min-w-0 cursor-default select-none items-center gap-[9px] px-[10px] text-[13.5px] text-foreground outline-offset-[-2px] transition-colors group-focus-visible/sites:data-[active]:outline-2 group-focus-visible/sites:data-[active]:outline-solid group-focus-visible/sites:data-[active]:outline-[var(--color-ring)]',
                    chosen ? cn('font-medium', !thumb && 'bg-[var(--pg-sel)]') : 'hover:bg-[var(--pg-hover-side)]')}>
                  <span aria-hidden="true" className="h-[7px] w-[7px] shrink-0 rounded-round" style={{ backgroundColor: envDotColour(one.env) }} />
                  <span className="min-w-0 flex-1 truncate" title={one.env}>{one.env}</span>
                  {state && (
                    <span className={cn('flex shrink-0 items-center gap-1.5 text-[12px]', state.kind === 'bad' ? 'text-[var(--pg-err)]' : 'text-[var(--pg-ink-3)]')} data-testid="sites-env-state" data-kind={state.kind}>
                      {state.kind === 'bad' && <span aria-hidden="true" className="h-1.5 w-1.5 rounded-round bg-[var(--pg-err)]" />}{state.word}
                    </span>
                  )}
                </div>
              )
            })}
          </div>
        ))}
      </div>
    )
  }

  return (
    <div className={cn('flex min-h-0 flex-col', !avren && 'h-full')} data-testid="sites-list">
      {avren && <div role="separator" className="mx-1.5 mb-[11px] mt-3 h-px bg-[var(--sidebar-line)]" />}
      {head}
      <div className={cn('min-h-0', avren ? 'px-0' : 'pg-scroll-quiet flex-1 overflow-y-auto px-[10px]')}>{body}</div>
    </div>
  )
}
