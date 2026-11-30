import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { ArrowLeft } from 'lucide-react'

import {
  EntityFallback, FOCUS, NESTED, PageSurfaceContext, TEXT_BUTTON, Tag, go, useEntity, type PageSurface,
} from '../components/page'
import { brokerApi, type BrokerConnection } from './brokerApi'
import { t } from '../lib/i18n'
import { useAddressedDraft } from './addressedDraft'
import { BrokerConnections } from './BrokerConnections'
import { connectionChoice, readOnlyWords, type BrokerConnectionChoice } from './brokerLogic'
import { BrokerMoreMenu, BrokerMoreSection } from './BrokerMore'
import { PageUnavailable, StoppedMark } from './BrokerParts'
import { activeTab, brokerTabsReducer, startTabs, type BrokerTab, type BrokerTabsEvent } from './brokerTabs'
import { BROKER_HASH, connectionHref, pulsarsHref, topicHref } from './brokerRoutes'
import { placeName, placeOf } from './pulsarPlace'
import { useSites } from '../sites/sitesApi'
import { useLoadedNamespaces } from './brokerTopics'
import { WorkbenchStatusBar } from '../features/workbench/WorkbenchFrame'
import { WorkbenchTabStrip } from '../features/workbench/WorkbenchTabStrip'
import { flowAt } from './sendFlows'
import { addressParts, targetAddress } from './targetAddress'

import {
  AddressWorkspace, type ConnectedProps, type TabPanelProps, type WorkspaceProps,
} from './BrokerAddressWorkspace'
/**
 * Inside one Pulsar. Entering reads its stored row, nothing else: no topic list, no state, no message until a
 * person asks.
 */
export function BrokerPulsar(props: WorkspaceProps): ReactElement {
  const { connectionId, section } = props
  // Back from More (its settings may have set a send token, or stopped or resumed sending): the row is read again,
  // and what is on screen stays until it answers.
  const [moved, setMoved] = useState(0)
  const shownSection = useRef(section)
  useEffect(() => {
    if (shownSection.current === section) return
    shownSection.current = section
    setMoved((n) => n + 1)
  }, [section])
  const [entered, reload] = useEntity<BrokerConnection | null>(async (signal) => {
    const result = await brokerApi.getConnection({ signal }, connectionId)
    if (result.ok) return { state: 'found', row: result.data }
    return result.status === 404 ? { state: 'found', row: null } : { state: 'error', message: result.message }
  }, connectionId, moved)
  // An archived Pulsar has no one to send and no topics, and its settings can still be read.
  if (section === 'settings') return <BrokerConnections id={connectionId} />
  const noun = t('broker.pulsar.one')
  if (entered.state !== 'found') {
    return <EntityFallback state={entered} onRetry={reload} crumbs={[{ label: t('broker.pulsar.title'), href: BROKER_HASH }, { label: noun }]} noun={noun} />
  }
  const row = entered.row
  if (row === null || row.status === 'ARCHIVED') {
    return (
      <PageUnavailable title={t('broker.pulsar.goneTitle')} why={t('broker.pulsar.gone')}>
        <a className={`${TEXT_BUTTON} no-underline`} href={BROKER_HASH}>{t('broker.pulsar.backToAll')}</a>
      </PageUnavailable>
    )
  }
  return <Entered {...props} connection={connectionChoice(row)} />
}

function Entered(props: WorkspaceProps & { connection: BrokerConnectionChoice }): ReactElement {
  const { connection, flows, section, topic } = props
  // The site × environment of the owner's this Pulsar is bound to, if any: the strip names that, and nothing else.
  const { sites } = useSites()
  const place = placeOf(sites, connection.id)
  const [count, setCount] = useState<number | null>(null)
  const [actions, setActions] = useState<HTMLElement | null>(null)
  const [leftOpen, setLeftOpen] = useState(false)
  const surface = useMemo<PageSurface>(() => ({ kind: 'page', count, setCount, actions }), [count, actions])
  // Kept once opened: looking under More does not lose what is being written or watched.
  const [written, setWritten] = useState(section === undefined)
  useEffect(() => { if (section === undefined) setWritten(true) }, [section])
  const strip = (
    <div className="flex min-h-10 shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-border bg-card px-3 py-1" data-testid="broker-pulsar-strip">
      <a className="flex min-h-8 items-center gap-1 text-[13px] text-muted-foreground no-underline hover:text-foreground" data-testid="broker-back" href={pulsarsHref()}>
        <ArrowLeft className="h-4 w-4" aria-hidden="true" />{t('broker.pulsar.title')}
      </a>
      <h2 className="min-w-0 flex-1 truncate text-sm font-semibold leading-5" data-testid="broker-pulsar-name">
        {section === undefined ? connection.name : <a className="text-foreground no-underline hover:underline" href={connectionHref(connection.id)}>{connection.name}</a>}
      </h2>
      {section === undefined && (
        <button type="button" className={`${TEXT_BUTTON} md:hidden`} data-testid="broker-explorer-open" aria-haspopup="dialog" onClick={() => setLeftOpen(true)}>
          {t('broker.targets.title')}
        </button>
      )}
      <span className="text-[13px] text-muted-foreground" data-testid="broker-pulsar-where">
        {place === null ? '' : placeName(place)}
      </span>
      {connection.stopped && <StoppedMark />}
      {/* Why Send is grey, where the page starts: the Pulsars list's own tag, its reason on hover and focus. */}
      {connection.readOnly === true && (
        <span tabIndex={0} className={`inline-flex ${FOCUS}`} data-tip={readOnlyWords(connection)} data-testid="broker-read-only-mark">
          <Tag tone="neutral">{t('broker.pulsar.readOnly')}</Tag>
          <span className="sr-only">{readOnlyWords(connection)}</span>
        </span>
      )}
      <div ref={setActions} className="flex shrink-0 items-center gap-2 empty:hidden" data-testid="broker-page-actions" />
      <BrokerMoreMenu connectionId={connection.id} topic={topic} />
    </div>
  )
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="broker-pulsar">
      {strip}
      {written && (
        <div className={section === undefined ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}>
          <Workspace {...props} key={connection.id} connection={connection} leftOpen={leftOpen} onLeftOpen={setLeftOpen} />
        </div>
      )}
      {section !== undefined && (
          <>
            <PageSurfaceContext.Provider value={surface}>
              <div className="flex min-h-0 flex-1 flex-col" data-testid={`broker-more-${section}`}>
                <BrokerMoreSection section={section} connectionId={connection.id} flows={flows} dispatchFlows={props.dispatchFlows} />
              </div>
            </PageSurfaceContext.Provider>
          </>
      )}
      <WorkbenchStatusBar label={t('broker.statusBar')} message="" />
    </div>
  )
}

