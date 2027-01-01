// The `{{` list every Penguin field shows (the body editor, the URL, the Service path, header values): one column,
// groups with counts, a scope badge on each row, "Add NAME to <site · env>" pinned at the bottom over a key bar; the add
// form opens in a small centred popup (motion B) and its save inserts `{{ NAME }}` where the tag was typed.
import { useLayoutEffect, useRef, useState, type ReactElement, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { FileText, MapPin, Plus, User } from 'lucide-react'

import { t } from '../../lib/i18n'
import { useModalFocus } from '../../components/page'
import { motionWanted } from '../../vault/motion'
import { cn } from './cn'
import type { useComboList } from './useComboList'
import { KBD, VariableAddForm, type VariableAddTargets } from './VariableAddForm'
import { SOURCE_ORDER, type VariableRow, type VariableSource } from './variableCompletion'

export interface VariableCompletionValue {
  rows: VariableRow[]
  /** A site and environment are chosen; without one only the request's own variables exist. */
  placeChosen: boolean
  onChoosePlace?(): void
  /** "Add NAME" at the end of every list, saved through these; absent, no add row. */
  add?: VariableAddTargets
  /** Changes with the tab and its place: an open list or form closes then. */
  scope?: string
}

const ICONS: Record<VariableSource, typeof User> = { personal: User, request: FileText }
export const MENU_WIDTH = 400
const MENU_TEST_ID = 'variable-list'

const DIALOG_TEST_ID = 'variable-add-dialog'

/** Inside the list's popover or its add popup (a blur or click there does not close it). */
export const inMenu = (node: EventTarget | null): boolean => node instanceof Element && node.closest(`[data-testid="${MENU_TEST_ID}"], [data-testid="${DIALOG_TEST_ID}"]`) !== null

/** The add form's frame: a scrim, the sheet springing in (motion B), Tab kept inside, Escape closes. */
function AddDialog(props: { onClose(): void; children: ReactNode }): ReactElement {
  const panel = useRef<HTMLElement>(null)
  useModalFocus(panel, props.onClose)
  const [moving] = useState(motionWanted)
  return createPortal(
    <div data-pg-overlay="" className={cn('fixed inset-0 z-[106] grid place-items-center overflow-auto bg-[var(--pg-scrim)] p-4', moving && 'pg-gate-in')}>
      <section ref={panel} role="dialog" aria-modal="true" aria-label={t('vars.form.title')} data-testid={DIALOG_TEST_ID}
        className="pg-gate-sheet relative w-full max-w-[400px] rounded-popup border border-border bg-popover text-popover-foreground shadow-[var(--pg-shadow-popup)]">
        {props.children}
      </section>
    </div>,
    document.querySelector('.pg-workbench') ?? document.body,
  )
}

export interface MenuPlace { left: number; top?: number; bottom?: number; maxHeight: number }

/** Under the tag (`box`: its screen box), or above it when the window has more room there; kept inside the window. */
export function placeAt(box: { left: number; top: number; bottom: number }): MenuPlace {
  const left = Math.min(Math.max(8, box.left - 8), Math.max(8, window.innerWidth - MENU_WIDTH - 8))
  const below = window.innerHeight - box.bottom - 12
  const above = box.top - 12
  return below >= 280 || below >= above
    ? { left, top: box.bottom + 4, maxHeight: Math.min(440, below) }
    : { left, bottom: window.innerHeight - box.top + 4, maxHeight: Math.min(440, above) }
}

export function VariableMenu(props: {
  /** Where it goes, read again on scroll and resize. */
  place(): MenuPlace | null
  query: string
  rows: VariableRow[]
  /** The "Add NAME" row is offered. */
  adds: boolean
  context: VariableCompletionValue
  combo: ReturnType<typeof useComboList>
  /** The add form is open for this name (else the list). */
  adding: string | null
  /** With nothing highlighted, Enter is the field's own: a new line in the body. */
  enterIsNewline?: boolean
  onSaved(name: string): void
  /** Closed: by Cancel or Escape (`refocus`), or by a click away. */
  onClose(refocus: boolean): void
  /** The field the list belongs to: a click there is not away. */
  ownerSelector: string
}): ReactElement | null {
  const [place, setPlace] = useState<MenuPlace | null>(null)
  useLayoutEffect(() => {
    const update = (): void => setPlace(props.place())
    update()
    window.addEventListener('resize', update)
    window.addEventListener('scroll', update, true)
    return () => { window.removeEventListener('resize', update); window.removeEventListener('scroll', update, true) }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- placed again when what it shows changes
  }, [props.query, props.adding, props.rows.length])
  const { combo, rows, context } = props
  if (props.adding !== null && context.add) {
    return (
      <AddDialog onClose={() => props.onClose(true)}>
        <VariableAddForm key={props.adding} {...context.add} name={props.adding} adding dialog onSaved={props.onSaved}
          onCancel={() => props.onClose(true)} onAway={() => props.onClose(false)} inside={props.ownerSelector} />
      </AddDialog>
    )
  }
  if (!place) return null
  const query = props.query.toLowerCase()
  const addIndex = rows.length
  const target = context.add?.place ?? null
  const addText = props.query
    ? (target ? t('vars.addTo', { name: props.query, place: target }) : `${t('vars.add')} ${props.query}`)
    : (target ? t('vars.newTo', { place: target }) : t('vars.new'))
  const body = (
      <>
        {!context.placeChosen && (
          <div className="flex shrink-0 items-start gap-2 border-b border-border px-2.5 py-2 text-xs text-muted-foreground" data-testid="variable-list-no-place">
            <MapPin className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span className="min-w-0 flex-1">{t('vars.noPlace')}</span>
            {context.onChoosePlace && <button type="button" className="shrink-0 whitespace-nowrap font-medium text-foreground underline underline-offset-2" onMouseDown={(event) => event.preventDefault()} onClick={context.onChoosePlace}>{t('vars.choosePlace')}</button>}
          </div>
        )}
        <div {...combo.listProps} aria-label={t('vars.list')} className="flex min-h-0 flex-1 flex-col">
          <div className="min-h-0 flex-1 overflow-y-auto p-1">
            {SOURCE_ORDER.map((source) => {
              const members = rows.map((row, index) => [row, index] as const).filter(([row]) => row.source === source)
              if (members.length === 0) return null
              const Icon = ICONS[source]
              return (
                <div key={source} role="group" aria-label={t(`vars.source.${source}`)}>
                  <div aria-hidden="true" className="flex items-center px-2 pb-1 pt-2 text-[11px] text-muted-foreground">
                    <span>{t(`vars.source.${source}`)}</span><span className="ml-auto tabular-nums">{members.length}</span>
                  </div>
                  {members.map(([row, index]) => {
                    const empty = row.value.trim() === ''
                    const shown = empty ? t('vars.noValue') : row.value
                    const hides = row.overrides.length > 0 ? t('vars.overrides', { sources: row.overrides.map((hidden) => t(`vars.source.${hidden}`)).join(', ') }) : ''
                    const lead = row.name.toLowerCase().indexOf(query)
                    const match = query === '' || lead < 0 ? null : [row.name.slice(0, lead), row.name.slice(lead, lead + query.length), row.name.slice(lead + query.length)]
                    return (
                      <div key={row.name} {...combo.optionProps(index)} title={[row.value, hides].filter(Boolean).join('\n') || undefined} aria-label={[row.name, shown, t(`vars.badge.${source}`), hides].filter(Boolean).join(', ')}
                        className={cn('flex h-[30px] cursor-default items-center gap-2 rounded-tip px-2 text-xs', index === combo.active && 'bg-accent ring-1 ring-inset ring-border')}>
                        <Icon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                        <span className="shrink-0 font-mono">{match ? <>{match[0]}<b className="font-semibold">{match[1]}</b>{match[2]}</> : row.name}</span>
                        <span className={cn('ml-auto min-w-0 truncate text-right', empty ? 'text-warning' : 'font-mono text-muted-foreground')}>{shown}</span>
                        <span aria-hidden="true" className="shrink-0 rounded-tip bg-muted px-1.5 text-[11px] leading-4 text-muted-foreground">{t(`vars.badge.${source}`)}</span>
                      </div>
                    )
                  })}
                </div>
              )
            })}
            {/* A typed name nothing is called: said like a group, with the add row under it to make one. */}
            {rows.length === 0 && props.adds && props.query && (
              <div className="flex items-center px-2 pb-1 pt-2 text-[11px] text-muted-foreground" data-testid="variable-list-unknown">
                <span className="min-w-0 truncate">{t('vars.noneNamed', { name: props.query })}</span><span className="ml-auto tabular-nums">0</span>
              </div>
            )}
            {/* With the add row there, it says what can be done instead. */}
            {rows.length === 0 && !props.adds && <div className="px-2 py-2 text-xs text-muted-foreground" data-testid="variable-list-none">{props.query ? t('vars.noMatch', { name: props.query }) : t('vars.none')}</div>}
          </div>
          {props.adds && (
            <div className="shrink-0 border-t border-border bg-muted/40 p-1">
              <div {...combo.optionProps(addIndex)} data-testid="variable-add" aria-label={addText}
                className={cn('flex h-8 cursor-default items-center gap-2 rounded-tip px-2 text-xs', addIndex === combo.active && 'bg-accent ring-1 ring-inset ring-border')}>
                <span className="flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-tiny bg-primary text-primary-foreground"><Plus className="h-3 w-3" strokeWidth={2.25} aria-hidden="true" /></span>
                <span className="min-w-0 truncate">{props.query ? <>{t('vars.add')} <span className="font-mono">{props.query}</span>{target && <> {t('vars.to', { place: target })}</>}</> : addText}</span>
                {addIndex === combo.active && <kbd aria-hidden="true" className={cn(KBD, 'ml-auto')}>⏎{/* i18n-ignore: a key name */}</kbd>}
              </div>
            </div>
          )}
        </div>
        <div aria-hidden="true" className="flex shrink-0 items-center gap-3 border-t border-border px-2.5 py-1.5 text-[11px] text-muted-foreground">
          <span className="inline-flex items-center gap-1"><kbd className={KBD}>↑</kbd><kbd className={KBD}>↓</kbd>{t('vars.keyMove')}</span>
          {(combo.active >= 0 || props.enterIsNewline) && <span className="inline-flex items-center gap-1"><kbd className={KBD}>⏎</kbd>{combo.active < 0 ? t('vars.keyNewline') : props.adds && combo.active === addIndex ? t('vars.add') : t('vars.keyInsert')}</span>}
          <span className="inline-flex items-center gap-1"><kbd className={KBD}>Esc{/* i18n-ignore: a key name */}</kbd>{t('vars.keyClose')}</span>
        </div>
      </>
    )
  return createPortal(
    <div data-pg-overlay="" data-testid={MENU_TEST_ID} style={{ position: 'fixed', left: place.left, top: place.top, bottom: place.bottom, maxHeight: place.maxHeight, width: MENU_WIDTH }}
      className="pg-pop-in z-[105] flex flex-col overflow-hidden rounded-card border border-border bg-popover text-popover-foreground shadow-[var(--pg-shadow-pop)]">
      {body}
    </div>,
    document.querySelector('.pg-workbench') ?? document.body,
  )
}
