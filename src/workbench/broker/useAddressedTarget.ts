import { useEffect, useState } from 'react'

import { go, notify } from '../components/page'
import type { BrokerLiveMessage } from './brokerTypes'
import { t } from '../lib/i18n'
import type { AddressWorkspaceProps } from './BrokerAddressWorkspace'
import { connectionHref, topicHref } from './brokerRoutes'
import { templateOfLive } from './liveTemplate'
import { targetAddress } from './targetAddress'

/** What the address is, and how it moves: the box, the draft that follows it, and a message that came in. */
export function useAddressedTarget(props: AddressWorkspaceProps) {
  const { connection, dispatchAddressed, routedTopic, tab, onAddress, openElsewhere } = props
  const [typedTopic, setTypedTopic] = useState<string | null>(null)
  const topicText = typedTopic ?? routedTopic
  const topic = topicText.trim()
  const address = targetAddress(connection.id, topic)
  useEffect(() => onAddress(tab.id, address), [onAddress, tab.id, address])
  const goTo = (connectionId: string, to: string): void =>
    go(to === '' ? connectionHref(connectionId) : topicHref(connectionId, to))
  const moveDraft = (to: string): void => dispatchAddressed({ type: 'moved', from: address, to })
  const typeTopic = (text: string): void => {
    setTypedTopic(text)
    moveDraft(targetAddress(connection.id, text.trim()))
  }
  const pickTarget = (to: string): void => {
    // Already open in a tab of its own: that tab, with what it holds.
    if (openElsewhere(to)) return goTo(connection.id, to)
    const picked = targetAddress(connection.id, to)
    setTypedTopic(to)
    moveDraft(picked)
    // Picked on purpose: the body starts again, and the rest of the message stays.
    dispatchAddressed({ type: 'edited', at: picked, event: { type: 'restarted' } })
    goTo(connection.id, to)
  }
  // A message that came in on the topic on show: the box follows it there, and what it starts can be sent there.
  const buildFrom = (message: BrokerLiveMessage): void => {
    const event = templateOfLive(message)
    if (event === null) {
      notify('info', t('broker.live.noTemplate'))
      return
    }
    const at = targetAddress(connection.id, routedTopic)
    setTypedTopic(routedTopic)
    moveDraft(at)
    dispatchAddressed({ type: 'edited', at, event: { ...event, readFrom: at } })
    notify('success', t('broker.live.built'))
  }
  return { topicText, topic, address, goTo, typeTopic, pickTarget, buildFrom }
}
