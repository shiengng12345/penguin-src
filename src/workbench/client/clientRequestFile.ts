// A request as a file of our own: the request and its exact package, to download and import. It carries no values
// of the person who wrote it: whoever imports it sends with their own environment's values. The file is untrusted
// input when read.
import type { ClientMetadataInput, ClientPinnedPackage, ClientRequestDefinition } from './clientApi'
import { generatedHeader } from './clientDiagnostics'
import { CREDENTIAL_NAME } from '../lib/credentialName'

const FORMAT = 'penguin-request'
const VERSION = 1
export const REQUEST_FILE_MAX_BYTES = 256 * 1024

/** A header whose literal value would be a credential: only references travel. */
const credentialHeader = (key: string) => CREDENTIAL_NAME.test(key)
const REFERENCE = /\{\{\s*[^{}\s]+\s*\}\}/
const REFERENCES = new RegExp(REFERENCE.source, 'g')
/** Only references, with at most an auth scheme word: `Bearer {{ TOKEN }}` travels, `a=secret; b={{ B }}` does not. */
const onlyReferences = (value: string) => REFERENCE.test(value) && /^(bearer|basic|token)?$/i.test(value.replace(REFERENCES, '').trim())

function fileMetadata(definition: ClientRequestDefinition): ClientMetadataInput[] {
  return definition.metadata
    .filter((entry) => !(definition.hmac_enabled && generatedHeader(entry.key)))
    .map((entry) => {
      const value = entry.value ?? ''
      const kept = !credentialHeader(entry.key) || onlyReferences(value)
      return { key: entry.key, value: kept ? value : '', enabled: entry.enabled !== false }
    })
}

/** The file's text: no request variables (own values), no credential literals, no signing placeholders. */
export function requestFileText(definition: ClientRequestDefinition, name: string): string {
  const { variables: _own, connection_id: _old, signing_key: key, ...request } = definition
  const file = {
    ...request,
    // A user:password in the address is a credential literal too.
    url: definition.url.replace(/^(https?:\/\/)[^/?#]*@/i, '$1'),
    metadata: fileMetadata(definition),
    ...(key && /^\s*\{\{\s*[^{}\s]+\s*\}\}\s*$/.test(key.variable) ? { signing_key: key } : {}),
  }
  return JSON.stringify({ format: FORMAT, version: VERSION, name, definition: file }, null, 2)
}

export function requestFileName(name: string): string {
  const stem = name.trim().replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
  return `${stem || 'request'}.penguin.json`
}

// --- A package reference as a request file may name it, for the import's own check.

export function validPackageName(name: string): boolean {
  if (name.length === 0 || name.length > 214) return false
  const segment = (part: string, upper: boolean) => (upper ? /^[A-Za-z0-9._-]+$/ : /^[a-z0-9._-]+$/).test(part) && !/^[._]/.test(part)
  if (!name.startsWith('@')) return segment(name, false)
  const [scope, pkg, ...rest] = name.slice(1).split('/')
  return rest.length === 0 && pkg !== undefined && segment(scope, false) && segment(pkg, true)
}

export function validExactVersion(version: string): boolean {
  return version.length > 0 && version.length <= 64 && /^\d+\.\d+\.\d+([-+][A-Za-z0-9.+-]*)?$/.test(version)
}

// --- Reading -------------------------------------------------------------------------------

export type RequestFileRead =
  | { ok: true; name: string; definition: ClientRequestDefinition }
  | { ok: false; reason: 'tooLarge' | 'notJson' | 'notRequestFile' | 'invalid'; field?: string }

const STRING_FIELDS = ['service_path', 'service_name', 'method_name', 'method_full_name', 'signing_service'] as const
const KNOWN_FIELDS = new Set(['protocol', 'package', 'url', 'transport', 'body', 'metadata', 'timeout_ms', 'hmac_enabled', 'signing_key', ...STRING_FIELDS])

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const onlyKeys = (value: Record<string, unknown>, keys: string[]) => Object.keys(value).every((key) => keys.includes(key))

/** The first field that is wrong, or null when the definition is one we would write. */
function invalidField(input: Record<string, unknown>): string | null {
  const pkg = input.package
  const checks: Array<[string, boolean]> = [
    ['fields', Object.keys(input).every((key) => KNOWN_FIELDS.has(key))],
    ['protocol', input.protocol === 'grpc' || input.protocol === 'grpc-web' || input.protocol === 'sdk'],
    ['package', isObject(pkg) && onlyKeys(pkg, ['name', 'version']) && typeof pkg.name === 'string' && typeof pkg.version === 'string' && validPackageName(pkg.name) && validExactVersion(pkg.version)],
    ['url', typeof input.url === 'string' && input.url.length <= 2048 && (/^https?:\/\//i.test(input.url) || /^\{\{/.test(input.url))],
    ['transport', input.transport === undefined || input.transport === 'grpc-web' || input.transport === 'connect'],
    ['body', typeof input.body === 'string'],
    ['metadata', Array.isArray(input.metadata) && input.metadata.every((entry) => isObject(entry) && onlyKeys(entry, ['key', 'value', 'enabled']) && typeof entry.key === 'string' && typeof (entry.value ?? '') === 'string' && typeof (entry.enabled ?? true) === 'boolean')],
    ['timeout_ms', input.timeout_ms === undefined || (Number.isInteger(input.timeout_ms) && (input.timeout_ms as number) > 0)],
    ['hmac_enabled', input.hmac_enabled === undefined || typeof input.hmac_enabled === 'boolean'],
    ['signing_key', input.signing_key === undefined || (isObject(input.signing_key) && onlyKeys(input.signing_key, ['variable']) && typeof input.signing_key.variable === 'string')],
    ...STRING_FIELDS.map((field): [string, boolean] => [field, input[field] === undefined || typeof input[field] === 'string']),
  ]
  return checks.find(([, ok]) => !ok)?.[0] ?? null
}

export function readRequestFile(text: string): RequestFileRead {
  if (new TextEncoder().encode(text).length > REQUEST_FILE_MAX_BYTES) return { ok: false, reason: 'tooLarge' }
  let file: unknown
  try {
    file = JSON.parse(text)
  } catch {
    return { ok: false, reason: 'notJson' }
  }
  if (!isObject(file) || file.format !== FORMAT || file.version !== VERSION) return { ok: false, reason: 'notRequestFile' }
  if (!onlyKeys(file, ['format', 'version', 'name', 'definition']) || typeof file.name !== 'string' || !isObject(file.definition)) return { ok: false, reason: 'invalid', field: 'file' }
  const field = invalidField(file.definition)
  if (field) return { ok: false, reason: 'invalid', field }
  const definition = file.definition as unknown as ClientRequestDefinition
  return { ok: true, name: file.name, definition: { ...definition, variables: [] } }
}

// --- The package a request needs ------------------------------------------------------------

export interface MissingPackage {
  name: string
  version: string
  /** The installed version of that package, which installing this one switches. */
  switchFrom: { version: string } | null
}

/** The exact package version a request names when it is not installed here. */
export function missingPackage(definition: ClientRequestDefinition, packages: readonly ClientPinnedPackage[]): MissingPackage | null {
  const { name, version } = definition.package
  if (!name || !version) return null
  if (packages.some((entry) => entry.package.name === name && entry.package.version === version)) return null
  const mine = packages.find((entry) => entry.protocol === definition.protocol && entry.package.name === name)
  return { name, version, switchFrom: mine ? { version: mine.package.version } : null }
}
