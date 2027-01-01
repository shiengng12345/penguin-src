import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { ArrowDown, ArrowUp, ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight, ChevronsUpDown, Eye, RefreshCw, Search, X } from 'lucide-react'

import { PAGE_SIZES, type DirectoryQuery, type DirectoryResult } from '../../lib/directory'
import { explainFailure, splitFailure } from '../../lib/failure'
import { cn } from '../../features/workbench/cn'
import { Dropdown } from '../../features/workbench/Dropdown'
import { FIELD_FOCUS, FOCUS, ICON_BUTTON, PAGER_BUTTON, TEXT_BUTTON } from './controls'
import { t, tOr, formatDate } from '../../lib/i18n'

// The one table of the product (every list, every module): pages of 20/50/100 from the source, keyset (a cursor stack for Back)
// or offset paging, a debounced search, the source's whitelisted sorts,
// filters owned by the caller, loading / empty / error states, inline row
// actions and row click for the detail page.

/**
 * Where a table renders: a list page (the table is the
 * page's card, its total beside the title, its primary action in `actions`) or
 * nested in a page's own card (null counts as nested).
 */
export type PageSurface = { kind: 'page'; count: number | null; setCount(count: number | null): void; actions: HTMLElement | null } | { kind: 'nested' }
export const PageSurfaceContext = createContext<PageSurface | null>(null)

export interface Column<T> {
  key: string
  header: string
  cell(row: T): ReactNode
  /** The source's sort key; only whitelisted columns are sortable. */
  sort?: string
  /** A second whitelisted sort for the value shown as this cell's subtitle (e.g. Email under Name). */
  subSort?: { sort: string; header: string }
  className?: string
  /** Header cell classes (width hints). */
  headerClassName?: string
  /** A count: right-aligned, tabular. */
  numeric?: boolean
}

export interface RowAction<T> {
  /** For code that picks one action out: never compare `label`, it is translated. */
  id?: string
  label: string
  icon: ReactNode
  onSelect(row: T): void
  danger?: boolean
  hidden?: (row: T) => boolean
  /** Shown, not clickable, with this reason in its tooltip. */
  disabledReason?: (row: T) => string | undefined
}

export interface DataTableProps<T> {
  /** The table's accessible name. */
  label: string
  columns: Column<T>[]
  rowKey(row: T): string
  load(query: DirectoryQuery, signal: AbortSignal): Promise<DirectoryResult<T>>
  paging: 'keyset' | 'offset'
  defaultSort?: { sort: string; dir: 'asc' | 'desc' }
  /** The caller's filters as query fields; a change starts over at page one. */
  filters?: DirectoryQuery
  filterBar?: ReactNode
  /** A filter differs from its default: "Clear filters" shows and calls `onClearFilters` (search is cleared too). */
  filtersActive?: boolean
  onClearFilters?(): void
  searchLabel?: string
  /** No search box (the source has no `q` for this list). */
  noSearch?: boolean
  /** A short list inside a card: no filter row. */
  bare?: boolean
  /** The rows are the caller's copy: Retry and Reload also ask it to read them again. */
  onRetry?: () => void
  /** The caller shows `ReloadButton` itself (on its card's title row) and bumps `reloadKey`. */
  noReload?: boolean
  actions?: RowAction<T>[]
  onOpen?(row: T): void
  toolbar?: ReactNode
  /** Change it to reload the current page (after a change made elsewhere; a client list: its content). */
  reloadKey?: number | string
  /** Change it to reload the current page with nothing showing it: no spinner, and a failure keeps the rows. */
  quietKey?: number
  rowClassName?(row: T): string | undefined
  /** Just before the reload button. */
  beforeReload?: ReactNode
  emptyText?: string
  /** The next step when the list is truly empty (not when a search or filter hid everything). */
  emptyAction?: ReactNode
  /** A row of its own under the toolbar (an inline add form). */
  belowToolbar?: ReactNode
  /** What the rows are, for the count on a single page ("4 topics"): [one, many]. */
  itemName: [string, string]
  /** Tests: the debounce of the search box. */
  searchDelayMs?: number
  /** Its columns hide themselves on a phone, so the table fits the screen instead of scrolling sideways. */
  fitsPhone?: boolean
}

type View<T> =
  | { phase: 'loading'; rows: T[] }
  | { phase: 'ready'; rows: T[]; hasMore: boolean; nextCursor: string | null }
  | { phase: 'error'; rows: T[]; message: string }

/** A list the source returns whole, paged like any other: `load={(query) => clientPage(items, query)}`, `reloadKey` = its content. */
export async function clientPage<T>(items: T[], query: DirectoryQuery): Promise<DirectoryResult<T>> {
  const offset = typeof query.offset === 'number' ? query.offset : 0
  const limit = typeof query.limit === 'number' ? query.limit : items.length
  return { state: 'success', data: { items: items.slice(offset, offset + limit), next_cursor: null, has_more: offset + limit < items.length, total: items.length, offset } }
}

/** Reload a table from its card's title row (with `noReload`). */
export function ReloadButton(props: { label: string; onClick(): void }): ReactElement {
  return (
    <button type="button" aria-label={t('table.reloadNamed', { label: props.label })} title={t('common.reload')} onClick={props.onClick} className={ICON_BUTTON}>
      <RefreshCw className="h-4 w-4" aria-hidden="true" />
    </button>
  )
}

