// Pure helpers for the Client page (no React, no network), unit-tested directly: `interpolate` (as
// src/lib/environment-store.ts), the field model and default bodies (as packages/core/src/proto-parser.ts), the body
// assistant and the request definition as a call takes it (the tab transforms are in ./clientTabs.ts).
import type { ClientFieldInfo, ClientMethod, ClientPinnedPackage, ClientRequestDefinition, ClientVariable } from './clientApi'
import { t } from '../lib/i18n'
import { EMPTY_BODY } from '../features/workbench/emptyBody'

// --- variables -------------------------------------

/** `interpolate`: `{{ key }}` → value (case-insensitive), unknown keys kept. */
export function interpolate(template: string, variables: readonly ClientVariable[]): string {
  return template.replace(/\{\{\s*(\w+)\s*\}\}/g, (_match, key: string) => {
    const variable = variables.find((candidate) => candidate.key.toLowerCase() === key.toLowerCase())
    return variable?.value ?? `{{${key}}}`
  })
}

export { EMPTY_BODY }

/** A body of exactly `{}` shows as {@link EMPTY_BODY}; anything else stays as it is. */
export function bodyForEditor(body: string): string {
  return body === '{}' ? EMPTY_BODY : body
}

export const ADDRESS_KEYS = ['GRPC_URL', 'URL'] as const
export type AddressKey = (typeof ADDRESS_KEYS)[number]

/** A new tab's address, whatever its protocol; the person writes anything there, like Postman. */
export const DEFAULT_URL = '{{ URL }}'

/** This name has no value: it is not defined, or blank. No value here is a secret or a member's own slot: filled elsewhere. */
export function variableEmpty(name: string, variables: ReadonlyArray<{ key: string; value?: string }>): boolean {
  const found = variables.find((variable) => variable.key.toLowerCase() === name.toLowerCase())
  return !found || (found.value !== undefined && !found.value.trim())
}

/** The address uses a variable that is not defined or has an empty value, anywhere in it. */
export function addressMissing(url: string, variables: ReadonlyArray<{ key: string; value?: string }>): boolean {
  return variableNames(url).some((name) => variableEmpty(name, variables))
}

/** Shown as an address field, not a row: a literal under one of the two names. */
export function isAddressVariable(variable: { key: string; value?: string }): boolean {
  return typeof variable.value === 'string' && ADDRESS_KEYS.some((key) => key === variable.key.toUpperCase())
}

export function addressValue(variables: ReadonlyArray<{ key: string; value?: string }>, key: AddressKey): string {
  return variables.find((variable) => isAddressVariable(variable) && variable.key.toUpperCase() === key)?.value ?? ''
}

/** Sets one address; an environment without it gets it only when there is something to store. */
export function withAddress<T extends { key: string; value?: string }>(variables: readonly T[], key: AddressKey, value: string, make: (added: { key: string; value: string }) => T): T[] {
  if (variables.some((variable) => isAddressVariable(variable) && variable.key.toUpperCase() === key)) {
    return variables.map((variable) => (isAddressVariable(variable) && variable.key.toUpperCase() === key ? { ...variable, value } : variable))
  }
  return value === '' ? [...variables] : [make({ key, value }), ...variables]
}

/** Every `{{name}}` a text uses, in order, without duplicates. */
export function variableNames(template: string): string[] {
  const names: string[] = []
  for (const match of template.matchAll(/\{\{\s*(\w+)\s*\}\}/g)) {
    const name = match[1]!
    if (!names.some((known) => known.toLowerCase() === name.toLowerCase())) names.push(name)
  }
  return names
}

/** A4: `localhost` on the server is the server, not the user's computer. */
export function isLoopbackUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.replace(/^\[|\]$/g, '').toLowerCase()
    return host === 'localhost' || host.endsWith('.localhost') || host === '::1' || host.startsWith('127.') || host === '0.0.0.0'
  } catch {
    return false
  }
}

// --- request definitions sent to the API ------------------------------------------

/**
 * A tab remembers the package version it was opened with, and the person may have switched since:
 * the version they selected is what they mean, so the request follows it. `exact` (a request file's tab)
 * names its version on purpose: it is never swapped.
 */
