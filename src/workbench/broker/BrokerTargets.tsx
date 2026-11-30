import { useEffect, useMemo, useState, type ReactElement } from 'react'
import { Hash, RefreshCw, RotateCcw, Search, X } from 'lucide-react'

import { filterOptions } from '../features/workbench/Dropdown'
import { CENTERED_INPUT } from './BrokerParts'
import { FilterSelect, INPUT, TEXT_BUTTON } from '../components/page'
import { t } from '../lib/i18n'
import { cn } from '../features/workbench/cn'
import { Button } from '../features/workbench/ui'
import { NeedsAdmin, reasonWords } from './BrokerParts'
import {
  groupByNamespace, isNamespace, loadedTopics, rememberNamespace, rememberedNamespace, type LoadedNamespaces,
} from './brokerTopics'

/** A namespace being typed is asked for once the typing stops. */
const TYPING_PAUSE_MS = 600

const ROW = 'flex h-8 w-full min-w-0 items-center gap-1.5 px-2 text-left text-xs hover:bg-muted/50'

/** What can be chosen in this Pulsar: its topics. On entering, its namespace (the remembered one, else the connection's own) is listed by name, a non-loading read. */
export function BrokerTargets(props: {
  connectionId: string
  /** Without an admin address no namespace can be listed. */
  adminReads: boolean
  defaultNamespace?: string
  listing: LoadedNamespaces
  selected: string
  onPick(topic: string): void
}): ReactElement {
  const [find, setFind] = useState('')
  const listed = loadedTopics(props.listing.namespaces)
  const topics = useMemo(
    () => listed.map((topic) => ({ value: topic, label: topic })),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- listed is new every render, its words are not
    [listed.join('\n')],
  )
  return (
    <aside className="flex h-full w-full min-w-0 flex-col border-r border-border bg-card" aria-label={t('broker.targets.title')} data-testid="broker-targets">
      <div className="flex h-[var(--pg-client-bar-h)] shrink-0 items-center border-b border-border px-2">
        <FilterSelect
          label={t('broker.targets.show')}
          value="topics"
          namedWithChoice
          className="w-full"
          onChange={() => undefined}
          options={[{ value: 'topics', label: t('broker.targets.topics'), icon: <Hash aria-hidden="true" /> }]}
        />
      </div>
      {/* No hint text inside the box: the magnifier says what it is, its name is for a screen reader. */}
      <label className="relative block shrink-0 border-b border-border p-2">
        <Search aria-hidden="true" className="pointer-events-none absolute left-4 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
        <input
          data-testid="broker-targets-find"
          aria-label={t('broker.target.search')}
          className={`${INPUT} pl-8`}
          value={find}
          onChange={(event) => setFind(event.target.value)}
          autoComplete="off"
          spellCheck={false}
        />
      </label>
      <TopicList {...props} topics={filterOptions(topics, find).map((one) => one.value)} />
      <div className="flex h-client-bar shrink-0 items-center justify-between gap-2 border-t border-border px-3 text-xs text-muted-foreground" data-testid="broker-targets-foot">
        <span data-testid="broker-targets-count">
          {t('broker.targets.loaded', { n: topics.length })}
        </span>
      </div>
    </aside>
  )
}

