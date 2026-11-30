import { useAddressedTarget } from './useAddressedTarget'
import { BrokerWorkspaceCentre } from './BrokerWorkspaceCentre'
import { BrokerWorkspaceObserve } from './BrokerWorkspaceObserve'
import { useContext, useEffect, useRef, useState, type Dispatch, type ReactElement } from 'react'

import { t } from '../lib/i18n'
import { type AddressedDraft, type AddressedEvent } from './addressedDraft'
import { sends, type BrokerConnectionChoice } from './brokerLogic'
import { type ObserveView } from './BrokerReadPanels'
import { BrokerTargets } from './BrokerTargets'
import { type BrokerTab } from './brokerTabs'
import { type BrokerPanel, type PulsarSection } from './brokerRoutes'
import { BrokerAddressBar } from './BrokerTargetBar'
import { type LoadedNamespaces } from './brokerTopics'
import { WorkbenchFrame, WorkbenchPanelHead } from '../features/workbench/WorkbenchFrame'
import { ResizablePanels } from '../features/workbench/ui'
import { go } from '../components/page'
import { topicRef } from './brokerApi'
import { topicHref } from './brokerRoutes'
import { openViewAt, viewFieldsOfLink } from './messageView'
import { BrokerQueue, findAt, queueTopicOf } from './queue/BrokerQueue'
import { BrokerShown } from './queue/brokerShown'
import { loadMainView, saveMainView, TopicMain, type TopicMainView } from './queue/TopicMain'
import { sendNotes } from './BrokerWorkspaceObserve'
import { flowAt } from './sendFlows'
import { targetAddress } from './targetAddress'
import { currentPlatform, isMacPlatform, resolveShortcut } from '../client/clientShortcuts'
import { type SendFlows, type SendFlowsEvent } from './sendFlows'

export interface WorkspaceProps {
  connectionId: string
  topic?: string
  panel?: BrokerPanel
  /** A part of the More area, in place of the topic and its message. */
  section?: PulsarSection
  flows: SendFlows
  dispatchFlows: Dispatch<SendFlowsEvent>
  ledgerSeen: readonly string[]
}

export interface ConnectedProps extends WorkspaceProps {
  connection: BrokerConnectionChoice
  /** Under 768 px the left panel opens as a dialog. */
  leftOpen: boolean
  onLeftOpen(open: boolean): void
}

export interface TabPanelProps extends ConnectedProps {
  tab: BrokerTab
  active: boolean
  listing: LoadedNamespaces
  onAddress(tabId: string, address: string): void
  /** Addresses other open tabs write to: their sends show there, not here. */
  otherAddresses: readonly string[]
  openElsewhere(topic: string): boolean
}

export interface AddressWorkspaceProps extends TabPanelProps {
  routedTopic: string
  addressed: AddressedDraft
  dispatchAddressed: Dispatch<AddressedEvent>
}

/** Which parts of the workspace show, for the topic in the box and the one in the address. */
export interface WorkspaceParts {
  /** A message is written for a topic, so a person chooses one first. */
  composer: boolean
  /** The read panels are for the topic the address names. */
  readPanels: boolean
}

export const workspaceParts = (typedTopic: string, routedTopic: string): WorkspaceParts =>
  ({ composer: typedTopic !== '', readPanels: routedTopic !== '' })

const QUEUE_VIEW_EVENT = 'pg-broker-queue-view'

/** "Open in Penguin" from a queue tool: the topic at `address` opens on its queue view, also where it already shows. */
export function showQueueView(address: string): void {
  saveMainView('queue')
  window.dispatchEvent(new CustomEvent<string>(QUEUE_VIEW_EVENT, { detail: address }))
}

