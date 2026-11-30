// One read at a time, and only the newest counts. A change of what to read cancels the old one, so a late
// answer can never overwrite a newer one. A periodic tick cancels nothing: it waits, so a slow read finishes.
export interface LatestRead {
  /** Read now, instead of whatever is running. */
  start(): void
  /** Read now, unless a read is still running. */
  tick(): void
  stop(): void
}

export function latestRead<T>(read: (signal: AbortSignal) => Promise<T>, onAnswer: (answer: T) => void): LatestRead {
  let running: AbortController | null = null
  const start = (): void => {
    running?.abort()
    const mine = new AbortController()
    running = mine
    void read(mine.signal).then((answer) => {
      if (running !== mine) return
      running = null
      onAnswer(answer)
    })
  }
  return {
    start,
    tick: () => { if (running === null) start() },
    stop: () => {
      running?.abort()
      running = null
    },
  }
}
