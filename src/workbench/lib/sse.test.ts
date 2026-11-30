import { describe, expect, it } from 'vitest'

import { readSse, sseParser, type SseEvent } from './sse'

const parsed = (...chunks: string[]): SseEvent[] => {
  const events: SseEvent[] = []
  const parser = sseParser((event) => events.push(event))
  chunks.forEach((chunk) => parser.feed(chunk))
  return events
}
const bodyOf = (...chunks: Array<string | Uint8Array>) => new ReadableStream<Uint8Array>({
  start(controller) {
    for (const chunk of chunks) controller.enqueue(typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk)
    controller.close()
  },
})

describe('the stream parser', () => {
  it('reads a named event, and one with no name as a message', () => {
    expect(parsed('event: stats\ndata: {"a":1}\n\ndata: x\n\n')).toEqual([
      { event: 'stats', data: '{"a":1}' },
      { event: 'message', data: 'x' },
    ])
  })

  it('a frame cut anywhere by the network is still one frame', () => {
    const whole = 'event: message\ndata: {"a":1}\n\n'
    for (let at = 1; at < whole.length; at += 1) {
      expect(parsed(whole.slice(0, at), whole.slice(at))).toEqual([{ event: 'message', data: '{"a":1}' }])
    }
  })

  it('takes every line ending, even one cut in two', () => {
    expect(parsed('event: a\r\ndata: 1\r\n\r\n')).toEqual([{ event: 'a', data: '1' }])
    expect(parsed('data: 1\r', '\n\r', '\n')).toEqual([{ event: 'message', data: '1' }])
    expect(parsed('data: 1\r\rdata: 2\r\r', '\n')).toEqual([
      { event: 'message', data: '1' },
      { event: 'message', data: '2' },
    ])
  })

  it('a comment is no frame, and several data lines are one', () => {
    expect(parsed(': keep alive\n\ndata: a\ndata: b\n\n')).toEqual([{ event: 'message', data: 'a\nb' }])
  })

  it('a value keeps its colons and all but one leading space', () => {
    expect(parsed('data:  a: b\n\n')).toEqual([{ event: 'message', data: ' a: b' }])
  })

  it('an event with no data is not dispatched, and its name does not reach the next', () => {
    expect(parsed('event: a\n\ndata: 1\n\n')).toEqual([{ event: 'message', data: '1' }])
  })

  it('stops at a frame that never ends', () => {
    const parser = sseParser(() => undefined, 10)
    expect(parser.feed('data: 123')).toBe(true)
    expect(parser.feed('4567890123')).toBe(false)
  })

  it('an oversized frame finished within one chunk is refused, not dispatched', () => {
    const events: SseEvent[] = []
    const parser = sseParser((event) => events.push(event), 10)
    expect(parser.feed(`data: ${'x'.repeat(50)}\n\n`)).toBe(false)
    expect(events).toEqual([])
  })

  it('empty data lines count: they are kept as separators', () => {
    const events: SseEvent[] = []
    const parser = sseParser((event) => events.push(event), 10)
    expect(parser.feed('data:\n'.repeat(11))).toBe(false)
    expect(parser.feed('\n')).toBe(false)
    expect(events).toEqual([])
  })

  it('a long event name counts too', () => {
    expect(sseParser(() => undefined, 10).feed(`event: ${'x'.repeat(11)}\n`)).toBe(false)
  })

  it('a refusal holds: nothing is read after it, not even a good frame', () => {
    const events: SseEvent[] = []
    const parser = sseParser((event) => events.push(event), 10)
    expect(parser.feed(`data: ${'x'.repeat(50)}\n\ndata: ok\n\n`)).toBe(false)
    expect(parser.feed('data: ok\n\n')).toBe(false)
    expect(events).toEqual([])
  })

  it('the limit is of one frame: many small frames in one chunk pass', () => {
    const events: SseEvent[] = []
    const parser = sseParser((event) => events.push(event), 10)
    expect(parser.feed('data: abc\n\n'.repeat(20))).toBe(true)
    expect(events).toHaveLength(20)
  })
})

describe('reading a body', () => {
  it('reaches its end, and a multi-byte character cut in two survives', async () => {
    const bytes = new TextEncoder().encode('data: 中\n\n')
    const events: SseEvent[] = []
    const end = await readSse(bodyOf(bytes.slice(0, 7), bytes.slice(7)), (event) => events.push(event))
    expect(end).toBe('ended')
    expect(events).toEqual([{ event: 'message', data: '中' }])
  })

  it('a last frame with no blank line still counts', async () => {
    const events: SseEvent[] = []
    await readSse(bodyOf('event: closing\ndata: {}'), (event) => events.push(event))
    expect(events).toEqual([{ event: 'closing', data: '{}' }])
  })

  it('says when it stopped for size', async () => {
    const huge = `data: ${'x'.repeat(4 * 1024 * 1024 + 10)}`
    expect(await readSse(bodyOf(huge), () => undefined)).toBe('too_large')
  })

  it('tells of every chunk, so silence can be told from a quiet topic', async () => {
    let chunks = 0
    await readSse(bodyOf(': a\n\n', ': b\n\n'), () => undefined, () => { chunks += 1 })
    expect(chunks).toBe(2)
  })
})
