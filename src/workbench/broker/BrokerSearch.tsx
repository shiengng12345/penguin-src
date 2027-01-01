import {
  useCallback, useEffect, useMemo, useReducer, useRef, useState, type ReactElement, type ReactNode,
} from 'react'
import { Plus, Search, Square, X } from 'lucide-react'

import {
  Dot, FILTER_BOX, FilterSelect, FormField, FormMessage, ICON_BUTTON, INPUT, PRIMARY_BUTTON, SectionCard, TEXT_BUTTON,
} from '../components/page'
import { brokerApi, type BrokerSearchKind, type BrokerSearchScan } from './brokerApi'
import { formatNumber, t, tOr } from '../lib/i18n'
import { readSse } from '../lib/sse'
import { connectionChoice, type BrokerConnectionChoice } from './brokerLogic'
import { placeName, placeOf } from './pulsarPlace'
import { useSites } from '../sites/sitesApi'
import { BrokerProblem, Disclosure, MaskedText, NeedsAdmin, PageUnavailable } from './BrokerParts'
import { useEntity } from '../components/page'
import {
  MOST_TOPICS, NO_SEARCH, accessChanged, basisWords, bodyText, endWords, localInput, place, searchReducer, searchRequest,
  stopWords, type FoundRow, type SearchFieldProblem, type SearchFields, type SearchState, type Words,
} from './searchState'

const KINDS: BrokerSearchKind[] = ['BUSINESS_ID', 'REQUEST_ID', 'TRACEPARENT']
const UNKNOWNS = [1, 2, 3, 4, 5, 6, 7] as const
const CODE_BOX = 'overflow-x-auto bg-muted p-3 font-mono text-[12px] leading-5 text-foreground'
const HOUR_MS = 3_600_000

const say = ({ key, params }: Words): string => tOr(key, key, params)

const timeOf = (ms: number | null | undefined): string =>
  ms === null || ms === undefined ? '—' : new Date(ms).toLocaleString()

/** The stream's loop, kept out of the reducer. Stopping aborts it, and leaving the page stops it. */
function useSearch() {
  const [state, dispatch] = useReducer(searchReducer, NO_SEARCH)
  const running = useRef<AbortController | null>(null)
  const stop = useCallback(() => {
    running.current?.abort()
    running.current = null
    dispatch({ type: 'stopped' })
  }, [])
  useEffect(() => () => {
    running.current?.abort()
    running.current = null
  }, [])
  const start = useCallback(async (request: Parameters<typeof brokerApi.openSearch>[1]) => {
    running.current?.abort()
    const control = new AbortController()
    running.current = control
    const current = (): boolean => running.current === control
    dispatch({ type: 'started', window: { from_ms: request.from_ms, to_ms: request.to_ms } })
    const opened = await brokerApi.openSearch({ signal: control.signal }, request)
    if (!current()) return
    if (!opened.ok) {
      dispatch({ type: 'refused', message: opened.message, details: opened.details })
      return
    }
    try {
      await readSse(opened.body, (frame) => { if (current()) dispatch({ type: 'frame', frame }) })
    } catch {
      // A failed read says the same as a stream that ended early.
    }
    if (current()) dispatch({ type: 'stream-ended' })
  }, [])
  return { state, start, stop }
}

/**
 * Find a message by a value someone has: a window of up to three topics, read with Readers that move nothing.
 * `foundActions` is where what acts on a found message plugs in (`BrokerSearchPage`: pin, compare).
 */
