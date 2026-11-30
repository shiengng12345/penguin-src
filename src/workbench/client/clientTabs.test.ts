import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ClientCallRecord } from './clientApi'
import { useAppStore } from '@/lib/store'
import { ClientTabBar } from './ClientTabBar'
import {
  TAB_STORAGE_PREFIX,
  closeAllTabs,
  closeOtherTabs,
  closeTab,
  closeTabsToRight,
  duplicateTab,
  defaultMetadata,
  emptyDefinition,
  loadTabs,
  moveTab,
  newTab,
  nextProtocol,
  resetTabStorageFailure,
  reloadWouldLose,
  resetTab,
  saveTabs,
  tabLabel,
  tabStorageKey,
  tabStorageFailed,
  tabsToRightCount,
  applyCallResult,
  switchProtocol,
  flipTransport,
  servicePathFor,
  transportOf,
  type RequestTab,
  type TabStorage,
  type TabsState,
  selectionMissing,
} from './clientTabs'

class MemoryStorage implements TabStorage {
  items = new Map<string, string>()
  quota = Number.POSITIVE_INFINITY
  get length(): number {
    return this.items.size
  }
  key(index: number): string | null {
    return [...this.items.keys()][index] ?? null
  }
  getItem(key: string): string | null {
    return this.items.get(key) ?? null
  }
  setItem(key: string, value: string): void {
    if (value.length > this.quota) throw new DOMException('full', 'QuotaExceededError')
    this.items.set(key, value)
  }
  removeItem(key: string): void {
    this.items.delete(key)
  }
}


function tab(id: string, method?: string, protocol: RequestTab['definition']['protocol'] = 'grpc-web'): RequestTab {
  const definition = { ...emptyDefinition(protocol), ...(method ? { method_full_name: `demo.Svc.${method}`, service_path: `/demo/demo.Svc/${method}` } : {}) }
  return newTab(definition, id)
}

const result = { call_id: 'c', outcome: 'COMPLETED', status: 'OK', body: 'x'.repeat(500) } as unknown as ClientCallRecord

describe('default header rows', () => {
  const before = useAppStore.getState()
  afterEach(() => useAppStore.setState({ defaultHeaders: before.defaultHeaders, defaultWebTransport: before.defaultWebTransport }))

  it('seeds every new tab from the protocol\'s default headers in Settings, each tab its own copy', () => {
    useAppStore.setState({
      defaultHeaders: {
        ...before.defaultHeaders,
        'grpc-web': [{ key: 'Authorization', value: 'Bearer ', enabled: true }, { key: 'x-env-tag', value: '{{X_ENV_TAG}}', enabled: true }],
        grpc: [{ key: 'eId', value: '7', enabled: false }],
        sdk: [],
      },
    })
    expect(emptyDefinition('grpc-web').metadata).toEqual([{ key: 'Authorization', value: 'Bearer ', enabled: true }, { key: 'x-env-tag', value: '{{X_ENV_TAG}}', enabled: true }])
    expect(emptyDefinition('grpc').metadata).toEqual([{ key: 'eId', value: '7', enabled: false }])
    expect(emptyDefinition('sdk').metadata).toEqual([])
    // Each tab gets its own rows (editing one tab never edits another, nor Settings).
    expect(emptyDefinition().metadata).not.toBe(emptyDefinition().metadata)
    emptyDefinition('grpc').metadata[0]!.value = 'changed'
    expect(useAppStore.getState().defaultHeaders.grpc[0]!.value).toBe('7')
    // A protocol switch starts over with the next protocol's defaults.
    expect(switchProtocol(emptyDefinition('grpc-web'), 'grpc', []).metadata).toEqual([{ key: 'eId', value: '7', enabled: false }])
  })

  it('a new gRPC-Web tab starts on the default transport from Settings', () => {
    useAppStore.setState({ defaultWebTransport: 'connect' })
    expect(transportOf(emptyDefinition('grpc-web'))).toBe('connect')
    expect(emptyDefinition('grpc').transport).toBeUndefined()
    expect(transportOf(switchProtocol(emptyDefinition('sdk'), 'grpc-web', []))).toBe('connect')
    useAppStore.setState({ defaultWebTransport: 'grpc-web' })
    expect(transportOf(emptyDefinition('grpc-web'))).toBe('grpc-web')
  })
})

