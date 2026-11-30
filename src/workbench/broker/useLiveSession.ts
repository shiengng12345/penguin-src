import { useCallback, useEffect, useReducer, useRef } from 'react'

import { brokerApi } from './brokerApi'
import type { BrokerLiveMessage } from './brokerTypes'
import { createLiveFeed, type LiveFeed } from './liveFeed'
import { IDLE_SESSION, liveSessionReducer, retryDelay, type LiveEvent } from './liveSession'
import { runLive } from './liveStream'

/** A message as the page holds it: numbered here, because a server's position can come round again after a gap. */
export interface LiveRow {
  id: number
  message: BrokerLiveMessage
}

/** The plan's list holds at most this many. */
const SHOWN = 200

/**
 * One live session on one topic. The messages go to the feed, outside React state,
 * so a flood costs one render a frame; only what is said about the session is state. Leaving ends it.
 */
export function useLiveSession(connectionId: string, topic: string) {
  const [session, dispatch] = useReducer(liveSessionReducer, IDLE_SESSION)
  const feed = useRef<LiveFeed<LiveRow> | null>(null)
  feed.current ??= createLiveFeed<LiveRow>(SHOWN)
  const running = useRef<AbortController | null>(null)
  const nextId = useRef(1)


  const begin = useCallback((retries: number): void => {
    running.current?.abort()
    const control = new AbortController()
    running.current = control
    // A run that has been replaced has nothing more to say.
    const current = (): boolean => running.current === control
    const onSession = (event: LiveEvent): void => {
      if (!current()) return
      dispatch(event)
    }
    const onMessage = (received: BrokerLiveMessage): void => {
      if (!current()) return
      const id = nextId.current
      nextId.current += 1
      feed.current?.push([{ id, message: received }])
    }
    dispatch({ type: 'opening', retries })
    void runLive(
      (signal) => brokerApi.openLive({ signal }, { connection_id: connectionId, topic }),
      { session: onSession, message: onMessage },
      control.signal,
    )
  }, [connectionId, topic])

  useEffect(() => () => {
    const control = running.current
    running.current = null
    control?.abort()
  }, [])

  const delay = retryDelay(session)
  const { retries } = session
  useEffect(() => {
    if (delay === null) return undefined
    // A Stop pressed in the moment before this render took the timer away still counts.
    const timer = setTimeout(() => { if (!running.current?.signal.aborted) begin(retries + 1) }, delay)
    return () => clearTimeout(timer)
  }, [begin, delay, retries])

  return {
    session,
    feed: feed.current,
    /** Whether the page will try again by itself. */
    retrying: delay !== null,
    start: useCallback(() => begin(0), [begin]),
    stop: useCallback(() => {
      running.current?.abort()
      dispatch({ type: 'stopped' })
    }, []),
  }
}
