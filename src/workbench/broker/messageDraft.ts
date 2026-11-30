// The message being written: all of it moves together, so it is one reducer and one
// check. It lives only in this page's memory; the server keeps a digest and a size.
import type { BrokerSendInput, BrokerViewAnswer } from './brokerApi'
import { EMPTY_BODY } from '../features/workbench/emptyBody'
import { TRACEPARENT, isGeneratedProperty, maskedParts } from './brokerLogic'
import { templateBody } from './templateBody'
import { isFilled, resolveJson, resolveText, type VariableValues } from './messageVariables'

export type MessageMode = 'json' | 'text'
export type DeclaredKind = 'none' | NonNullable<BrokerSendInput['declared_schema']>['kind']

export interface PropertyRow {
  id: number
  key: string
  value: string
  /** Off: kept in the table, not sent. Absent means on. */
  enabled?: boolean
}

export type MessageProblem =
  | 'broker.send.badJson'
  | 'broker.send.badProperty'
  | 'broker.send.needTopic'
  | 'broker.send.maskedLeft'
  | 'broker.send.badDeclared'
  | 'broker.send.noFormat'
  | 'broker.variables.missing'
  | 'broker.variables.badValue'
  | 'broker.template.none'

export interface MessageDraft {
  /** Null until a person chooses: then it is the target's first mode. */
  mode: MessageMode | null
  /** Null until a person writes: then it is an empty body. Written, it stays when the target changes. */
  body: string | null
  /** It came from a real message, whose masked values must be replaced before it can go. */
  fromTemplate: boolean
  /** That message came parsed, not as its text, so a very long number in it may have changed on the way. */
  templateInexact: boolean
  /** The address a real message in this draft was read at. */
  readFrom: string | null
  messageKey: string
  properties: PropertyRow[]
  nextRowId: number
  /** The values of the `{{ }}` names. They stay when the body changes, and go no further than this page's memory. */
  variables: VariableValues
  /** The schema the producer declares, for a namespace that enforces one. */
  declaredKind: DeclaredKind
  declaredDefinition: string
  problem: MessageProblem | null
}

export type DraftEvent =
  | { type: 'restarted' }
  /** Written in an editor, that editor's mode is chosen: text written as text stays text on the next target. */
  | { type: 'body_edited'; body: string; mode: 'json' | 'text' }
  | { type: 'mode_chosen'; mode: MessageMode }
  /** A real message as a start. Its mode and key, when it says them. */
  | {
    type: 'template_loaded'
    body: string
    properties: Array<{ key: string; value: string }>
    mode?: 'json' | 'text'
    key?: string | null
    /** The body is the server's text of the message, numbers as they were written. */
    literal: boolean
    readFrom?: string | null
  }
  | { type: 'key_edited'; key: string }
  | { type: 'property_added' }
  | { type: 'property_edited'; id: number; change: { key?: string; value?: string; enabled?: boolean } }
  | { type: 'property_removed'; id: number }
  | { type: 'traceparent_generated'; value: string }
  | { type: 'variable_edited'; name: string; value: string }
  | { type: 'declared_kind_chosen'; kind: DeclaredKind }
  | { type: 'declared_definition_edited'; text: string }
  | { type: 'problem'; problem: MessageProblem | null }
  /** What came from a real message goes, and what a person wrote from scratch stays. */
  | { type: 'read_revoked' }

export const NEW_DRAFT: MessageDraft = {
  mode: null,
  body: null,
  fromTemplate: false,
  templateInexact: false,
  readFrom: null,
  messageKey: '',
  properties: [],
  nextRowId: 1,
  variables: {},
  declaredKind: 'none',
  declaredDefinition: '',
  problem: null,
}

/** What a topic can be written as: JSON or text. */
export const MESSAGE_MODES: readonly MessageMode[] = ['json', 'text']

/** The mode in use: the chosen one, else JSON. */
export function modeOf(draft: MessageDraft): MessageMode {
  return draft.mode ?? 'json'
}

/** The body in use: what a person wrote, or an empty one. */
export function bodyOf(draft: MessageDraft): string {
  if (draft.body !== null) return draft.body
  return modeOf(draft) === 'text' ? '' : EMPTY_BODY
}