describe('tab labels', () => {
  it('shows the method name, or “New Tab”', () => {
    expect(tabLabel(tab('a', 'GetPageResource'))).toBe('GetPageResource')
    expect(tabLabel(tab('a'))).toBe('New Tab')
    expect(tabLabel({ definition: { ...emptyDefinition('sdk'), service_name: 'Player', method_name: 'getPlayerProfile' } })).toBe('getPlayerProfile')
  })

  it('cycles the protocol ⌘E: gRPC-Web → gRPC → JS-SDK', () => {
    expect(nextProtocol('grpc-web')).toBe('grpc')
    expect(nextProtocol('grpc')).toBe('sdk')
    expect(nextProtocol('sdk')).toBe('grpc-web')
  })
})

describe('tab actions', () => {
  const state: TabsState = { tabs: [tab('a'), tab('b'), tab('c')], activeTabId: 'b' }
  it('closes, keeping a blank tab when the last one goes', () => {
    expect(closeTab(state, 'b', 'z')).toMatchObject({ activeTabId: 'c' })
    expect(closeTab(state, 'a', 'z').activeTabId).toBe('b')
    const last = closeTab({ tabs: [tab('a', 'M', 'sdk')], activeTabId: 'a' }, 'a', 'z')
    expect(last.tabs.map((item) => item.id)).toEqual(['z'])
    expect(last.tabs[0]!.definition.protocol).toBe('sdk')
    expect(closeAllTabs(state, 'z').tabs.map((item) => item.id)).toEqual(['z'])
  })

  it('closes others / to the right and counts', () => {
    expect(closeOtherTabs(state, 'c')).toMatchObject({ activeTabId: 'c' })
    expect(closeOtherTabs(state, 'c').tabs.map((item) => item.id)).toEqual(['c'])
    expect(closeTabsToRight(state, 'a')).toMatchObject({ activeTabId: 'a' })
    expect(closeTabsToRight({ ...state, activeTabId: 'a' }, 'b').activeTabId).toBe('a')
    expect(tabsToRightCount(state.tabs, 'a')).toBe(2)
    expect(tabsToRightCount(state.tabs, 'c')).toBe(0)
  })

  it('duplicates without the response, moves by drag and resets in place', () => {
    const withResult: TabsState = { tabs: [{ ...tab('a', 'M'), result, resultFor: 'k' }], activeTabId: 'a' }
    const copied = duplicateTab(withResult, 'a', 'z')
    expect(copied.tabs.map((item) => item.id)).toEqual(['a', 'z'])
    expect(copied.tabs[1]).toMatchObject({ result: null, resultFor: null, definition: withResult.tabs[0]!.definition })
    expect(moveTab(state.tabs, 'a', 'c').map((item) => item.id)).toEqual(['b', 'c', 'a'])
    expect(moveTab(state.tabs, 'c', 'a').map((item) => item.id)).toEqual(['c', 'a', 'b'])
    const reset = resetTab({ ...tab('a', 'M', 'grpc'), environmentId: 'e1', result })
    expect(reset).toMatchObject({ id: 'a', environmentId: 'e1', result: null })
    expect(reset.definition.protocol).toBe('grpc')
    expect(reset.definition.method_full_name).toBeUndefined()
  })
})

