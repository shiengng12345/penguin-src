// Diagnostics / copy-as, built from the open tab's result (there is no call history). Values are shown as sent and
// received.

/** What a signed request carries, as Documentation and Copy show it: never a real value. */
export const HMAC_PLACEHOLDERS: ReadonlyArray<readonly [string, string]> = [
  ['x-requester-id', '<service name>'],
  ['x-hmac-timestamp', '<generated at send>'],
  ['x-hmac-signature', '[REDACTED]'],
]

export function generatedHeader(key: string): boolean {
  return HMAC_PLACEHOLDERS.some(([name]) => name === key.toLowerCase())
}
import { t } from '../lib/i18n'
import { IDENTITY_HEADER_NAMES, parseSentIdentityHeaders, type ClientCallRecord, type ClientRequestDefinition } from './clientApi'

interface StoredEntry {
  key?: unknown
  value?: unknown
}

function metadataOf(request: Record<string, unknown>): StoredEntry[] {
  return Array.isArray(request.metadata) ? (request.metadata as unknown[]).filter((item): item is StoredEntry => typeof item === 'object' && item !== null) : []
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function hostPort(url: string): string | null {
  try {
    const parsed = new URL(url)
    const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80')
    return `${parsed.hostname}:${port}`
  } catch {
    return null
  }
}

/** The call as a grpcurl command (native gRPC only). */
export function grpcurlCommand(record: Pick<ClientCallRecord, 'protocol' | 'request' | 'hmac_enabled'>): string | null {
  if (record.protocol !== 'GRPC') return null
  const request = record.request
  const url = typeof request.url === 'string' ? request.url : null
  const path = typeof request.service_path === 'string' ? request.service_path : null
  const target = url ? hostPort(url) : null
  if (!url || !path || !target) return null
  let command = 'grpcurl'
  if (url.startsWith('http://')) command += ' -plaintext'
  for (const entry of metadataOf(request)) {
    const key = typeof entry.key === 'string' ? entry.key : ''
    // The correlation id was this call's own: a replay gets a fresh one.
    if (key.toLowerCase() === 'x-penguin-id') continue
    if (record.hmac_enabled === true && generatedHeader(key)) continue
    // The key is quoted too.
    command += ` -H ${shellQuote(`${key}: ${typeof entry.value === 'string' ? entry.value : ''}`)}`
  }
  if (record.hmac_enabled === true) for (const [name, value] of HMAC_PLACEHOLDERS) command += ` -H ${shellQuote(`${name}: ${value}`)}`
  const body = typeof request.body === 'string' ? request.body : '{}'
  command += ` -d ${shellQuote(body)} ${shellQuote(target)} ${shellQuote(path.replace(/^\/+/, ''))}`
  return command
}

/**
 * A plain-text report to paste into a ticket or chat: a fixed whitelist, so nothing a person typed or a server
 * returned leaves through it (no headers, bodies, raw error text or URLs). `sentPlace` is the site × environment
 * the result was sent on, given only when that is known for sure.
 */
export function diagnosticsReport(record: ClientCallRecord, sentPlace?: { site: string; environment: string } | null): string {
  const sentAt = new Date(record.created_at_ms)
  const lines = [
    t('diag.title'),
    // The operation is a service path; anything after `?` would be a query string.
    t('diag.operation', { value: record.operation.split('?')[0] ?? '' }),
    t('diag.status', { value: `${record.outcome} · ${record.status} (${record.status_code})` }),
    t('diag.duration', { ms: String(record.duration_ms) }),
  ]
  if (Number.isFinite(sentAt.getTime())) lines.push(t('diag.sentAt', { value: sentAt.toISOString() }))
  // Only an id Penguin generated: a hand-typed one is the person's own value.
  const identity = parseSentIdentityHeaders(record.sent_identity_headers)
  const generatedId = identity && IDENTITY_HEADER_NAMES.map((name) => (identity.source[name] === 'auto' ? identity[name] : null)).find(Boolean)
  if (generatedId) lines.push(t('diag.requestId', { value: generatedId }))
  if (sentPlace) lines.push(t('diag.place', sentPlace))
  lines.push(t('diag.omitted'))
  return lines.join('\n')
}

/**
 * The same call through Penguin's MCP server (`call_method`), on the same environment by name. Headers go as written
 * (a `{{ NAME }}` is not filled in: the MCP server fills the environment's own defaults).
 */
export function mcpCall(definition: ClientRequestDefinition, environmentName: string | null): { tool: string; arguments: Record<string, unknown> } {
  // A signed request's generated headers are never copied. Signing is app-local: the copy says `hmac: true`, which
  // Penguin's MCP call_method refuses (nothing sent) rather than sending the call unsigned.
  const headers = Object.fromEntries(definition.metadata
    .filter((entry) => entry.enabled !== false && entry.key.trim() && !(definition.hmac_enabled === true && generatedHeader(entry.key)))
    .map((entry) => [entry.key.trim(), entry.value ?? '']))
  const methodName = definition.protocol === 'sdk' ? definition.method_name : definition.method_full_name?.split('.').pop()
  const serviceName = definition.protocol === 'sdk' ? definition.service_name : definition.method_full_name?.split('.').slice(0, -1).join('.')
  return {
    tool: 'call_method',
    arguments: {
      protocol: definition.protocol,
      ...(environmentName ? { environmentName } : { url: definition.url }),
      ...(definition.package.name ? { packageName: definition.package.name } : {}),
      ...(serviceName ? { serviceName } : {}),
      ...(methodName ? { methodName } : {}),
      ...(definition.protocol !== 'sdk' && definition.service_path ? { servicePath: definition.service_path } : {}),
      body: definition.body,
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      ...(definition.hmac_enabled === true ? { hmac: true } : {}),
    },
  }
}
