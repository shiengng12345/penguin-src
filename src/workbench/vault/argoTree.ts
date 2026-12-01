// Argo CD's resource tree, shaped for the relationship view: what the app manages that runs pods (a "workload"),
// each workload's live versions with their pods, its old versions (no pods left), everything else, and which nodes
// lie on the path to a broken one.
import type { ArgoTreeNode } from './opsApi'

export type Tone = 'ok' | 'busy' | 'bad'

export function toneOf(health: string): Tone {
  if (health === 'Degraded' || health === 'Missing') return 'bad'
  if (health === 'Progressing' || health === 'Suspended' || health === 'Unknown') return 'busy'
  return 'ok'
}

/** A node's key: its uid, or (fixtures and old servers leave it out) its kind, namespace and name. */
export const keyOf = (n: ArgoTreeNode): string => n.uid || `${n.kind}/${n.namespace}/${n.name}`

/** One live version: a ReplicaSet (or Job…) with its pods; `node` is null for pods a workload owns directly. */
export interface MapVersion { key: string; node: ArgoTreeNode | null; pods: ArgoTreeNode[] }
export interface MapWorkload { node: ArgoTreeNode; versions: MapVersion[]; olds: ArgoTreeNode[] }
export interface AppMap {
  workloads: MapWorkload[]
  /** Top-level resources that run no pods (Secrets, Services…) and are fine. */
  others: ArgoTreeNode[]
  olds: number
  pods: ArgoTreeNode[]
  /** Keys on the path from a broken node up to the top (the broken node included). */
  trouble: Set<string>
  /** Each key's owner key, for drawing and for the detail's "belongs to". */
  parentOf: Map<string, string>
  byKey: Map<string, ArgoTreeNode>
}

// Kubernetes kinds (wire values). i18n-ignore
const RUNS_PODS = new Set(['Deployment', 'StatefulSet', 'DaemonSet', 'Rollout', 'ReplicaSet', 'Job', 'CronJob'])

const byRevisionThenName = (a: MapVersion, b: MapVersion): number =>
  Number(b.node?.revision ?? 0) - Number(a.node?.revision ?? 0) || (a.node?.name ?? '').localeCompare(b.node?.name ?? '')

export function buildMap(tree: ArgoTreeNode[]): AppMap {
  const byKey = new Map(tree.map((n) => [keyOf(n), n]))
  const parentOf = new Map<string, string>()
  const children = new Map<string, ArgoTreeNode[]>()
  for (const n of tree) {
    const owner = n.parents.find((uid) => byKey.has(uid))
    if (owner === undefined) continue
    parentOf.set(keyOf(n), owner)
    children.set(owner, [...(children.get(owner) ?? []), n])
  }
  const kids = (n: ArgoTreeNode): ArgoTreeNode[] => children.get(keyOf(n)) ?? []
  const podsUnder = (n: ArgoTreeNode, seen = new Set<string>()): ArgoTreeNode[] => {
    if (seen.has(keyOf(n))) return []
    seen.add(keyOf(n))
    return kids(n).flatMap((k) => (k.kind === 'Pod' ? [k] : podsUnder(k, seen)))
  }

  const trouble = new Set<string>()
  for (const n of tree) {
    if (toneOf(n.health) !== 'bad') continue
    // Bounded by the tree's size so an ownership loop cannot spin.
    for (let key: string | undefined = keyOf(n), steps = 0; key !== undefined && steps <= tree.length; key = parentOf.get(key), steps++) trouble.add(key)
  }

  const tops = tree.filter((n) => !parentOf.has(keyOf(n)))
  const workloads: MapWorkload[] = []
  const others: ArgoTreeNode[] = []
  for (const top of tops) {
    if (top.kind === 'Pod' || !(RUNS_PODS.has(top.kind) || podsUnder(top).length > 0 || trouble.has(keyOf(top)))) {
      // A bare pod or a broken config is still shown as a card; fine config folds into one line.
      if (top.kind === 'Pod' || trouble.has(keyOf(top))) workloads.push({ node: top, versions: [], olds: [] })
      else others.push(top)
      continue
    }
    const direct = kids(top).filter((k) => k.kind === 'Pod')
    const versions: MapVersion[] = direct.length > 0 ? [{ key: `${keyOf(top)}#pods`, node: null, pods: direct }] : []
    const olds: ArgoTreeNode[] = []
    for (const k of kids(top)) {
      if (k.kind === 'Pod') continue
      const pods = podsUnder(k)
      if (pods.length > 0 || trouble.has(keyOf(k))) versions.push({ key: keyOf(k), node: k, pods })
      else if (RUNS_PODS.has(k.kind)) olds.push(k)
    }
    versions.sort(byRevisionThenName)
    workloads.push({ node: top, versions, olds })
  }
  workloads.sort((a, b) => Number(trouble.has(keyOf(b.node))) - Number(trouble.has(keyOf(a.node))) || a.node.name.localeCompare(b.node.name))
  others.sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name))
  return {
    workloads,
    others,
    olds: workloads.reduce((sum, w) => sum + w.olds.length, 0),
    pods: tree.filter((n) => n.kind === 'Pod'),
    trouble,
    parentOf,
    byKey,
  }
}

/** The fine resources, one group a kind (ConfigMap, Secret, Service…), in the order `others` has them. */
export function kindGroups(others: ArgoTreeNode[]): Array<{ kind: string; nodes: ArgoTreeNode[] }> {
  const groups = new Map<string, ArgoTreeNode[]>()
  for (const n of others) groups.set(n.kind, [...(groups.get(n.kind) ?? []), n])
  return [...groups].map(([kind, nodes]) => ({ kind, nodes }))
}
