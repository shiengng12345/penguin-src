import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createLiveFeed } from './liveFeed'

let frames: Array<() => void> = []
const frame = (): void => frames.shift()?.()

beforeEach(() => {
  frames = []
  vi.stubGlobal('requestAnimationFrame', (flush: () => void) => frames.push(flush))
})
afterEach(() => vi.unstubAllGlobals())

describe('the live list\'s buffer', () => {
  it('a burst between two frames is one change for the list', () => {
    const feed = createLiveFeed<number>(10)
    let heard = 0
    feed.subscribe(() => { heard += 1 })
    feed.push([1, 2])
    feed.push([3])
    expect(frames).toHaveLength(1)
    expect(feed.snapshot()).toEqual([])
    frame()
    expect(feed.snapshot()).toEqual([1, 2, 3])
    expect(heard).toBe(1)
  })

  it('past its limit it keeps the newest and lets the oldest go', () => {
    const feed = createLiveFeed<number>(3)
    feed.push([1, 2, 3, 4, 5])
    frame()
    expect(feed.snapshot()).toEqual([3, 4, 5])
  })

  it('the same snapshot until something changes, so React does not render for nothing', () => {
    const feed = createLiveFeed<number>(3)
    feed.push([1])
    frame()
    const first = feed.snapshot()
    feed.push([])
    expect(feed.snapshot()).toBe(first)
    expect(frames).toHaveLength(0)
  })

  it('a listener that left hears nothing more', () => {
    const feed = createLiveFeed<number>(3)
    let heard = 0
    const leave = feed.subscribe(() => { heard += 1 })
    leave()
    feed.push([1])
    frame()
    expect(heard).toBe(0)
  })

  it('with no frames, as in a background tab, what waits stays bounded, and what went is counted', () => {
    const feed = createLiveFeed<number>(3)
    for (let at = 1; at <= 10; at += 1) feed.push([at])
    expect(feed.missed()).toBe(7)
    frame()
    expect(feed.snapshot()).toEqual([8, 9, 10])
    expect(feed.missed()).toBe(7)
  })

  it('a burst larger than the limit in one push is held to it too', () => {
    const feed = createLiveFeed<number>(2)
    feed.push([1, 2, 3, 4, 5])
    expect(feed.missed()).toBe(3)
  })

  it('rows that only scrolled off the list were seen, and do not count', () => {
    const feed = createLiveFeed<number>(2)
    for (const at of [1, 2, 3]) {
      feed.push([at])
      frame()
    }
    expect(feed.snapshot()).toEqual([2, 3])
    expect(feed.missed()).toBe(0)
  })
})
