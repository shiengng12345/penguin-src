// What still runs in the window that an update would cut (the Rust side keeps its own: src-tauri/src/app_update/busy.rs).
// A piece of work holds a place while it runs and gives a way to stop it; 「停止它们并更新」 calls each stop.
export interface BusyItem {
  kind: string
  count: number
  /** How long the oldest has run; null when not known. */
  oldestSeconds: number | null
}

const held = new Map<number, { kind: string; since: number; stop?: () => void }>()
let next = 1

/** Hold a place for running work; call the returned function when it ends (twice is harmless). */
export function holdBusy(kind: string, stop?: () => void): () => void {
  const id = next++
  held.set(id, { kind, since: Date.now(), stop })
  return () => { held.delete(id) }
}

export function listWindowBusy(now = Date.now()): BusyItem[] {
  const out = new Map<string, BusyItem>()
  for (const { kind, since } of held.values()) {
    const age = Math.max(0, Math.round((now - since) / 1000))
    const item = out.get(kind)
    if (item) {
      item.count += 1
      item.oldestSeconds = Math.max(item.oldestSeconds ?? 0, age)
    } else out.set(kind, { kind, count: 1, oldestSeconds: age })
  }
  return [...out.values()]
}

/** Stops every held piece of work that can stop, and lets go of its place. */
export function stopWindowBusy(): void {
  for (const [id, { stop }] of [...held]) {
    held.delete(id)
    try { stop?.() } catch { /* one failing stop must not keep the rest running */ }
  }
}
