import { describe, expect, it } from 'vitest'

import type { BrokerSearchEnd, BrokerSearchFound, BrokerSearchScan } from './brokerApi'
import { en } from '../lib/i18n/en'
import { zh } from '../lib/i18n/zh'
import { NO_SEARCH, accessChanged, basisWords, bodyText, endWords, localInput, place, searchReducer, searchRequest,
  type SearchFields, type SearchState,
} from './searchState'

const CANARY = 'canary-order-0123456789'
const scan = (over: Partial<BrokerSearchScan> = {}): BrokerSearchScan => ({
  topic: 'persistent://t/n/x', start: { ledger_id: 1, entry_id: 0 }, end: { ledger_id: 1, entry_id: 9 },
  first_read: { ledger_id: 1, entry_id: 0 }, last_read: { ledger_id: 1, entry_id: 9 },
  first_publish_ms: 1, last_publish_ms: 2, read: 10, not_scanned: 0, outside_window: 0, stop: 'REACHED_END', read_proven: true,
  ...over,
})
const ended = (over: Partial<BrokerSearchEnd> = {}): BrokerSearchEnd => ({
  reason: 'SEARCH_COMPLETED', from_ms: 1, to_ms: 2, found: 0, read: 10, not_scanned: 0, bytes_read: 100,
  finding: 'READ_ALL_SCANNED', partitions: [scan()], not_found_words: 'x', ...over,
})
const found = (entry: number): BrokerSearchFound => ({
  evidence: [{ topic: 't', ledger_id: 1, entry_id: entry, batch_index: null, basis: 'BODY_CONTAINS', property: null, size: 3 }],
  message: {
    topic: 't', ledger_id: 1, entry_id: entry, batch_index: null, publish_time_ms: 1, producer_name: 'p', key: null,
    properties: [], size: 3, body: { kind: 'json', value: {}, text: '{"a":"***"}' }, limit: null,
  },
})
const frame = (event: string, data: unknown) =>
  ({ type: 'frame', frame: { event, data: JSON.stringify(data) } }) as const
const running = (): SearchState =>
  searchReducer(NO_SEARCH, { type: 'started', window: { from_ms: 1, to_ms: 2 } })
const fields = (over: Partial<SearchFields> = {}): SearchFields => ({
  connectionId: 'c', topics: ['persistent://t/n/x', ''], from: '2026-11-05T10:00', to: '2026-11-05T11:00',
  kind: 'BUSINESS_ID', value: ` ${CANARY} `, ...over,
})

describe('the request a form describes', () => {
  it('leaves out empty topics, and a minute means all of that minute', () => {
    const built = searchRequest(fields())
    if (!('request' in built)) throw new Error('refused')
    expect(built.request.topics).toEqual(['persistent://t/n/x'])
    expect(built.request.value).toBe(CANARY)
    expect(built.request.to_ms - built.request.from_ms).toBe(3_600_000 + 59_999)
    expect(new Date(built.request.from_ms).getSeconds()).toBe(0)
  })

  it('says what is wrong before anything goes out', () => {
    expect(searchRequest(fields({ topics: ['', ' '] }))).toEqual({ problem: 'broker.search.problem.topic' })
    expect(searchRequest(fields({ topics: ['a', 'a'] }))).toEqual({ problem: 'broker.search.problem.topic' })
    expect(searchRequest(fields({ topics: ['a', 'b', 'c', 'd'] }))).toEqual({ problem: 'broker.search.problem.topic' })
    expect(searchRequest(fields({ from: '' }))).toEqual({ problem: 'broker.search.problem.window' })
    expect(searchRequest(fields({ to: '2026-11-05T09:00' }))).toEqual({ problem: 'broker.search.problem.window' })
    expect(searchRequest(fields({ value: '  ' }))).toEqual({ problem: 'broker.search.problem.value' })
  })

  it('a time round-trips through what a date input writes', () => {
    const at = new Date(2026, 10, 5, 9, 7).getTime()
    expect(new Date(localInput(at)).getTime()).toBe(at)
  })
})