export function BrokerSearch(props: {
  /** The Pulsar the page is inside: a search starts on it. Without one, on the first. */
  connectionId?: string
  /** `connectionId` is the one the search ran on, whatever the form says by now. */
  foundActions?: (row: FoundRow, connectionId: string) => ReactNode
  aboveResults?: ReactNode
  /** A right went while it ran: what was taken from it must go as well. */
  onReadGone?(): void
  /** A new search: what was taken from the last one is not about this one. */
  onStarted?(): void
}): ReactElement {
  const [listed] = useEntity<BrokerConnectionChoice[]>(async (signal) => {
    const result = await brokerApi.listConnections({ signal })
    if (!result.ok) return { state: 'error', message: result.message }
    return { state: 'found', row: result.data.filter((one) => one.status !== 'ARCHIVED').map(connectionChoice).sort((a, b) => a.name.localeCompare(b.name)) }
  }, 'connections')
  const connections = useMemo(() => listed.state === 'found' ? listed.row : [], [listed])
  const [fields, setFields] = useState<SearchFields>(() => {
    const now = Date.now()
    return {
      connectionId: props.connectionId ?? connections[0]?.id ?? '',
      topics: [''],
      from: localInput(now - HOUR_MS),
      to: localInput(now),
      kind: 'BUSINESS_ID',
      value: '',
    }
  })
  // Read after the first render: the first Pulsar is the one a search starts on.
  useEffect(() => {
    const first = connections[0]
    if (fields.connectionId === '' && first !== undefined) setFields((now) => ({ ...now, connectionId: first.id }))
  }, [connections, fields.connectionId])
  const [problem, setProblem] = useState<SearchFieldProblem | null>(null)
  const search = useSearch()
  const [ranOn, setRanOn] = useState(fields.connectionId)
  const readGone = accessChanged(search.state.end)
  const { onReadGone } = props
  useEffect(() => { if (readGone) onReadGone?.() }, [readGone, onReadGone])
  if (listed.state === 'found' && connections.length === 0) {
    return <PageUnavailable title={t('broker.nav.search')} why={t('broker.pulsar.empty')} />
  }
  const change = (next: Partial<SearchFields>): void => {
    setFields({ ...fields, ...next })
    setProblem(null)
  }
  const go = (): void => {
    const built = searchRequest(fields)
    setProblem('problem' in built ? built.problem : null)
    if ('request' in built) {
      setRanOn(fields.connectionId)
      props.onStarted?.()
      void search.start(built.request)
    }
  }
  const { state } = search
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 pb-4 pt-1" data-testid="broker-search">
      <SearchForm
        fields={fields}
        connections={connections}
        problem={problem}
        running={state.status === 'running'}
        onChange={change}
        onSearch={go}
        onStop={search.stop}
      />
      {state.status === 'refused' && state.problem !== null && (
        <BrokerProblem message={state.problem.message} details={state.problem.details} />
      )}
      {state.status !== 'idle' && state.status !== 'refused' && (
        <>
          <SearchStatus state={state} />
          {props.aboveResults}
          <FoundList
            state={state}
            actions={props.foundActions === undefined ? undefined : (row) => props.foundActions?.(row, ranOn)}
          />
          <RangeCard state={state} />
          <Disclosure title={t('broker.search.unknownsTitle')} testId="broker-search-unknowns">
            <ul className="m-0 flex list-disc flex-col gap-1 pl-5 text-xs leading-5 text-muted-foreground">
              {UNKNOWNS.map((one) => <li key={one}>{say({ key: `broker.search.unknown.${one}` })}</li>)}
            </ul>
          </Disclosure>
        </>
      )}
    </div>
  )
}