describe('drafts across a reload', () => {
  const key = tabStorageKey()
  const edited = (metadata: RequestTab['definition']['metadata'], variables: RequestTab['definition']['variables'] = []): RequestTab => ({
    ...newTab({ ...emptyDefinition(), url: 'http://edited', body: '{"edited":true}', metadata, variables }, 'a'), calling: true, callId: 'c',
  })

  beforeEach(() => resetTabStorageFailure())

  it('an unsaved edit comes back, idle: no call is repeated', () => {
    const storage = new MemoryStorage()
    expect(saveTabs(storage, key, { tabs: [edited([{ key: 'x-env-tag', value: 'e2e', enabled: true }])], activeTabId: 'a' })).toBe(true)
    const restored = loadTabs(storage, key)!.tabs[0]!
    expect(restored.definition.url).toBe('http://edited')
    expect(restored.definition.body).toBe('{"edited":true}')
    expect(restored.definition.metadata).toEqual([{ key: 'x-env-tag', value: 'e2e', enabled: true }])
    expect(restored).toMatchObject({ calling: false, callId: null })
  })

  it('a tab opened from a request file keeps its exact package version across a reload', () => {
    const storage = new MemoryStorage()
    expect(saveTabs(storage, key, { tabs: [{ ...edited([]), exactPackage: true }], activeTabId: 'a' })).toBe(true)
    expect(loadTabs(storage, key)!.tabs[0]!.exactPackage).toBe(true)
    expect(saveTabs(storage, key, { tabs: [edited([])], activeTabId: 'a' })).toBe(true)
    expect(loadTabs(storage, key)!.tabs[0]!.exactPackage).toBeUndefined()
  })

  it('a typed credential is never written, in a row, a variable, or the last call; it comes back empty and unticked', () => {
    const storage = new MemoryStorage()
    const tab = edited(
      [{ key: 'Authorization', value: 'Bearer s3cret-row', enabled: true }, { key: 'x-api-key', value: 's3cret-key', enabled: true }, { key: 'x-env-tag', value: 'kept', enabled: true }],
      [{ key: 'SESSION_TOKEN', value: 's3cret-var' }],
    )
    const result = { call_id: 'c', request: { metadata: [{ key: 'authorization', value: 's3cret-sent' }, { key: 'x-env-tag', value: 'kept' }] }, headers: { 'set-cookie': 's3cret-cookie', 'content-type': 'application/json' }, body: '{}' } as unknown as RequestTab['result']
    saveTabs(storage, key, { tabs: [{ ...tab, result }], activeTabId: 'a' })
    const raw = storage.getItem(key)!
    expect(raw).not.toContain('s3cret')
    const restored = loadTabs(storage, key)!.tabs[0]!
    expect(restored.definition.metadata).toEqual([{ key: 'Authorization', value: '', enabled: false }, { key: 'x-api-key', value: '', enabled: false }, { key: 'x-env-tag', value: 'kept', enabled: true }])
    expect(restored.result!.headers).toEqual({ 'content-type': 'application/json' })
    // The page keeps them while it lives.
    expect(tab.definition.metadata[0]!.value).toBe('Bearer s3cret-row')
  })

  it('every credential header name of the shared rule is blanked: access keys, sessions, signatures, passwords', () => {
    const storage = new MemoryStorage()
    const names = ['X-Access-Key', 'X-Session-Id', 'X-Signature', 'X-Pwd', 'X-Credential', 'HMAC_PAY_KEY']
    const tab = edited([...names.map((name) => ({ key: name, value: `s3cret-${name}`, enabled: true })), { key: 'x-env-tag', value: 'kept', enabled: true }])
    const result = { call_id: 'c', request: {}, headers: { 'x-session-id': 's3cret-response', 'content-type': 'application/json' }, body: '{}' } as unknown as RequestTab['result']
    saveTabs(storage, key, { tabs: [{ ...tab, result }], activeTabId: 'a' })
    expect(storage.getItem(key)!).not.toContain('s3cret')
    const restored = loadTabs(storage, key)!.tabs[0]!
    expect(restored.definition.metadata).toEqual([...names.map((name) => ({ key: name, value: '', enabled: false })), { key: 'x-env-tag', value: 'kept', enabled: true }])
    expect(restored.result!.headers).toEqual({ 'content-type': 'application/json' })
  })

  it('what produced the last result never carries a typed credential to storage, even after the request was edited', () => {
    const storage = new MemoryStorage()
    const key = tabStorageKey()
    const typed = edited([{ key: 'Authorization', value: 'Bearer s3cret-sent', enabled: true }], [{ key: 'API_KEY', value: 's3cret-var' }])
    const sent = JSON.stringify([typed.definition, null, null])
    const result = { call_id: 'c', request: { url: 'http://u:s3cret-url@h:1/s3cret-path', body: '{"token":"s3cret-filled-in"}', metadata: [{ key: 'x-custom', value: 's3cret-custom' }], variables: [{ key: 'API_KEY', value: 's3cret-sent-var' }] }, target_url: 'http://u:s3cret-target@h:1/s3cret-path', sent_identity_headers: { request_id: 's3cret-identity', penguin_id: 's3cret-identity', req_id: 's3cret-identity' }, headers: {} } as never
    saveTabs(storage, key, { tabs: [{ ...typed, result, resultFor: sent }], activeTabId: 'a' })
    expect(storage.getItem(key)!).not.toContain('s3cret')
    expect(loadTabs(storage, key)!.tabs[0]!.resultFor).toBeNull()
    // The answer landed after the credential was removed from the tab: the key still holds it.
    saveTabs(storage, key, { tabs: [{ ...edited([{ key: 'x-env-tag', value: 'kept', enabled: true }]), result, resultFor: sent }], activeTabId: 'a' })
    expect(storage.getItem(key)!).not.toContain('s3cret')
  })

  it('the Sent identity header comes back after a reload as shown; an older stored tab without it loads', () => {
    const storage = new MemoryStorage()
    const key = tabStorageKey()
    const identity = (value: string, own: 'user' | 'auto') => ({ requestId: value, 'x-penguin-id': value, reqId: value, source: { requestId: 'auto', 'x-penguin-id': own, reqId: 'auto' } })
    const sentIdentity = identity('penguin-0190-a', 'auto')
    const result = { call_id: 'c', status: 'OK', headers: {}, body: '{}', sent_identity_headers: sentIdentity } as never
    // An auto value: stored as shown.
    saveTabs(storage, key, { tabs: [{ ...edited([]), result }], activeTabId: 'a' })
    expect(loadTabs(storage, key)!.tabs[0]!.result!.sent_identity_headers).toEqual(sentIdentity)
    // A literal the stored row keeps anyway: stored as shown.
    const typed = identity('typed-1', 'user')
    saveTabs(storage, key, { tabs: [{ ...edited([{ key: 'x-penguin-id', value: 'typed-1', enabled: true }]), result: { ...(result as object), sent_identity_headers: typed } as never }], activeTabId: 'a' })
    expect(loadTabs(storage, key)!.tabs[0]!.result!.sent_identity_headers).toEqual(typed)
    // Filled from a variable (it may be a secret): not written.
    // The auto requestId / reqId copy it, so none of the three is written.
    const fromVariable = identity('s3cret-token', 'user')
    saveTabs(storage, key, { tabs: [{ ...edited([{ key: 'x-penguin-id', value: '{{ TOKEN }}', enabled: true }], [{ key: 'TOKEN', value: 's3cret-token' }]), result: { ...(result as object), sent_identity_headers: fromVariable } as never }], activeTabId: 'a' })
    expect(storage.getItem(key)!).not.toContain('s3cret')
    expect(loadTabs(storage, key)!.tabs[0]!.result!.sent_identity_headers).toBeUndefined()
    // Anything but the record's shape is not written.
    saveTabs(storage, key, { tabs: [{ ...edited([]), result: { ...(result as object), sent_identity_headers: { 'x-penguin-id': 1 } } as never }], activeTabId: 'a' })
    expect(storage.getItem(key)!).not.toContain('sent_identity_headers')
    expect(loadTabs(storage, key)!.tabs[0]!.result!.sent_identity_headers).toBeUndefined()
    expect(loadTabs(storage, key)!.tabs[0]!.result!.status).toBe('OK')
  })

  it('a password in the address, or a literal key in the key field, is not written; {{VAR}} names are', () => {
    const storage = new MemoryStorage()
    const key = tabStorageKey()
    const base = edited([])
    const save = (definition: Partial<RequestTab['definition']>) => {
      saveTabs(storage, key, { tabs: [{ ...base, definition: { ...base.definition, ...definition } }], activeTabId: 'a' })
      return loadTabs(storage, key)!.tabs[0]!.definition
    }
    expect(save({ url: 'http://user:s3cret@h:1/x' }).url).toBe('http://h:1/x')
    expect(storage.getItem(key)!).not.toContain('s3cret')
    expect(reloadWouldLose([{ ...base, definition: { ...base.definition, url: 'http://user:s3cret@h:1/x' } }], false)).toBe(true)
    expect(save({ url: 'http://{{USER}}:{{PASS}}@h:1/x' }).url).toBe('http://{{USER}}:{{PASS}}@h:1/x')
    expect(save({ signing_key: { variable: 's3cret-literal' } }).signing_key).toBeUndefined()
    expect(storage.getItem(key)!).not.toContain('s3cret')
    expect(save({ signing_key: { variable: '{{ AUTH_HMAC_KEY }}' } }).signing_key).toEqual({ variable: '{{ AUTH_HMAC_KEY }}' })
  })

  it('a credential in the query is not written: by the parameter\'s name, never by guessing at values', () => {
    const storage = new MemoryStorage()
    const key = tabStorageKey()
    const base = edited([])
    const url = (value: string) => {
      saveTabs(storage, key, { tabs: [{ ...base, definition: { ...base.definition, url: value } }], activeTabId: 'a' })
      return loadTabs(storage, key)!.tabs[0]!.definition.url
    }
    expect(url('https://h/v1?api_key=s3cret&page=2')).toBe('https://h/v1?api_key=&page=2')
    expect(storage.getItem(key)!).not.toContain('s3cret')
    expect(url('https://h/v1?page=2&TOKEN=s3cret')).toBe('https://h/v1?page=2&TOKEN=')
    expect(url('https://h/v1?Authorization=Bearer%20s3cret')).toBe('https://h/v1?Authorization=')
    // A name is kept, and so is anything not named like a credential.
    expect(url('https://h/v1?token={{TOKEN}}&page=2')).toBe('https://h/v1?token={{TOKEN}}&page=2')
    expect(url('https://h/v1?q=s3cret-looking')).toBe('https://h/v1?q=s3cret-looking')
    expect(reloadWouldLose([{ ...base, definition: { ...base.definition, url: 'https://h/?api_key=s3cret' } }], false)).toBe(true)
    expect(reloadWouldLose([{ ...base, definition: { ...base.definition, url: 'https://h/?token={{T}}' } }], false)).toBe(false)
  })

  it('a bound secret is kept as its id, a {{VAR}} as its name, and neither asks before a reload', () => {
    const storage = new MemoryStorage()
    const metadata = [{ key: 'Authorization', secret_value_id: 'id-1', enabled: true }, { key: 'x-token', value: 'Bearer {{TOKEN}}', enabled: true }, { key: 'cookie', value: '', enabled: true }]
    const tab = edited(metadata)
    saveTabs(storage, key, { tabs: [tab], activeTabId: 'a' })
    expect(loadTabs(storage, key)!.tabs[0]!.definition.metadata).toEqual(metadata)
    expect(reloadWouldLose([tab], false)).toBe(false)
  })

  it('asks before a reload only when something would really go', () => {
    const typed = edited([{ key: 'Authorization', value: 'Bearer x', enabled: true }])
    expect(reloadWouldLose([typed], false)).toBe(true)
    expect(reloadWouldLose([edited([])], false)).toBe(false)
    // The storage failed: everything edited lives in memory only.
    expect(reloadWouldLose([edited([])], true)).toBe(true)
    expect(reloadWouldLose([newTab(emptyDefinition(), 'a')], true)).toBe(false)
  })
})

