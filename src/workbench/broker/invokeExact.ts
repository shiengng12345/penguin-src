// A Broker command that carries arbitrary JSON both ways (phase0/exact-number-ipc.md, Rule 1): the request goes as
// JSON text (`bodyText`), and the answer comes back as JSON text that parseExact reads, so a long number keeps every
// digit. A plain `invoke` answer goes through JSON.parse and would round it.
import { invoke } from '@tauri-apps/api/core'

import { JsonText, parseExact, stringifyExact } from '../lib/exactJson'

export async function invokeExact<T>(command: string, body?: unknown): Promise<T> {
  const args = body === undefined ? {} : { bodyText: body instanceof JsonText ? body.text : stringifyExact(body) }
  const text: unknown = await invoke(command, args)
  // Never a silent fallback to a rounded value.
  if (typeof text !== 'string') throw new TypeError(`${command} must answer JSON text, got ${typeof text}`)
  return parseExact(text) as T
}
