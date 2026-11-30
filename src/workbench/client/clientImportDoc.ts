// cURL / grpcurl import, and "Request as documentation" / proto text.
import { computeServicePath, type ClientCallRecord, type ClientFieldInfo, type ClientMetadataInput, type ClientMethod, type ClientRequestDefinition, type ClientVariable } from './clientApi'
import { EMPTY_BODY, interpolate } from './clientAssist'
import { TRANSPORT_CHIPS } from './clientDesk'
import { generatedHeader, HMAC_PLACEHOLDERS } from './clientDiagnostics'
import { transportOf } from './clientTabs'
import { parseExact, stringifyExact } from '../lib/exactJson'

// --- cURL import -------------------------------------------------------------------

export interface ParsedCurl {
  url: string
  method: string
  headers: Record<string, string>
  body: string
  suggestedEnvName: string | null
  /** A grpcurl command: the tab becomes a native gRPC request. */
  protocol?: 'grpc'
}

const URL_PATTERNS: Array<[RegExp, string]> = [
  [/localhost/i, 'LOCAL'],
  [/127\.0\.0\.1/, 'LOCAL'],
  [/0\.0\.0\.0/, 'LOCAL'],
  [/staging/i, 'STAGING'],
  [/production/i, 'PROD'],
  [/dev\./i, 'DEV'],
  [/uat\./i, 'UAT'],
  [/qat/i, 'QAT'],
]

/** One shell word from `start`: quoted and unquoted pieces join until unquoted whitespace (`'it'\''s'` is `it's`). */
function extractToken(src: string, start: number): { value: string; end: number } {
  let index = start
  let out = ''
  while (index < src.length && src[index] !== ' ' && src[index] !== '\t') {
    const char = src[index]
    if (char === "'") {
      // Single quotes keep every character, backslashes included, as a shell does.
      const close = src.indexOf("'", index + 1)
      const stop = close === -1 ? src.length : close
      out += src.slice(index + 1, stop)
      index = stop + 1
    } else if (char === '"') {
      index += 1
      while (index < src.length && src[index] !== '"') {
        if (src[index] === '\\' && '"\\$`'.includes(src[index + 1] ?? '')) index += 1
        out += src[index]
        index += 1
      }
      index += 1
    } else if (char === '\\' && index + 1 < src.length) {
      out += src[index + 1]
      index += 2
    } else {
      out += char
      index += 1
    }
  }
  return { value: out, end: Math.min(index, src.length) }
}

function skipWhitespace(src: string, index: number): number {
  while (index < src.length && (src[index] === ' ' || src[index] === '\t')) index += 1
  return index
}

const NO_VALUE_FLAGS = new Set(['--compressed', '-k', '--insecure', '-s', '--silent', '-v', '--verbose', '-L', '--location'])

/** `parseCurl`: URL, method, headers, body and a suggested environment name. */
export function parseCurl(input: string): ParsedCurl | null {
  const text = commandText(input)
  if (!text.toLowerCase().startsWith('curl')) return null
  let method = ''
  let url = ''
  const headers: Record<string, string> = {}
  let body = ''
  let index = 4
  while (index < text.length) {
    index = skipWhitespace(text, index)
    if (index >= text.length) break
    if (text[index] === '-') {
      if (text.startsWith('-X', index)) {
        index = skipWhitespace(text, index + 2)
        const token = extractToken(text, index)
        method = token.value.toUpperCase()
        index = token.end
      } else if (text.startsWith('-H', index) || text.startsWith('--header', index)) {
        index = skipWhitespace(text, index + (text.startsWith('--header', index) ? 8 : 2))
        const token = extractToken(text, index)
        index = token.end
        const colon = token.value.indexOf(':')
        if (colon > 0) headers[token.value.slice(0, colon).trim()] = token.value.slice(colon + 1).trim()
      } else if (text.startsWith('-d', index) || text.startsWith('--data', index)) {
        const flag = text.startsWith('--data-raw', index) ? 10 : text.startsWith('--data-binary', index) ? 13 : text.startsWith('--data', index) ? 6 : 2
        index = skipWhitespace(text, index + flag)
        if (text[index] === '$') index += 1
        const token = extractToken(text, index)
        body = token.value
        index = token.end
      } else {
        const token = extractToken(text, index)
        index = token.end
        if (NO_VALUE_FLAGS.has(token.value)) continue
        if (token.value.startsWith('-') && !token.value.startsWith('--') && token.value.length === 2) {
          index = extractToken(text, skipWhitespace(text, index)).end
        }
      }
    } else {
      const token = extractToken(text, index)
      index = token.end
      if (!url && (token.value.startsWith('http://') || token.value.startsWith('https://'))) url = token.value
    }
  }
  if (!url) return null
  if (!method) method = body ? 'POST' : 'GET'
  return { url, method, headers, body: prettyJson(body), suggestedEnvName: suggestedEnvironment(url) }
}

