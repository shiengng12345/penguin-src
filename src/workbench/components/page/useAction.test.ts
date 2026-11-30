import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  ACTION_IDLE, actionRunner, neverThrows, type ActionOptions, type ActionResult, type ActionState,
} from './useAction'
import { dismissNotice, noticesNow } from './noticeStore'

function setup<T>(action: () => Promise<ActionResult<T>>, options: ActionOptions<T> = {}) {
  const states: ActionState[] = [ACTION_IDLE]
  const run = actionRunner(() => ({ action, options }), (state) => states.push(state))
  return { run, states, last: () => states.at(-1)! }
}

afterEach(() => dismissNotice())

describe('useAction', () => {
  it('two presses before the first answer run the action once', async () => {
    let answer: (result: ActionResult<number>) => void = () => undefined
    const action = vi.fn(() => new Promise<ActionResult<number>>((resolve) => { answer = resolve }))
    const { run, last } = setup(action)
    const first = run()
    const second = run()
    expect(last().busy).toBe(true)
    expect(await second).toBeUndefined()
    answer({ ok: true, data: 7 })
    expect(await first).toBe(7)
    expect(action).toHaveBeenCalledTimes(1)
    expect(last()).toEqual(ACTION_IDLE)
  })

  it('it can run again once the first has finished', async () => {
    const action = vi.fn(async (): Promise<ActionResult<number>> => ({ ok: true, data: 1 }))
    const { run } = setup(action)
    await run()
    await run()
    expect(action).toHaveBeenCalledTimes(2)
  })

  it('success says its words and then hands over the answer; a failure does neither', async () => {
    const onDone = vi.fn()
    const good = setup(async () => ({ ok: true as const, data: 'x' }), { success: (data) => `saved ${data}`, onDone })
    await good.run()
    expect(noticesNow().map((notice) => notice.text)).toEqual(['saved x'])
    expect(onDone).toHaveBeenCalledWith('x')

    dismissNotice()
    onDone.mockClear()
    const bad = setup(async () => ({ ok: false as const, message: 'refused' }), { success: () => 'saved', onDone })
    expect(await bad.run()).toBeUndefined()
    expect(bad.last()).toEqual({ busy: false, error: 'refused' })
    expect(noticesNow()).toEqual([])
    expect(onDone).not.toHaveBeenCalled()
  })

  it('a new press clears the last error', async () => {
    const results: Array<ActionResult<number>> = [{ ok: false, message: 'no' }, { ok: true, data: 1 }]
    const { run, states } = setup(async () => results.shift()!)
    await run()
    await run()
    expect(states.map((state) => state.error)).toEqual([null, null, 'no', null, null])
  })

  it('an action that throws leaves an error, not a button stuck on busy', async () => {
    const { run, last } = setup(async () => { throw new Error('broke') })
    await run()
    expect(last()).toEqual({ busy: false, error: 'broke' })
  })

  it('a throw becomes a failure with its words, and an answer passes through untouched', async () => {
    const broken = neverThrows(async (): Promise<ActionResult<number>> => { throw new Error('broke') })
    expect(await broken()).toEqual({ ok: false, message: 'broke' })
    const fine = neverThrows(async (value: number): Promise<ActionResult<number>> => ({ ok: true, data: value }))
    expect(await fine(3)).toEqual({ ok: true, data: 3 })
  })

  it('onError takes the failure instead of `error`', async () => {
    const onError = vi.fn()
    const { run, last } = setup(async () => ({ ok: false as const, message: 'no' }), { onError })
    await run()
    expect(onError).toHaveBeenCalledWith('no')
    expect(last()).toEqual(ACTION_IDLE)
  })
})