function SearchForm(props: {
  fields: SearchFields
  connections: BrokerConnectionChoice[]
  problem: SearchFieldProblem | null
  running: boolean
  onChange(next: Partial<SearchFields>): void
  onSearch(): void
  onStop(): void
}): ReactElement {
  const { fields, onChange } = props
  // A search reads each topic's partitions and finds its window by time through the admin address.
  const noAdmin = props.connections.find((one) => one.id === fields.connectionId)?.adminReads === false
  // A Pulsar is named with the site × environment of the owner's it is bound to, when it is bound.
  const { sites } = useSites()
  const setTopic = (index: number, text: string): void =>
    onChange({ topics: fields.topics.map((topic, at) => at === index ? text : topic) })
  return (
    <form
      className="flex max-w-[1180px] flex-col gap-3.5 pb-1 pt-3"
      data-testid="broker-search-form"
      onSubmit={(event) => {
        event.preventDefault()
        if (!props.running && !noAdmin) props.onSearch()
      }}
    >
      <p className="m-0 text-xs leading-5 text-muted-foreground">{t('broker.search.intro')}</p>
      <div className="grid grid-cols-1 items-start gap-3.5 min-[1000px]:grid-cols-[260px_minmax(0,1fr)]">
        <div className="flex min-w-0 flex-col gap-1.5">
          <span className="text-sm font-medium leading-5">{t('broker.search.connection')}</span>
          <FilterSelect
            label={t('broker.search.connection')}
            value={fields.connectionId}
            onChange={(connectionId) => onChange({ connectionId })}
            className={`${FILTER_BOX} max-w-full`}
            options={props.connections.map((one) => { const place = placeOf(sites, one.id); return { value: one.id, label: place === null ? one.name : `${one.name} (${placeName(place)})` } })}
          />
        </div>
        <fieldset className="m-0 flex min-w-0 flex-col gap-1.5 border-0 p-0">
          <legend className="p-0 pb-1.5 text-sm font-medium leading-5">{t('broker.search.topics')}</legend>
          {fields.topics.map((topic, index) => (
            <div key={index} className="flex min-w-0 items-center gap-2">
              <input
                className={`${INPUT} min-w-0 flex-1 font-mono text-[13px]`}
                aria-label={t('broker.search.topics')}
                data-testid="broker-search-topic"
                value={topic}
                autoComplete="off"
                spellCheck={false}
                onChange={(event) => setTopic(index, event.target.value)}
              />
              {fields.topics.length > 1 && (
                <button
                  type="button"
                  className={ICON_BUTTON}
                  aria-label={t('broker.search.removeTopic')}
                  onClick={() => onChange({ topics: fields.topics.filter((_, at) => at !== index) })}
                >
                  <X aria-hidden="true" className="h-4 w-4" />
                </button>
              )}
            </div>
          ))}
          {fields.topics.length < MOST_TOPICS && (
            <button
              type="button"
              className={`${TEXT_BUTTON} self-start`}
              data-testid="broker-search-add-topic"
              onClick={() => onChange({ topics: [...fields.topics, ''] })}
            >
              <Plus />{t('broker.search.addTopic')}
            </button>
          )}
        </fieldset>
      </div>
      <div className="grid grid-cols-1 items-end gap-3.5 min-[560px]:grid-cols-2 min-[1000px]:grid-cols-[210px_210px_160px_minmax(0,1fr)_auto]">
        <FormField label={t('broker.search.from')} help={t('broker.search.windowHelp')} className="max-w-none">
          <input
            type="datetime-local"
            className={`${INPUT} min-w-0 tabular-nums dark:[color-scheme:dark]`}
            data-testid="broker-search-from"
            value={fields.from}
            onChange={(event) => onChange({ from: event.target.value })}
          />
        </FormField>
        <FormField label={t('broker.search.to')} className="max-w-none">
          <input
            type="datetime-local"
            className={`${INPUT} min-w-0 tabular-nums dark:[color-scheme:dark]`}
            data-testid="broker-search-to"
            value={fields.to}
            onChange={(event) => onChange({ to: event.target.value })}
          />
        </FormField>
        <div className="flex min-w-0 flex-col gap-1.5">
          <span className="text-sm font-medium leading-5">{t('broker.search.kind')}</span>
          <FilterSelect
            label={t('broker.search.kind')}
            value={fields.kind}
            onChange={(kind) => onChange({ kind: kind as BrokerSearchKind })}
            className={`${FILTER_BOX} max-w-full`}
            options={KINDS.map((kind) => ({ value: kind, label: say({ key: `broker.search.kind.${kind}` }) }))}
          />
        </div>
        <FormField label={t('broker.search.value')} help={t('broker.search.valueHelp')} className="max-w-none">
          <input
            className={`${INPUT} min-w-0 font-mono text-[13px]`}
            data-testid="broker-search-value"
            value={fields.value}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => onChange({ value: event.target.value })}
          />
        </FormField>
        <div className="flex h-[34px] items-center max-md:h-11">
          {props.running
            ? (
              // Keyed, so the click's default action cannot land on a submit button reused in its place: that restarted the search.
              <button key="stop" type="button" className={TEXT_BUTTON} data-testid="broker-search-stop" onClick={props.onStop}>
                <Square />{t('broker.search.stopButton')}
              </button>
            )
            : (
              <button key="start" type="submit" className={PRIMARY_BUTTON} data-testid="broker-search-start" disabled={noAdmin}>
                <Search />{t('broker.search.start')}
              </button>
            )}
        </div>
      </div>
      {noAdmin && <NeedsAdmin kind="search" />}
      {props.problem !== null && <FormMessage error>{say({ key: props.problem })}</FormMessage>}
    </form>
  )
}