describe('tabs in Penguin\'s app storage', () => {
  const mine = (): TabsState => ({ tabs: [tab('a', 'Mine')], activeTabId: 'a' })
  beforeEach(() => resetTabStorageFailure())
  afterEach(() => {
    resetTabStorageFailure()
    vi.useRealTimers()
  })

  /** A storage whose next `count` calls of one kind throw (a transient error). */
  class FlakyStorage extends MemoryStorage {
    failRemove = 0
    failRemoveKey = ''
    failGet = 0
    override removeItem(key: string): void {
      if (this.failRemove > 0 && key === this.failRemoveKey) {
        this.failRemove -= 1
        throw new DOMException('busy', 'InvalidStateError')
      }
      super.removeItem(key)
    }
    override getItem(key: string): string | null {
      if (this.failGet > 0) {
        this.failGet -= 1
        throw new DOMException('busy', 'InvalidStateError')
      }
      return super.getItem(key)
    }
  }

  it('a non-quota write error is a storage failure, not a size problem', () => {
    const storage = new MemoryStorage()
    const key = tabStorageKey()
    let busy = 1
    const flaky: TabStorage = {
      get length() { return storage.length },
      key: (index) => storage.key(index),
      getItem: (name) => storage.getItem(name),
      removeItem: (name) => storage.removeItem(name),
      setItem: (name, value) => {
        if (busy > 0) {
          busy -= 1
          throw new DOMException('busy', 'InvalidStateError')
        }
        storage.setItem(name, value)
      },
    }
    const withResponses: TabsState = { tabs: [{ ...tab('a', 'A'), result }, { ...tab('b', 'B'), result }], activeTabId: 'b' }
    expect(saveTabs(flaky, key, withResponses)).toBe(false)
    expect(tabStorageFailed()).toBe(true)
    expect(storage.getItem(key)).toBeNull()
  })

  it('a Firefox quota error still drops responses first', () => {
    const storage = new MemoryStorage()
    const key = tabStorageKey()
    let full = 1
    const firefox: TabStorage = {
      get length() { return storage.length },
      key: (index) => storage.key(index),
      getItem: (name) => storage.getItem(name),
      removeItem: (name) => storage.removeItem(name),
      setItem: (name, value) => {
        if (full > 0) {
          full -= 1
          throw new DOMException('full', 'NS_ERROR_DOM_QUOTA_REACHED')
        }
        storage.setItem(name, value)
      },
    }
    expect(saveTabs(firefox, key, { tabs: [{ ...tab('a', 'A'), result }, { ...tab('b', 'B'), result }], activeTabId: 'b' })).toBe(true)
    expect(loadTabs(storage, key)!.tabs.map((item) => item.result === null)).toEqual([true, false])
  })

  it('a load that throws falls back: no later save overwrites anything', () => {
    const storage = new FlakyStorage()
    const key = tabStorageKey()
    saveTabs(storage, key, mine())
    storage.failGet = 1
    expect(loadTabs(storage, key)).toBeNull()
    expect(tabStorageFailed()).toBe(true)
    expect(saveTabs(storage, key, { tabs: [tab('z', 'Other')], activeTabId: 'z' })).toBe(false)
    expect(storage.getItem(key)).toBeNull()
  })

  it('keeps the tabs under one key of the Client\'s own', () => {
    expect(tabStorageKey()).toBe(`${TAB_STORAGE_PREFIX}local`)
  })

  it('a refresh restores every tab with its own request and last response', () => {
    const storage = new MemoryStorage()
    const key = tabStorageKey()
    const state: TabsState = {
      tabs: [{ ...tab('a', 'GetPageResource'), result, resultFor: JSON.stringify([tab('a', 'GetPageResource').definition, 'e1', 1]), environmentId: 'e1' }, { ...tab('b', 'Other', 'sdk'), calling: true, callId: 'running' }],
      activeTabId: 'b',
    }
    expect(saveTabs(storage, key, state)).toBe(true)
    const restored = loadTabs(storage, key)!
    expect(restored.activeTabId).toBe('b')
    expect(restored.tabs[0]).toMatchObject({ id: 'a', environmentId: 'e1', resultFor: JSON.stringify([tab('a', 'GetPageResource').definition, 'e1', 1]), result: { call_id: 'c' } })
    expect(restored.tabs[0]!.definition.service_path).toBe('/demo/demo.Svc/GetPageResource')
    // A call never survives a reload.
    expect(restored.tabs[1]).toMatchObject({ calling: false, callId: null })
  })

  it('another storage has none of these tabs', () => {
    const thisTab = new MemoryStorage()
    const otherTab = new MemoryStorage()
    saveTabs(thisTab, tabStorageKey(), mine())
    expect(loadTabs(otherTab, tabStorageKey())).toBeNull()
  })

  it('drops responses before requests when the browser is full', () => {
    const storage = new MemoryStorage()
    const key = tabStorageKey()
    const state: TabsState = { tabs: [{ ...tab('a', 'A'), result }, { ...tab('b', 'B'), result }], activeTabId: 'b' }
    storage.quota = JSON.stringify({ version: 1, activeTabId: 'b', tabs: state.tabs }).length - 100
    expect(saveTabs(storage, key, state)).toBe(true)
    const restored = loadTabs(storage, key)!
    expect(restored.tabs.map((item) => item.result === null)).toEqual([true, false])
  })

  it('a storage error clears this tab’s keys (nothing stale kept) and reports false', () => {
    const storage = new MemoryStorage()
    const key = tabStorageKey()
    expect(saveTabs(storage, key, mine())).toBe(true)
    storage.quota = 10
    expect(saveTabs(storage, key, mine())).toBe(false)
    expect(loadTabs(storage, key)).toBeNull()
    expect([...storage.items.keys()].filter((name) => name.startsWith(TAB_STORAGE_PREFIX))).toEqual([])
    // A storage that throws on every call: nothing breaks.
    const broken: TabStorage = {
      get length(): number { throw new DOMException('denied', 'SecurityError') },
      key: () => { throw new DOMException('denied', 'SecurityError') },
      getItem: () => { throw new DOMException('denied', 'SecurityError') },
      setItem: () => { throw new DOMException('denied', 'SecurityError') },
      removeItem: () => { throw new DOMException('denied', 'SecurityError') },
    }
    expect(saveTabs(broken, key, mine())).toBe(false)
    expect(loadTabs(broken, key)).toBeNull()
  })

  it('ignores what it cannot read and survives a missing storage', () => {
    const storage = new MemoryStorage()
    const key = tabStorageKey()
    storage.setItem(key, '{oops')
    expect(loadTabs(storage, key)).toBeNull()
    storage.setItem(key, JSON.stringify({ version: 1, activeTabId: 'x', tabs: [{ id: 'x', definition: { protocol: 'nope' } }] }))
    expect(loadTabs(storage, key)).toBeNull()
    expect(loadTabs(null, key)).toBeNull()
    expect(saveTabs(null, key, mine())).toBe(false)
  })

})

