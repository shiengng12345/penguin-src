// 「在 Agent 任务里看」from an in-page card: Ops switches to Agent 任务, which opens that run.
type Listener = (id: string) => void

let pending: string | null = null
const listeners = new Set<Listener>()

export function showRun(id: string): void {
  pending = id
  for (const listener of listeners) listener(id)
}

/** The run asked for and not yet shown (taken once). */
export function takePending(): string | null {
  const id = pending
  pending = null
  return id
}

export function onShowRun(listener: Listener): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
