import { useCallback, useState, useSyncExternalStore, type ReactElement } from 'react'
import { Pause, Play, Radio, Square } from 'lucide-react'

import { InfoNote, TEXT_BUTTON } from '../components/page'
import { formatNumber, t, tOr } from '../lib/i18n'
import type { BrokerLiveMessage } from './brokerTypes'
import { BrokerLiveEnd } from './BrokerLiveEnd'
import { BrokerLiveRow } from './BrokerLiveRow'
import type { BrokerConnectionChoice } from './brokerLogic'
import { fullTime } from './BrokerParts'
import type { LiveNotice, LiveSession } from './liveSession'
import { templateOfLive } from './liveTemplate'
import { useLiveSession, type LiveRow } from './useLiveSession'

const noticeWords = (notice: LiveNotice): string => {
  if (notice.kind === 'skipped') {
    const { limit, reason, topic } = notice.skipped
    return t('broker.live.skipped', { topic, reason: tOr(`broker.live.skip.${reason}`, reason), limit: limit ?? '-' })
  }
  const { dropped, reason } = notice.gap
  return reason === 'RECONNECTED' ? t('broker.live.gapReconnected') : t('broker.live.gapDropped', { dropped })
}

function LiveFacts(props: { session: LiveSession; pausedAt: number | null; missed: number }): ReactElement | null {
  const { opened, phase, stats } = props.session
  const facts: string[] = []
  if (stats !== null) {
    facts.push(
      t('broker.live.rate', { rate: formatNumber(stats.received_per_second) }),
      t('broker.live.received', { count: formatNumber(stats.received) }),
      t('broker.live.dropped', { count: formatNumber(stats.dropped) }),
    )
    if (stats.skipped > 0) facts.push(t('broker.live.skippedCount', { count: formatNumber(stats.skipped) }))
    if (stats.gaps > 0) facts.push(t('broker.live.gaps', { count: formatNumber(stats.gaps) }))
  }
  // The limits are of a session that is running: after it, they would only read like a promise.
  if (opened !== null && phase === 'open') {
    facts.push(
      t('broker.live.until', { time: fullTime(opened.ends_at_ms) }),
      t('broker.live.limit', { count: formatNumber(opened.messages_per_second) }),
    )
  }
  if (props.missed > 0) facts.push(t('broker.live.missedHere', { count: formatNumber(props.missed) }))
  if (props.pausedAt !== null && stats !== null) {
    facts.push(t('broker.live.pausedSince', { count: formatNumber(Math.max(0, stats.sent - props.pausedAt)) }))
  }
  if (facts.length === 0) return null
  return (
    <p data-testid="broker-live-facts" className="text-xs leading-[18px] text-muted-foreground">{facts.join(' · ')}</p>
  )
}

/** What the session is doing, in words: the same thing the track shows, for someone who has no track. */
function statusOf(session: LiveSession, retrying: boolean): string {
  if (retrying) return t('broker.live.retrying')
  switch (session.phase) {
    case 'idle': return t('broker.live.idle')
    case 'opening': return t('broker.live.opening')
    case 'open': return session.stats !== null && session.stats.received_per_second > 0
      ? t('broker.live.arriving')
      : t('broker.live.waiting')
    case 'ended': return t('broker.live.ended')
  }
}

/** Watching a topic as messages arrive, from now on. Nothing starts until a person presses Start; leaving ends it. */
export function BrokerLiveList(props: {
  connection: BrokerConnectionChoice
  topic: string
  onBuild?: (message: BrokerLiveMessage) => void
}): ReactElement {
  const { connection, onBuild, topic } = props
  const live = useLiveSession(connection.id, topic)
  const { feed, retrying, session } = live
  const messages = useSyncExternalStore(feed.subscribe, feed.snapshot, feed.snapshot)
  // Paused, the list stands still for reading while the stream goes on. What it holds is a copy of a moment.
  const [paused, setPaused] = useState<{ rows: readonly LiveRow[]; sent: number } | null>(null)
  const pause = (): void => setPaused({ rows: messages, sent: session.stats?.sent ?? 0 })
  const running = session.phase === 'open' || session.phase === 'opening' || retrying
  const start = (): void => {
    setPaused(null)
    live.start()
  }
  const canStartFrom = useCallback((message: BrokerLiveMessage) => templateOfLive(message) !== null, [])
  const rows = paused?.rows ?? messages
  return (
    <section className="pg-card flex flex-col" aria-label={t('broker.live.title')} data-testid="broker-live">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-3 py-2">
        <span className="flex min-w-0 items-center gap-2 text-sm font-medium leading-5">
          <Radio className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          {t('broker.live.title')}
        </span>
        {(
            <span className="flex flex-wrap items-center gap-2">
              {session.phase === 'open' && (
                <button
                  type="button"
                  data-testid="broker-live-pause"
                  aria-pressed={paused !== null}
                  className={TEXT_BUTTON}
                  onClick={paused === null ? pause : () => setPaused(null)}
                >
                  {paused === null ? <Pause /> : <Play />}
                  {paused === null ? t('broker.live.pause') : t('broker.live.resume')}
                </button>
              )}
              {running
                ? (
                  <button type="button" data-testid="broker-live-stop" className={TEXT_BUTTON} onClick={live.stop}>
                    <Square />{t('broker.live.stop')}
                  </button>
                )
                : (
                  <button type="button" data-testid="broker-live-start" className={TEXT_BUTTON} onClick={start}>
                    <Play />{session.phase === 'idle' ? t('broker.live.start') : t('broker.live.startAgain')}
                  </button>
                )}
            </span>
          )}
      </div>
      {(
        <div className="flex flex-col gap-1.5 px-3 pb-2.5">
          {/* A sentence, not a badge: it has to wrap on a phone. */}
          <p
            data-testid="broker-live-state"
            data-phase={session.phase}
            role="status"
            className={`text-xs leading-[18px] ${session.phase === 'open' ? 'text-success' : 'text-muted-foreground'}`}
          >
            {statusOf(session, retrying)}
          </p>
          <LiveFacts session={session} pausedAt={paused?.sent ?? null} missed={feed.missed()} />
          {session.opened?.bodies === false && (
            <div data-testid="broker-live-no-bodies"><InfoNote>{t('broker.live.noBodies')}</InfoNote></div>
          )}
          {session.notices.map((notice, index) => (
            <p key={index} data-testid="broker-live-notice" className="text-xs leading-[18px] text-warning">
              {noticeWords(notice)}
            </p>
          ))}
          {session.ending !== null && (
            <div data-testid="broker-live-end">
              <BrokerLiveEnd ending={session.ending} />
            </div>
          )}
        </div>
      )}
      {rows.length > 0 && (
        <ol className="max-h-80 list-none overflow-y-auto border-t border-border p-0" data-testid="broker-live-rows">
          {rows.map((row) => <BrokerLiveRow key={row.id} row={row} onBuild={onBuild} canStartFrom={canStartFrom} />)}
        </ol>
      )}
    </section>
  )
}
