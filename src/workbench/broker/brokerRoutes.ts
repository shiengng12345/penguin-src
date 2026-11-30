// The Broker's addresses. `#broker` is the table of Pulsars and `#broker/topics/<connection>` is inside one;
// `#broker/topic/<connection>/<topic>[/state|/messages]` is a topic there. `#broker/pulsar/<connection>/<section>`
// is a part of its More area. Older addresses keep their meaning: `#broker/connections[/new|/<id>]`,
// `#broker/sends[/<id>]`, `#broker/search`.

export const BROKER_HASH = '#broker'
/** A part of a topic an address opens. An older `/send` tab lands on the same page with nothing opened. */
export type BrokerPanel = 'state' | 'messages'
/** What a Pulsar's More area holds besides its topic's own history. */
export const PULSAR_SECTIONS = ['sends', 'search', 'settings'] as const
export type PulsarSection = (typeof PULSAR_SECTIONS)[number]

export type BrokerRoute =
  | { page: 'pulsars' }
  | { page: 'add' }
  | { page: 'pulsar'; connectionId: string; topic?: string; panel?: BrokerPanel }
  | { page: 'more'; connectionId: string; section: PulsarSection }
  | { page: 'sends'; id?: string }
  | { page: 'search' }

/** A part of an address as written: a malformed escape stays as it is, never throws. */
function decodePart(part: string): string {
  try { return decodeURIComponent(part) } catch { return part }
}

/** The path under the Broker, or null for another route. */
export function parseBrokerHash(hash: string): string[] | null {
  if (hash !== BROKER_HASH && !hash.startsWith(`${BROKER_HASH}/`) && !hash.startsWith(`${BROKER_HASH}?`)) return null
  const rest = hash.slice(BROKER_HASH.length + 1)
  return (rest.split('?')[0] ?? '').split('/').filter((part) => part !== '').map(decodePart)
}

export function brokerHref(...path: string[]): string {
  return [BROKER_HASH, ...path.map(encodeURIComponent)].join('/')
}

export const topicHref = (connectionId: string, topic: string, panel?: BrokerPanel): string =>
  panel === undefined ? brokerHref('topic', connectionId, topic) : brokerHref('topic', connectionId, topic, panel)

/** The table of Pulsars: every one is on this machine. */
export const pulsarsHref = (): string => BROKER_HASH

export const addPulsarHref = (): string => brokerHref('connections', 'new')

export const connectionHref = (connectionId: string): string => brokerHref('topics', connectionId)

export const pulsarMoreHref = (connectionId: string, section: PulsarSection): string =>
  brokerHref('pulsar', connectionId, section)

const isSection = (text: string | undefined): text is PulsarSection =>
  (PULSAR_SECTIONS as readonly (string | undefined)[]).includes(text)

/** An unknown path lands on the table, a page that always says something. */
export function brokerRoute(path: string[]): BrokerRoute {
  const [page, first, second, third] = path
  if (page === 'sends') return { page, id: first }
  if (page === 'connections' && first === 'new') return { page: 'add' }
  if (page === 'connections' && first !== undefined) return { page: 'more', connectionId: first, section: 'settings' }
  if (page === 'search') return { page }
  if (page === 'pulsar' && first !== undefined && isSection(second)) {
    return { page: 'more', connectionId: first, section: second }
  }
  if (page === 'topics' && first !== undefined) return { page: 'pulsar', connectionId: first }
  if (page === 'topic' && first !== undefined) {
    const panel = third === 'state' || third === 'messages' ? third : undefined
    return { page: 'pulsar', connectionId: first, topic: second, panel }
  }
  return { page: 'pulsars' }
}
