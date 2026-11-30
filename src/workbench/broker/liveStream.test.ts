import { afterEach, describe, expect, it, vi } from 'vitest'

import type { BrokerStream as ClientStream } from './brokerApi'
import type { BrokerLiveClosing, BrokerLiveMessage } from './brokerTypes'
import { IDLE_SESSION, liveSessionReducer, retryDelay, type LiveEvent, type LiveSession } from './liveSession'
import { runLive, SILENCE_MS } from './liveStream'

const OPENED = { request_id: 'r', operation_id: 'broker.topic.live' as const, bodies: true, ends_at_ms: 9, messages_per_second: 200 }
const frame = (event: string, data: unknown): string => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`

function controlled() {
  let controller!: ReadableStreamDefaultController<Uint8Array>
  const body = new ReadableStream<Uint8Array>({ start(c) { controller = c } })
  return {
    body,
    say: (text: string) => controller.enqueue(new TextEncoder().encode(text)),
    finish: () => controller.close(),
  }
}

const opens = (body: ReadableStream<Uint8Array>) => async (): Promise<ClientStream> => ({ ok: true, body })
const refused = (status: number, code: string, message: string) => async (): Promise<ClientStream> =>
  ({ ok: false, status, code, message, retryable: false } as ClientStream)

function record() {
  const events: LiveEvent[] = []
  const messages: BrokerLiveMessage[] = []
  return { events, messages, sink: { session: (event: LiveEvent) => events.push(event), message: (m: BrokerLiveMessage) => messages.push(m) } }
}
const never = (): AbortSignal => new AbortController().signal
const lastEnding = (events: LiveEvent[]) => {
  const last = events.at(-1)
  return last?.type === 'ended' ? last.ending : null
}

afterEach(() => vi.useRealTimers())

describe('reading a live session', () => {
  it('each frame goes where it belongs, and the closing frame is the end', async () => {
    const stream = controlled()
    const { events, messages, sink } = record()
    const done = runLive(opens(stream.body), sink, never())
    stream.say(frame('opened', OPENED) + frame('message', { topic: 't' }) + frame('heartbeat', { at_ms: 1 }))
    stream.say(frame('stats', { sent: 1 }) + frame('gap', { reason: 'QUEUE_FULL', dropped: 3 }))
    stream.say(frame('closing', { reason: 'RIGHTS_CHANGED', class: null, message: null, admin_detail: null }))
    stream.finish()
    await done
    expect(events.map((event) => event.type)).toEqual(['opened', 'stats', 'gap', 'ended'])
    expect(messages).toEqual([{ topic: 't' }])
    expect(lastEnding(events)).toMatchObject({ kind: 'closing', closing: { reason: 'RIGHTS_CHANGED' } })
  })

  it('the last frame is the end even if the socket stays open, and the connection is let go', async () => {
    const stream = controlled()
    const { events, sink } = record()
    let signal: AbortSignal | undefined
    await runLive(async (given) => {
      signal = given
      stream.say(frame('closing', { reason: 'DURATION_REACHED', class: null, message: null, admin_detail: null }))
      return { ok: true, body: stream.body }
    }, sink, never())
    expect(lastEnding(events)).toMatchObject({ kind: 'closing' })
    expect(signal?.aborted).toBe(true)
  })

  it('a stream that ends with no last frame is gone, and says so', async () => {
    const stream = controlled()
    const { events, sink } = record()
    const done = runLive(opens(stream.body), sink, never())
    stream.say(frame('opened', OPENED))
    stream.finish()
    await done
    expect(lastEnding(events)).toEqual({ kind: 'lost' })
  })

  it('a frame it cannot read ends the session: nothing after it is believed', async () => {
    const stream = controlled()
    const { events, messages, sink } = record()
    const done = runLive(opens(stream.body), sink, never())
    stream.say('event: message\ndata: {not json\n\n')
    stream.say(frame('message', { topic: 'later' }))
    stream.finish()
    await done
    expect(lastEnding(events)).toEqual({ kind: 'malformed' })
    expect(messages).toEqual([])
  })

  it('another operation\'s stream is not believed', async () => {
    const stream = controlled()
    const { events, sink } = record()
    const done = runLive(opens(stream.body), sink, never())
    stream.say(frame('opened', { ...OPENED, operation_id: 'other' }))
    stream.finish()
    await done
    expect(lastEnding(events)).toEqual({ kind: 'malformed' })
  })

  it('Stop ends it as stopped, while a read is waiting', async () => {
    const stream = controlled()
    const { events, sink } = record()
    const stop = new AbortController()
    const done = runLive(opens(stream.body), sink, stop.signal)
    stream.say(frame('opened', OPENED))
    await vi.waitFor(() => expect(events).toHaveLength(1))
    stop.abort()
    await done
    expect(lastEnding(events)).toEqual({ kind: 'stopped' })
  })

  it('a refusal before it began keeps its status and code', async () => {
    const { events, sink } = record()
    await runLive(refused(429, 'RATE_LIMITED', 'too many'), sink, never())
    expect(lastEnding(events)).toEqual({ kind: 'refused', status: 429, code: 'RATE_LIMITED', message: 'too many' })
  })

  it('no network at all is a lost stream', async () => {
    const { events, sink } = record()
    await runLive(refused(0, 'NETWORK_ERROR', 'x'), sink, never())
    expect(lastEnding(events)).toEqual({ kind: 'lost' })
  })

  it('silence past the heartbeats is the end, not a spinner', async () => {
    vi.useFakeTimers()
    const stream = controlled()
    const { events, sink } = record()
    const done = runLive(opens(stream.body), sink, never())
    stream.say(frame('opened', OPENED))
    await vi.advanceTimersByTimeAsync(SILENCE_MS - 1)
    expect(events.map((event) => event.type)).toEqual(['opened'])
    await vi.advanceTimersByTimeAsync(2)
    await done
    expect(lastEnding(events)).toEqual({ kind: 'lost' })
  })

  it('a Stop in the same moment as the silence is still a Stop', async () => {
    vi.useFakeTimers()
    try {
      const stream = controlled()
      const { events, sink } = record()
      const stop = new AbortController()
      const done = runLive(opens(stream.body), sink, stop.signal, 1_000)
      stream.say(frame('opened', OPENED))
      await vi.waitFor(() => expect(events).toHaveLength(1))
      vi.advanceTimersByTime(1_000)
      stop.abort()
      await done
      expect(lastEnding(events)).toEqual({ kind: 'stopped' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('a heartbeat holds the silence off', async () => {
    vi.useFakeTimers()
    const stream = controlled()
    const { events, sink } = record()
    const done = runLive(opens(stream.body), sink, never())
    await vi.advanceTimersByTimeAsync(SILENCE_MS - 1)
    stream.say(frame('heartbeat', { at_ms: 1 }))
    await vi.advanceTimersByTimeAsync(SILENCE_MS - 1)
    expect(events).toEqual([])
    stream.finish()
    await done
  })

  it('an open that never answers ends too', async () => {
    vi.useFakeTimers()
    const { events, sink } = record()
    const hanging = (signal: AbortSignal) => new Promise<ClientStream>((resolve) => {
      signal.addEventListener('abort', () => resolve({ ok: false, status: 0, code: 'ABORTED', message: 'x', retryable: true } as ClientStream))
    })
    const done = runLive(hanging, sink, never())
    await vi.advanceTimersByTimeAsync(SILENCE_MS + 1)
    await done
    expect(lastEnding(events)).toEqual({ kind: 'lost' })
  })
})

describe('a session\'s state', () => {
  const play = (...events: LiveEvent[]): LiveSession => events.reduce(liveSessionReducer, IDLE_SESSION)
  const ended = (ending: Extract<LiveEvent, { type: 'ended' }>['ending'], retries = 0): LiveEvent[] =>
    [{ type: 'opening', retries }, { type: 'ended', ending }]
  const closing = (reason: BrokerLiveClosing['reason']) => ({ kind: 'closing' as const, closing: { reason, class: null, message: null, admin_detail: null } })

  it('goes from opening to open to its end', () => {
    expect(play({ type: 'opening', retries: 0 }).phase).toBe('opening')
    expect(play({ type: 'opening', retries: 0 }, { type: 'opened', opened: OPENED }).phase).toBe('open')
    expect(play(...ended({ kind: 'lost' })).phase).toBe('ended')
  })

  it('the first word on how it ended stands', () => {
    const session = play(...ended(closing('CONNECTION_CHANGED')), { type: 'ended', ending: { kind: 'stopped' } })
    expect(session.ending).toMatchObject({ kind: 'closing' })
  })

  it('keeps only the latest few things missed', () => {
    const gaps = [1, 2, 3, 4, 5, 6, 7].map((dropped): LiveEvent =>
      ({ type: 'gap', gap: { reason: 'QUEUE_FULL', topic: null, dropped, class: null } }))
    const session = play(...gaps)
    expect(session.notices).toHaveLength(5)
    expect(session.notices.at(-1)).toMatchObject({ gap: { dropped: 7 } })
  })

  it('trying again says what went by is missed; a new Start begins clean', () => {
    const lost = play(...ended({ kind: 'lost' }))
    expect(liveSessionReducer(lost, { type: 'opening', retries: 1 }).notices).toMatchObject([{ gap: { reason: 'RECONNECTED' } }])
    expect(liveSessionReducer(lost, { type: 'opening', retries: 0 }).notices).toEqual([])
  })

  it('tries again only for what may pass, each time later, and then stops', () => {
    expect(retryDelay(play(...ended({ kind: 'lost' })))).toBe(1000)
    expect(retryDelay(play(...ended(closing('SERVER_CLOSING'), 1)))).toBe(2000)
    expect(retryDelay(play(...ended({ kind: 'lost' }, 2)))).toBe(4000)
    expect(retryDelay(play(...ended({ kind: 'lost' }, 3)))).toBeNull()
  })

  it('Stop ends it whatever it was doing, and a retry that was waiting is off', () => {
    const waiting = play(...ended({ kind: 'lost' }))
    expect(retryDelay(waiting)).toBe(1000)
    const stopped = liveSessionReducer(waiting, { type: 'stopped' })
    expect(stopped).toMatchObject({ phase: 'ended', ending: { kind: 'stopped' } })
    expect(retryDelay(stopped)).toBeNull()
    expect(liveSessionReducer(play({ type: 'opening', retries: 0 }), { type: 'stopped' }).phase).toBe('ended')
  })

  it('never tries again after a changed connection, a limit, a Stop or a bad stream', () => {
    for (const ending of [
      closing('CONNECTION_CHANGED'), closing('DURATION_REACHED'), { kind: 'stopped' as const },
      { kind: 'malformed' as const }, { kind: 'refused' as const, status: 429, code: 'RATE_LIMITED', message: 'x' },
    ]) expect(retryDelay(play(...ended(ending)))).toBeNull()
    expect(retryDelay(play({ type: 'opening', retries: 0 }))).toBeNull()
  })
})