/** The running words; the last ones say why it stopped. Static: a person reads it, nothing here moves. */
function SearchStatus(props: { state: SearchState }): ReactElement {
  const { state } = props
  const read = state.progress?.read ?? 0
  const found = state.rows.length
  let said: string[]
  if (state.end !== null) {
    said = endWords(state.end).map(say)
  } else if (state.status === 'stopped') {
    said = [t('broker.search.stopped', { read, found })]
  } else if (state.status === 'lost') {
    said = [t('broker.search.lost', { read, found })]
  } else if (state.progress === null && found === 0) {
    said = [t('broker.search.waiting')]
  } else {
    const bytes = formatNumber(state.progress?.bytes_read ?? 0)
    said = [t('broker.search.reading', { read, bytes, found })]
  }
  // What a screen reader hears instead of seeing a row land: which one it is.
  const nth = state.status === 'running' && found > 0 ? t('broker.search.foundNth', { n: found }) : null
  return (
    <div className="pg-card flex flex-col gap-1 p-3 text-sm leading-5" role="status" data-testid="broker-search-status">
      {said.map((line, index) => <p key={index} className={index === 0 ? 'm-0 font-medium' : 'm-0'}>{line}</p>)}
      {nth !== null && <p className="m-0 text-xs text-muted-foreground" data-testid="broker-search-nth">{nth}</p>}
      {(state.gaps > 0 || state.skipped > 0) && (
        <p className="m-0 text-xs text-warning">
          {t('broker.search.gaps', { count: state.gaps, skipped: state.skipped })}
        </p>
      )}
      {state.window !== null && (
        <p className="m-0 text-xs tabular-nums text-muted-foreground" data-testid="broker-search-window">
          {t('broker.search.window', { from: timeOf(state.window.from_ms), to: timeOf(state.window.to_ms) })}
        </p>
      )}
    </div>
  )
}

function FoundList(props: {
  state: SearchState
  actions?: (row: FoundRow) => ReactNode
}): ReactElement | null {
  const { rows } = props.state
  if (rows.length === 0) return null
  return (
    <section className="pg-card flex flex-col" aria-label={t('broker.search.resultsTitle')}>
      <h3 className="m-0 border-b border-border px-3 py-2.5 text-sm font-semibold leading-6">
        {t('broker.search.resultsTitle')}
      </h3>
      <ol className="m-0 flex list-none flex-col p-0" data-testid="broker-search-found-list">
        {rows.map((row) => (
          <FoundItem
            key={row.id}
            row={row}
            actions={props.actions}
          />
        ))}
      </ol>
    </section>
  )
}

