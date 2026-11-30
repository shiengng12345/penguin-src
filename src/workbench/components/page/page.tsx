import { useEffect, useState, type ReactElement, type ReactNode } from 'react'
import { ArrowLeft } from 'lucide-react'

import type { DirectoryResult } from '../../lib/directory'
import { explainFailure } from '../../lib/failure'
import { cn } from '../../features/workbench/cn'
import { FOCUS, TEXT_BUTTON } from './controls'
import { t } from '../../lib/i18n'
import { splitFailure } from '../../lib/failure'

/** Go to a workbench route (Back and Forward work; unsaved changes are asked about first). */
export function go(hash: string): void {
  window.location.hash = hash
}

export interface Crumb { label: string; href?: string }

/** Back arrow, breadcrumb, title (one size everywhere), subtitle, top-right actions. Every page in every module uses it. */
export function PageHeader(props: { crumbs?: Crumb[]; title: ReactNode; count?: number | null; description?: ReactNode; leading?: ReactNode; badge?: ReactNode; actions?: ReactNode; actionsRef?: (element: HTMLElement | null) => void; className?: string }): ReactElement {
  const back = [...(props.crumbs ?? [])].reverse().find((crumb) => crumb.href !== undefined)
  return (
    <div className={cn('flex shrink-0 flex-col gap-3', props.className)}>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        {back && <a href={back.href} aria-label={t('kit.backTo', { name: back.label })} className={`inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-control border border-solid bg-background text-foreground hover:bg-muted ${FOCUS}`}><ArrowLeft className="h-4 w-4" aria-hidden="true" /></a>}
        {props.leading}
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-3">
            <h2 className="truncate text-xl font-semibold leading-7">{props.title}</h2>
            {props.badge}
            {props.count !== undefined && props.count !== null && <span className="text-xl font-medium tabular-nums text-muted-foreground" aria-label={t('kit.inList', { count: props.count })}>{props.count}</span>}
          </div>
          {props.description !== undefined && <div className="mt-0.5 text-sm text-muted-foreground">{props.description}</div>}
        </div>
        {props.crumbs !== undefined && (
          <nav aria-label={t('kit.breadcrumb')} className="text-sm text-muted-foreground max-md:hidden">
            <ol className="flex min-w-0 items-center gap-2">
              {props.crumbs.map((crumb, index) => (
                // A trail's place is its identity: two crumbs may share a label (a Pulsar named 'Pulsar' under the Pulsar list).
                <li key={`${index}:${crumb.label}`} className="flex min-w-0 items-center gap-2">
                  {index > 0 && <span aria-hidden="true">/</span>}
                  {crumb.href !== undefined
                    ? <a href={crumb.href} className={`truncate text-foreground no-underline hover:underline ${FOCUS}`}>{crumb.label}</a>
                    : <span aria-current="page" className="truncate text-muted-foreground">{crumb.label}</span>}
                </li>
              ))}
            </ol>
          </nav>
        )}
        {props.actions && <div className="flex flex-wrap items-center gap-2">{props.actions}</div>}
        {props.actionsRef && <div ref={props.actionsRef} className="flex shrink-0 items-center gap-2 empty:hidden" data-testid="page-actions" />}
      </div>
      <div aria-hidden="true" className="pg-band" />
    </div>
  )
}

/** The page's columns: the main column and, only with true, useful content, a right rail. The same widths and gaps everywhere. */
export function PageColumns(props: { rail?: ReactNode; children: ReactNode }): ReactElement {
  return (
    <div className={cn('grid flex-1 items-start gap-3', props.rail !== undefined && 'lg:grid-cols-[minmax(0,1fr)_320px]')}>
      <div className="flex min-w-0 flex-col gap-4 pb-4">{props.children}</div>
      {props.rail !== undefined && <aside className="flex flex-col gap-3 pb-4">{props.rail}</aside>}
    </div>
  )
}

/** A page of its own (a form or a detail): header, then columns, scrolling as one. */
export function PageFrame(props: { crumbs: Crumb[]; title: ReactNode; description?: ReactNode; leading?: ReactNode; badge?: ReactNode; actions?: ReactNode; children: ReactNode; testId?: string; /** Holds tables: the whole width, the tables fill what is left (they scroll inside). */ fill?: boolean }): ReactElement {
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto scroll-pb-24" data-testid={props.testId}>
      <div className={cn('flex w-full flex-1 flex-col gap-4 px-4 pt-3', props.fill && 'min-h-0')}>
        <PageHeader crumbs={props.crumbs} title={props.title} description={props.description} leading={props.leading} badge={props.badge} actions={props.actions} />
        {props.fill ? <div className="flex min-h-0 flex-1 flex-col gap-3 pb-2">{props.children}</div> : <PageColumns>{props.children}</PageColumns>}
      </div>
    </div>
  )
}