export function DataTable<T>(props: DataTableProps<T>): ReactElement {
  const tableRef = useRef<HTMLTableElement>(null)
  const [limit, setLimit] = useState<number>(PAGE_SIZES[0])
  const [searchText, setSearchText] = useState('')
  const [search, setSearch] = useState('')
  const [sort, setSort] = useState(props.defaultSort ?? null)
  const [view, setView] = useState<View<T>>({ phase: 'loading', rows: [] })
  const [retry, setRetry] = useState(0)
  const loadRef = useRef(props.load); loadRef.current = props.load
  const filterKey = JSON.stringify(props.filters ?? {})
  const surface = useContext(PageSurfaceContext)
  const onPage = surface?.kind === 'page'

  useEffect(() => {
    const timer = setTimeout(() => setSearch(searchText.trim()), props.searchDelayMs ?? 300)
    return () => clearTimeout(timer)
  }, [searchText, props.searchDelayMs])

  // What is listed; any change starts over at page one (the source binds the cursor to it).
  const listKey = JSON.stringify([search, filterKey, limit, sort])
  // Keyset: the cursors of the pages up to this one (Back pops). Offset: the row offset.
  const [paging, setPaging] = useState<{ key: string; cursors: Array<string | null>; offset: number; total: number | null }>(
    { key: listKey, cursors: [null], offset: 0, total: null })
  const current = paging.key === listKey ? paging : { key: listKey, cursors: [null], offset: 0, total: null }
  // Forget the old list's page, or clearing a filter would bring back the page it was on.
  if (paging.key !== listKey) setPaging(current)
  const { cursors, offset, total } = current
  const update = (change: Partial<typeof current>): void => setPaging({ ...current, ...change })

  const cursor = cursors[cursors.length - 1] ?? null
  const quietSeen = useRef(props.quietKey)
  useEffect(() => {
    const abort = new AbortController()
    const quiet = quietSeen.current !== props.quietKey
    quietSeen.current = props.quietKey
    if (!quiet) setView((previous) => ({ phase: 'loading', rows: previous.rows }))
    const query: DirectoryQuery = {
      ...(props.filters ?? {}),
      limit,
      q: props.noSearch ? undefined : search,
      sort: sort?.sort,
      dir: sort?.dir,
      ...(props.paging === 'keyset' ? { cursor } : { offset: offset > 0 ? offset : undefined }),
    }
    void loadRef.current(query, abort.signal).then((result) => {
      if (abort.signal.aborted) return
      if (result.state === 'error') {
        const failed: View<T> = { phase: 'error', rows: [], message: explainFailure(result.code, result.message) }
        setView((previous) => quiet && previous.phase !== 'loading' ? previous : failed)
        return
      }
      // Keyset lists count once per filter (page one); offset lists every page.
      const counted = result.data.total
      // The list shrank under this offset page (a reload after a change): go to its last page.
      if (props.paging === 'offset' && counted !== null && clampOffset(offset, limit, counted) !== offset) {
        setPaging((state) => state.key === listKey ? { ...state, offset: clampOffset(offset, limit, counted), total: counted } : state)
        return
      }
      if (counted !== null) setPaging((state) => state.key === listKey ? { ...state, total: counted } : { key: listKey, cursors: [null], offset: 0, total: counted })
      setView({ phase: 'ready', rows: result.data.items, hasMore: result.data.has_more, nextCursor: result.data.next_cursor })
    })
    return () => abort.abort()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- filters are keyed by content
  }, [listKey, cursor, offset, props.paging, props.noSearch, props.reloadKey, props.quietKey, retry])

  const page = props.paging === 'keyset' ? cursors.length : Math.floor(offset / limit) + 1
  const first = (page - 1) * limit
  const rows = view.rows
  const hasMore = view.phase === 'ready' ? (props.paging === 'keyset' ? view.hasMore : total !== null && offset + limit < total) : false
  const next = (): void => {
    if (view.phase !== 'ready') return
    if (props.paging === 'keyset') { if (view.nextCursor) update({ cursors: [...cursors, view.nextCursor] }) }
    else update({ offset: offset + limit })
  }
  const back = (): void => {
    if (props.paging === 'keyset') update({ cursors: cursors.slice(0, -1) })
    else update({ offset: Math.max(0, offset - limit) })
  }
  const toggleSort = (key: string): void => {
    setSort((previous) => previous?.sort === key ? { sort: key, dir: previous.dir === 'asc' ? 'desc' : 'asc' } : { sort: key, dir: 'asc' })
  }
  const setCount = surface?.kind === 'page' ? surface.setCount : null
  useEffect(() => { setCount?.(total) }, [setCount, total])
  useEffect(() => () => setCount?.(null), [setCount])
  const actions = props.actions ?? []
  const range = rows.length === 0 ? '0' : `${first + 1}–${first + rows.length}`

  const busy = view.phase === 'loading'
  const filtered = searchText !== '' || props.filtersActive === true
  const clearFilters = (): void => { setSearchText(''); setSearch(''); props.onClearFilters?.() }
  // On a page the primary action sits in the page row (after the title); in a drawer it stays in the toolbar.
  const actionSlot = surface?.kind === 'page' ? surface.actions : null
  const columnCount = props.columns.length + (actions.length > 0 ? 1 : 0)
  // Typing in the search only changes this component's own state: `props` stays the same object, so no row renders per key.
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `props` and `rows` cover everything the rows read
  const rowCells = useMemo(() => rows.map((row) => {
      const rowActions = actions.filter((action) => !action.hidden?.(row))
      return (
        <tr
          key={props.rowKey(row)}
          onClick={props.onOpen ? () => props.onOpen!(row) : undefined}
          className={cn('group/row hover:bg-muted/50', props.onOpen && 'cursor-pointer', props.rowClassName?.(row))}
        >
          {props.columns.map((column, index) => (
            <td key={column.key} className={cn('h-10 whitespace-nowrap px-2 py-0.5 align-middle first:pl-3', column.numeric && 'tabular-nums', column.className)}>
              {/* Centred by the table rule (page.css); each column's cells are as wide as its widest, so rows start level. Numbers keep their digits lined up on the right of that block. */}
              <span data-pg-fit={index} className={cn('inline-block max-w-full align-middle', column.numeric ? 'text-right' : 'text-left')}>
              {index === 0 && props.onOpen ? (
                <button type="button" className={`block max-w-full text-left font-medium text-foreground decoration-1 underline-offset-2 group-hover/row:underline ${FOCUS}`} onClick={(event) => { event.stopPropagation(); props.onOpen!(row) }}>
                  {column.cell(row)}
                </button>
              ) : column.cell(row)}
              </span>
            </td>
          ))}
          {actions.length > 0 && (
            <td className="pg-table__actions w-px whitespace-nowrap pl-2 pr-4" onClick={(event) => event.stopPropagation()}>
              <RowActions row={row} actions={rowActions} />
            </td>
          )}
        </tr>
      )
    }), [props, rows])
  // Only the reload button: a tight row, no empty band; with the reload elsewhere, no row at all.
  const bare = props.noSearch === true && !props.filterBar && !props.toolbar && !filtered
  const toolbar = bare && props.noReload ? null : (
    <div className={cn('flex shrink-0 flex-wrap items-center gap-2', bare ? 'py-1' : 'pb-3', !onPage && 'px-4')}>
      {!props.noSearch && (
        <label className="relative flex h-[34px] w-[280px] min-w-[200px] items-center max-md:h-11 max-md:w-full">
          <Search className="pointer-events-none absolute left-3 h-4 w-4 text-muted-foreground" aria-hidden="true" />
          <input
            aria-label={props.searchLabel ?? t('common.search')}
            value={searchText}
            onChange={(event) => setSearchText(event.target.value)}
            className={`h-full w-full border border-input bg-transparent pl-9 pr-9 text-sm text-foreground ${FIELD_FOCUS}`}
          />
          {searchText !== '' && (
            <button type="button" aria-label={t('table.clearSearch')} onClick={() => setSearchText('')} className={`absolute right-2 inline-flex h-6 w-6 items-center justify-center text-muted-foreground hover:bg-accent hover:text-foreground max-md:right-0 ${FOCUS}`}>
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </label>
      )}
      {props.filterBar}
      {filtered && (props.onClearFilters || searchText !== '') && (
        <button type="button" onClick={clearFilters} className={`h-[34px] rounded-control px-2.5 text-sm text-muted-foreground hover:bg-accent hover:text-foreground ${FOCUS}`}>{t('table.reset')}</button>
      )}
      <div className="ml-auto flex items-center gap-2">
        {props.beforeReload}
        {!props.noReload && (
          <button type="button" aria-label={t('table.reloadNamed', { label: props.label })} title={t('common.reload')} onClick={() => { props.onRetry?.(); setRetry((value) => value + 1) }} className={`${ICON_BUTTON} `}>
            <RefreshCw className={cn('h-4 w-4', busy && 'animate-spin motion-reduce:animate-none')} />
          </button>
        )}
        {props.toolbar && !actionSlot && props.toolbar}
      </div>
      {props.toolbar && actionSlot && createPortal(props.toolbar, actionSlot)}
    </div>
  )

  // Each column's cells are as wide as its widest: the column sits in the middle and its rows still start level.
  useLayoutEffect(() => { if (tableRef.current) fitColumns(tableRef.current) })

  return (
    // One card: filter row → table (header sticky, body scrolls) → footer; on a list page it fills the remaining height.
    <div className={cn('flex min-h-0 flex-col', onPage && 'px-4 pb-2')} data-testid="data-table">
      <div className={cn('pg-table flex min-h-0 flex-col', rows.length > 3 ? 'pg-table--many' : 'pg-table--few')}>
        {!props.bare && toolbar}
        {props.belowToolbar}
        {/* Fits its rows; with many it stops at the page's bottom and scrolls here (not below 220 px: then the page scrolls). */}
        <div className={cn('pg-table-scroll overflow-auto', onPage ? 'rounded-control border border-border' : 'border-t border-border', rows.length > 3 ? 'min-h-[220px]' : 'shrink-0')}>
          <table ref={tableRef} className={cn('w-full border-separate border-spacing-0 text-sm', props.fitsPhone ? 'md:min-w-[720px]' : 'min-w-[720px]')} aria-label={props.label} aria-busy={busy}>
            <thead className="sticky top-0 z-10 bg-card">
              <tr>
                {props.columns.map((column) => {
                  const active = sort?.sort === column.sort && column.sort !== undefined
                  const subActive = column.subSort !== undefined && sort?.sort === column.subSort.sort
                  const sortButton = (key: string, header: string, on: boolean): ReactElement => (
                    <button type="button" onClick={() => toggleSort(key)}
                      className={cn('-mx-1 inline-flex items-center gap-1 px-1 py-0.5 hover:text-foreground', FOCUS, on && 'text-foreground')}>
                      {header}
                      <SortIcon dir={on ? sort!.dir : null} />
                    </button>
                  )
                  return (
                    <th key={column.key} scope="col" aria-sort={active || subActive ? (sort?.dir === 'asc' ? 'ascending' : 'descending') : undefined}
                      className={cn('h-9 whitespace-nowrap px-2 text-sm font-medium text-foreground first:pl-3', column.headerClassName)}>
                      {column.sort ? sortButton(column.sort, column.header, active) : column.header}
                      {column.subSort && <><span className="mx-1.5 text-muted-foreground/60" aria-hidden="true">/</span>{sortButton(column.subSort.sort, column.subSort.header, subActive)}</>}
                    </th>
                  )
                })}
                {actions.length > 0 && <th scope="col" className="pg-table__actions w-px whitespace-nowrap pl-2 pr-3 text-sm font-medium text-foreground">{t('table.actions')}</th>}
              </tr>
            </thead>
            <tbody className={cn(busy && rows.length > 0 && 'opacity-60')}>
              {busy && rows.length === 0 && Array.from({ length: 8 }, (_, index) => (
                <tr key={`skeleton-${index}`} aria-hidden="true">
                  {props.columns.map((column) => <td key={column.key} className="h-10 px-2 first:pl-3"><span className="block h-3 w-2/3 rounded-tiny animate-pulse bg-muted motion-reduce:animate-none" /></td>)}
                  {actions.length > 0 && <td />}
                </tr>
              ))}
              {rowCells}
              {view.phase === 'ready' && rows.length === 0 && (
                <tr><td colSpan={columnCount} className="px-4 py-12 text-center text-sm text-muted-foreground" role="status">
                  {filtered
                    ? <>{search !== '' ? t('table.noResults', { search }) : t('table.noMatch')}{(props.onClearFilters || searchText !== '') && <div className="mt-3"><button type="button" className={TEXT_BUTTON} onClick={clearFilters}>{t('table.showAll')}</button></div>}</>
                    : <>{props.emptyText ?? t('table.empty')}{props.emptyAction && <div className="mt-3">{props.emptyAction}</div>}</>}
                </td></tr>
              )}
              {view.phase === 'error' && (
                <tr><td colSpan={columnCount} className="px-4 py-12 text-center text-sm" role="alert">
                  <p className="mb-3 text-destructive" title={splitFailure(view.message).detail}>{splitFailure(view.message).text}</p>
                  <button type="button" className={TEXT_BUTTON} onClick={() => { props.onRetry?.(); setRetry((value) => value + 1) }}>{t('common.retry')}</button>
                </td></tr>
              )}
            </tbody>
          </table>
        </div>

        <TableFooter
          label={props.label} paging={props.paging} limit={limit} onLimit={setLimit} page={page} range={range}
          // A cursor list with nothing more has shown everything: its total is known, not guessed.
          total={total ?? (view.phase === 'ready' && !hasMore ? first + rows.length : null)}
          busy={busy} hasMore={hasMore} onBack={back} onNext={next}
          onPage={(target) => update({ offset: (target - 1) * limit })}
          itemName={props.itemName}
        />
      </div>
    </div>
  )
}

function SortIcon(props: { dir: 'asc' | 'desc' | null }): ReactElement {
  if (props.dir === null) return <ChevronsUpDown className="pg-sort pg-sort--none h-3.5 w-3.5 opacity-50" aria-hidden="true" />
  const Icon = props.dir === 'asc' ? ArrowUp : ArrowDown
  return <Icon className={`pg-sort pg-sort--${props.dir} h-3.5 w-3.5 text-foreground`} aria-hidden="true" />
}

/**
 * The page numbers to show for `current` of `count`: all of them up to 7,
 * otherwise the first, the last and the current one's neighbours, with a
 * gap (…) wherever pages are skipped.
 */
export function pageList(current: number, count: number): Array<number | 'gap'> {
  if (count <= 7) return Array.from({ length: count }, (_, index) => index + 1)
  if (current <= 4) return [1, 2, 3, 4, 5, 'gap', count]
  if (current >= count - 3) return [1, 'gap', count - 4, count - 3, count - 2, count - 1, count]
  return [1, 'gap', current - 1, current, current + 1, 'gap', count]
}

/** t('table.goToPage'): a whole page number from 1 to `count`, or null. */
export function parsePage(text: string, count: number): number | null {
  if (!/^\s*\d+\s*$/.test(text)) return null
  const page = Number(text)
  return page >= 1 && page <= count ? page : null
}

/** An offset past the end (the list shrank under it): the last page's offset, else unchanged. */
export function clampOffset(offset: number, limit: number, total: number): number {
  if (offset < total || offset === 0) return offset
  return Math.max(0, Math.ceil(total / limit) - 1) * limit
}

/** t('table.goToPage') only for long offset lists. */
export const GO_TO_PAGE_FROM = 11

export interface TableFooterProps {
  label: string
  paging: 'keyset' | 'offset'
  limit: number
  onLimit(limit: number): void
  page: number
  /** "1–20", or "0" when the page is empty. */
  range: string
  total: number | null
  busy: boolean
  hasMore: boolean
  onBack(): void
  onNext(): void
  /** Offset lists only: jump to a page. */
  onPage(page: number): void
  itemName?: [string, string]
}

/**
 * One layout for every list. Left: "1–20 of 248". Right: the pager, then Rows
 * per page. Every page number only for offset lists with a known total ("Go to
 * page" past 10 pages); a keyset list can only step (its pages are the source's
 * cursors), so it shows its one current number, in the same solid button.
 */
export function TableFooter(props: TableFooterProps): ReactElement | null {
  const [goto, setGoto] = useState('')
  const count = props.paging === 'offset' && props.total !== null ? Math.max(1, Math.ceil(props.total / props.limit)) : null
  const target = count === null ? null : parsePage(goto, count)
  const go = (): void => { if (target !== null) { props.onPage(target); setGoto('') } }
  // The controls fit the result: one page needs only its count; rows-per-page stays once someone has changed it.
  const onePage = props.page <= 1 && !props.hasMore && (count === null || count <= 1)
  const sizeControl = !onePage || props.limit !== PAGE_SIZES[0]
  // Nothing to count (empty, or the read failed): no footer at all.
  if (onePage && !sizeControl && !props.busy && (props.total === 0 || props.range === '0')) return null
  const counted = onePage && props.itemName && props.total !== null
  return (
    <div className="flex pg-table-footer min-h-10 shrink-0 flex-wrap items-center gap-x-4 gap-y-2 pt-3 text-[13px] text-muted-foreground" aria-label={t('table.pages', { label: props.label })} role="group">
      <span role="status" aria-live="polite" className="whitespace-nowrap tabular-nums">
        {counted ? t('table.counted', { count: props.total!, name: props.itemName![props.total === 1 ? 0 : 1] }) : props.busy && props.range === '0' ? null : <>{props.range}{props.total !== null ? ` ${t('table.ofTotal', { total: props.total })}` : ''}</>}
      </span>
      {!onePage && <nav aria-label={t('table.pagination', { label: props.label })} className="ml-auto flex flex-wrap items-center gap-1.5">
        {count !== null && <button type="button" aria-label={t('table.firstPage')} title={t('table.firstPage')} className={PAGER_BUTTON} disabled={props.page <= 1 || props.busy} onClick={() => props.onPage(1)}><ChevronsLeft className="h-4 w-4" aria-hidden="true" /></button>}
        <button type="button" aria-label={t('table.previousPage')} className={PAGER_BUTTON} disabled={props.page <= 1 || props.busy} onClick={props.onBack}>
          <ChevronLeft className="h-4 w-4" aria-hidden="true" />
        </button>
        {count === null ? (
          <span role="img" aria-label={t('table.page', { page: props.page })} aria-current="page" className="pg-page-current inline-flex h-8 min-w-8 items-center whitespace-nowrap tabular-nums justify-center border bg-primary px-2 font-semibold tabular-nums text-primary-foreground">{props.total !== null ? `${props.page} / ${Math.max(1, Math.ceil(props.total / props.limit))}` : props.page}</span>
        ) : pageList(props.page, count).map((entry, index) => entry === 'gap'
          ? <span key={`gap-${index}`} className="w-6 text-center" aria-hidden="true">…</span>
          : (
            <button key={entry} type="button" aria-label={t('table.page', { page: entry })} aria-current={entry === props.page ? 'page' : undefined} disabled={props.busy && entry !== props.page}
              onClick={() => { if (entry !== props.page) props.onPage(entry) }}
              className={cn('inline-flex h-8 min-w-8 items-center justify-center border px-2 tabular-nums transition-colors disabled:cursor-default', FOCUS,
                entry === props.page ? 'pg-page-current bg-primary font-semibold text-primary-foreground' : 'border-border bg-card text-foreground hover:bg-accent disabled:text-muted-foreground')}>
              {entry}
            </button>
          ))}
        <button type="button" aria-label={t('table.nextPage')} className={PAGER_BUTTON} disabled={!props.hasMore || props.busy} onClick={props.onNext}>
          <ChevronRight className="h-4 w-4" aria-hidden="true" />
        </button>
        {count !== null && <button type="button" aria-label={t('table.lastPage')} title={t('table.lastPage')} className={PAGER_BUTTON} disabled={props.page >= count || props.busy} onClick={() => props.onPage(count)}><ChevronsRight className="h-4 w-4" aria-hidden="true" /></button>}
        {count !== null && count >= GO_TO_PAGE_FROM && (
          <form className="ml-2 flex items-center gap-2" onSubmit={(event) => { event.preventDefault(); go() }}>
            <label className="flex items-center gap-2 whitespace-nowrap">{t('table.goToPage')}<input type="number" inputMode="numeric" min={1} max={count} value={goto} onChange={(event) => setGoto(event.target.value)}
                aria-invalid={goto !== '' && target === null}
                className={`h-8 w-16 border border-input bg-card px-2 text-sm tabular-nums text-foreground aria-[invalid=true]:border-destructive ${FIELD_FOCUS}`} />
            </label>
            <button type="submit" className={`${TEXT_BUTTON}`} disabled={target === null || props.busy}>{t('table.go')}</button>
          </form>
        )}
      </nav>}
      {sizeControl && <div className={cn('flex items-center gap-2', onePage && 'ml-auto')}>
        <span className="whitespace-nowrap">{t('table.rowsPerPage')}</span>
        <Dropdown label={t('table.rowsPerPage')} listLabel={t('table.pageSizes')} value={String(props.limit)} onChange={(value) => props.onLimit(Number(value))}
          options={PAGE_SIZES.map((size) => ({ value: String(size), label: String(size) }))} className="h-9 w-[72px]" triggerClassName="bg-transparent text-sm tabular-nums text-foreground" menuWidth={72}>
          {props.limit}
        </Dropdown>
      </div>}
    </div>
  )
}

/** The one way into a row's detail page: first in its actions, neutral. */
export function viewAction<T>(open: (row: T) => void): RowAction<T> {
  return { label: t('activity.viewDetailsViewdetails'), icon: <Eye />, onSelect: open }
}

/**
 * A row's actions: small icon buttons, named by a kit tooltip on hover and keyboard focus.
 * A disabled one says why and stays focusable, so the reason can be read.
 */
export function RowActions<T>(props: { row: T; actions: RowAction<T>[] }): ReactElement | null {
  if (props.actions.length === 0) return null
  return (
    <span className="inline-flex items-center justify-end gap-2">
      {/* Everyday ones first; the risky ones after a gap, so a slip doesn't land on them. */}
      {[...props.actions.filter((action) => !action.danger), ...props.actions.filter((action) => action.danger)].map((action, index, ordered) => {
        const why = action.disabledReason?.(props.row)
        const firstRisky = action.danger && index > 0 && !ordered[index - 1]!.danger
        return (
          <button key={action.label} type="button" aria-label={action.label} aria-disabled={why ? true : undefined} data-tip={why ? t('table.disabledWhy', { label: action.label, why }) : action.label}
            className={cn(ICON_BUTTON, '[&>svg]:h-4 [&>svg]:w-4', firstRisky && 'ml-1.5', action.danger ? 'bg-destructive/10 text-destructive hover:bg-destructive/20 hover:text-destructive' : 'bg-muted text-foreground hover:bg-muted/70', why && 'cursor-not-allowed opacity-40')}
            onClick={() => { if (!why) action.onSelect(props.row) }}>
            {action.icon}
          </button>
        )
      })}
    </span>
  )
}

/**
 * Modal focus (shared by the drawer and the My access dialog): focus moves
 * in (to its Close button), Tab stays inside, Escape closes, and focus goes
 * back to what opened it. Only the topmost modal handles keys.
 */
export function useModalFocus(anchor: { current: HTMLElement | null }, onClose: () => void, returnTo?: HTMLElement | null): void {
  const close = useRef(onClose); close.current = onClose
  // Read while rendering: by the first effect an autoFocus inside the dialog has already moved it. `returnTo`: a modal
  // that takes the place of another goes back to what opened that one (what has focus now leaves with it).
  const [opener] = useState(() => returnTo ?? (typeof document === 'undefined' ? null : document.activeElement as HTMLElement | null))
  useEffect(() => {
    const root = (): HTMLElement | null => anchor.current?.closest<HTMLElement>('[aria-modal="true"]') ?? anchor.current
    const panel = anchor.current
    if (!root()?.contains(document.activeElement)) root()?.querySelector<HTMLElement>('[data-pg-close]')?.focus()
    const topmost = (): boolean => {
      // A dialog left open on a page or module kept out of sight must not take Escape and Tab from the one on screen.
      const modals = Array.from(document.querySelectorAll('[aria-modal="true"]')).filter((modal) => !modal.closest('[inert], [hidden], .hidden, [data-shown="false"]'))
      return modals[modals.length - 1] === root()
    }
    const keys = (event: KeyboardEvent): void => {
      const modal = root()
      if (!modal || !topmost()) return
      if (event.key === 'Escape') { close.current(); return }
      if (event.key !== 'Tab') return
      const focusable = Array.from(modal.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      )).filter((element) => element.offsetParent !== null)
      if (focusable.length === 0) return
      // Moved here, not by the browser (WebKit's Tab skips buttons and would leave the modal).
      event.preventDefault()
      const at = focusable.indexOf(document.activeElement as HTMLElement)
      const step = event.shiftKey ? -1 : 1
      const next = at < 0 ? (event.shiftKey ? focusable.length - 1 : 0) : (at + step + focusable.length) % focusable.length
      focusable[next]?.focus()
    }
    document.addEventListener('keydown', keys)
    return () => {
      document.removeEventListener('keydown', keys)
      // Only when the dialog is really gone: StrictMode runs this cleanup with it still on the page.
      if (!panel?.isConnected && opener?.isConnected) opener.focus()
    }
  }, [anchor, opener])
}

export const NESTED: PageSurface = { kind: 'nested' }

export type Tone = 'success' | 'danger' | 'warning' | 'neutral'

const STATUS_PILL: Record<Tone, { text: string; dot: string }> = {
  success: { text: 'bg-success/10 text-success', dot: '' },
  danger: { text: 'bg-destructive/10 text-destructive', dot: '' },
  warning: { text: 'bg-warning/10 text-warning', dot: '' },
  neutral: { text: 'bg-muted text-muted-foreground', dot: '' },
}

/** The tone of a source status word (green active, amber waiting, red refused, grey otherwise). */
export function statusTone(status: string): Tone {
  const value = status.toUpperCase()
  if (/^(ACTIVE|APPROVED|VALIDATED|OPEN|CURRENT)$/.test(value)) return 'success'
  if (/^(REVOKED|REJECTED|CANCELLED|INVALID|IMPOSSIBLE)/.test(value)) return 'danger'
  if (/^(PENDING|DRAFT|WAITING|COLLECTING|APPROVED_PENDING)/.test(value)) return 'warning'
  return 'neutral'
}

/** A state as a soft pill with a dot (colour is never the only signal). */
export function Dot(props: { tone: Tone; children: ReactNode; /** A sentence, not a word: it may take two lines on a phone. */ wrap?: boolean }): ReactElement {
  const tone = STATUS_PILL[props.tone]
  return (
    <span className={cn('inline-flex min-h-5 items-center rounded-tip px-1.5 align-middle text-xs font-medium', props.wrap ? 'py-0.5' : 'h-5 whitespace-nowrap', tone.text)}>
      {props.children}
    </span>
  )
}

/** A row status (ACTIVE / DISABLED / PENDING …). The text stays the source's value; it is shown in sentence case. */
export function StatusBadge(props: { value: string }): ReactElement {
  return (
    <span className="pg-status">
      <Dot tone={statusTone(props.value)}><span className="pg-status__text">{tOr(`status.${props.value}`, props.value.replace(/_/g, ' '))}</span></Dot>
    </span>
  )
}

/**
 * A short list inside a side panel (a few rows, read whole): the DataTable's own header and cells at panel width,
 * with no toolbar, paging or minimum width. Longer lists use DataTable.
 */
export function PanelTable<T>(props: { label: string; columns: Column<T>[]; rows: T[]; rowKey(row: T): string; actions?: RowAction<T>[]; emptyText: string }): ReactElement {
  const actions = props.actions ?? []
  return (
    <div className="pg-table pg-table--few">
      <div className="overflow-hidden rounded-card border border-border bg-card">
        <table className="w-full border-separate border-spacing-0 text-sm" aria-label={props.label}>
          <thead className="bg-card">
            <tr>
              {props.columns.map((column) => <th key={column.key} scope="col" className={cn('h-9 whitespace-nowrap px-2 text-sm font-medium text-foreground first:pl-3', column.headerClassName)}>{column.header}</th>)}
              {actions.length > 0 && <th scope="col" className="pg-table__actions w-px whitespace-nowrap pl-2 pr-3 text-sm font-medium text-foreground"><span className="sr-only">{t('table.actions')}</span></th>}
            </tr>
          </thead>
          <tbody>
            {props.rows.length === 0 && <tr><td colSpan={props.columns.length + 1} className="px-4 py-6 text-center text-sm text-muted-foreground" role="status">{props.emptyText}</td></tr>}
            {props.rows.map((row) => (
              <tr key={props.rowKey(row)} className="group/row hover:bg-muted/50">
                {props.columns.map((column) => <td key={column.key} className={cn('h-10 whitespace-nowrap px-2 py-0.5 align-middle first:pl-3', column.className)}>{column.cell(row)}</td>)}
                {actions.length > 0 && <td className="pg-table__actions w-px whitespace-nowrap pl-2 pr-3"><RowActions row={row} actions={actions} /></td>}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

/** A category as a soft pill with an icon (access level …). */
export function Pill(props: { tone?: 'primary' | 'neutral'; icon?: ReactNode; children: ReactNode }): ReactElement {
  return (
    <span className={cn('inline-flex h-5 items-center gap-1 whitespace-nowrap rounded-tip px-1.5 align-middle text-xs font-medium [&>svg]:h-3.5 [&>svg]:w-3.5', props.tone === 'primary' ? 'bg-primary/10 text-primary' : 'bg-muted text-muted-foreground')}>
      {props.icon}
      {props.children}
    </span>
  )
}

/** A stable tint per user: the same person has the same colour everywhere. */
export function avatarTint(id: string): number {
  let sum = 0
  for (const char of id) sum = (sum * 31 + char.charCodeAt(0)) % 997
  return sum % 6
}

export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean)
  if (words.length === 0) return '?'
  const first = Array.from(words[0]!)[0] ?? '?'
  const second = words.length > 1 && /^[A-Za-z]/.test(words[1]!) ? words[1]![0]! : ''
  return (first + second).toUpperCase()
}

/** A person's initials on their tint: no avatar picture is stored for other people. */
export function PersonAvatar(props: { id: string; name: string }): ReactElement {
  return <span aria-hidden="true" className={`pg-tint-${avatarTint(props.id)} inline-flex h-10 w-10 shrink-0 rounded-round items-center justify-center text-lg font-semibold`}>{initials(props.name)}</span>
}

/** Each column's cells as wide as that column's widest (by `data-pg-fit`, the column's index), so a centred column's rows start level. */
export function fitColumns(table: ParentNode): void {
  const groups = new Map<string, HTMLElement[]>()
  table.querySelectorAll<HTMLElement>('[data-pg-fit]').forEach((cell) => {
    cell.style.minWidth = ''
    capText(cell)
    const column = cell.dataset['pgFit']!
    groups.set(column, [...(groups.get(column) ?? []), cell])
  })
  for (const cells of groups.values()) {
    const widest = Math.max(...cells.map((cell) => cell.offsetWidth))
    for (const cell of cells) cell.style.minWidth = widest + 'px'
  }
}

/**
 * A table cell ignores its own max-width, so a column that sets one (max-w-*) has it held on the content. A value
 * longer than that truncates with an ellipsis, and its whole text becomes the title of what keyboard focus can
 * reach: the row's open button, else the cell itself, made focusable only while it is cut. The one tooltip then
 * shows it to mouse and keyboard alike.
 */
function capText(cell: HTMLElement): void {
  const style = getComputedStyle(cell.parentElement!)
  const cap = parseFloat(style.maxWidth) - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
  cell.style.maxWidth = Number.isFinite(cap) ? cap + 'px' : ''
  // The button clips itself, so its focus outline (drawn outside it) is never cut.
  const button = cell.querySelector<HTMLElement>(':scope > button')
  const clip = button ?? cell
  const cut = Number.isFinite(cap) && [clip, ...clip.querySelectorAll<HTMLElement>('*')].some((part) => part.scrollWidth > part.clientWidth + 1)
  const ours = clip.dataset['pgCut']
  clip.style.overflow = cut ? 'hidden' : ''
  clip.style.textOverflow = cut ? 'ellipsis' : ''
  if (!cut) {
    // Only what this function wrote goes.
    if (ours !== undefined && ours !== '') { clip.removeAttribute('title'); clip.removeAttribute('aria-label') }
    if (ours !== undefined && button === null) clip.removeAttribute('tabindex')
    delete clip.dataset['pgCut']
    return
  }
  if (button === null) clip.tabIndex = 0
  // A title the page set itself stays; ours is written once per value, so a re-render while the tooltip holds it back changes nothing.
  if (ours === '' || (ours === undefined && clip.hasAttribute('title'))) { clip.dataset['pgCut'] = ''; return }
  // Parts that title themselves (a name and its email) give their own words; plain text gives its text.
  const parts = [...clip.querySelectorAll('[title]')].map((part) => part.getAttribute('title')!)
  const whole = parts.length > 0 ? parts.join(' · ') : (clip.textContent ?? '').trim()
  if (ours === whole) return
  clip.setAttribute('title', whole)
  if (button === null) clip.setAttribute('aria-label', whole)
  clip.dataset['pgCut'] = whole
}

/** The primary cell: a person's tinted avatar or a small icon tile, the name, and a muted second line (email, key); full values as tooltips. */
export function PrimaryCell(props: { title: string; subtitle?: string | null; mono?: boolean; avatar?: string; icon?: ReactNode }): ReactElement {
  return (
    <span className="flex min-w-0 items-center gap-3">
      {props.avatar !== undefined && <span aria-hidden="true" className={`pg-tint-${avatarTint(props.avatar)} inline-flex h-7 w-7 rounded-round shrink-0 items-center justify-center text-[13px] font-semibold`}>{initials(props.title)}</span>}
      {props.icon !== undefined && <span aria-hidden="true" className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-tip bg-muted text-muted-foreground [&>svg]:h-4 [&>svg]:w-4">{props.icon}</span>}
      <span className="flex min-w-0 flex-col">
        <span className="truncate font-medium leading-[18px] text-foreground decoration-1 underline-offset-2 group-hover/row:underline" title={props.title}>{props.title}</span>
        {props.subtitle && <span className={cn('truncate text-xs font-normal leading-4 text-muted-foreground', props.mono && 'font-mono')} title={props.subtitle}>{props.subtitle}</span>}
      </span>
    </span>
  )
}

/** "Nov 1, 09:41" this year, "Dec 31, 2029" another year (the full value is the tooltip); "—" for none. */
export function shortTime(seconds: number | null | undefined, now = new Date()): string {
  if (seconds === null || seconds === undefined || seconds <= 0) return '—'
  const date = new Date(seconds * 1000)
  return date.getFullYear() === now.getFullYear()
    // Safari writes "Nov 1 at 09:41", wider than the column was measured for.
    ? formatDate(date, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).replace(' at ', ', ')
    : formatDate(date, { month: 'short', day: 'numeric', year: 'numeric' })
}

/** A timestamp cell: the short form, the full one as a tooltip. */
export function TimeCell(props: { seconds: number | null | undefined }): ReactElement {
  return <time title={props.seconds ? formatTime(props.seconds) : undefined} className="tabular-nums">{shortTime(props.seconds)}</time>
}

/** A choice in a toolbar or form: the shared themed Dropdown, showing the current one; words start at the left like any field. */
export const FILTER_BOX = 'h-[34px] min-w-[152px]'
export const FILTER_TRIGGER = 'bg-transparent text-sm text-foreground'

export function FilterSelect(props: { label: string; value: string; options: Array<{ value: string; label: string; icon?: ReactNode; disabled?: boolean; hint?: string; group?: string; trailing?: ReactNode }>; onChange(value: string): void; disabled?: boolean; className?: string; /** A search box above a long list, with this name. */ searchLabel?: string; /** The box stands for a place (a column on a phone): its name says the current choice too. */ namedWithChoice?: boolean; /** Group headings, in list order (the Dropdown's). */ groups?: Array<{ key: string; label: string }>; /** The caller answers the search: `options` are its matches (the Dropdown's). */ onSearch?(query: string): void; /** The list's minimum width in px. */ menuWidth?: number; /** The trigger's choice when `options` are a search's matches that may leave it out. */ selected?: { label: string; icon?: ReactNode }; /** Under the options (the Dropdown's). */ footer?: (close: () => void) => ReactNode }): ReactElement {
  const current = props.options.find((option) => option.value === props.value) ?? props.selected
  const name = props.namedWithChoice && current ? t('kit.fieldValue', { label: props.label, value: current.label }) : props.label
  return (
    <Dropdown label={name} listLabel={t('kit.optionsOf', { label: props.label })} options={props.options} value={props.value} onChange={props.onChange} disabled={props.disabled} searchLabel={props.searchLabel}
      groups={props.groups} onSearch={props.onSearch} footer={props.footer} className={props.className ?? FILTER_BOX} triggerClassName={FILTER_TRIGGER} menuWidth={props.menuWidth ?? 200}>
      {current?.icon}
      <span className="truncate">{current?.label ?? props.label}</span>
    </Dropdown>
  )
}

/** Several choices in one box: the chosen ones' names on the trigger, a tick on each in the list. */
export function MultiSelect(props: { label: string; values: readonly string[]; options: Array<{ value: string; label: string }>; onToggle(value: string): void; placeholder: string; disabled?: boolean; className?: string; testId?: string }): ReactElement {
  const chosen = props.options.filter((option) => props.values.includes(option.value)).map((option) => option.label).join(', ')
  // The name says what is chosen, as the box shows it: a reader hears both.
  const name = t('kit.fieldValue', { label: props.label, value: chosen === '' ? props.placeholder : chosen })
  return (
    <Dropdown label={name} listLabel={t('kit.optionsOf', { label: props.label })} options={props.options} value="" multiple={{ values: props.values }} onChange={props.onToggle} disabled={props.disabled}
      className={props.className ?? FILTER_BOX} triggerClassName={FILTER_TRIGGER} menuWidth={200} testId={props.testId}>
      <span className={cn('truncate', chosen === '' && 'text-muted-foreground')}>{chosen === '' ? props.placeholder : chosen}</span>
    </Dropdown>
  )
}

export function formatTime(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || seconds <= 0) return '—'
  const date = new Date(seconds * 1000)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')} ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

/** A labelled facts list for detail pages. */
export function Facts(props: { items: Array<[string, ReactNode]>; columns?: 3 }): ReactElement {
  return (
    // Label over value, on a hairline: no filled boxes.
    <dl className={cn('grid grid-cols-[minmax(0,1fr)] gap-x-4 gap-y-3 min-[900px]:grid-cols-2', props.columns === 3 && 'xl:grid-cols-3')}>
      {props.items.map(([label, value]) => (
        <div key={label} className="flex min-w-0 flex-col gap-0.5">
          <dt className="text-xs leading-5 text-muted-foreground">{label}</dt>
          {/* One height for every value in a row, a Copy button inside or not. */}
          <dd className="flex min-h-[33px] min-w-0 flex-1 items-center break-words border-b border-border py-0.5 text-sm font-medium tabular-nums">{value}</dd>
        </div>
      ))}
    </dl>
  )
}

/** Tabs on a page: icon, label and (once known) its count; each one is usually a route. */
export function Tabs<K extends string>(props: { label: string; tabs: Array<{ key: K; label: string; icon?: ReactNode; count?: number }>; value: K; onChange(key: K): void; /** At the end of the row: what concerns everything under these tabs. */ aside?: ReactNode }): ReactElement {
  const surface = useContext(PageSurfaceContext)
  const count = surface?.kind === 'page' ? surface.count : null
  const [seen, setSeen] = useState<Partial<Record<K, number>>>({})
  useEffect(() => { if (count !== null) setSeen((current) => (current[props.value] === count ? current : { ...current, [props.value]: count })) }, [count, props.value])
  return (
    <div role="tablist" aria-label={props.label} className="mx-4 mb-3 flex shrink-0 gap-5 border-b border-border">
      {props.tabs.map((tab) => {
        const current = props.value === tab.key
        const shown = tab.count ?? (current && count !== null ? count : seen[tab.key])
        return (
          <button key={tab.key} type="button" role="tab" aria-selected={current} onClick={() => props.onChange(tab.key)}
            style={{ borderBottomColor: current ? 'var(--color-primary)' : 'transparent' }}
            className={cn('-mb-px inline-flex h-9 items-center gap-1.5 whitespace-nowrap border-b-2 text-sm font-medium transition-colors [&>svg]:h-4 [&>svg]:w-4', FOCUS, current ? 'text-primary' : 'text-muted-foreground hover:text-foreground')}>
            {tab.icon}
            {tab.label}
            {shown !== undefined && <span className={cn('min-w-5 rounded-round px-1.5 text-center text-xs font-medium leading-5 tabular-nums', current ? 'bg-primary/10 text-primary' : 'bg-muted text-muted-foreground')}>{shown}</span>}
          </button>
        )
      })}
    {props.aside && <div className="-mr-2 ml-auto flex items-center">{props.aside}</div>}
    </div>
  )
}