function commandText(input: string): string {
  return input.trim().replace(/\\\r?\n/g, ' ').replace(/[\r\n]+/g, ' ')
}

function prettyJson(body: string): string {
  try {
    return stringifyExact(parseExact(body), 2)
  } catch {
    return body
  }
}

function suggestedEnvironment(url: string): string | null {
  return URL_PATTERNS.find(([pattern]) => pattern.test(url))?.[1] ?? null
}

// --- grpcurl import (its flags: github.com/fullstorydev/grpcurl cmd/grpcurl) --------------

const GRPCURL_HEADER_FLAGS = new Set(['H', 'rpc-header', 'reflect-header'])
const GRPCURL_VALUE_FLAGS = new Set([
  'd', 'import-path', 'proto', 'protoset', 'protoset-out', 'authority', 'cacert', 'cert', 'key', 'servername',
  'connect-timeout', 'keepalive-time', 'max-time', 'max-msg-sz', 'format', 'user-agent',
  'alts-handshaker-service', 'alts-target-service-account',
])

/** `pkg.Svc/Method`, `pkg.Svc.Method` or our own export's `prefix/pkg.Svc/Method`, as a path without its first slash. */
function grpcurlPath(symbol: string): string | null {
  if (symbol.includes('/')) {
    const path = symbol.replace(/^\/+/, '')
    return path.split('/').every(Boolean) && path.includes('/') ? path : null
  }
  const dot = symbol.lastIndexOf('.')
  return dot > 0 && dot < symbol.length - 1 ? `${symbol.slice(0, dot)}/${symbol.slice(dot + 1)}` : null
}

/**
 * One grpcurl call as a parsed command: `http(s)://host:port/<service>/<method>` (http with -plaintext),
 * its headers and body. Verbs (list, describe), a unix socket and stdin bodies are not one call: null.
 * Header flags our own export writes for signing are left out: signing is set on the tab.
 */
export function parseGrpcurl(input: string): ParsedCurl | null {
  const text = commandText(input)
  if (!/^grpcurl(\s|$)/i.test(text)) return null
  let plaintext = false
  const headers: Record<string, string> = {}
  let body = ''
  const positional: string[] = []
  let index = 'grpcurl'.length
  while ((index = skipWhitespace(text, index)) < text.length) {
    const token = extractToken(text, index)
    index = token.end
    if (!token.value.startsWith('-') || token.value.length < 2) {
      positional.push(token.value)
      continue
    }
    const flag = token.value.replace(/^--?/, '')
    const equals = flag.indexOf('=')
    const name = equals < 0 ? flag : flag.slice(0, equals)
    let value: string | null = equals < 0 ? null : flag.slice(equals + 1)
    if (name === 'unix') return null
    if (name === 'plaintext') plaintext = value === null || value === 'true'
    // Any other flag is a boolean (Go flags never take a separate value for one).
    if (!GRPCURL_HEADER_FLAGS.has(name) && !GRPCURL_VALUE_FLAGS.has(name)) continue
    if (value === null) {
      const next = extractToken(text, skipWhitespace(text, index))
      index = next.end
      value = next.value
    }
    if (name === 'd') {
      if (value.startsWith('@')) return null
      body = value
    } else if (GRPCURL_HEADER_FLAGS.has(name)) {
      const colon = value.indexOf(':')
      const key = value.slice(0, colon).trim()
      if (colon > 0 && !generatedHeader(key)) headers[key] = value.slice(colon + 1).trim()
    }
  }
  if (positional.length !== 2 || !/^[^\s/]+:\d+$/.test(positional[0])) return null
  const path = grpcurlPath(positional[1])
  if (!path) return null
  const url = `${plaintext ? 'http' : 'https'}://${positional[0]}/${path}`
  return { url, method: 'POST', headers, body: prettyJson(body), suggestedEnvName: suggestedEnvironment(url), protocol: 'grpc' }
}

