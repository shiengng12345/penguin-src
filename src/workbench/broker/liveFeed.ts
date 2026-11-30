// The live list's buffer, ready for the Reader (S4, S5). Messages may come hundreds a
// second: they land here, outside React state, and the list hears about them at most
// once a frame, so a burst costs one render. Past its limit the oldest go first.

export interface LiveFeed<T> {
  push(items: readonly T[]): void
  /** The same array until something changes, as useSyncExternalStore needs. */
  snapshot(): readonly T[]
  /** How many went unseen because no frame came to show them: a tab in the background has none. */
  missed(): number
  subscribe(listener: () => void): () => void
}

export function createLiveFeed<T>(limit: number): LiveFeed<T> {
  let shown: readonly T[] = []
  let pending: T[] = []
  let missed = 0
  let scheduled = false
  const listeners = new Set<() => void>()
  const flush = (): void => {
    scheduled = false
    shown = [...shown, ...pending].slice(-limit)
    pending = []
    for (const listener of listeners) listener()
  }
  return {
    push(items) {
      if (items.length === 0) return
      pending.push(...items)
      // Frames stop in a background tab while the stream goes on, so the waiting room has the same limit.
      if (pending.length > limit) {
        missed += pending.length - limit
        pending = pending.slice(-limit)
      }
      if (scheduled) return
      scheduled = true
      requestAnimationFrame(flush)
    },
    snapshot: () => shown,
    missed: () => missed,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}
