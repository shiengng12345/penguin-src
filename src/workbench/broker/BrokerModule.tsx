import { useEffect, useMemo, useReducer, useState, type Dispatch, type ReactElement } from 'react'
import { ArrowLeft } from 'lucide-react'

import { notify, PageSurfaceContext, ProductShell, type PageSurface } from '../components/page'
import { useOpenTarget } from '../openLink'
import { brokerApi } from './brokerApi'
import { openViewAt, viewFieldsOfLink } from './messageView'
import { t } from '../lib/i18n'
import { newIdempotencyKey } from '../lib/idempotencyKey'
import { BrokerAddPulsar } from './BrokerAddPulsar'
import { BrokerPulsar } from './BrokerPulsar'
import { BrokerPulsars } from './BrokerPulsars'
import { BROKER_HASH, brokerRoute, connectionHref, parseBrokerHash, topicHref, type BrokerRoute } from './brokerRoutes'
import { BrokerSearchPage } from './BrokerSearchActions'
import { BrokerSends } from './BrokerSends'
import { BrokerSendsNotice } from './BrokerSendsNotice'
import {
  flowsAwaitingLedger, flowsUnsettled, sendFlowsReducer, startSendFlows, type SendFlows, type SendFlowsEvent,
} from './sendFlows'
import { useUndecidedSends } from './useUndecidedSends'
import { BrokerShown } from './queue/brokerShown'
import { showQueueView } from './BrokerAddressWorkspace'
import { targetAddress } from './targetAddress'

/** The Pulsars page and a Pulsar's own pages draw their own head; older addresses keep a title row, with the way back. */
function listTitle(route: BrokerRoute): string | null {
  if (route.page === 'search') return t('broker.nav.search')
  if (route.page === 'sends' && route.id === undefined) return t('broker.nav.sends')
  return null
}

/** The address the Broker shows: `#broker…` while it is the module on show, else the table. */
function useBrokerPath(active: boolean): string[] {
  const [hash, setHash] = useState(() => (typeof window === 'undefined' ? '' : window.location.hash))
  useEffect(() => {
    const read = (): void => setHash(window.location.hash)
    window.addEventListener('hashchange', read)
    return () => window.removeEventListener('hashchange', read)
  }, [])
  return useMemo(() => (active ? parseBrokerHash(hash) : null) ?? [], [active, hash])
}

/** `#broker…`: every Pulsar, and inside one, send to a topic and look at it. Nothing here consumes or changes a topic. */
export function BrokerModule(props: { active?: boolean }): ReactElement {
  useOpenTarget(['broker'], openBrokerLink)
  const active = props.active ?? true
  return <BrokerShown.Provider value={active}><BrokerPages path={useBrokerPath(active)} /></BrokerShown.Provider>
}

/** "Open in Penguin": the Pulsar, its topic and where the message view starts. Goes there only; reads nothing new. */
function openBrokerLink(target: { connection: string; topic?: string; message?: string; position?: number; from?: 'earliest' | 'latest'; view?: 'queue' }): void {
  void brokerApi.getConnection({}, target.connection).then((found) => {
    if (!found.ok || found.data.status === 'ARCHIVED') {
      notify('error', t('broker.open.unknownPulsar', { id: target.connection }))
      return
    }
    const at = target.topic === undefined ? null : viewFieldsOfLink(target)
    if (target.topic !== undefined && at !== null) openViewAt(target.connection, target.topic, at)
    if (target.topic !== undefined && target.view === 'queue') showQueueView(targetAddress(target.connection, target.topic))
    window.location.hash = target.topic === undefined ? connectionHref(target.connection) : topicHref(target.connection, target.topic, at === null ? undefined : 'messages')
  })
}

export function BrokerPages(props: { path: string[] }): ReactElement {
  const route = brokerRoute(props.path)
  const [count, setCount] = useState<number | null>(null)
  const [actions, setActions] = useState<HTMLElement | null>(null)
  const surface = useMemo<PageSurface>(() => ({ kind: 'page', count, setCount, actions }), [count, actions])
  // Only what the ledger cannot say yet lives here: a send on its way, or with no answer. Everything else
  // is read back from the ledger, so a reload, another module or another tab loses nothing.
  const [flows, dispatchFlows] = useReducer(sendFlowsReducer, undefined, () => startSendFlows(newIdempotencyKey()))
  const title = listTitle(route)
  // Inside a Pulsar it is one page whatever topic it is on: a typed topic is not a route change to fade for.
  const routeKey = route.page === 'pulsar' ? `pulsar:${route.connectionId}` : props.path.slice(0, 3).join('/')
  const label = t('broker.title')
  // Penguin has no rights to hold the ledger back: it is read on every Broker page.
  const undecided = useUndecidedSends(true, `${routeKey}:${flows.settled}`)
  return (
    <ProductShell label={label} titleId="broker-module-title" testId="broker-module" routeKey={routeKey}>
      <main className="relative flex min-h-0 min-w-0 flex-1 flex-col" aria-label={label}>
        <BrokerSendsNotice
          undecided={undecided}
          // Inside a Pulsar what is on its way shows whole, in its cards.
          unsettled={route.page === 'pulsar'
            ? flowsAwaitingLedger(flows, undecided.seen)
            : flowsUnsettled(flows, undecided.seen)}
        />
        {title !== null && (
          <div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2 px-4 pb-3 pt-2">
            <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-3">
              {route.page !== 'pulsars' && (
                <a className="inline-flex items-center gap-1 self-center text-[13px] text-muted-foreground no-underline hover:text-foreground" href={BROKER_HASH}>
                  <ArrowLeft className="h-4 w-4" aria-hidden="true" />{t('broker.pulsar.title')}
                </a>
              )}
              <h2 className="text-xl font-semibold leading-7">{title}</h2>
              {count !== null && (
                <span
                  className="text-xl font-medium tabular-nums text-muted-foreground"
                  aria-label={t('kit.inList', { count })}
                >
                  {count}
                </span>
              )}
            </div>
            <div
              ref={setActions}
              className="flex shrink-0 items-center gap-2 empty:hidden"
              data-testid="broker-page-actions"
            />
            <div aria-hidden="true" className="pg-band w-[calc(100%+2rem)]" />
          </div>
        )}
        <PageSurfaceContext.Provider value={surface}>
          <div className="flex min-h-0 flex-1 flex-col">
            <BrokerRoutePage
              route={route}
              flows={flows}
              dispatchFlows={dispatchFlows}
              ledgerSeen={undecided.seen}
            />
          </div>
        </PageSurfaceContext.Provider>
      </main>
    </ProductShell>
  )
}

function BrokerRoutePage(props: {
  route: BrokerRoute
  flows: SendFlows
  dispatchFlows: Dispatch<SendFlowsEvent>
  ledgerSeen: readonly string[]
}): ReactElement {
  const { dispatchFlows, flows, ledgerSeen, route } = props
  switch (route.page) {
    case 'pulsars': return <BrokerPulsars />
    case 'add': return <BrokerAddPulsar />
    case 'pulsar':
    case 'more':
      return (
        <BrokerPulsar
          key={route.connectionId}
          connectionId={route.connectionId}
          topic={route.page === 'pulsar' ? route.topic : undefined}
          panel={route.page === 'pulsar' ? route.panel : undefined}
          section={route.page === 'more' ? route.section : undefined}
          flows={flows}
          dispatchFlows={dispatchFlows}
          ledgerSeen={ledgerSeen}
        />
      )
    case 'search': return <BrokerSearchPage />
    case 'sends': return <BrokerSends id={route.id} flows={flows} dispatchFlows={dispatchFlows} />
  }
}