/** The import box takes either command. */
export function parseCommand(input: string): ParsedCurl | null {
  return /^grpcurl(\s|$)/i.test(input.trim()) ? parseGrpcurl(input) : parseCurl(input)
}

function header(headers: Record<string, string>, name: string): string {
  return Object.entries(headers).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1] ?? ''
}

/** The environment a cURL makes: URL (+ TOKEN from Authorization). */
export function environmentFromCurl(parsed: ParsedCurl): ClientVariable[] {
  let base = parsed.url
  try {
    const url = new URL(parsed.url)
    base = `${url.protocol}//${url.host}`
  } catch {
    // Keep the URL as given.
  }
  const token = header(parsed.headers, 'Authorization').replace(/^Bearer\s+/i, '')
  return [{ key: 'URL', value: base }, ...(token ? [{ key: 'TOKEN', value: token }] : [])]
}

/**
 * Apply a cURL to the open tab as a CLEAN request of the tab's protocol (a grpcurl: native gRPC)
 *: URL, path, headers and body come from the cURL only;
 * the previous headers, body, Connection, package and method are dropped.
 */
export function applyCurl(tab: ClientRequestDefinition, parsed: ParsedCurl): ClientRequestDefinition {
  const definition: ClientRequestDefinition = parsed.protocol ? { ...tab, protocol: parsed.protocol, transport: undefined } : tab
  let url = parsed.url
  let path: string | undefined
  try {
    const parsedUrl = new URL(parsed.url)
    url = `${parsedUrl.protocol}//${parsedUrl.host}`
    path = parsedUrl.pathname && parsedUrl.pathname !== '/' ? parsedUrl.pathname : undefined
  } catch {
    // Keep the URL as given.
  }
  const connect = definition.protocol === 'grpc-web' && (definition.transport === 'connect' || Object.keys(parsed.headers).some((key) => key.toLowerCase() === 'connect-protocol-version'))
  // On Connect the client sets these two for its own wire format; our own copied cURL carries the JSON form.
  const metadata: ClientMetadataInput[] = Object.entries(parsed.headers)
    .filter(([key]) => !connect || !['content-type', 'connect-protocol-version'].includes(key.toLowerCase()))
    .map(([key, value]) => ({ key, value, enabled: true }))
  return {
    protocol: definition.protocol,
    ...(connect ? { transport: 'connect' as const } : {}),
    package: { name: '', version: '' },
    url,
    ...(definition.protocol !== 'sdk' && path ? { service_path: path } : {}),
    metadata,
    variables: [],
    body: parsed.body || EMPTY_BODY,
    timeout_ms: definition.timeout_ms,
  }
}

// --- Request as documentation ---------------------------------------------------------

function fieldsToProtoMessage(typeName: string, fields: readonly ClientFieldInfo[], indent: number, collected: string[]): string {
  const pad = '  '.repeat(indent)
  const inner = '  '.repeat(indent + 1)
  const lines = [`${pad}message ${typeName} {`]
  fields.forEach((field, index) => {
    const number = index + 1
    const label = field.repeated ? 'repeated ' : field.optional ? 'optional ' : ''
    if (field.enumValues && field.enumValues.length > 0) {
      const enumName = field.name.charAt(0).toUpperCase() + field.name.slice(1)
      lines.push(`${inner}${label}${enumName} ${field.name} = ${number};`)
      collected.push([`${pad}enum ${enumName} {`, ...field.enumValues.map((value, position) => `${inner}${value} = ${position};`), `${pad}}`].join('\n'))
    } else if (field.map) {
      // The proto text prints the bare word `map` here although the schema has both types.
      lines.push(`${inner}map<${field.map.keyType}, ${field.map.valueType}> ${field.name} = ${number};`)
      if (field.map.valueFields && field.map.valueFields.length > 0) collected.push(fieldsToProtoMessage(field.map.valueType, field.map.valueFields, indent, collected))
      if (field.map.valueEnumValues && field.map.valueEnumValues.length > 0) collected.push([`${pad}enum ${field.map.valueType} {`, ...field.map.valueEnumValues.map((value, position) => `${inner}${value} = ${position};`), `${pad}}`].join('\n'))
    } else if (field.fields && field.fields.length > 0) {
      const nested = field.type || field.name.charAt(0).toUpperCase() + field.name.slice(1)
      lines.push(`${inner}${label}${nested} ${field.name} = ${number};`)
      collected.push(fieldsToProtoMessage(nested, field.fields, indent, collected))
    } else {
      lines.push(`${inner}${label}${field.type} ${field.name} = ${number};`)
    }
  })
  lines.push(`${pad}}`)
  return lines.join('\n')
}