describe('ClientTabBar', () => {
  const noop = () => undefined
  const handlers = { onSelect: noop, onClose: noop, onCloseOthers: noop, onCloseToRight: noop, onCloseAll: noop, onDuplicate: noop, onMove: noop, onCycleProtocol: noop, onNewTab: noop }
  it('renders one tab per request with its protocol badge and method name', () => {
    const markup = renderToStaticMarkup(createElement(ClientTabBar, {
      ...handlers,
      tabs: [tab('a', 'GetPageResource'), { ...tab('b', 'Login', 'grpc'), calling: true }, tab('c', undefined, 'sdk')],
      activeTabId: 'a',
    }))
    expect(markup).toContain('aria-label="gRPC-Web GetPageResource"')
    expect(markup).toContain('aria-label="gRPC Login"')
    expect(markup).toContain('aria-label="JS-SDK New Tab"')
    expect(markup.match(/role="tab"/g)).toHaveLength(3)
    expect(markup).toMatch(/aria-selected="true"[^>]*aria-label="gRPC-Web GetPageResource"/)
    expect(markup).toContain('aria-label="Calling"')
    expect(markup).toContain('aria-label="Close tab GetPageResource"')
    expect(markup).toContain('role="tablist" aria-label="Request tabs"')
    expect(markup).toContain('aria-label="New tab"')
    expect(markup).toContain('title="Cycle protocol (⌘ + E)"')
  })
})