describe('the frames', () => {
  it('every match is a row, and progress is progress', () => {
    let state = running()
    for (let entry = 0; entry < 5; entry += 1) state = searchReducer(state, frame('found', found(entry)))
    expect(state.rows.map((row) => row.id)).toEqual([1, 2, 3, 4, 5])
    const quiet = searchReducer(running(), frame('search_progress', { read: 5, not_scanned: 0, bytes_read: 9, partitions: [] }))
    expect(quiet.progress?.read).toBe(5)
  })

  it('a connection that changed clears what was read', () => {
    let state = searchReducer(running(), frame('found', found(0)))
    state = searchReducer(state, frame('search_progress', { read: 5, not_scanned: 0, bytes_read: 9, partitions: [] }))
    state = searchReducer(state, frame('search_end', ended({ reason: 'CONNECTION_CHANGED', partitions: [], finding: 'NOT_PROVEN' })))
    expect(state.status).toBe('ended')
    expect(state.rows).toEqual([])
    expect(state.progress).toBeNull()
    expect(accessChanged(state.end)).toBe(true)
  })

  it('an end keeps what was found, and a frame after the end changes nothing', () => {
    let state = searchReducer(running(), frame('found', found(0)))
    state = searchReducer(state, frame('search_end', ended({ found: 1 })))
    expect(state.rows.length).toBe(1)
    expect(state.end?.found).toBe(1)
    expect(searchReducer(state, frame('found', found(1)))).toBe(state)
    expect(searchReducer(state, { type: 'stream-ended' })).toBe(state)
  })

  it('a stream that goes quiet says it was lost, and a stop says it was stopped', () => {
    expect(searchReducer(running(), { type: 'stream-ended' }).status).toBe('lost')
    expect(searchReducer(running(), { type: 'stopped' }).status).toBe('stopped')
  })

  it('a frame that does not parse changes nothing', () => {
    const state = running()
    expect(searchReducer(state, { type: 'frame', frame: { event: 'found', data: '{' } })).toBe(state)
  })

  it('a new search starts from nothing', () => {
    const state = searchReducer(running(), frame('found', found(0)))
    expect(searchReducer(state, { type: 'started', window: { from_ms: 3, to_ms: 4 } }).rows).toEqual([])
  })
})

describe('what may be said at the end', () => {
  const reasons = ['SEARCH_COMPLETED', 'MATCHES_CAPPED', 'BYTES_CAPPED', 'DURATION_REACHED', 'SERVER_CLOSING', 'READER_ENDED', 'CLIENT_CLOSED', 'SLOW_CLIENT'] as const
  const findings = ['NOT_PROVEN', 'READ_PARTIAL', 'READ_ALL_SCANNED'] as const

  it('every end frame has words, in both languages, and not proven is said first', () => {
    for (const reason of reasons) {
      for (const finding of findings) {
        for (const count of [0, 2]) {
          const words = endWords(ended({ reason, finding, found: count }))
          if (finding === 'NOT_PROVEN') expect(words[0]?.key).toBe('broker.search.finding.notProven')
          else expect(words[0]?.key).toBe(`broker.search.end.${reason}`)
          for (const { key } of words) {
            expect(en, key).toHaveProperty([key])
            expect(zh, key).toHaveProperty([key])
          }
        }
      }
    }
  })

  it('nothing found says what was read and that outside it is not known', () => {
    const words = endWords(ended())
    expect(words.map((word) => word.key)).toEqual(['broker.search.end.SEARCH_COMPLETED', 'broker.search.seen.none'])
    expect(en['broker.search.seen.none']).toContain('not known')
    expect(zh['broker.search.seen.none']).toContain('不知道')
  })

  it('a changed connection says only that', () => {
    for (const reason of ['CONNECTION_CHANGED'] as const) {
      expect(endWords(ended({ reason })).map((word) => word.key)).toEqual(['broker.search.end.accessChanged'])
    }
  })

  it('no word of a search ever says a message does not exist', () => {
    for (const [name, table] of [['en', en], ['zh', zh]] as const) {
      for (const [key, words] of Object.entries(table)) {
        if (!key.startsWith('broker.search.')) continue
        const lower = String(words).toLowerCase()
        for (const never of ['does not exist', 'no such message', "doesn't exist", '不存在', '没有这条', '不曾']) {
          expect(lower, `${name} ${key}`).not.toContain(never)
        }
      }
    }
  })

  it('progress words hold no percent', () => {
    for (const table of [en, zh]) {
      for (const [key, words] of Object.entries(table)) {
        if (key.startsWith('broker.search.')) expect(String(words), key).not.toContain('%')
      }
    }
  })

  it('every stop, basis and body kind has words', () => {
    const keys = [
      ...['REACHED_END', 'NOTHING_IN_WINDOW', 'POSITION_UNKNOWN', 'NOT_OPENED', 'GAP', 'STOPPED'].map((one) => `broker.search.stop.${one}`),
      ...['PROPERTY_EXACT', 'KEY_EXACT', 'BODY_CONTAINS', 'JSON_LEAF_EXACT', 'SAME_TRACE'].map((one) => `broker.search.basis.${one}`),
      ...['opaque', 'withheld', 'too_large'].map((one) => `broker.search.body.${one}`),
    ]
    for (const key of keys) {
      expect(en, key).toHaveProperty([key])
      expect(zh, key).toHaveProperty([key])
    }
  })
})

describe('a found message', () => {
  it('names a property by its name, never a value', () => {
    const evidence = { ...found(0).evidence[0]!, basis: 'PROPERTY_EXACT' as const, property: 'orderId' }
    expect(basisWords(evidence)).toEqual({ key: 'broker.search.basis.PROPERTY_EXACT', params: { name: 'orderId' } })
  })

  it('shows the masked text as written, or says why there is none', () => {
    expect(bodyText(found(0))).toEqual({ text: '{"a":"***"}' })
    const opaque = { ...found(0), message: { ...found(0).message, body: { kind: 'opaque' as const } } }
    expect(bodyText(opaque)).toEqual({ words: 'broker.search.body.opaque' })
    expect(place({ ledger_id: 3, entry_id: null })).toBe('3:-1')
    expect(place(null)).toBe('—')
  })
})
