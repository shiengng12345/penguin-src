// One live session, from the press to the end, without a page. Like a send's flow, it moves only on what the
// stream said. It always ends in something that can be said in words: no state here waits for ever. Message
// frames do not come through here, they go to the feed: a flood must not render the page.
import type {
  BrokerLiveClosing, BrokerLiveGap, BrokerLiveOpened, BrokerLiveSkipped, BrokerLiveStats,
} from './brokerTypes'

export type LiveEnding =
  /** The server said why: the session's last frame. */
  | { kind: 'closing'; closing: BrokerLiveClosing }
  /** It stopped with no last frame: the network, a server gone, or a page that read too slowly for it. */
  | { kind: 'lost' }
  /** It could not be understood, so nothing further can be believed. */
  | { kind: 'malformed' }
  | { kind: 'refused'; status: number; code: string; message: string; details?: Record<string, unknown> }
  /** The person pressed Stop. */
  | { kind: 'stopped' }

export type LiveNotice = { kind: 'gap'; gap: BrokerLiveGap } | { kind: 'skipped'; skipped: BrokerLiveSkipped }

export interface LiveSession {
  phase: 'idle' | 'opening' | 'open' | 'ended'
  opened: BrokerLiveOpened | null
  stats: BrokerLiveStats | null
  /** The latest few things missed. The counts in `stats` hold them all. */
  notices: readonly LiveNotice[]
  ending: LiveEnding | null
  /** How many times the page has tried again since the person last pressed Start. */
  retries: number
}

export type LiveEvent =
  | { type: 'opening'; retries: number }
  | { type: 'opened'; opened: BrokerLiveOpened }
  | { type: 'stats'; stats: BrokerLiveStats }
  | { type: 'gap'; gap: BrokerLiveGap }
  | { type: 'skipped'; skipped: BrokerLiveSkipped }
  | { type: 'ended'; ending: LiveEnding }
  /** The person pressed Stop: it says so whatever came before, and nothing tries again. */
  | { type: 'stopped' }

export const IDLE_SESSION: LiveSession = {
  phase: 'idle', opened: null, stats: null, notices: [], ending: null, retries: 0,
}

const MOST_NOTICES = 5

const withNotice = (notices: readonly LiveNotice[], notice: LiveNotice): readonly LiveNotice[] =>
  [...notices, notice].slice(-MOST_NOTICES)

/** Trying again starts from the latest message, so what went by is a gap, and the page says so. */
const RECONNECTED: LiveNotice = { kind: 'gap', gap: { reason: 'RECONNECTED', topic: null, dropped: 0, class: null } }

export function liveSessionReducer(session: LiveSession, event: LiveEvent): LiveSession {
  switch (event.type) {
    case 'opening': return {
      ...session,
      phase: 'opening',
      ending: null,
      retries: event.retries,
      notices: event.retries > 0 ? withNotice(session.notices, RECONNECTED) : [],
      stats: event.retries > 0 ? session.stats : null,
    }
    case 'opened': return { ...session, phase: 'open', opened: event.opened }
    case 'stats': return { ...session, stats: event.stats }
    case 'gap': return { ...session, notices: withNotice(session.notices, { kind: 'gap', gap: event.gap }) }
    case 'skipped':
      return { ...session, notices: withNotice(session.notices, { kind: 'skipped', skipped: event.skipped }) }
    // The first word on how it ended stands: a Stop after a closing frame did not end it.
    case 'ended': return session.phase === 'ended' ? session : { ...session, phase: 'ended', ending: event.ending }
    case 'stopped': return { ...session, phase: 'ended', ending: { kind: 'stopped' } }
  }
}

const MOST_RETRIES = 3
const FIRST_RETRY_MS = 1000

/** How long until the page tries again by itself; null when it should not. Rights and limits are no thing to retry. */
export function retryDelay(session: LiveSession): number | null {
  if (session.phase !== 'ended' || session.retries >= MOST_RETRIES) return null
  const { ending } = session
  const passing = ending?.kind === 'lost' || (ending?.kind === 'closing' && ending.closing.reason === 'SERVER_CLOSING')
  return passing ? FIRST_RETRY_MS * 2 ** session.retries : null
}
