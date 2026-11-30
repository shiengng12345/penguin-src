import { readFileSync, readdirSync, type Dirent } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it, vi } from 'vitest'

import type { BrokerSendAnswer, BrokerSendInput, BrokerSendRow } from './brokerApi'
import type { SendEvent } from './sendFlow'
import { runResolve, runSend, type SendRoutes } from './useSendFlow'

const INPUT: BrokerSendInput = {
  connection_id: 'c',
  idempotency_key: 'k',
  topic: 't',
  content_type: 'json',
  body: '{}',
}
const ACK: BrokerSendAnswer = {
  outcome: 'ACKED',
  ledger_id: 'l',
  receipt: null,
  code: null,
  reason: null,
  topic: null,
  identity: null,
  event_id: null,
  traceparent: null,
  violations: [],
  rows: [],
}

const ROW = { id: 'l', resolution: 'ABANDONED' } as BrokerSendRow

function routesWith() {
  return {
    send: vi.fn<SendRoutes['send']>(async () => ({ ok: true, data: ACK })),
    resolve: vi.fn<SendRoutes['resolve']>(async () => ({ ok: true, data: ROW })),
    newKey: () => 'k2',
  }
}

async function press(routes: SendRoutes): Promise<SendEvent[]> {
  const events: SendEvent[] = []
  await runSend(routes, (event) => events.push(event), INPUT)
  return events
}

const types = (events: SendEvent[]): string[] => events.map((event) => event.type)

describe('one press of Send', () => {
  const BUSY = { ok: false, message: 'busy', details: { code: 'VALIDATION_BUSY' } } as const

  it('a busy send is a refusal with nothing sent, not a lost answer', async () => {
    const events = await press({ ...routesWith(), send: async () => BUSY })
    expect(types(events)).toEqual(['send_started', 'validation_busy'])
  })

  it('a message is sent byte for byte under its own key, and the answer carries the request and the next key', async () => {
    const routes = routesWith()
    const events = await press(routes)
    expect(events[0]).toEqual({ type: 'send_started', key: 'k' })
    expect(types(events)).toEqual(['send_started', 'answered'])
    expect(events.at(-1)).toEqual({ type: 'answered', answer: ACK, request: INPUT, nextKey: 'k2' })
    expect(routes.send.mock.calls[0]![0]).toBe(INPUT)
  })

  it('no usable answer is told apart from an answer', async () => {
    const routes = routesWith()
    routes.send.mockResolvedValue({ ok: false, message: 'lost' })
    expect(await press(routes)).toEqual([{ type: 'send_started', key: 'k' }, { type: 'no_answer', message: 'lost' }])
  })

  it('there is no other way to the send route than this file', () => {
    const here = dirname(fileURLToPath(import.meta.url))
    // Every source file under the module, its folders (the queue view) included.
    const callers = (readdirSync(here, { recursive: true, withFileTypes: true }) as Dirent[])
      .filter((entry) => entry.isFile() && /\.tsx?$/.test(entry.name) && !entry.name.includes('.test.'))
      .map((entry) => relative(here, join(entry.parentPath, entry.name)))
      .filter((name) => readFileSync(join(here, name), 'utf8').includes('brokerApi.send('))
    expect(callers).toEqual(['useSendFlow.ts'])
  })
})

describe('a decision on an UNKNOWN goes through the target\'s flow, start to end', () => {
  const collect = () => {
    const events: SendEvent[] = []
    return { events, dispatch: (event: SendEvent) => events.push(event) }
  }

  it('resolving holds the target, then writes the decision and the next key', async () => {
    const routes = routesWith()
    const { events, dispatch } = collect()
    expect(await runResolve(routes, dispatch, 'l', 'ABANDONED')).toBe(true)
    expect(events).toEqual([
      { type: 'resolve_started', ledgerId: 'l' },
      { type: 'decided', row: ROW, nextKey: 'k2' },
    ])
    expect(routes.resolve).toHaveBeenCalledWith('l', 'ABANDONED')
  })

  it('a resolve that is refused lets go of the target and says why', async () => {
    const routes = routesWith()
    routes.resolve.mockResolvedValue({ ok: false, message: 'only an unresolved UNKNOWN send can be resolved' })
    const { events, dispatch } = collect()
    expect(await runResolve(routes, dispatch, 'l', 'ABANDONED')).toBe(false)
    expect(events.at(-1)).toEqual({
      type: 'decision_failed',
      ledgerId: 'l',
      refusal: { reason: 'only an unresolved UNKNOWN send can be resolved', code: null },
    })
  })
})

describe('a refusal answered by the send path', () => {
  it('is an answer, not a lost one: the flow hears it whole and the next key is offered', async () => {
    const REFUSED: BrokerSendAnswer = { ...ACK, outcome: 'REFUSED', ledger_id: null, code: 'readOnlyBlocked', reason: 'read-only' }
    const routes = { ...routesWith(), send: async () => ({ ok: true as const, data: REFUSED }) }
    expect(await press(routes)).toEqual([
      { type: 'send_started', key: 'k' },
      { type: 'answered', answer: REFUSED, request: INPUT, nextKey: 'k2' },
    ])
  })
})