/** The workspace at one address: the frame, and what fills it. What is typed in the box belongs to this address and is gone with it. */
export function AddressWorkspace(props: AddressWorkspaceProps): ReactElement {
  const { active, connection, listing, routedTopic } = props
  const { topicText, topic, address, goTo, typeTopic, pickTarget, buildFrom } = useAddressedTarget(props)
  const composerPlace = useRef<HTMLDivElement>(null)
  const [sendPlace, setSendPlace] = useState<HTMLElement | null>(null)
  const [view, setView] = useState<ObserveView>(viewOfPanel(props.panel))
  useEffect(() => setView(viewOfPanel(props.panel)), [props.panel])
  useSendShortcut(active, sendPlace)
  const parts = workspaceParts(topic, routedTopic)
  const moduleShown = useContext(BrokerShown)
  // A topic opens on its queue view; an address that names a panel (state, messages) opens the panels as before.
  const [mainView, setMainView] = useState<TopicMainView>(() => (props.panel === undefined ? loadMainView() : 'split'))
  useEffect(() => { if (props.panel !== undefined) setMainView('split') }, [props.panel])
  const pickMain = (view: TopicMainView): void => {
    saveMainView(view)
    // 队列 at the partition 在消息里找 opened goes back to the queue it came from, with its tickets.
    const queueTopic = view === 'queue' ? queueTopicOf(connection.id, routedTopic) : routedTopic
    if (queueTopic !== routedTopic) { go(topicHref(connection.id, queueTopic)); return }
    setMainView(view)
    if (view === 'queue' && props.panel !== undefined) go(topicHref(connection.id, routedTopic))
  }
  // The queue view needs the topic's numbers (an admin address) and a persistent topic (a non-persistent one keeps no backlog).
  const queueable = routedTopic !== '' && connection.adminReads && topicRef(routedTopic)?.persistent === true
  const routedAddress = targetAddress(connection.id, routedTopic)
  useEffect(() => {
    const show = (event: Event): void => { if ((event as CustomEvent<string>).detail === routedAddress) setMainView('queue') }
    window.addEventListener(QUEUE_VIEW_EVENT, show)
    return () => window.removeEventListener(QUEUE_VIEW_EVENT, show)
  }, [routedAddress])
  const centre = <BrokerWorkspaceCentre {...props} topic={topic} address={address} parts={parts} sendPlace={sendPlace} composerPlace={composerPlace} />
  const right = <BrokerWorkspaceObserve {...props} topic={topic} address={address} parts={parts} view={view} onView={setView} buildFrom={buildFrom} />
  // The queue view's notes are the shown topic's, beside its tickets: a send to another topic typed in the box shows
  // there as one sent elsewhere, with that topic named.
  const notes = sendNotes(props, routedAddress)
  const main = queueable ? (
    <TopicMain
      view={mainView}
      onView={pickMain}
      queue={(
        <BrokerQueue
          key={routedAddress}
          connection={connection}
          topic={routedTopic}
          shown={active && moduleShown}
          flow={flowAt(props.flows, routedAddress)}
          sendPlace={sendPlace}
          composer={centre}
          notes={<>{notes.outcome}{notes.elsewhere}</>}
          resendable={address === routedAddress && sends(connection)}
          onFindMessage={(position, partition) => {
            // A partitioned topic's message is read at its partition: the parent only answers with the list of them.
            const at = findAt(connection.id, routedTopic, partition)
            const fields = viewFieldsOfLink({ message: position })
            if (fields !== null) openViewAt(connection.id, at, fields)
            setMainView('split')
            go(topicHref(connection.id, at, 'messages'))
          }}
        />
      )}
      split={<ResizablePanels label={t('page.resizePanes')} left={centre} right={right} defaultRatio={0.45} minRatio={0.25} maxRatio={0.75} minLeftPx={340} minRightPx={300} />}
    />
  ) : undefined
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="broker-workspace">
      <WorkbenchFrame
        strip={null}
        leftLabel={t('broker.targets.title')}
        leftResizeLabel={t('broker.targets.resize')}
        leftOpen={props.leftOpen}
        leftOpenHead={<WorkbenchPanelHead title={t('broker.targets.title')} onClose={() => props.onLeftOpen(false)} />}
        left={(
          <BrokerTargets
            connectionId={connection.id}
            adminReads={connection.adminReads}
            defaultNamespace={connection.defaultNamespace}
            listing={listing}
            selected={topic}
            onPick={(to) => {
              props.onLeftOpen(false)
              pickTarget(to)
              if (to !== routedTopic) goTo(connection.id, to)
            }}
          />
        )}
        address={(
          <BrokerAddressBar
            topicText={topicText}
            onTopicText={typeTopic}
            onTopicEntered={() => { if (topic !== routedTopic) goTo(connection.id, topic) }}
            sendPlace={setSendPlace}
          />
        )}
        centre={centre}
        splitLabel={t('page.resizePanes')}
        right={right}
        // No topic yet: the 「先选一个主题」 page takes the whole width (beside the observe pane it was cut off).
        main={topic === '' ? centre : main}
      />
    </div>
  )
}

const viewOfPanel = (panel: BrokerPanel | undefined): ObserveView =>
  panel === 'state' ? 'state' : panel === 'messages' ? 'browse' : 'live'

/** The Client's own shortcut, for the tab on show: a press on the button, so what disables it holds. */
function useSendShortcut(active: boolean, sendPlace: HTMLElement | null): void {
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (!active) return
      if (resolveShortcut(event, isMacPlatform(currentPlatform())) !== 'send') return
      const submit = sendPlace?.querySelector('button')
      if (!submit || submit.disabled) return
      event.preventDefault()
      submit.click()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [active, sendPlace])
}