const newTabId = (): string => crypto.randomUUID()
const tabHref = (connectionId: string, tab: BrokerTab): string =>
  tab.topic === '' ? connectionHref(connectionId) : topicHref(connectionId, tab.topic, tab.panel)

/**
 * The open messages of one Pulsar. Each tab keeps its own draft and observation while another shows; what was
 * listed is the Pulsar's, and the sends made are the Broker module's, so they outlive this page too.
 */
function Workspace(props: ConnectedProps): ReactElement {
  const { connection, flows } = props
  const routedTopic = props.topic ?? ''
  const listing = useLoadedNamespaces(connection.id)
  const [state, setState] = useState(() => startTabs(newTabId(), routedTopic, props.panel))
  // What each tab's box holds now: a send goes where the box says, before the address follows.
  const [addresses, setAddresses] = useState<Readonly<Record<string, string>>>({})
  const tell = useCallback((id: string, address: string) => setAddresses((known) => known[id] === address ? known : { ...known, [id]: address }), [])
  const addressOf = (tab: BrokerTab): string => addresses[tab.id] ?? targetAddress(connection.id, tab.topic)
  useEffect(() => {
    if (props.section === undefined) setState((now) => brokerTabsReducer(now, { type: 'routed', topic: routedTopic, panel: props.panel }))
  }, [props.section, routedTopic, props.panel])
  const change = (event: BrokerTabsEvent): void => {
    const after = brokerTabsReducer(state, event)
    setState(after)
    const href = tabHref(connection.id, activeTab(after))
    if (after.activeId !== state.activeId) go(href)
  }
  const sending = (tab: BrokerTab): boolean => flowAt(flows, addressOf(tab)).busy !== null
  const closable = (ids: BrokerTab[]): string[] => ids.filter((tab) => !sending(tab)).map((tab) => tab.id)
  // Checked here too: this is the one way a tab closes.
  const close = (ids: string[]): void =>
    change({ type: 'closed', ids: ids.filter((id) => !state.tabs.some((tab) => tab.id === id && sending(tab))), id: newTabId() })
  const at = (id: string): number => state.tabs.findIndex((tab) => tab.id === id)
  return (
    // Nested: a table's count in a panel is not the count of this page.
    <PageSurfaceContext.Provider value={NESTED}>
      <WorkbenchTabStrip
        testId="broker-tab-strip"
        labelTestId="broker-tab-label"
        activeId={state.activeId}
        tabs={state.tabs.map((tab) => ({
          id: tab.id,
          label: addressParts(addressOf(tab)).topic.split('/').pop() || t('broker.tabs.new'),
          closeBlocked: sending(tab) ? t('broker.tabs.sending') : undefined,
        }))}
        onSelect={(id) => change({ type: 'selected', id })}
        onClose={(id) => close([id])}
        onCloseOthers={(id) => close(closable(state.tabs.filter((tab) => tab.id !== id)))}
        onCloseToRight={(id) => close(closable(state.tabs.slice(at(id) + 1)))}
        onCloseAll={() => close(closable(state.tabs))}
        onNew={() => change({ type: 'added', id: newTabId() })}
      />
      {state.tabs.map((tab) => (
        <TabPanel
          key={tab.id}
          {...props}
          tab={tab}
          active={tab.id === state.activeId}
          listing={listing}
          onAddress={tell}
          otherAddresses={state.tabs.filter((other) => other.id !== tab.id).map(addressOf)}
          openElsewhere={(topic) => topic !== '' && state.tabs.some((other) => other.id !== tab.id && other.topic === topic)}
        />
      ))}
    </PageSurfaceContext.Provider>
  )
}

/** One tab: the message being written, which knows the address it is for, and what it watches. Above the address, as going to the topic just typed keeps them. */
function TabPanel(props: TabPanelProps): ReactElement {
  const { active, connection, tab } = props
  const [addressed, dispatchAddressed] = useAddressedDraft()
  return (
    <div className={active ? 'flex min-h-0 flex-1 flex-col' : 'hidden'} data-testid="broker-tab-panel" data-active={active}>
      <AddressWorkspace
        key={targetAddress(connection.id, tab.topic)}
        {...props}
        panel={tab.panel}
        routedTopic={tab.topic}
        addressed={addressed}
        dispatchAddressed={dispatchAddressed}
      />
    </div>
  )
}
