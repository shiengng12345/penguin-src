import { describe, expect, it } from 'vitest'

import { buildMap, kindGroups, toneOf } from './argoTree'
import type { ArgoTreeNode } from './opsApi'

const node = (uid: string, kind: string, patch: Partial<ArgoTreeNode> = {}): ArgoTreeNode => ({
  uid, group: '', kind, namespace: 'payment', name: uid, health: '', message: '', reason: null, parents: [], createdAt: null, revision: null, version: 'v1', images: [], nodeName: null, containers: null, ...patch,
})

const TREE = [
  node('sec', 'Secret'),
  node('svc', 'Service'),
  node('eps', 'EndpointSlice', { parents: ['svc'] }),
  node('dep', 'Deployment', { health: 'Degraded' }),
  node('rs12', 'ReplicaSet', { parents: ['dep'], revision: '12', health: 'Progressing' }),
  node('rs11', 'ReplicaSet', { parents: ['dep'], revision: '11' }),
  node('rs3', 'ReplicaSet', { parents: ['dep'], revision: '3' }),
  node('p1', 'Pod', { parents: ['rs12'], health: 'Healthy' }),
  node('p2', 'Pod', { parents: ['rs12'], health: 'Degraded', reason: 'ImagePullBackOff' }),
  node('p0', 'Pod', { parents: ['rs11'], health: 'Healthy' }),
  node('ss', 'StatefulSet', { health: 'Healthy' }),
  node('ss-0', 'Pod', { parents: ['ss'], health: 'Healthy' }),
  node('orphan', 'Pod', { parents: ['gone'], health: 'Healthy' }),
]

describe('buildMap', () => {
  it('puts workloads with problems first, live versions newest first, and folds old versions and fine config', () => {
    const map = buildMap(TREE)
    expect(map.workloads.map((w) => w.node.uid)).toEqual(['dep', 'orphan', 'ss'])
    const dep = map.workloads[0]!
    expect(dep.versions.map((v) => [v.key, v.pods.map((p) => p.uid)])).toEqual([['rs12', ['p1', 'p2']], ['rs11', ['p0']]])
    expect(dep.olds.map((n) => n.uid)).toEqual(['rs3'])
    expect(map.olds).toBe(1)
    expect(map.others.map((n) => n.uid)).toEqual(['sec', 'svc'])
    // Pods a StatefulSet owns directly sit in a version without a node of its own.
    expect(map.workloads[2]!.versions).toEqual([{ key: 'ss#pods', node: null, pods: [TREE[11]] }])
    expect(map.pods).toHaveLength(5)
  })

  it('marks the whole path from a broken pod to the top, and nothing else', () => {
    const map = buildMap(TREE)
    expect([...map.trouble].sort()).toEqual(['dep', 'p2', 'rs12'])
    expect(map.parentOf.get('p2')).toBe('rs12')
  })

  it('shows a broken config as a card and survives an ownership loop', () => {
    const map = buildMap([node('cm', 'ConfigMap', { health: 'Missing' }), node('a', 'ReplicaSet', { parents: ['b'], health: 'Degraded' }), node('b', 'ReplicaSet', { parents: ['a'] })])
    expect(map.workloads.map((w) => w.node.uid)).toEqual(['cm'])
    expect(map.trouble.has('a') && map.trouble.has('b')).toBe(true)
  })

  it('reads health as three tones', () => {
    expect(['Healthy', '', 'Progressing', 'Suspended', 'Unknown', 'Degraded', 'Missing'].map(toneOf)).toEqual(['ok', 'ok', 'busy', 'busy', 'busy', 'bad', 'bad'])
  })
})

describe('kindGroups', () => {
  it('puts the fine resources in one group a kind, keeping their order', () => {
    const groups = kindGroups([node('a', 'ConfigMap'), node('b', 'ConfigMap'), node('s', 'Secret')])
    expect(groups.map((g) => [g.kind, g.nodes.map((n) => n.uid)])).toEqual([['ConfigMap', ['a', 'b']], ['Secret', ['s']]])
    expect(kindGroups([])).toEqual([])
  })
})