/** A pale note inside a card. */
export function InfoNote(props: { children: ReactNode }): ReactElement {
  return <p className=" bg-primary/8 px-3 py-2 text-[13px] leading-[18px] text-muted-foreground">{props.children}</p>
}

/** The form action bar: Cancel on the left, the primary action on the right, always in reach. */
export function FormActionBar(props: { children: ReactNode; className?: string; /** Settings: only while there is something to save. */ show?: boolean }): ReactElement | null {
  if (props.show === false) return null
  // The page's own footer, edge to edge: it ends the page instead of floating over a card.
  return <div data-testid="form-action-bar" className={cn('sticky bottom-0 z-10 -mx-4 -mb-6 mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-border bg-card px-4 py-3', props.className)}>{props.children}</div>
}

// shortcut: the directory has no read-by-id, so a deep link walks the list (100 per page, up to 20 pages); add by-id routes if installations outgrow that.
export async function scanList<T>(load: (query: { limit: number; cursor?: string; offset?: number }, signal: AbortSignal) => Promise<DirectoryResult<T>>, match: (row: T) => boolean, signal: AbortSignal):
  Promise<{ state: 'found'; row: T } | { state: 'missing' } | { state: 'error'; message: string }> {
  let cursor: string | undefined
  let offset = 0
  for (let page = 0; page < 20; page += 1) {
    const result = await load({ limit: 100, cursor, offset: offset > 0 ? offset : undefined }, signal)
    if (result.state === 'error') return { state: 'error', message: explainFailure(result.code, result.message) }
    const found = result.data.items.find(match)
    if (found !== undefined) return { state: 'found', row: found }
    if (result.data.next_cursor !== null) cursor = result.data.next_cursor
    else if (result.data.has_more || (result.data.total !== null && offset + result.data.items.length < result.data.total && result.data.items.length > 0)) offset += result.data.items.length
    else return { state: 'missing' }
  }
  return { state: 'missing' }
}

/** `details`: what a failed read's answer carried beyond its sentence. */
export type EntityState<T> = { state: 'loading' } | { state: 'found'; row: T } | { state: 'missing' } | { state: 'error'; message: string; details?: Record<string, unknown> }

type SettledEntity<T> = Exclude<EntityState<T>, { state: 'loading' }>
const LOADING = { state: 'loading' } as const

/** A row is only ever shown under the address it was read for: under any other it is still loading. */
export function entityAt<T>(read: { key: string; state: SettledEntity<T> } | null, key: string): EntityState<T> {
  return read !== null && read.key === key ? read.state : LOADING
}

/** The row a detail page shows, found from its address (a refresh or a shared link starts here). `reload` bumps it. */
export function useEntity<T>(
  load: (signal: AbortSignal) => Promise<SettledEntity<T>>,
  key: string,
  /** A change reads again like `reload`: what is on screen stays until the new answer comes. */
  freshness = 0,
): [EntityState<T>, () => void] {
  const [read, setRead] = useState<{ key: string; state: SettledEntity<T> } | null>(null)
  const [tick, setTick] = useState(0)
  useEffect(() => {
    const abort = new AbortController()
    void load(abort.signal).then((state) => { if (!abort.signal.aborted) setRead({ key, state }) })
    return () => abort.abort()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed by the address
  }, [key, tick, freshness])
  return [entityAt(read, key), () => setTick((value) => value + 1)]
}

/** While a detail page's row is loading, or if it does not exist. */
export function EntityFallback(props: { state: EntityState<unknown>; crumbs: Array<{ label: string; href?: string }>; noun: string; onRetry?(): void }): ReactElement {
  const { state } = props
  const title = state.state === 'loading' ? t('common.loading') : state.state === 'error' ? t('kit.loadFailed', { noun: props.noun }) : t('kit.notFound', { noun: props.noun })
  const failure = state.state === 'error' ? splitFailure(state.message) : null
  return (
    <PageFrame crumbs={props.crumbs} title={title}>
      {state.state === 'loading' && (
        <div role="status" aria-label={t('common.loading')} className="grid gap-4 lg:grid-cols-2">
          {[0, 1].map((index) => <div key={index} aria-hidden="true" className="pg-card h-40 animate-pulse motion-reduce:animate-none" />)}
        </div>
      )}
      {state.state === 'missing' && <p className="text-sm text-muted-foreground">{t('kit.mayBeRemoved')}</p>}
      {failure && (
        <div role="alert" className="flex flex-col items-start gap-3">
          <p title={failure.detail} className="text-sm text-destructive">{failure.text}</p>
          {props.onRetry && <button type="button" className={TEXT_BUTTON} onClick={props.onRetry}>{t('common.retry')}</button>}
        </div>
      )}
    </PageFrame>
  )
}
