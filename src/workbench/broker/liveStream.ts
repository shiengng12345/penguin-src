// Reads one live session's stream into the two places it goes: what is said about the session, and the messages.
import { isRecord } from '../lib/isRecord'
import { readSse, type SseEvent } from '../lib/sse'
import type { BrokerLiveMessage } from './brokerTypes'
import type { LiveEvent, LiveEnding } from './liveSession'
import type { BrokerStream } from './brokerApi'

export interface LiveSink {
  session(event: LiveEvent): void
  message(message: BrokerLiveMessage): void
}

/** The server beats every 15 seconds. Three missed and the stream is gone, whatever the socket believes. */
export const SILENCE_MS = 45_000

const OPERATION = 'broker.topic.live'

/** What a frame says; false when it cannot be read, and nothing after it can be believed. */
function deliver(frame: SseEvent, sink: LiveSink): LiveEnding | 'go_on' | false {
  let data: unknown
  try {
    data = JSON.parse(frame.data)
  } catch {
    return false
  }
  if (!isRecord(data)) return false
  // shortcut: what follows trusts this server's frames as its contract gives them; only their outer shape is checked.
  const shaped = data as never
  switch (frame.event) {
    case 'opened':
      if (data.operation_id !== OPERATION) return false
      sink.session({ type: 'opened', opened: shaped })
      return 'go_on'
    case 'message': sink.message(shaped); return 'go_on'
    case 'stats': sink.session({ type: 'stats', stats: shaped }); return 'go_on'
    case 'gap': sink.session({ type: 'gap', gap: shaped }); return 'go_on'
    case 'skipped': sink.session({ type: 'skipped', skipped: shaped }); return 'go_on'
    case 'closing': return { kind: 'closing', closing: shaped }
    // A heartbeat only says it is alive, and any new kind of frame is for a later page.
    default: return 'go_on'
  }
}

/**
 * Runs a session to its end: always exactly one `ended`. `stop` is the person's Stop. Silence for too
 * long ends it too, while opening as well, so no state on the page is a spinner for ever.
 */
export async function runLive(
  open: (signal: AbortSignal) => Promise<BrokerStream>,
  sink: LiveSink,
  stop: AbortSignal,
  silenceMs = SILENCE_MS,
): Promise<void> {
  const reading = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const watch = (): void => {
    clearTimeout(timer)
    timer = setTimeout(() => reading.abort(), silenceMs)
  }
  const onStop = (): void => reading.abort()
  stop.addEventListener('abort', onStop, { once: true })
  if (stop.aborted) reading.abort()
  const end = (ending: LiveEnding): void => sink.session({ type: 'ended', ending })
  const interrupted = (): LiveEnding => stop.aborted ? { kind: 'stopped' } : { kind: 'lost' }
  watch()
  try {
    const opened = await open(reading.signal)
    if (!opened.ok) {
      if (opened.code === 'ABORTED') return end(interrupted())
      if (opened.code === 'NETWORK_ERROR') return end({ kind: 'lost' })
      const { code, details, message, status } = opened
      return end({ kind: 'refused', status, code, message, ...(details ? { details } : {}) })
    }
    // The last frame is the end, whether or not the socket closes after it, and nothing after it is read.
    let lastWord: LiveEnding | null = null
    let heard: (ending: LiveEnding) => void = () => undefined
    const said = new Promise<LiveEnding>((resolve) => { heard = resolve })
    const onFrame = (frame: SseEvent): void => {
      if (lastWord !== null) return
      const word = deliver(frame, sink)
      if (word === 'go_on') return
      lastWord = word === false ? { kind: 'malformed' } : word
      heard(lastWord)
    }
    // The abort has to reach a read that is waiting, and a body does not hear the signal by itself in every browser.
    const aborted = new Promise<never>((_, reject) => {
      reading.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }) // i18n-ignore
    })
    const read = readSse(opened.body, onFrame, watch).then((size): LiveEnding =>
      lastWord ?? (size === 'too_large' ? { kind: 'malformed' } : { kind: 'lost' }))
    end(await Promise.race([said, read, aborted]))
  } catch {
    end(interrupted())
  } finally {
    clearTimeout(timer)
    stop.removeEventListener('abort', onStop)
    // Whatever ended it: the connection goes too, and the server's session with it.
    reading.abort()
  }
}
