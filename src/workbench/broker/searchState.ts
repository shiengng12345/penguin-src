// A search as the page knows it, without a page: what was asked, what the frames said, and what may be
// said about it. The value stays in the form and in the request; nothing here holds it. Everything
// goes when the page does.
import type {
  BrokerSearchEnd, BrokerSearchFound, BrokerSearchKind, BrokerSearchProgress, BrokerSearchRequest, BrokerSearchScan,
} from './brokerApi'
import type { SseEvent } from '../lib/sse'

/** Rows moving at once, as the plan says; the rest are simply there. */
export const MOST_TOPICS = 3

export interface SearchFields {
  connectionId: string
  topics: string[]
  from: string
  to: string
  kind: BrokerSearchKind
  value: string
}

export type SearchFieldProblem =
  | 'broker.search.problem.topic'
  | 'broker.search.problem.window'
  | 'broker.search.problem.value'

/** A date input's text as a time; `null` when it is not one. */
const timeOf = (text: string): number | null => {
  const at = new Date(text).getTime()
  return Number.isFinite(at) ? at : null
}

/** The request these fields describe, or what is wrong with them. The server holds the numbers: this only saves a trip. */
export function searchRequest(fields: SearchFields): { request: BrokerSearchRequest } | { problem: SearchFieldProblem } {
  const topics = fields.topics.map((topic) => topic.trim()).filter((topic) => topic !== '')
  if (topics.length === 0 || topics.length > MOST_TOPICS || new Set(topics).size !== topics.length) {
    return { problem: 'broker.search.problem.topic' }
  }
  const from = timeOf(fields.from)
  const to = timeOf(fields.to)
  if (from === null || to === null || to < from) return { problem: 'broker.search.problem.window' }
  if (fields.value.trim() === '') return { problem: 'broker.search.problem.value' }
  return {
    request: {
      connection_id: fields.connectionId,
      topics,
      from_ms: from,
      // A minute's text means all of that minute.
      to_ms: fields.to.length <= 16 ? to + 59_999 : to,
      kind: fields.kind,
      value: fields.value.trim(),
    },
  }
}

export interface FoundRow {
  /** Numbered here, in the order they came. */
  id: number
  found: BrokerSearchFound
}

export type SearchStatus = 'idle' | 'running' | 'ended' | 'stopped' | 'lost' | 'refused'

export interface SearchState {
  status: SearchStatus
  rows: readonly FoundRow[]
  /** The rows moving now, and only those that came by a matching frame. */
  progress: BrokerSearchProgress | null
  end: BrokerSearchEnd | null
  window: { from_ms: number; to_ms: number } | null
  gaps: number
  skipped: number
  problem: { message: string; details?: Record<string, unknown> } | null
}

export const NO_SEARCH: SearchState = {
  status: 'idle',
  rows: [],
  progress: null,
  end: null,
  window: null,
  gaps: 0,
  skipped: 0,
  problem: null,
}

export type SearchEvent =
  | { type: 'started'; window: { from_ms: number; to_ms: number } }
  | { type: 'refused'; message: string; details?: Record<string, unknown> }
  | { type: 'frame'; frame: SseEvent }
  | { type: 'stream-ended' }
  | { type: 'stopped' }

const ACCESS_CHANGED = new Set(['CONNECTION_CHANGED'])

export const accessChanged = (end: BrokerSearchEnd | null): boolean => end !== null && ACCESS_CHANGED.has(end.reason)

function onFrame(state: SearchState, frame: SseEvent): SearchState {
  let data: unknown
  try {
    data = JSON.parse(frame.data)
  } catch {
    return state
  }
  switch (frame.event) {
    case 'found': {
      const id = state.rows.length + 1
      const rows = [...state.rows, { id, found: data as BrokerSearchFound }]
      return { ...state, rows }
    }
    case 'search_progress':
      return { ...state, progress: data as BrokerSearchProgress }
    case 'gap':
      return { ...state, gaps: state.gaps + 1 }
    case 'skipped':
      return { ...state, skipped: state.skipped + 1 }
    case 'search_end': {
      const end = data as BrokerSearchEnd
      // A right that went takes what it let this page read with it.
      return accessChanged(end)
        ? { ...state, status: 'ended', end, rows: [], progress: null }
        : { ...state, status: 'ended', end }
    }
    default:
      return state
  }
}

export function searchReducer(state: SearchState, event: SearchEvent): SearchState {
  switch (event.type) {
    case 'started':
      return { ...NO_SEARCH, status: 'running', window: event.window }
    case 'refused':
      return { ...state, status: 'refused', problem: { message: event.message, details: event.details } }
    case 'frame':
      return state.status === 'running' ? onFrame(state, event.frame) : state
    case 'stream-ended':
      return state.status === 'running' ? { ...state, status: 'lost' } : state
    case 'stopped':
      return state.status === 'running' ? { ...state, status: 'stopped' } : state
  }
}

export interface Words {
  key: string
  params?: Record<string, string | number>
}

export const place = (at: { ledger_id: number; entry_id: number | null } | null): string =>
  at === null ? '—' : `${at.ledger_id}:${at.entry_id ?? -1}`

/**
 * What the last frame lets the page say, first thing first: not proven before anything else, why it stopped, then
 * what was seen. Never that a message does not exist; a search only knows what it read.
 */
export function endWords(end: BrokerSearchEnd): Words[] {
  if (accessChanged(end)) return [{ key: 'broker.search.end.accessChanged' }]
  const counts = { read: end.read, notScanned: end.not_scanned, found: end.found }
  const said: Words[] = []
  if (end.finding === 'NOT_PROVEN') said.push({ key: 'broker.search.finding.notProven' })
  said.push({ key: `broker.search.end.${end.reason}`, params: counts })
  said.push(end.found === 0
    ? { key: 'broker.search.seen.none', params: counts }
    : { key: 'broker.search.seen.some', params: counts })
  return said
}

/** The scan's stopping, when it is something a person should read. */
export const stopWords = (scan: BrokerSearchScan): string => `broker.search.stop.${scan.stop}` /* i18n-ignore */

/** What a found message's evidence says, for each of its bases. */
export function basisWords(evidence: BrokerSearchFound['evidence'][number]): Words {
  return { key: `broker.search.basis.${evidence.basis}`, params: { name: evidence.property ?? '' } }
}

/** The body as the page shows it: a JSON message as its sender wrote it, masked. */
export function bodyText(found: BrokerSearchFound): { text: string } | { words: string } {
  const { body } = found.message
  if (body.kind === 'json' && typeof body.text === 'string') return { text: body.text }
  if (body.kind === 'text' && typeof body.value === 'string') return { text: body.value }
  return { words: `broker.search.body.${body.kind}` /* i18n-ignore */ }
}

/** A window as a date input writes it, in this browser's time. */
export function localInput(at: number): string {
  const date = new Date(at)
  const two = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}T${two(date.getHours())}:${two(date.getMinutes())}`
}