describe('tab fixes', () => {
  const answer = { call_id: 'c', outcome: 'COMPLETED', status: 'OK', body: '{}' } as unknown as ClientCallRecord

  it('a call’s answer lands only on the tab still waiting for that call', () => {
    const waiting = { ...tab('a', 'M'), calling: true, callId: 'call-1' }
    expect(applyCallResult(waiting, 'call-1', answer, 'k')).toMatchObject({ calling: false, callId: null, result: answer, resultFor: 'k' })
    // ⌘R (or a new send) in the meantime: the late answer is dropped.
    const reset = resetTab(waiting)
    expect(applyCallResult(reset, 'call-1', answer, 'k')).toBe(reset)
    const resent = { ...waiting, callId: 'call-2' }
    expect(applyCallResult(resent, 'call-1', answer, 'k')).toBe(resent)
    // A failed call keeps the previous result.
    expect(applyCallResult({ ...waiting, result: answer }, 'call-1', null, 'k')).toMatchObject({ result: answer, calling: false })
  })

  it('⌘E keeps the method only where the next protocol has it', () => {
    const method = { name: 'Login', fullName: 'auth.v2.S.Login', requestType: 'A', responseType: 'B', requestFields: [], responseFields: [] }
    const described = [
      { protocol: 'grpc' as const, package: { name: '@snsoft/auth-grpc', version: '2.0.0' }, services: [{ name: 'S', fullName: 'auth.v2.S', methods: [method] }] },
    ]
    const web = { ...emptyDefinition('grpc-web'), package: { name: '@snsoft/auth-grpc-web', version: '1.0.0' }, method_full_name: 'auth.v2.S.Login', service_path: '/auth/auth.v2.S/Login', metadata: [{ key: 'Authorization', value: 'x', enabled: true }], body: '{"a":1}' }
    expect(switchProtocol(web, 'grpc', described)).toMatchObject({
      protocol: 'grpc', package: { name: '@snsoft/auth-grpc', version: '2.0.0' }, method_full_name: 'auth.v2.S.Login', service_path: '/auth/auth.v2.S/Login', metadata: defaultMetadata(), body: '{"a":1}',
    })
    const sdk = switchProtocol(web, 'sdk', described)
    expect(sdk).toMatchObject({ protocol: 'sdk', package: { name: '', version: '' }, metadata: defaultMetadata() })
    expect(sdk.method_full_name).toBeUndefined()
    expect(sdk.service_path).toBeUndefined()
    expect(tabLabel({ definition: sdk })).toBe('New Tab')
  })
})