/** `buildFullProto`: a message (and its nested messages / enums) as proto text. */
export function buildFullProto(typeName: string, fields: readonly ClientFieldInfo[]): string {
  if (fields.length === 0) return ''
  const collected: string[] = []
  const main = fieldsToProtoMessage(typeName, fields, 0, collected)
  return collected.length > 0 ? `${main}\n\n${collected.join('\n\n')}` : main
}

function formatJson(text: string): string {
  try {
    return stringifyExact(parseExact(text), 2)
  } catch {
    return text
  }
}

/** What Request as Doc shows, copies as text and draws as an image. */
export interface RequestDocModel {
  protocol: string
  packageLabel: string
  service: string
  serviceShort: string
  method: string
  template: string
  resolved: string
  path: string
  fullUrl: string
  headers: Array<{ key: string; value: string }>
  requestBody: string
  /** The last response as received: its status and body. No schema text. */
  response: { title: string; body: string } | null
}

export function requestDocModel(
  definition: ClientRequestDefinition,
  method: ClientMethod | null,
  variables: readonly ClientVariable[],
  response: ClientCallRecord | null,
): RequestDocModel {
  const literal = variables.filter((variable) => variable.value !== undefined)
  const resolved = interpolate(definition.url, literal)
  // The path, for the SDK too; a typed SDK call without a described method keeps Service.method.
  const path = definition.protocol === 'sdk'
    ? method ? computeServicePath(method.fullName) : `${definition.service_name ?? ''}.${definition.method_name ?? ''}`
    : definition.service_path ?? ''
  const service = method ? method.fullName.slice(0, method.fullName.lastIndexOf('.')) : definition.service_name ?? ''
  return {
    protocol: transportOf(definition) === 'connect' ? TRANSPORT_CHIPS.connect : definition.protocol.toUpperCase(),
    packageLabel: `${definition.package.name}@${definition.package.version}`,
    service,
    serviceShort: service.split('.').pop() ?? service,
    method: method?.fullName ?? path,
    template: definition.url,
    resolved,
    path,
    fullUrl: `${resolved.replace(/\/$/, '')}${path}`,
    headers: [
      ...definition.metadata
        .filter((entry) => entry.enabled !== false && entry.key && !(definition.hmac_enabled === true && generatedHeader(entry.key)))
        .map((entry) => ({
          key: entry.key,
          value: interpolate(entry.value ?? '', literal),
        })),
      ...(definition.hmac_enabled === true ? HMAC_PLACEHOLDERS.map(([key, value]) => ({ key, value })) : []),
    ],
    requestBody: formatJson(definition.body),
    response: response && {
      title: `${response.status}${response.status_code > 0 ? ` ${response.status_code}` : ''} (${response.duration_ms}ms)`,
      body: response.body && response.body !== '{}' && response.body !== 'null' ? formatJson(response.body) : response.error ? formatJson(response.error) : '(empty)',
    },
  }
}

/** `buildDocText`. */
/** A URL's wrap points: after `/`, `?` and `&`; the `//` of a scheme stays whole. */
export function urlPieces(url: string): string[] {
  return url.split(/(?<=[/?&])(?!\/)/)
}

/** A package or method name's wrap points: after `.`, `/` and `@`. */
export function namePieces(name: string): string[] {
  return name.split(/(?<=[./@])/)
}

export function buildDocText(model: RequestDocModel): string {
  const divider = '─'.repeat(50)
  const lines = [
    divider,
    `Protocol:  ${model.protocol}`,
    `Package:   ${model.packageLabel}`,
    `Service:   ${model.service}`,
    `Method:    ${model.method}`,
    divider,
    '',
    `URL:       ${model.template}`,
  ]
  if (model.resolved !== model.template) lines.push(`Resolved:  ${model.resolved}`)
  lines.push(`Path:      ${model.path}`, `Full URL:  ${model.fullUrl}`)
  lines.push('', divider, 'HEADERS', divider)
  if (model.headers.length === 0) lines.push('(none)')
  for (const { key, value } of model.headers) lines.push(`${key}: ${value}`)
  lines.push('', divider, 'REQUEST BODY', divider, model.requestBody)
  if (model.response) lines.push('', divider, `RESPONSE — ${model.response.title}`, divider, model.response.body)
  return lines.join('\n')
}
