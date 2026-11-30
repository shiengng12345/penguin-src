import { describe, expect, it } from 'vitest'

import { groupByNamespace, isNamespace, loadedTopics, namespaceOf } from './brokerTopics'

describe('namespaces', () => {
  it('reads a namespace from a full topic name, and knows the form', () => {
    expect(namespaceOf('persistent://public/preview/orders')).toBe('public/preview')
    expect(namespaceOf('orders')).toBeNull()
    expect(isNamespace(' a/b ')).toBe(true)
    expect(isNamespace('a')).toBe(false)
    expect(isNamespace('a/b/c')).toBe(false)
  })

  it('groups topics by namespace, each once, a bare name by itself', () => {
    expect(groupByNamespace(['persistent://b/x/2', 'persistent://a/x/1', 'persistent://b/x/2', 'bare'])).toEqual([
      { namespace: '', topics: ['bare'] },
      { namespace: 'a/x', topics: ['persistent://a/x/1'] },
      { namespace: 'b/x', topics: ['persistent://b/x/2'] },
    ])
  })

  it('counts only what a person loaded and Pulsar answered', () => {
    expect(loadedTopics({ 'a/x': { state: 'found', topics: ['t1', 't1'] }, 'a/y': { state: 'refused', message: 'no' }, 'a/z': { state: 'loading' } })).toEqual(['t1'])
  })
})