function TopicList(props: {
  connectionId: string
  adminReads: boolean
  defaultNamespace?: string
  listing: LoadedNamespaces
  topics: string[]
  selected: string
  onPick(topic: string): void
}): ReactElement {
  const { connectionId, listing } = props
  const [text, setText] = useState(() => rememberedNamespace(connectionId))
  const [typed, setTyped] = useState(false)
  const namespace = text.trim()
  const { load } = listing
  // On entering, the remembered namespace (else the connection's own) is listed once: names only, nothing is loaded.
  useEffect(() => {
    const entry = rememberedNamespace(connectionId) || (props.defaultNamespace ?? '')
    if (props.adminReads && isNamespace(entry) && listing.namespaces[entry] === undefined) load(entry)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per Pulsar entered, not on every list change
  }, [connectionId, props.adminReads, props.defaultNamespace])
  useEffect(() => {
    if (!props.adminReads || !typed || !isNamespace(namespace)) return undefined
    const timer = setTimeout(() => load(namespace), TYPING_PAUSE_MS)
    return () => clearTimeout(timer)
  }, [props.adminReads, typed, namespace, load])
  const groups = groupByNamespace(props.topics)
  const asked = Object.keys(listing.namespaces).filter((name) => !groups.some((group) => group.namespace === name))
  return (
    <>
      {!props.adminReads ? (
        <div className="shrink-0 border-b border-border p-2"><NeedsAdmin kind="topics" /></div>
      ) : (
      <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border p-2">
        {/* What to write is said above the box, never inside it. */}
        <span className="w-full text-xs leading-[18px] text-muted-foreground" data-testid="broker-namespace-caption">{t('broker.target.namespaceCaption')}</span>
        <input
          data-testid="broker-namespace-box"
          aria-label={t('broker.target.namespace')}
          className={`${CENTERED_INPUT} min-w-0 flex-1 font-mono`}
          value={text}
          onChange={(event) => {
            setText(event.target.value)
            setTyped(true)
            if (event.target.value === '' || isNamespace(event.target.value)) rememberNamespace(connectionId, event.target.value.trim())
          }}
          onKeyDown={(event) => { if (event.key === 'Enter' && isNamespace(namespace)) { setTyped(false); load(namespace) } }}
          autoComplete="off"
          spellCheck={false}
        />
        <button
          type="button"
          data-testid="broker-namespace-load"
          className={TEXT_BUTTON}
          disabled={!isNamespace(namespace)}
          onClick={() => { setTyped(false); load(namespace) }}
        >
          {t('broker.targets.load')}
        </button>
      </div>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {groups.length === 0 && asked.length === 0 && (
          <p className="p-3 text-xs leading-[18px] text-muted-foreground" data-testid="broker-targets-empty">{t('broker.targets.none')}</p>
        )}
        {[...groups, ...asked.map((name) => ({ namespace: name, topics: [] as string[] }))].map((group) => (
          <TopicGroup key={group.namespace} {...group} adminReads={props.adminReads} listing={listing} selected={props.selected} onPick={props.onPick} />
        ))}
        <p className="px-3 py-2 text-xs leading-[18px] text-muted-foreground" data-testid="broker-targets-note">{t('broker.targets.incomplete')}</p>
      </div>
    </>
  )
}

function TopicGroup(props: {
  namespace: string
  topics: string[]
  /** No admin address: a namespace cannot be listed, so there is nothing to refresh. */
  adminReads: boolean
  listing: LoadedNamespaces
  selected: string
  onPick(topic: string): void
}): ReactElement {
  const { listing, namespace } = props
  const state = listing.namespaces[namespace]
  return (
    <section aria-label={namespace || t('broker.none')} data-testid="broker-targets-group" className="border-b border-border last:border-b-0">
      <div className="flex h-8 items-center justify-between gap-1 pl-3 pr-1">
        <span className="min-w-0 truncate font-mono text-xs font-medium" title={namespace}>{namespace || t('broker.none')}</span>
        {namespace !== '' && state?.state === 'loading' && (
          <Button variant="ghost" size="icon" className="h-7 w-7" aria-label={t('broker.targets.cancel')} title={t('broker.targets.cancel')} data-testid="broker-namespace-cancel" onClick={() => listing.cancel(namespace)}>
            <X className="h-3.5 w-3.5" />
          </Button>
        )}
        {namespace !== '' && props.adminReads && state?.state !== 'loading' && (
          <Button variant="ghost" size="icon" className="h-7 w-7" aria-label={t('broker.targets.refresh', { namespace })} title={t('broker.targets.refreshTip')} data-testid="broker-namespace-refresh" onClick={() => listing.load(namespace)}>
            {state === undefined ? <RefreshCw className="h-3.5 w-3.5" /> : <RotateCcw className="h-3.5 w-3.5" />}
          </Button>
        )}
      </div>
      {state?.state === 'refused' && (
        <p className="px-3 pb-2 text-xs leading-[18px] text-muted-foreground" data-testid="broker-topics-problem">
          {t('broker.target.listFailed', { namespace, reason: reasonWords(state.message) })}
        </p>
      )}
      {state?.state === 'cancelled' && (
        <p className="px-3 pb-2 text-xs leading-[18px] text-muted-foreground" data-testid="broker-namespace-cancelled">{t('broker.targets.cancelled')}</p>
      )}
      <ul className="flex list-none flex-col p-0 pb-1">
        {props.topics.map((topic) => (
          <li key={topic}>
            <button
              type="button"
              data-testid="broker-target-row"
              aria-current={topic === props.selected ? 'true' : undefined}
              title={topic}
              className={cn(ROW, 'pl-5 font-mono', topic === props.selected && 'bg-accent text-accent-foreground')}
              onClick={() => props.onPick(topic)}
            >
              <span className="min-w-0 truncate">{topic.split('/').pop()}</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  )
}
