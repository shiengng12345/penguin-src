// Pure helpers behind the Client layout: the environment colours, "Copy as cURL" and the response status chip /
// compact headers. JSON is reformatted with exactJson, so a long number keeps every digit.
import type { ClientCallRecord, ClientProtocol, ClientRequestDefinition, ClientTransport, ClientVariable } from './clientApi'
import { interpolate } from './clientAssist'
import { generatedHeader, HMAC_PLACEHOLDERS, shellQuote } from './clientDiagnostics'
import { transportOf } from './clientTabs'
import { parseExact, stringifyExact } from '../lib/exactJson'

export const ENV_COLORS: Record<string, string> = {
  green: '#22c55e',
  blue: '#3b82f6',
  amber: '#f59e0b',
  red: '#ef4444',
  purple: '#a855f7',
  cyan: '#06b6d4',
  pink: '#ec4899',
  orange: '#f97316',
}


export const PROTOCOL_CHIPS: Record<ClientProtocol, string> = { 'grpc-web': 'GRPC-WEB', grpc: 'GRPC', sdk: 'SDK' }
export const TRANSPORT_CHIPS: Record<ClientTransport, string> = { 'grpc-web': 'GRPC-WEB', connect: 'CONNECT' }

/** The status chip: `OK 200`, `NOT_FOUND 5`, `TIMEOUT`. */
export function statusLabel(record: Pick<ClientCallRecord, 'status' | 'status_code'>): string {
  return `${record.status}${record.status_code > 0 ? ` ${record.status_code}` : ''}`
}

export function isErrorResult(record: Pick<ClientCallRecord, 'outcome' | 'status' | 'error'>): boolean {
  return record.outcome !== 'COMPLETED' || (record.status !== 'OK' && record.error !== null) || record.status === 'ERROR'
}

/** The compact header set; the rest sit behind "Show all headers (N)". What we sent is its own "Sent" group. */
const COMPACT_HEADERS = new Set(['x-penguin-http-status', 'x-penguin-http-version', 'x-penguin-id'])

/** The compact headers, or all of them with the long x-penguin-* diagnostics (not the compact ones) last. */
export function compactHeaders(headers: Record<string, string>, showAll: boolean): Array<[string, string]> {
  const entries = Object.entries(headers ?? {}).map(([key, value]): [string, string] => [key, String(value)])
  if (!showAll) return entries.filter(([key]) => COMPACT_HEADERS.has(key.toLowerCase()))
  const ours = (key: string) => key.toLowerCase().startsWith('x-penguin-') && !COMPACT_HEADERS.has(key.toLowerCase())
  return [...entries.filter(([key]) => !ours(key)), ...entries.filter(([key]) => ours(key))]
}

/** The body text: an empty body with an error shows the error instead. */
export function responseBodyText(record: Pick<ClientCallRecord, 'body' | 'error' | 'status' | 'status_code'>): string {
  if ((record.body && record.body !== '{}' && record.body !== 'null') || !record.error) return record.body
  try {
    JSON.parse(record.error)
    return record.error
  } catch {
    return JSON.stringify({ error: record.error, status: record.status_code || record.status }, null, 2)
  }
}

/** The response body as shown: pretty JSON when it parses, every number exactly as received. */
export function prettyBody(body: string): string {
  try {
    return stringifyExact(parseExact(body), 2)
  } catch {
    return body
  }
}

/**
 * "Copy as cURL" for the open tab: POST <url><service path> with Content-Type, the enabled headers ({{var}} resolved
 * from literal variables; unresolved ones dropped) and the minified body, its numbers exactly as written. JS-SDK
 * calls have no HTTP shape: `null`. Every literal (URL, path, header keys and values, body) is single-quoted for the
 * shell, so a request can never smuggle a shell command into the copied text.
 */
export function curlCommand(definition: ClientRequestDefinition, variables: readonly ClientVariable[]): string | null {
  if (definition.protocol === 'sdk' || !definition.service_path) return null
  const url = interpolate(definition.url, variables).replace(/\/$/, '')
  const headers = [`  -H ${shellQuote('Content-Type: application/json')}`]
  // Connect unary takes the JSON codec directly, so the copied command runs for both transports.
  if (transportOf(definition) === 'connect') headers.push(`  -H ${shellQuote('Connect-Protocol-Version: 1')}`)
  for (const entry of definition.metadata) {
    if (entry.enabled === false || !entry.key || (definition.hmac_enabled === true && generatedHeader(entry.key))) continue
    const value = interpolate(entry.value ?? '', variables)
    if (/\{\{\s*\w+\s*\}\}/.test(value)) continue
    headers.push(`  -H ${shellQuote(`${entry.key}: ${value}`)}`)
  }
  if (definition.hmac_enabled === true) for (const [name, value] of HMAC_PLACEHOLDERS) headers.push(`  -H ${shellQuote(`${name}: ${value}`)}`)
  let body = definition.body
  try {
    body = stringifyExact(parseExact(definition.body))
  } catch {
    // Keep the text as typed.
  }
  return `curl -X POST ${shellQuote(`${url}${definition.service_path}`)} \\\n${headers.join(' \\\n')} \\\n  -d ${shellQuote(body)}`
}
