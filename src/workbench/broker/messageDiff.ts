// What is different between two messages, by JSON path, without a page. It only says what differs, never which
// side is right. Values come from the server's text, so two long numbers that a browser would round alike still
// differ; a number counts by its spelling, 1.0 is not 1. Nothing here is kept beyond this page's memory.
import type { BrokerSendRow, BrokerViewAnswer, BrokerViewedMessage } from './brokerApi'
import { ExactNumber, parseExact, stringifyExact } from '../lib/exactJson'
import { isGeneratedProperty } from './brokerLogic'

export const MASKED = '***'

export type DiffKind = 'changed' | 'added' | 'removed' | 'masked'

export interface DiffRow {
  path: string
  kind: DiffKind
  /** Null where that side has nothing at this path. */
  left: string | null
  right: string | null
}

export interface MessageDiff {
  /** Null when one side has no JSON body, so its body was not compared. */
  body: DiffRow[] | null
  /** The key and the properties that are the message's own. */
  properties: DiffRow[]
  /** The ids and trace, which every send has anew: differing here says nothing about the content. */
  identity: DiffRow[]
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof ExactNumber)

/** A value at a key this object has itself: `constructor` is nobody's field until someone writes it. */
const ownValue = (value: Record<string, unknown>, key: string): unknown =>
  Object.hasOwn(value, key) ? value[key] : undefined

/** Whether a masked value is anywhere in here: what differs around it cannot be said to be all that differs. */
function holdsMasked(value: unknown): boolean {
  if (value === MASKED) return true
  if (Array.isArray(value)) return value.some(holdsMasked)
  return isObject(value) && Object.values(value).some(holdsMasked)
}

function show(value: unknown): string | null {
  return value === undefined ? null : stringifyExact(value)
}

