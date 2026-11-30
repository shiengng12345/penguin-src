import { describe, expect, it } from 'vitest'

import { latestRead } from './latestRead'

function reads() {
  const started: Array<{ signal: AbortSignal; answer(value: string): void }> = []
  const answers: string[] = []
  const reader = latestRead<string>(
    (signal) => new Promise((resolve) => { started.push({ signal, answer: resolve }) }),
    (answer) => answers.push(answer),
  )
  return { started, answers, reader }
}
const settle = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve) })

describe('one read at a time, the newest counts', () => {
  it('a tick during a slow read cancels nothing, and the read still finishes', async () => {
    const { answers, reader, started } = reads()
    reader.start()
    reader.tick()
    reader.tick()
    expect(started).toHaveLength(1)
    expect(started[0]!.signal.aborted).toBe(false)
    started[0]!.answer('slow')
    await settle()
    expect(answers).toEqual(['slow'])
    reader.tick()
    expect(started).toHaveLength(2)
  })

  it('a new start cancels the old read, and its late answer overwrites nothing', async () => {
    const { answers, reader, started } = reads()
    reader.start()
    reader.start()
    expect(started[0]!.signal.aborted).toBe(true)
    started[1]!.answer('newer')
    await settle()
    started[0]!.answer('older')
    await settle()
    expect(answers).toEqual(['newer'])
  })

  it('after stop, nothing that comes back counts', async () => {
    const { answers, reader, started } = reads()
    reader.start()
    reader.stop()
    started[0]!.answer('late')
    await settle()
    expect(answers).toEqual([])
    expect(started[0]!.signal.aborted).toBe(true)
  })
})