describe('the address is whatever the person wrote', () => {
  it('starts every protocol on {{ URL }}', () => {
    for (const protocol of ['grpc', 'grpc-web', 'sdk'] as const) expect(emptyDefinition(protocol).url).toBe('{{ URL }}')
    expect(emptyDefinition().url).toBe('{{ URL }}')
  })

  it('never changes the address on a switch', () => {
    for (const url of ['{{URL}}', '{{ GRPC_URL }}', 'https://typed.example.com', '{{URL}}/v2', '{{OTHER}}', '']) {
      for (const next of ['grpc', 'grpc-web', 'sdk'] as const) {
        expect(switchProtocol({ ...emptyDefinition('grpc-web'), url }, next, []).url).toBe(url)
        expect(switchProtocol({ ...emptyDefinition('grpc'), url }, next, []).url).toBe(url)
      }
    }
  })

  const storage = (definition: unknown) => ({
    getItem: () => JSON.stringify({ version: 1, activeTabId: 't', tabs: [{ id: 't', definition, environmentId: null }] }),
    setItem: () => {},
    removeItem: () => {},
    length: 0,
    key: () => null,
  })

  it('shows a stored {} body in the new form, other bodies untouched', () => {
    const bodyOf = (body: string) => loadTabs(storage({ ...emptyDefinition('grpc'), body }), 'k')!.tabs[0]!.definition.body
    expect(emptyDefinition('sdk').body).toBe('{\n  \n}')
    expect(bodyOf('{}')).toBe('{\n  \n}')
    expect(bodyOf('{ "a":  1 }')).toBe('{ "a":  1 }')
  })

  it('loads a stored tab with its address as stored', () => {
    const urlOf = (protocol: 'grpc' | 'grpc-web' | 'sdk', url: string) => loadTabs(storage({ ...emptyDefinition(protocol), url }), 'k')!.tabs[0]!.definition.url
    for (const url of ['{{URL}}', '{{GRPC_URL}}', '{{ GRPC_URL }}', 'https://typed.example.com']) {
      for (const protocol of ['grpc', 'grpc-web', 'sdk'] as const) expect(urlOf(protocol, url)).toBe(url)
    }
  })
})