function diffJson(left: unknown, right: unknown): DiffRow[] {
  const rows: DiffRow[] = []
  const walk = (a: unknown, b: unknown, path: string): void => {
    const row = (kind: DiffKind): void => { rows.push({ path, kind, left: show(a), right: show(b) }) }
    if (Array.isArray(a) && Array.isArray(b)) {
      for (let at = 0; at < Math.max(a.length, b.length); at += 1) walk(a[at], b[at], `${path}[${at}]`)
      return
    }
    if (isObject(a) && isObject(b)) {
      for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
        const next = /^[A-Za-z_][\w-]*$/.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`
        walk(ownValue(a, key), ownValue(b, key), next)
      }
      return
    }
    if (holdsMasked(a) || holdsMasked(b)) return row('masked')
    if (a === undefined) return row('added')
    if (b === undefined) return row('removed')
    if (show(a) !== show(b)) row('changed')
  }
  walk(left, right, '$')
  return rows
}

function diffValue(path: string, left: string | null, right: string | null): DiffRow | null {
  if (left === right && left !== MASKED) return null
  if (left === MASKED || right === MASKED) return { path, kind: 'masked', left, right }
  return { path, kind: left === null ? 'added' : right === null ? 'removed' : 'changed', left, right }
}

type Property = { key: string; value: string }

function diffProperties(left: Property[], right: Property[]): DiffRow[] {
  const value = (rows: Property[], key: string): string | null => rows.find((row) => row.key === key)?.value ?? null
  const keys = new Set([...left, ...right].map((row) => row.key))
  return [...keys].flatMap((key) => diffValue(key, value(left, key), value(right, key)) ?? [])
}

interface Side {
  key: string | null
  properties: Property[]
  /** The JSON text, or null when this side has none. */
  text: string | null
  /** Compare only this top-level field of the text. */
  field?: string
}

const isOwn = (row: Property): boolean => !isGeneratedProperty(row.key)
const isGenerated = (row: Property): boolean => isGeneratedProperty(row.key)

function diffSides(left: Side, right: Side): MessageDiff {
  const key = diffValue('key', left.key, right.key)
  const own = diffProperties(left.properties.filter(isOwn), right.properties.filter(isOwn))
  const identity = diffProperties(left.properties.filter(isGenerated), right.properties.filter(isGenerated))
  const properties = key === null ? own : [key, ...own]
  if (left.text === null || right.text === null) return { body: null, properties, identity }
  const read = (side: Side, text: string): unknown => {
    try {
      const root = parseExact(text, true)
      return side.field === undefined ? root : isObject(root) ? ownValue(root, side.field) : undefined
    } catch {
      return undefined
    }
  }
  const [a, b] = [read(left, left.text), read(right, right.text)]
  if (a === undefined || b === undefined) return { body: null, properties, identity }
  return { body: diffJson(a, b), properties, identity }
}

const sideOf = (message: BrokerViewedMessage): Side => ({
  key: message.key,
  properties: message.properties,
  text: message.body.kind === 'json' ? message.body.text ?? null : null,
})

export const diffMessages = (left: BrokerViewedMessage, right: BrokerViewedMessage): MessageDiff =>
  diffSides(sideOf(left), sideOf(right))

const allRows = (diff: MessageDiff): DiffRow[] => [...(diff.body ?? []), ...diff.properties, ...diff.identity]

export const diffCounts = (diff: MessageDiff): { differences: number; notCompared: number } => {
  const notCompared = allRows(diff).filter((row) => row.kind === 'masked').length
  return { differences: allRows(diff).length - notCompared, notCompared }
}

/** A receipt's ledger or entry id as Penguin sends it, its digits (`receiptOf`: a u64 rides as text); null for anything
 *  else, or one past what the read's number holds exactly. */
const receiptId = (value: unknown): number | null =>
  typeof value === 'string' && /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : null

/** Where a row's receipt says its message is: a partitioned topic's message is read at its partition. */
export function sampleAddress(row: BrokerSendRow): { topic: string; ledgerId: number; entryId: number } | null {
  const { receipt, topic } = row
  const ledgerId = receiptId(receipt?.ledger_id)
  const entryId = receiptId(receipt?.entry_id)
  if (topic === null || ledgerId === null || entryId === null) return null
  const { partition } = receipt!
  const partitioned = typeof partition === 'number' && partition >= 0 && !topic.endsWith(`-partition-${partition}`)
  return { topic: partitioned ? `${topic}-partition-${partition}` : topic, ledgerId, entryId }
}

export type SampleProblem = 'none' | 'unread' | 'batch_unknown'

/** The sample's own message in what its receipt's entry answered. A place in a batch that cannot be told is no sample. */
export function sampleMessage(
  answer: BrokerViewAnswer,
  row: BrokerSendRow,
): { message: BrokerViewedMessage; entryId: string | null } | { problem: SampleProblem } {
  const { entry } = answer
  if (answer.result !== 'ENTRY' || entry === null || entry.messages.length === 0) return { problem: 'unread' }
  const place = row.receipt?.batch_index
  const capped = entry.limits.some((limit) => limit.kind === 'batch_capped')
  const message = typeof place === 'number'
    ? entry.messages.find((one) => one.index === place)
    : entry.messages.length === 1 && !capped ? entry.messages[0] : undefined
  return message === undefined ? { problem: 'batch_unknown' } : { message, entryId: entry.entry_id }
}

export interface PinnedMessage {
  entryId: string | null
  message: BrokerViewedMessage
}

export type Against =
  | { kind: 'message'; entryId: string | null; message: BrokerViewedMessage }
  | { kind: 'sample'; entryId: string | null; message: BrokerViewedMessage }
  | { kind: 'sample_problem'; problem: SampleProblem }

export interface CompareState {
  pinned: PinnedMessage | null
  against: Against | null
  /** The right to read this topic has gone: nothing read under it stays on screen. */
  revoked: boolean
}

export const NO_COMPARE: CompareState = { pinned: null, against: null, revoked: false }

export type CompareEvent =
  | { type: 'pinned'; pinned: PinnedMessage }
  | { type: 'unpinned' }
  /** `forPin` is the pin it was asked for: an answer for one taken away since lands nowhere. */
  | { type: 'compared'; forPin: PinnedMessage; against: Against }
  | { type: 'revoked' }
  /** A read came back: the right is there again. */
  | { type: 'read' }

export function compareReducer(state: CompareState, event: CompareEvent): CompareState {
  switch (event.type) {
    case 'pinned': return { pinned: event.pinned, against: null, revoked: false }
    case 'unpinned': return NO_COMPARE
    case 'compared': return state.pinned === event.forPin ? { ...state, against: event.against } : state
    // Said again changes nothing, so whoever says it in an effect cannot go round for ever.
    case 'revoked': return state.revoked && state.pinned === null && state.against === null
      ? state
      : { pinned: null, against: null, revoked: true }
    case 'read': return state.revoked ? { ...state, revoked: false } : state
  }
}
