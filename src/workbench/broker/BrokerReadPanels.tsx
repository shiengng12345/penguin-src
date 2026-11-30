import { useState, type ReactElement } from 'react'

import { InfoNote, SwitchRow, TEXT_BUTTON, useEntity, type EntityState } from '../components/page'
import { brokerApi, OPEN_CONFIRM, type BrokerTopicState } from './brokerApi'
import { t } from '../lib/i18n'
import type { BrokerLiveMessage } from './brokerTypes'
import type { BrokerConnectionChoice } from './brokerLogic'
import { BrokerLiveList } from './BrokerLiveList'
import { BrokerMessages } from './BrokerMessages'
import { BrokerProblem, NeedsAdmin } from './BrokerParts'
import { BrokerStatusBar, BrokerTopicDetails } from './BrokerTopicDetails'

export type ObserveView = 'live' | 'browse' | 'state'

/** Looking at a topic. Nothing here consumes or changes it, and each view reads only when it shows. */
export function BrokerReadPanels(props: {
  connection: BrokerConnectionChoice
  topic: string
  /** Starts a new message from one that came in. */
  onBuild?: (message: BrokerLiveMessage) => void
  view: ObserveView
  /** Moves when a send at this address settles, so the numbers shown include it. */
  sendsSettled: number
  onReadRevoked(): void
}): ReactElement {
  const { connection, topic, view } = props
  const [state, reload, confirm] = useTopicState(connection.id, topic, view === 'state' && connection.adminReads, props.sendsSettled)
  return (
    <div className="flex min-w-0 flex-col gap-3" data-testid="broker-read-panels">
      {view !== 'state' && (
        <div className="flex flex-col border-y border-border" data-testid="broker-dead-letter">
          {/* A plain topic's dead-letter topic has no fixed name: nothing here knows it. */}
          <SwitchRow
            label={t('broker.deadLetter.title')}
            help={t('broker.deadLetter.unknown')}
            checked={false}
            disabled
            onChange={() => undefined}
          />
          {/* Naming the dead-letter topic is a catalog link, not part of Penguin. Its line (18 px and its 8 px foot)
              keeps its place, empty, so what follows sits where the layout puts it. */}
          <div aria-hidden="true" className="h-[26px] shrink-0" data-testid="broker-dead-letter-reserved" />
        </div>
      )}
      {view === 'state' && !connection.adminReads && <NeedsAdmin kind="state" />}
      {view === 'state' && connection.adminReads && (
        <>
          <StatusSection state={state} onReload={reload} onConfirm={confirm} />
          {state.state === 'found' && (
            <div data-testid="broker-state-panel"><BrokerTopicDetails connectionId={connection.id} state={state.row} /></div>
          )}
        </>
      )}
      {/* Keyed by the topic: nothing from one stream stays under another. */}
      {view === 'live' && (
        <BrokerLiveList
          key={topic}
          connection={connection}
          topic={topic}
          onBuild={props.onBuild}
        />
      )}
      {view === 'browse' && !connection.adminReads && <NeedsAdmin kind="browse" />}
      {view === 'browse' && connection.adminReads && (
        <div data-testid="broker-messages-panel" className="flex min-w-0 flex-col gap-3">
          <BrokerMessages connectionId={connection.id} topic={topic} onRevoked={props.onReadRevoked} />
        </div>
      )}
    </div>
  )
}

/**
 * The topic's state, read only while the State view shows (Invariant 9: the read opens the topic in this session
 * first). When the open rule asks first, nothing is read until the person says so.
 */
function useTopicState(connectionId: string, topic: string, allowed: boolean, sendsSettled: number) {
  const [confirmed, setConfirmed] = useState(false)
  const [state, reload] = useEntity<BrokerTopicState>(async (signal) => {
    if (!allowed) return { state: 'missing' }
    const result = await brokerApi.topicState({ signal }, { connection_id: connectionId, topic }, confirmed)
    if (result.ok) return { state: 'found', row: result.data }
    if (result.status === 404) return { state: 'missing' }
    return { state: 'error', message: result.message, details: { ...result.details, code: result.code } }
  }, `${connectionId}:${topic}:${allowed}:${confirmed}`, sendsSettled)
  return [state, reload, () => setConfirmed(true)] as const
}

/** The open rule's question, asked before the first read of an idle topic. */
export function OpenConfirm(props: { onConfirm(): void }): ReactElement {
  return (
    <div className="flex flex-col items-start gap-2" data-testid="broker-open-confirm">
      <InfoNote>{t('broker.open.confirm')}</InfoNote>
      <button type="button" className={TEXT_BUTTON} onClick={props.onConfirm}>{t('broker.open.confirmAction')}</button>
    </div>
  )
}

function StatusSection(props: {
  state: EntityState<BrokerTopicState>
  onReload(): void
  onConfirm(): void
}): ReactElement {
  const { state } = props
  switch (state.state) {
    case 'loading':
      return (
        <p role="status" className="text-[13px] text-muted-foreground">{t('common.loading')}</p>
      )
    case 'missing':
      return (
        <p role="status" data-testid="broker-topic-absent" className="pg-card p-3 text-sm text-muted-foreground">
          {t('broker.state.missing')}
        </p>
      )
    case 'error':
      if (state.details?.code === OPEN_CONFIRM) return <OpenConfirm onConfirm={props.onConfirm} />
      return <BrokerProblem message={state.message} details={state.details} onRetry={props.onReload} />
    case 'found':
      return <BrokerStatusBar state={state.row} onReload={props.onReload} />
  }
}
