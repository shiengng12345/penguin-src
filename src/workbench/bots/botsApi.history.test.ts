// bot_send / bot_history as the page calls them: 重试 marks its send, and 动态's filters reach Rust as arguments.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const invoke = vi.fn(async (..._args: unknown[]) => [] as unknown)
vi.mock('@tauri-apps/api/core', () => ({ invoke: (...args: unknown[]) => invoke(...args) }))

const { botHistory, botSend } = await import('./botsApi')
const { filterOf, SHOW_ALL } = await import('./BotHistory')

beforeEach(() => invoke.mockClear())

describe('bots api', () => {
  it('a plain send carries no retry flag; 重试 says so beside the AI-shaped args', async () => {
    const message = { kind: 'text', text: 'hi' } as const
    await botSend('bot_a', null, message)
    await botSend('bot_a', null, message, true)
    expect(invoke.mock.calls).toEqual([['bot_send', { args: { id: 'bot_a', message } }], ['bot_send', { args: { id: 'bot_a', message }, retry: true }]])
  })

  it('the filters become bot_history arguments, and an older page keeps them', async () => {
    const now = Date.UTC(2026, 10, 29, 7)
    const filter = filterOf({ kind: 'todo', chat: 'chat:oc_1', when: '7d', query: '  回调 ', source: 'ai' }, now)
    expect(filter).toEqual({ problem: true, destination: 'chat:oc_1', since: Date.UTC(2026, 10, 22, 16), query: '回调', source: 'ai' })
    expect(filterOf(SHOW_ALL, now)).toEqual({})
    expect(filterOf({ ...SHOW_ALL, kind: 'in' }, now)).toEqual({ direction: 'in' })
    await botHistory('bot_a', filter, 42)
    expect(invoke).toHaveBeenCalledWith('bot_history', { args: { id: 'bot_a', limit: 50, ...filter, before: 42 } })
  })
})