/** Whether anything beside the body is set: then its part of the page opens by itself. */
export const hasOptions = (draft: MessageDraft): boolean =>
  draft.messageKey !== '' || draft.properties.length > 0 || draft.declaredKind !== 'none'

function withTraceparent(draft: MessageDraft, value: string): MessageDraft {
  if (draft.properties.some((row) => row.key === TRACEPARENT)) {
    return { ...draft, properties: draft.properties.map((row) => row.key === TRACEPARENT ? { ...row, value } : row) }
  }
  const row = { id: draft.nextRowId, key: TRACEPARENT, value }
  return { ...draft, properties: [...draft.properties, row], nextRowId: draft.nextRowId + 1 }
}

export function messageDraftReducer(draft: MessageDraft, event: DraftEvent): MessageDraft {
  switch (event.type) {
    // Picking a topic on purpose: the body starts again.
    case 'restarted':
      return {
        ...draft,
        mode: null,
        body: null,
        fromTemplate: false,
        templateInexact: false,
        problem: null,
      }
    case 'body_edited':
      return { ...draft, body: event.body, mode: event.mode, problem: null }
    case 'mode_chosen': return { ...draft, mode: event.mode, problem: null }
    case 'template_loaded': {
      const properties = event.properties.map((row, index) => ({ ...row, id: draft.nextRowId + index }))
      return {
        ...draft,
        mode: event.mode ?? 'json',
        body: event.body,
        messageKey: event.key ?? draft.messageKey,
        fromTemplate: true,
        templateInexact: !event.literal,
        readFrom: event.readFrom ?? null,
        properties,
        nextRowId: draft.nextRowId + properties.length,
        problem: null,
      }
    }
    case 'key_edited': return { ...draft, messageKey: event.key }
    case 'property_added': return {
      ...draft,
      properties: [...draft.properties, { id: draft.nextRowId, key: '', value: '' }],
      nextRowId: draft.nextRowId + 1,
    }
    case 'property_edited': return {
      ...draft,
      properties: draft.properties.map((row) => row.id === event.id ? { ...row, ...event.change } : row),
      problem: null,
    }
    case 'property_removed': return { ...draft, properties: draft.properties.filter((row) => row.id !== event.id) }
    case 'traceparent_generated': return withTraceparent(draft, event.value)
    case 'variable_edited':
      return { ...draft, variables: { ...draft.variables, [event.name]: event.value }, problem: null }
    case 'declared_kind_chosen': return { ...draft, declaredKind: event.kind, problem: null }
    case 'declared_definition_edited': return { ...draft, declaredDefinition: event.text, problem: null }
    case 'problem': return { ...draft, problem: event.problem }
    // Picking a topic keeps the key and properties it brought, so `readFrom` outlives `fromTemplate`.
    case 'read_revoked': return draft.fromTemplate || draft.readFrom !== null
      ? { ...NEW_DRAFT, nextRowId: draft.nextRowId }
      : draft
  }
}

const hasMasked = (text: string): boolean => maskedParts(text).some((part) => part.masked)

/** Whether a message still reads *** anywhere it can be sent from. */
export const holdsMasked = (body: string, key: string, properties: ReadonlyArray<{ value: string }>): boolean =>
  hasMasked(body) || key === '***' || properties.some((row) => row.value === '***')

function jsonProblem(draft: MessageDraft): MessageProblem | null {
  if (modeOf(draft) === 'text') return null
  try {
    JSON.parse(bodyOf(draft))
    return null
  } catch {
    return 'broker.send.badJson'
  }
}

export interface SendTarget {
  connectionId: string
  topic: string
}

export interface DraftVariables {
  /** The message as it would go. */
  body: string
  properties: Array<{ key: string; value: string }>
  /** Every name the body and the properties use, each once. */
  names: string[]
  missing: string[]
  unconverted: string[]
  literalKeys: string[]
}

