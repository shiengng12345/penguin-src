// A KV mount read as lanes: a secret at `namespace/lane` is that namespace's secret for that lane. A lane is picked
// first, then one of the namespaces that have it. Nothing here knows a lane's or a namespace's name.

export interface LaneTree {
  /** Lane -> the namespaces (folder paths, no trailing slash) that have it, in Vault's order. */
  lanes: ReadonlyMap<string, readonly string[]>
  /** Secrets at the mount's top level: in no namespace. */
  loose: readonly string[]
}

/** `names`: what a folder holds ('' is the mount's top; folders end with '/'), undefined while not read. */
export function laneTree(names: (folder: string) => readonly string[] | undefined): LaneTree {
  const lanes = new Map<string, string[]>()
  const loose: string[] = []
  const visit = (folder: string): void => {
    for (const name of names(folder) ?? []) {
      if (name.endsWith('/')) visit(`${folder}${name}`)
      else if (folder === '') loose.push(name)
      else {
        const held = lanes.get(name)
        if (held) held.push(folder.slice(0, -1))
        else lanes.set(name, [folder.slice(0, -1)])
      }
    }
  }
  visit('')
  return { lanes: new Map([...lanes].sort(([a], [b]) => (a < b ? -1 : 1))), loose }
}

/** How much of a lane's name repeats another lane's ("uat-swim-" when there is a lane "uat-swim"): shown faint. */
export function sharedLength(lane: string, lanes: ReadonlyMap<string, unknown>): number {
  for (let at = lane.lastIndexOf('-'); at > 0; at = lane.lastIndexOf('-', at - 1)) if (lanes.has(lane.slice(0, at))) return at + 1
  return 0
}

/** Where a key's name contains `query`, in a pretty-printed JSON text (one key to a line): names only, never values. */
export function keyMatches(text: string, query: string): Array<{ from: number; to: number }> {
  const wanted = query.trim().toLowerCase()
  if (wanted === '') return []
  const found: Array<{ from: number; to: number }> = []
  for (const match of text.matchAll(/^\s*"((?:[^"\\]|\\.)*)": /gm)) {
    const start = match.index + match[0].indexOf('"') + 1
    const at = match[1]!.toLowerCase().indexOf(wanted)
    if (at >= 0) found.push({ from: start + at, to: start + at + wanted.length })
  }
  return found
}