describe('selectionMissing', () => {
  const pkg = { name: 'p', version: '1' }
  it('needs a package and something to call in it', () => {
    expect(selectionMissing(emptyDefinition())).toBe(true)
    expect(selectionMissing({ ...emptyDefinition(), package: pkg })).toBe(true)
    expect(selectionMissing({ ...emptyDefinition(), package: pkg, service_path: '/a.B/C' })).toBe(false)
    expect(selectionMissing({ ...emptyDefinition(), service_path: '/a.B/C' })).toBe(true)
    expect(selectionMissing({ ...emptyDefinition('sdk'), package: pkg, service_name: 'A' })).toBe(true)
    expect(selectionMissing({ ...emptyDefinition('sdk'), package: pkg, service_name: 'A', method_name: 'b' })).toBe(false)
  })
})

describe('the gRPC-Web transport', () => {
  const picked = { ...emptyDefinition('grpc-web'), method_full_name: 'CMS.v1.FrontendService.GetBanner', service_path: '/cms/CMS.v1.FrontendService/GetBanner' }

  it('works out both paths the way does', () => {
    expect(servicePathFor('CMS.v1.FrontendService.GetBanner', 'grpc-web')).toBe('/cms/CMS.v1.FrontendService/GetBanner')
    expect(servicePathFor('CMS.v1.FrontendService.GetBanner', 'connect')).toBe('/CMS.v1.FrontendService/GetBanner')
  })

  it('the worked-out path follows the flip, there and back; back to gRPC-Web leaves no field', () => {
    const connect = flipTransport(picked)
    expect(connect).toMatchObject({ transport: 'connect', service_path: '/CMS.v1.FrontendService/GetBanner' })
    const back = flipTransport(connect)
    expect(back.service_path).toBe(picked.service_path)
    expect(JSON.parse(JSON.stringify(back))).toEqual(JSON.parse(JSON.stringify(picked)))
  })

  it('a path the person typed stays theirs; a cleared one is worked out again', () => {
    expect(flipTransport({ ...picked, service_path: '/api/mine' })).toMatchObject({ transport: 'connect', service_path: '/api/mine' })
    expect(flipTransport({ ...emptyDefinition('grpc-web'), service_path: '/typed/no/method' }).service_path).toBe('/typed/no/method')
    expect(flipTransport({ ...picked, service_path: '' }).service_path).toBe('/CMS.v1.FrontendService/GetBanner')
  })

  it('only connect on gRPC-Web is Connect', () => {
    expect(transportOf({ protocol: 'grpc-web' })).toBe('grpc-web')
    expect(transportOf({ protocol: 'grpc-web', transport: 'grpc-web' })).toBe('grpc-web')
    expect(transportOf({ protocol: 'grpc-web', transport: 'connect' })).toBe('connect')
    expect(transportOf({ protocol: 'grpc', transport: 'connect' })).toBe('grpc-web')
  })

  it('an old stored tab reads as gRPC-Web, a Connect tab stays Connect, a bad value is dropped', () => {
    const stored = (definition: Record<string, unknown>) => {
      const storage = new MemoryStorage()
      storage.setItem('k', JSON.stringify({ version: 1, activeTabId: 'a', tabs: [{ id: 'a', definition: { ...emptyDefinition('grpc-web'), ...definition } }] }))
      return loadTabs(storage, 'k')!.tabs[0]!.definition
    }
    expect(stored({}).transport).toBeUndefined()
    expect(stored({ transport: 'connect' }).transport).toBe('connect')
    expect(stored({ transport: 'CONNECT' }).transport).toBeUndefined()
    expect(stored({ protocol: 'grpc', transport: 'connect' }).transport).toBeUndefined()
  })

  it('leaving gRPC-Web drops the transport, so the server never refuses it', () => {
    expect(switchProtocol(flipTransport(picked), 'grpc', []).transport).toBeUndefined()
    expect(switchProtocol(flipTransport(picked), 'sdk', []).transport).toBeUndefined()
  })
})
