// What the limited view's form asks for, without a page.
import type { BrokerRead, BrokerViewedMessage } from './brokerApi'
import { formatExact } from '../lib/exactJson'
import { wholeNumber } from './brokerLogic'

export type ViewMode = BrokerRead['kind']

export interface ViewFields {
  mode: ViewMode
  from: 'earliest' | 'latest'
  position: string
  ledger: string
  entry: string
  subscription: string
}

export const NEW_VIEW: ViewFields = {
  mode: 'examine',
  from: 'earliest',
  position: '1',
  ledger: '',
  entry: '',
  subscription: '',
}

export type ViewProblem = 'broker.view.badLedger' | 'broker.view.badPosition' | 'broker.view.badSubscription'

/** The read these fields describe, or what is wrong with them. */
export function viewRead(fields: ViewFields): { read: BrokerRead } | { problem: ViewProblem } {
  if (fields.mode === 'ledger_entry') {
    const ledger = wholeNumber(fields.ledger, 0)
    const entry = wholeNumber(fields.entry, 0)
    if (ledger === null || entry === null) return { problem: 'broker.view.badLedger' }
    return { read: { kind: 'ledger_entry', ledger_id: ledger, entry_id: entry } }
  }
  const position = wholeNumber(fields.position, 1)
  if (position === null) return { problem: 'broker.view.badPosition' }
  if (fields.mode === 'examine') return { read: { kind: 'examine', from: fields.from, position } }
  const subscription = fields.subscription.trim()
  if (subscription === '') return { problem: 'broker.view.badSubscription' }
  return { read: { kind: 'peek', subscription, position } }
}

/** A JSON body as the server wrote it, laid out to read, so a long number shows as it is and not as a browser rounds it. */
export function viewedBodyText(body: BrokerViewedMessage['body']): string {
  if (body.text === undefined) return JSON.stringify(body.value, null, 2)
  try {
    return formatExact(body.text)
  } catch {
    return body.text
  }
}

// "Open in Penguin" (src/workbench/openLink.ts): where one topic's view starts, set by a link and taken by that
// topic's view, once. Only the form is filled: nothing is read until the person presses Look.
let opened: { connectionId: string; topic: string; fields: ViewFields } | null = null
const openedListeners = new Set<() => void>()

/** The view's fields for a link's message id (`ledger:entry`) or position from earliest / latest. */
export function viewFieldsOfLink(link: { message?: string; position?: number; from?: 'earliest' | 'latest' }): ViewFields | null {
  if (link.message !== undefined) {
    const [ledger = '', entry = ''] = link.message.split(':')
    return { ...NEW_VIEW, mode: 'ledger_entry', ledger, entry }
  }
  if (link.position !== undefined) return { ...NEW_VIEW, mode: 'examine', from: link.from ?? NEW_VIEW.from, position: String(link.position) }
  return null
}

export function openViewAt(connectionId: string, topic: string, fields: ViewFields): void {
  opened = { connectionId, topic, fields }
  for (const listener of [...openedListeners]) listener()
}

export function takeOpenedView(connectionId: string, topic: string): ViewFields | null {
  if (opened === null || opened.connectionId !== connectionId || opened.topic !== topic) return null
  const { fields } = opened
  opened = null
  return fields
}

export function onOpenedView(listener: () => void): () => void {
  openedListeners.add(listener)
  return () => { openedListeners.delete(listener) }
}