/** The draft's message with its variables replaced, and what is known about them. Derived, never stored. */
export function draftVariables(draft: MessageDraft): DraftVariables {
  const written = bodyOf(draft)
  const { variables } = draft
  const body = modeOf(draft) === 'text'
    ? resolveText(written, variables)
    : resolveJson(written, variables, null)
  const sent = draft.properties.filter((row) => row.enabled !== false)
  const values = sent.map((row) => resolveText(row.value, variables))
  const names = [...new Set([...body.names, ...values.flatMap((value) => value.names)])]
  return {
    body: body.text,
    properties: sent.map((row, index) => ({ key: row.key.trim(), value: values[index]!.text })),
    names,
    missing: names.filter((name) => !isFilled(variables, name)),
    unconverted: body.unconverted,
    literalKeys: body.literalKeys,
  }
}

function draftProblem(draft: MessageDraft, target: SendTarget, resolved: DraftVariables): MessageProblem | null {
  if (target.topic === '') return 'broker.send.needTopic'
  const json = jsonProblem(draft)
  if (json !== null) return json
  if (resolved.missing.length > 0) return 'broker.variables.missing'
  if (resolved.unconverted.length > 0) return 'broker.variables.badValue'
  if (draft.properties.some((row) => row.enabled !== false && row.key.trim() === '')) return 'broker.send.badProperty'
  if (draft.declaredKind !== 'none' && draft.declaredDefinition.trim() === '') return 'broker.send.badDeclared'
  return draft.fromTemplate && holdsMasked(resolved.body, draft.messageKey, resolved.properties) ? 'broker.send.maskedLeft' : null
}

const declaredOf = ({ declaredDefinition: definition, declaredKind: kind }: MessageDraft): Partial<BrokerSendInput> =>
  kind === 'none' ? {} : { declared_schema: { kind, definition } }

/** The request this draft makes, or what stops it. Nothing here reaches the server until it is whole. */
export function buildSendInput(
  draft: MessageDraft,
  target: SendTarget,
  idempotencyKey: string,
): { input: BrokerSendInput } | { problem: MessageProblem } {
  const resolved = draftVariables(draft)
  const problem = draftProblem(draft, target, resolved)
  if (problem !== null) return { problem }
  return {
    input: {
      connection_id: target.connectionId,
      idempotency_key: idempotencyKey,
      topic: target.topic,
      content_type: modeOf(draft) === 'text' ? 'text' : 'json',
      body: resolved.body,
      key: draft.messageKey === '' ? null : draft.messageKey,
      properties: resolved.properties,
      ...declaredOf(draft),
    },
  }
}

export type TemplateEvent = Extract<DraftEvent, { type: 'template_loaded' }>
type ViewedMessage = NonNullable<BrokerViewAnswer['entry']>['messages'][number]

/**
 * A real message as a starting point, masked values still masked: the newest with a JSON body. Its ids and
 * trace stay behind. Only JSON gives a template; one without the server's text starts parsed and says so.
 */
export function templateFrom(answer: BrokerViewAnswer, choice: { readFrom?: string } = {}): TemplateEvent | null {
  const { readFrom = null } = choice
  const messages = answer.entry?.messages ?? []
  const message: ViewedMessage | undefined = [...messages].reverse().find((one) => one.body.kind === 'json')
  if (message?.body.kind !== 'json') return null
  const start = templateBody(message.body)
  return {
    type: 'template_loaded',
    ...start,
    key: message.key ?? '',
    properties: message.properties.filter((row) => !isGeneratedProperty(row.key)),
    readFrom,
  }
}

const hexOf = (bytes: Uint8Array): string => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')

/**
 * W3C Trace Context `traceparent`: `00-<trace-id>-<parent-id>-<flags>`, lower-case hex, a
 * 16-byte trace id and an 8-byte parent id, neither all zeros, flags 01 for sampled.
 * The server holds a value to the same rule and refuses any other.
 */
export function newTraceparent(fill: (bytes: Uint8Array) => void = (bytes) => crypto.getRandomValues(bytes)): string {
  const part = (size: number): string => {
    const bytes = new Uint8Array(size)
    do fill(bytes); while (bytes.every((byte) => byte === 0))
    return hexOf(bytes)
  }
  return `00-${part(16)}-${part(8)}-01`
}