function FoundItem(props: {
  row: FoundRow
  actions?: (row: FoundRow) => ReactNode
}): ReactElement {
  const { message, evidence } = props.row.found
  const at = `${message.ledger_id}:${message.entry_id}${message.batch_index === null ? '' : `:${message.batch_index}`}`
  const body = bodyText(props.row.found)
  return (
    <li
      data-testid="broker-search-found"
      className="flex min-w-0 flex-col gap-2 border-b border-border px-3 py-2.5 last:border-b-0"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs leading-5">
        <span className="font-mono tabular-nums" title={t('broker.search.position')}>{at}</span>
        <span className="tabular-nums text-muted-foreground" title={t('broker.search.published')}>
          {timeOf(message.publish_time_ms)}
        </span>
        <span className="min-w-0 break-all font-mono text-muted-foreground" title={t('broker.search.partition')}>
          {message.topic}
        </span>
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        {evidence.map((one, index) => <Dot key={index} tone="neutral">{say(basisWords(one))}</Dot>)}
        <span className="text-xs leading-5 text-muted-foreground">{t('broker.search.personValue')}</span>
      </div>
      {props.actions !== undefined && (
        <div className="flex flex-wrap items-center gap-2" data-testid="broker-search-actions">
          {props.actions(props.row)}
        </div>
      )}
      <Disclosure title={t('broker.search.message')}>
        {message.key !== null && (
          <p className="m-0 break-all text-xs leading-5">
            <span className="text-muted-foreground">{t('broker.search.key')}: </span>
            <span className="font-mono">{message.key}</span>
          </p>
        )}
        {message.properties.length > 0 && (
          <ul className="m-0 flex list-none flex-col gap-0.5 p-0 text-xs leading-5">
            {message.properties.map((property) => (
              <li key={property.key} className="break-all font-mono">
                <span className="text-muted-foreground">{property.key}: </span>
                <MaskedText text={property.value} />
              </li>
            ))}
          </ul>
        )}
        {'text' in body
          ? <pre className={`${CODE_BOX} m-0 whitespace-pre-wrap break-all`}><MaskedText text={body.text} /></pre>
          : <p className="m-0 text-xs text-muted-foreground">{say({ key: body.words })}</p>}
      </Disclosure>
    </li>
  )
}

/** The range stands whatever was found: during the search what was read so far, after it what was covered. */
function RangeCard(props: { state: SearchState }): ReactElement {
  const { state } = props
  if (accessChanged(state.end)) return <></>
  const scans = state.end?.partitions ?? null
  const live = state.progress?.partitions ?? []
  return (
    <SectionCard title={t('broker.search.rangeTitle')}>
      <div data-testid="broker-search-range" className="flex flex-col gap-2">
        {scans === null && live.length === 0 && (
          <p className="m-0 text-xs text-muted-foreground">{t('broker.search.rangeNone')}</p>
        )}
        {scans === null && live.map((one) => (
          <p key={one.topic} className="m-0 break-all font-mono text-xs leading-5">
            {one.topic} · {place(one.last_read)} · {formatNumber(one.read)}
          </p>
        ))}
        {scans?.map((scan) => <ScanRow key={scan.topic} scan={scan} />)}
      </div>
    </SectionCard>
  )
}

function ScanRow(props: { scan: BrokerSearchScan }): ReactElement {
  const { scan } = props
  return (
    <div className="flex min-w-0 flex-col gap-0.5 border-t border-border pt-2 text-xs leading-5 first:border-t-0 first:pt-0" data-testid="broker-search-scan">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="min-w-0 break-all font-mono">{scan.topic}</span>
        <Dot tone={scan.read_proven ? 'success' : 'warning'}>
          {scan.read_proven ? t('broker.search.proven') : t('broker.search.notProven')}
        </Dot>
      </div>
      <span className="text-muted-foreground">{say({ key: stopWords(scan) })}</span>
      {scan.start !== null && (
        <span className="font-mono tabular-nums">
          {t('broker.search.rangeAsked', { start: place(scan.start), end: place(scan.end) })}
        </span>
      )}
      <span className="font-mono tabular-nums">
        {t('broker.search.rangeRead', { first: place(scan.first_read), last: place(scan.last_read) })}
      </span>
      {scan.first_publish_ms !== null && (
        <span className="tabular-nums text-muted-foreground">
          {t('broker.search.rangeTimes', { first: timeOf(scan.first_publish_ms), last: timeOf(scan.last_publish_ms) })}
        </span>
      )}
      <span className="text-muted-foreground">
        {t('broker.search.rangeCounts', { read: scan.read, notScanned: scan.not_scanned, outside: scan.outside_window })}
      </span>
    </div>
  )
}