export function followSelectedVersion(definition: ClientRequestDefinition, packages: ClientPinnedPackage[], exact = false): ClientRequestDefinition {
  if (exact) return definition
  const selected = packages.find((entry) => entry.protocol === definition.protocol && entry.package.name === definition.package.name)
  return selected && selected.package.version !== definition.package.version
    ? { ...definition, package: { ...definition.package, version: selected.package.version } }
    : definition
}

/** The definition as a call takes it: presentation-only fields (`stripped`) are removed. */
export function apiDefinition(definition: ClientRequestDefinition): ClientRequestDefinition {
  const clean = <T extends object>(entries: T[] | undefined): T[] =>
    (entries ?? []).map((entry) => {
      const { stripped: _stripped, ...rest } = entry as T & { stripped?: boolean }
      return rest as T
    })
  // Tabs stored before Connections were removed may still carry one.
  const { connection_id: _pinned, ...rest } = definition
  const out: ClientRequestDefinition = { ...rest, body: rest.body === EMPTY_BODY ? '{}' : rest.body, metadata: clean(rest.metadata) }
  if (rest.variables !== undefined) out.variables = clean(rest.variables)
  return out
}

/** The Client calls unary methods only. */
export function isStreaming(method: Pick<ClientMethod, 'requestStream' | 'responseStream'>): boolean {
  return method.requestStream === true || method.responseStream === true
}

// --- B4 parameter assistant -----------------

const INTEGER_TYPES = new Set(['int32', 'int64', 'uint32', 'uint64', 'sint32', 'sint64', 'fixed32', 'fixed64', 'sfixed32', 'sfixed64'])
const LONG_TYPES = new Set(['int64', 'uint64', 'sint64', 'fixed64', 'sfixed64'])

export interface FieldRow {
  path: string
  type: string
  required: boolean
  repeated: boolean
  enumValues?: string[]
}

/** The request fields as a flat list (nested messages as `a.b`). */
export function fieldRows(fields: readonly ClientFieldInfo[], prefix = ''): FieldRow[] {
  const rows: FieldRow[] = []
  for (const field of fields) {
    const path = prefix ? `${prefix}.${field.name}` : field.name
    rows.push({ path, type: field.type, required: !field.optional, repeated: field.repeated, enumValues: field.enumValues })
    if (field.fields && field.fields.length > 0) rows.push(...fieldRows(field.fields, field.repeated ? `${path}[]` : path))
  }
  return rows
}

export interface BodyIssue {
  path: string
  message: string
  severity: 'error' | 'warning'
}

