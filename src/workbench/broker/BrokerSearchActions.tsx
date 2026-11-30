import { useCallback, useReducer, useRef, useState, type ReactElement, type ReactNode } from 'react'
import { GitCompare, Pin } from 'lucide-react'

import { FormMessage, TEXT_BUTTON, useAction } from '../components/page'
import { brokerApi, type BrokerViewAnswer } from './brokerApi'
import { t } from '../lib/i18n'
import { ComparePanel } from './BrokerCompare'
import { partitionParent } from './brokerLogic'
import { BrokerSearch } from './BrokerSearch'
import { NO_COMPARE, compareReducer, type CompareEvent, type PinnedMessage } from './messageDiff'
import type { FoundRow } from './searchState'

/**
 * The search page with what acts on a found message: pin and compare are the workspace's (`compareReducer`,
 * `ComparePanel`). A stream carries no digest, so a pin reads the entry again by place, as the limited view
 * does: what is compared is what that view would show.
 */
export function BrokerSearchPage(props: { /** The Pulsar the page is inside: the search starts on it. */ connectionId?: string }): ReactElement {
  const [compare, dispatch] = useReducer(compareReducer, NO_COMPARE)
  const [place, setPlace] = useState<{ connectionId: string; topic: string } | null>(null)
  // Moves with each search, so a read asked for under the last one lands nowhere.
  const generation = useRef(0)
  const started = useCallback(() => {
    generation.current += 1
    dispatch({ type: 'unpinned' })
    setPlace(null)
  }, [])
  const readGone = useCallback(() => {
    generation.current += 1
    dispatch({ type: 'revoked' })
  }, [])
  const panel = compare.pinned !== null && place !== null && (
    <ComparePanel
      key={`${compare.pinned.entryId}:${compare.pinned.message.index}`}
      connectionId={place.connectionId}
      topic={place.topic}
      pinned={compare.pinned}
      against={compare.against}
      dispatch={dispatch}
      onRevoked={readGone}
    />
  )
  return (
    <BrokerSearch
      connectionId={props.connectionId}
      aboveResults={panel}
      onReadGone={readGone}
      onStarted={started}
      foundActions={(row, connectionId) => (
        <FoundActions
          row={row}
          connectionId={connectionId}
          pinned={compare.pinned}
          dispatch={dispatch}
          generation={generation}
          onPinned={() => setPlace({ connectionId, topic: topicOf(row.found.message.topic) })}
        />
      )}
    />
  )
}

/** A pin's comparison is with what was sent to the topic, not to the partition a message was read on. */
const topicOf = (partition: string): string => partitionParent(partition) ?? partition

const entryOf = (answer: BrokerViewAnswer): BrokerViewAnswer['entry'] =>
  answer.result === 'ENTRY' ? answer.entry : null

function FoundActions(props: {
  row: FoundRow
  connectionId: string
  pinned: PinnedMessage | null
  dispatch(event: CompareEvent): void
  generation: { readonly current: number }
  onPinned(): void
}): ReactNode {
  const { connectionId, dispatch, generation, onPinned, pinned } = props
  const { message } = props.row.found
  const index = message.batch_index ?? 0
  const entryId = `${message.ledger_id}:${message.entry_id}`
  const [unread, setUnread] = useState(false)
  // A read of this place, whichever button asked for it.
  const reading = useAction(async (use: (read: PinnedMessage) => void) => {
    const asked = generation.current
    const read = await brokerApi.viewMessages({}, {
      connection_id: connectionId,
      topic: message.topic,
      read: { kind: 'ledger_entry', ledger_id: message.ledger_id, entry_id: message.entry_id },
      reveal_opaque: false,
    })
    if (asked !== generation.current) return { ok: true as const, data: null }
    if (!read.ok) {
      if (read.status === 403) dispatch({ type: 'revoked' })
      return read
    }
    const entry = entryOf(read.data)
    const found = entry?.messages.find((one) => one.index === index)
    setUnread(found === undefined)
    if (entry !== null && entry !== undefined && found !== undefined) use({ entryId: entry.entry_id, message: found })
    return { ok: true as const, data: null }
  }, {})
  const isPinned = pinned !== null && pinned.entryId === entryId && pinned.message.index === index
  return (
    <>
      {isPinned
        ? <span className="text-xs font-medium leading-5 text-muted-foreground">{t('broker.compare.isPinned')}</span>
        : (
          <button
            type="button"
            className={TEXT_BUTTON}
            data-testid="broker-search-pin"
            disabled={reading.busy}
            onClick={() => void reading.run((read) => {
              dispatch({ type: 'pinned', pinned: read })
              onPinned()
            })}
          >
            <Pin />{t('broker.compare.pin')}
          </button>
        )}
      {pinned !== null && !isPinned && (
        <button
          type="button"
          className={TEXT_BUTTON}
          data-testid="broker-search-compare"
          disabled={reading.busy}
          onClick={() => void reading.run((read) => dispatch({
            type: 'compared',
            forPin: pinned,
            against: { kind: 'message', entryId: read.entryId, message: read.message },
          }))}
        >
          <GitCompare />{t('broker.compare.withPinned')}
        </button>
      )}
      {unread && <FormMessage error>{t('broker.search.pinUnread')}</FormMessage>}
      {reading.error !== null && <FormMessage error>{reading.error}</FormMessage>}
    </>
  )
}
