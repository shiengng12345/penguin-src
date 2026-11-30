// The live view and search on Penguin's Rust Readers (`src-tauri/src/broker/live`). Rust sends each frame through a
// Tauri Channel under the console's SSE names; this turns them back into the SSE body the copied parsers read
// (`readSse` in liveStream and BrokerSearch), so they stay as they are. The body reads at the page's speed: Rust
// sends at most a window of frames past what was read, and a page that stops reading loses its session (SLOW_CLIENT).
// Stop, leaving (the signal or the body's cancel) and a closed window all close the session and its Readers.
import { Channel, invoke } from '@tauri-apps/api/core'

/** One frame as Rust sends it: the event name and its one `data:` line. `null` is the end of the body. */
export type LiveFrame = { event: string; data: string } | null

/** How often the page says how much it has read: well inside Rust's window of 32. */
const ACK_EVERY = 8

/** Rust's commands, as this adapter calls them. */
export const LIVE_COMMANDS = {
  live: 'broker_live_open',
  search: 'broker_search_open',
  ack: 'broker_live_ack',
  close: 'broker_live_close',
} as const

/**
 * Opens a session with `command` and answers the SSE body its frames make. A refusal before the Readers open
 * rejects with Rust's `{code, message, retryable}`, as every Broker command does.
 */
export async function openFrames(
  command: typeof LIVE_COMMANDS.live | typeof LIVE_COMMANDS.search,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<ReadableStream<Uint8Array>> {
  // Stopped before it opened (during the open rule): Rust is asked for nothing, so no Reader is left behind.
  if (signal?.aborted) return new ReadableStream<Uint8Array>({ start: (controller) => controller.close() })
  const encoder = new TextEncoder()
  const waiting: Uint8Array[] = []
  let ended = false
  let closed = false
  let id: string | null = null
  let read = 0
  let wake: (() => void) | null = null
  const nudge = (): void => {
    const waiter = wake
    wake = null
    waiter?.()
  }
  const close = (): void => {
    if (closed) return
    closed = true
    signal?.removeEventListener('abort', close)
    if (id !== null) void invoke(LIVE_COMMANDS.close, { id }).catch(() => undefined)
    nudge()
  }
  const channel = new Channel<LiveFrame>()
  channel.onmessage = (frame) => {
    if (closed) return
    if (frame === null) ended = true
    else waiting.push(encoder.encode(`event: ${frame.event}\ndata: ${frame.data}\n\n`))
    nudge()
  }
  signal?.addEventListener('abort', close, { once: true })
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      while (waiting.length === 0 && !ended && !closed) await new Promise<void>((resolve) => { wake = resolve })
      const next = closed ? undefined : waiting.shift()
      if (next === undefined) {
        controller.close()
        close()
        return
      }
      controller.enqueue(next)
      read += 1
      if (id !== null && read % ACK_EVERY === 0) void invoke(LIVE_COMMANDS.ack, { id, read }).catch(() => undefined)
    },
    cancel: close,
  }, { highWaterMark: 0 })
  try {
    id = await invoke<string>(command, { ...args, onFrame: channel })
  } catch (error) {
    closed = true
    signal?.removeEventListener('abort', close)
    throw error
  }
  // Stopped while it opened: it closes now that it has a name.
  if (closed) void invoke(LIVE_COMMANDS.close, { id }).catch(() => undefined)
  return body
}