function typeOf(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

/** Stands for a `{{var}}` whole-value placeholder: accepted by every check. */
const PLACEHOLDER = Symbol('placeholder')

function checkScalar(field: ClientFieldInfo, value: unknown, path: string, issues: BodyIssue[]): void {
  if (value === null || value === PLACEHOLDER) return
  if (field.enumValues && field.enumValues.length > 0) {
    if (typeof value === 'string' && !field.enumValues.includes(value)) {
      issues.push({ path, message: t('assist.oneOf', { values: field.enumValues.join(', ') }), severity: 'error' })
    } else if (typeof value !== 'string' && typeof value !== 'number') {
      issues.push({ path, message: t('assist.enum'), severity: 'error' })
    }
    return
  }
  if (INTEGER_TYPES.has(field.type)) {
    const integer = typeof value === 'number' ? Number.isInteger(value) : typeof value === 'string' && /^-?\d+$/.test(value)
    if (!integer) issues.push({ path, message: t('assist.integer', { type: field.type }), severity: 'error' })
    else if (LONG_TYPES.has(field.type) && typeof value === 'number' && !Number.isSafeInteger(value)) {
      issues.push({ path, message: t('assist.big', { type: field.type }), severity: 'warning' })
    }
  } else if (field.type === 'float' || field.type === 'double') {
    if (typeof value !== 'number') issues.push({ path, message: t('assist.number', { type: field.type }), severity: 'error' })
  } else if (field.type === 'bool') {
    if (typeof value !== 'boolean') issues.push({ path, message: t('assist.bool'), severity: 'error' })
  } else if (field.type === 'string' || field.type === 'bytes') {
    if (typeof value !== 'string') issues.push({ path, message: t('assist.string', { type: field.type }), severity: 'error' })
  }
}

function checkObject(fields: readonly ClientFieldInfo[], value: unknown, path: string, issues: BodyIssue[]): void {
  if (value === PLACEHOLDER) return
  if (typeOf(value) !== 'object') {
    issues.push({ path: path || '$', message: t('assist.object', { got: typeOf(value) }), severity: 'error' })
    return
  }
  const object = value as Record<string, unknown>
  const known = new Set(fields.map((field) => field.name))
  for (const key of Object.keys(object)) {
    if (!known.has(key)) issues.push({ path: path ? `${path}.${key}` : key, message: t('assist.notField'), severity: 'warning' })
  }
  for (const field of fields) {
    const fieldPath = path ? `${path}.${field.name}` : field.name
    const fieldValue = object[field.name]
    if (fieldValue === undefined) {
      if (!field.optional && !field.repeated && field.fields === undefined) {
        issues.push({ path: fieldPath, message: t('assist.missing'), severity: 'warning' })
      }
      continue
    }
    if (fieldValue === PLACEHOLDER) continue
    if (field.type === 'map') {
      if (typeOf(fieldValue) !== 'object') issues.push({ path: fieldPath, message: t('assist.map'), severity: 'error' })
      continue
    }
    if (field.repeated) {
      if (!Array.isArray(fieldValue)) {
        issues.push({ path: fieldPath, message: t('assist.list'), severity: 'error' })
        continue
      }
      fieldValue.forEach((item, index) => {
        if (field.fields) checkObject(field.fields, item, `${fieldPath}[${index}]`, issues)
        else checkScalar(field, item, `${fieldPath}[${index}]`, issues)
      })
      continue
    }
    if (field.fields) checkObject(field.fields, fieldValue, fieldPath, issues)
    else checkScalar(field, fieldValue, fieldPath, issues)
  }
}

/**
 * Check a JSON request body against the method's request fields before
 * sending: invalid JSON, wrong types, unknown enum names (errors), unknown
 * or missing fields and unsafe 64-bit numbers (warnings). `{{var}}`
 * placeholders are accepted wherever a value is expected.
 */
export function validateBody(fields: readonly ClientFieldInfo[], body: string): BodyIssue[] {
  // A placeholder may stand for any value: quote bare ones so JSON parses.
  const text = body.replace(/(:\s*|\[\s*|,\s*)(\{\{\s*\w+\s*\}\})(?=\s*[,}\]])/g, '$1"$2"')
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (error) {
    return [{ path: '$', message: t('assist.json', { detail: error instanceof Error ? error.message : 'parse error' }), severity: 'error' }]
  }
  const issues: BodyIssue[] = []
  // A whole-value placeholder stands for ANY value (scalar, list or object):
  // it is replaced by a sentinel that every type check accepts.
  const placeholders = (candidate: unknown): unknown => {
    if (typeof candidate === 'string' && /^\{\{\s*\w+\s*\}\}$/.test(candidate)) return PLACEHOLDER
    if (Array.isArray(candidate)) return candidate.map(placeholders)
    if (typeOf(candidate) === 'object') {
      const out: Record<string, unknown> = {}
      for (const [key, item] of Object.entries(candidate as Record<string, unknown>)) out[key] = placeholders(item)
      return out
    }
    return candidate
  }
  checkObject(fields, placeholders(value), '', issues)
  return issues
}

/** `generateDefaultJson`: a starter body with every required field. */
export function generateDefaultJson(fields: readonly ClientFieldInfo[]): Record<string, unknown> {
  const object: Record<string, unknown> = {}
  for (const field of fields) {
    if (field.optional) continue
    if (field.repeated) object[field.name] = field.fields ? [generateDefaultJson(field.fields)] : []
    else if (field.fields) object[field.name] = generateDefaultJson(field.fields)
    else if (field.enumValues && field.enumValues.length > 0) object[field.name] = field.enumValues[0]
    else if (INTEGER_TYPES.has(field.type)) object[field.name] = 0
    else if (field.type === 'float' || field.type === 'double') object[field.name] = 0.0
    else if (field.type === 'bool') object[field.name] = false
    else if (field.type === 'string' || field.type === 'bytes') object[field.name] = ''
    else if (field.type === 'map') object[field.name] = {}
    else object[field.name] = null
  }
  return object
}
