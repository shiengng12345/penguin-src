// Server-sent events read from a response body (a streaming fetch), not through the browser's
// EventSource, which can send no request headers. The parser is pure; the reading only feeds it.

export interface SseEvent {
  event: string
  data: string
}

/** One frame may not grow past this: a stream that never ends a frame must not fill the page's memory. */
export const SSE_MOST_FRAME_CHARS = 4 * 1024 * 1024

export interface SseParser {
  /** False once a frame has gone past the limit: nothing more is read. */
  feed(text: string): boolean
}

export function sseParser(onEvent: (event: SseEvent) => void, limit = SSE_MOST_FRAME_CHARS): SseParser {
  let partial = ''
  let name = ''
  let data: string[] = []
  let held = 0
  let failed = false
  /** Counts what a frame keeps, separators too, and refuses it before it is kept. */
  const keep = (chars: number): boolean => {
    held += chars
    failed ||= held > limit
    return !failed
  }
  const line = (text: string): void => {
    if (text === '') {
      if (data.length > 0) onEvent({ event: name === '' ? 'message' : name, data: data.join('\n') })
      name = ''
      data = []
      held = 0
      return
    }
    if (text.startsWith(':')) return
    const colon = text.indexOf(':')
    const field = colon < 0 ? text : text.slice(0, colon)
    const value = colon < 0 ? '' : text.slice(colon + (text[colon + 1] === ' ' ? 2 : 1))
    if (field === 'event' && keep(value.length)) name = value
    if (field === 'data' && keep(value.length + 1)) data.push(value)
  }
  return {
    feed(text) {
      if (failed) return false
      partial += text
      // A CR at the very end may be half of a CRLF: it waits for the next chunk.
      const lines = partial.split(/\r\n|\n|\r(?!$)/)
      partial = lines.pop() ?? ''
      for (const each of lines) {
        line(each)
        // Once over the limit nothing more is believed, the rest of this chunk included.
        if (failed) return false
      }
      failed = held + partial.length > limit
      return !failed
    },
  }
}

export type SseEnd = 'ended' | 'too_large'

/** Reads to the end of the body. A failed read throws, as the body's reader does. */
export async function readSse(
  body: ReadableStream<Uint8Array>,
  onEvent: (event: SseEvent) => void,
  onChunk: () => void = () => undefined,
): Promise<SseEnd> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  const parser = sseParser(onEvent)
  try {
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      onChunk()
      if (!parser.feed(decoder.decode(chunk.value, { stream: true }))) return 'too_large'
    }
    parser.feed(`${decoder.decode()}\n\n`)
    return 'ended'
  } finally {
    void reader.cancel().catch(() => undefined)
  }
}
