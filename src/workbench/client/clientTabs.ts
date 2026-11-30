// The Client's request tabs: one tab per request, each with its own protocol, URL, method, body, metadata,
// environment and last response. They live in Penguin's app storage, so they come back after a restart.
import { IDENTITY_HEADER_NAMES, computeConnectServicePath, computeServicePath, parseSentIdentityHeaders, type ClientCallRecord, type SentIdentityHeaders, type ClientMethod, type ClientProtocol, type ClientRequestDefinition, type ClientService, type ClientTransport } from './clientApi'
import { t } from '../lib/i18n'
import { CREDENTIAL_NAME } from '../lib/credentialName'
import { getDefaultHeadersForProtocol, useAppStore } from '@/lib/store'
import { appStorage } from './appStorage'
import { PLACE_STORAGE_KEY } from './defaultPlace'
import { pairChoice, pairOf } from './environmentPair'
import { sameKey } from '../sites/sitesApi'
import { DEFAULT_URL, EMPTY_BODY, bodyForEditor } from './clientAssist'

export interface RequestTab {
  id: string
  definition: ClientRequestDefinition
  /** Each tab keeps its own environment. */
  environmentId: string | null
  result: ClientCallRecord | null
  /** What produced the shown result (see `executionKey`): a changed request or environment hides it. */
  resultFor: string | null
  callId: string | null
  calling: boolean
  /** Opened from a request file: its exact package version is sent or offered, never swapped for my selected one. */
  exactPackage?: boolean
}

export const PROTOCOL_LABELS: Record<ClientProtocol, string> = { 'grpc-web': 'gRPC-Web', grpc: 'gRPC', sdk: 'JS-SDK' }

/** ⌘E order: gRPC-Web → gRPC → JS-SDK → gRPC-Web. */
export function nextProtocol(protocol: ClientProtocol): ClientProtocol {
  return protocol === 'grpc-web' ? 'grpc' : protocol === 'grpc' ? 'sdk' : 'grpc-web'
}

/** The tab label: the selected method's name, else "New Tab / 新标签". */
export function tabLabel(tab: Pick<RequestTab, 'definition'>): string {
  const definition = tab.definition
  if (definition.protocol === 'sdk' && definition.method_name) return definition.method_name
  const full = definition.method_full_name ?? definition.service_path ?? ''
  const name = full.split(/[./]/).filter(Boolean).pop()
  return name || t('tabs.newTab')
}

/**
 * A new tab's header rows: the protocol's default headers from Penguin's Settings (the same seed Penguin's own new
 * tabs take). A call never sends an empty Authorization or a header whose `{{VAR}}` has no value
 * (penguinClientApi.ts `sentMetadata`).
 */
export function defaultMetadata(protocol: ClientProtocol = 'grpc-web'): ClientRequestDefinition['metadata'] {
  return getDefaultHeadersForProtocol(protocol).map(({ key, value, enabled }) => ({ key, value, enabled }))
}

/** gRPC-Web's wire transport for a new request: Penguin's Settings choice (gRPC-Web unless Connect was picked). */
export function defaultTransport(): ClientTransport {
  try {
    return useAppStore.getState().defaultWebTransport === 'connect' ? 'connect' : 'grpc-web'
  } catch {
    return 'grpc-web'
  }
}

/** Only `connect` on a gRPC-Web request is Connect; absent or anything else (an older tab or link) is gRPC-Web. */
export function transportOf(definition: Pick<ClientRequestDefinition, 'protocol' | 'transport'>): ClientTransport {
  return definition.protocol === 'grpc-web' && definition.transport === 'connect' ? 'connect' : 'grpc-web'
}

/** The field as a definition holds it: only Connect is written, so an older request stays byte-for-byte what it was. */
const transportField = (transport: ClientTransport): Pick<ClientRequestDefinition, 'transport'> => ({ transport: transport === 'connect' ? 'connect' : undefined })

export function servicePathFor(methodFullName: string, transport: ClientTransport): string {
  return transport === 'connect' ? computeConnectServicePath(methodFullName) : computeServicePath(methodFullName)
}

/** The URL bar's flip: the worked-out path follows the transport, a path the person typed stays theirs. */
export function flipTransport(definition: ClientRequestDefinition): ClientRequestDefinition {
  const current = transportOf(definition)
  const next: ClientTransport = current === 'connect' ? 'grpc-web' : 'connect'
  const full = definition.method_full_name
  const worked = full !== undefined && (!definition.service_path || definition.service_path === servicePathFor(full, current))
  return { ...definition, ...transportField(next), ...(worked ? { service_path: servicePathFor(full, next) } : {}) }
}

/** A new tab starts on the Settings' default headers and gRPC-Web transport; each request can switch it in the URL bar. */
export function emptyDefinition(protocol: ClientProtocol = 'grpc-web'): ClientRequestDefinition {
  return {
    protocol,
    ...(protocol === 'grpc-web' ? transportField(defaultTransport()) : {}),
    package: { name: '', version: '' }, url: DEFAULT_URL, body: EMPTY_BODY, metadata: defaultMetadata(protocol), variables: [], timeout_ms: 30000,
  }
}

/** No package, or nothing to call in it (a typed service path counts as a choice). */
export function selectionMissing(definition: ClientRequestDefinition): boolean {
  if (!definition.package.name || !definition.package.version) return true
  return definition.protocol === 'sdk' ? !definition.service_name || !definition.method_name : !definition.service_path?.trim()
}

export function newTab(definition: ClientRequestDefinition, id: string): RequestTab {
  return { id, definition, environmentId: null, result: null, resultFor: null, callId: null, calling: false }
}

/** Everything a result depends on: the request and its environment's variables. */
export function executionKey(
  tab: { definition: ClientRequestDefinition; environmentId: string | null },
  environments: ReadonlyArray<{ id: string; version: number | string }>,
  apiDefinition: (definition: ClientRequestDefinition) => ClientRequestDefinition,
): string {
  const version = tab.environmentId === null ? null : (environments.find((item) => item.id === tab.environmentId)?.version ?? 'unknown')
  return JSON.stringify([apiDefinition(tab.definition), tab.environmentId, version])
}

// --- tab actions ---------------------------------------------------------------------

export interface TabsState {
  tabs: RequestTab[]
  activeTabId: string
}

/** Close one tab; a fresh empty tab always remains. */
export function closeTab(state: TabsState, id: string, freshId: string): TabsState {
  const index = state.tabs.findIndex((tab) => tab.id === id)
  if (index === -1) return state
  const tabs = state.tabs.filter((tab) => tab.id !== id)
  if (tabs.length === 0) {
    const fresh = newTab(emptyDefinition(state.tabs[index]!.definition.protocol), freshId)
    return { tabs: [fresh], activeTabId: fresh.id }
  }
  const activeTabId = state.activeTabId === id ? tabs[Math.min(index, tabs.length - 1)]!.id : state.activeTabId
  return { tabs, activeTabId }
}

export function closeOtherTabs(state: TabsState, id: string): TabsState {
  const keep = state.tabs.filter((tab) => tab.id === id)
  return keep.length === 0 ? state : { tabs: keep, activeTabId: id }
}

export function closeTabsToRight(state: TabsState, id: string): TabsState {
  const index = state.tabs.findIndex((tab) => tab.id === id)
  if (index === -1) return state
  const tabs = state.tabs.slice(0, index + 1)
  return { tabs, activeTabId: tabs.some((tab) => tab.id === state.activeTabId) ? state.activeTabId : id }
}

export function closeAllTabs(_state: TabsState, freshId: string): TabsState {
  const fresh = newTab(emptyDefinition(), freshId)
  return { tabs: [fresh], activeTabId: fresh.id }
}

export function tabsToRightCount(tabs: readonly RequestTab[], id: string): number {
  const index = tabs.findIndex((tab) => tab.id === id)
  return index === -1 ? 0 : tabs.length - index - 1
}

/** A copy to the right: the same request, no response. */
export function duplicateTab(state: TabsState, id: string, newId: string): TabsState {
  const index = state.tabs.findIndex((tab) => tab.id === id)
  if (index === -1) return state
  const copy: RequestTab = { ...structuredClone(state.tabs[index]!), id: newId, result: null, resultFor: null, callId: null, calling: false }
  return { tabs: [...state.tabs.slice(0, index + 1), copy, ...state.tabs.slice(index + 1)], activeTabId: newId }
}

/** Drag reorder: rightward lands after the target, leftward before it. */
export function moveTab(tabs: RequestTab[], fromId: string, toId: string): RequestTab[] {
  const from = tabs.findIndex((tab) => tab.id === fromId)
  const to = tabs.findIndex((tab) => tab.id === toId)
  if (from === -1 || to === -1 || from === to) return tabs
  const next = [...tabs]
  const [moved] = next.splice(from, 1)
  const target = next.findIndex((tab) => tab.id === toId)
  next.splice(from < to ? target + 1 : target, 0, moved!)
  return next
}

/**
 * A call's answer lands only on the tab that is still waiting for exactly that
 * call — not after ⌘R, a new send or a close.
 */
export function applyCallResult(
  tab: RequestTab,
  callId: string,
  result: ClientCallRecord | null,
  sent: string,
): RequestTab {
  if (tab.callId !== callId) return tab
  return {
    ...tab,
    calling: false,
    callId: null,
    result: result ?? tab.result,
    resultFor: result ? sent : tab.resultFor,
  }
}

/** A package of one protocol with its described services. */
export interface DescribedPackage {
  protocol: ClientProtocol
  package: { name: string; version: string }
  services: readonly ClientService[]
}

/**
 * ⌘E: the next protocol
 * keeps the method only if a package of THAT protocol has a method of the
 * same name (it is then selected there); otherwise the package and method
 * are cleared. Headers start over with the protocol's default headers (Settings).
 */
export function switchProtocol(
  definition: ClientRequestDefinition,
  next: ClientProtocol,
  described: readonly DescribedPackage[],
): ClientRequestDefinition {
  // Coming to gRPC-Web starts on its default transport; other protocols have none.
  const transport: ClientTransport = next === 'grpc-web' ? defaultTransport() : 'grpc-web'
  const name = (definition.protocol === 'sdk' ? definition.method_name : definition.method_full_name?.split('.').pop())?.toLowerCase()
  let match: { pkg: DescribedPackage; service: ClientService; method: ClientMethod } | null = null
  if (name) {
    for (const pkg of described.filter((candidate) => candidate.protocol === next)) {
      for (const service of pkg.services) {
        const method = service.methods.find((candidate) => candidate.name.toLowerCase() === name)
        if (method) {
          match = { pkg, service, method }
          break
        }
      }
      if (match) break
    }
  }
  const cleared: ClientRequestDefinition = {
    ...definition,
    protocol: next,
    ...transportField(transport),
    package: { name: '', version: '' },
    metadata: defaultMetadata(next),
    service_path: undefined,
    service_name: undefined,
    method_name: undefined,
    method_full_name: undefined,
  }
  if (!match) return cleared
  return {
    ...cleared,
    package: { ...match.pkg.package },
    method_full_name: match.method.fullName,
    ...(next === 'sdk'
      ? { service_name: match.service.name, method_name: match.method.name }
      : { service_path: servicePathFor(match.method.fullName, transport) }),
  }
}

/** ⌘R: the tab keeps its place and protocol, everything else starts over. */
export function resetTab(tab: RequestTab): RequestTab {
  return { ...newTab(emptyDefinition(tab.definition.protocol), tab.id), environmentId: tab.environmentId }
}

// --- persistence -------------------------------------------------------------------
//
// The open tabs are kept in Penguin's app storage (SQLite), under one key. A storage error clears it, and the page
// keeps tabs in memory only for the rest of the run.

export const TAB_STORAGE_PREFIX = 'penguin.client.tabs.v3:'

export type TabStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'key' | 'length'>

/** The storage key of the open tabs. */
export function tabStorageKey(): string {
  return `${TAB_STORAGE_PREFIX}local` // i18n-ignore: a storage key
}

// A credential typed as a literal value stays in memory: it is never written to
// The browser's storage. A bound secret is only an id here, and a `{{VAR}}` is a name.

function isTypedCredential(entry: { key?: unknown; value?: unknown }): boolean {
  if (typeof entry?.key !== 'string' || typeof entry.value !== 'string' || !CREDENTIAL_NAME.test(entry.key)) return false
  return entry.value.replace(/\{\{[^{}]*\}\}/g, '').replace(/^\s*(bearer|basic)\s*/i, '').trim() !== ''
}

/** Unticked as well, so a restored tab shows the credential row as one to fill in. */
function blankMetadata<T extends { key?: unknown; value?: unknown }>(entries: readonly T[]): T[] {
  return entries.map((entry) => (isTypedCredential(entry) ? { ...entry, value: '', enabled: false } : entry))
}

const URL_USERINFO = /^([a-z][a-z0-9+.-]*:\/\/)([^/?#]*)@/i

const URL_QUERY = /[?&]([^=&#]+)=([^&#]*)/g

function userinfoIsTyped(url: string): boolean {
  const userinfo = URL_USERINFO.exec(url)?.[2]
  return userinfo !== undefined && userinfo.replace(/\{\{[^{}]*\}\}/g, '').replace(':', '').trim() !== ''
}

/** By the parameter's name, like a header's: a value is never guessed at. */
function urlHoldsCredential(url: unknown): boolean {
  if (typeof url !== 'string') return false
  return userinfoIsTyped(url) || [...url.matchAll(URL_QUERY)].some(([, key, value]) => isTypedCredential({ key, value }))
}

function withoutUrlCredential(url: string): string {
  const withoutUser = userinfoIsTyped(url) ? url.replace(URL_USERINFO, '$1') : url
  return withoutUser.replace(URL_QUERY, (whole, key: string, value: string) => (isTypedCredential({ key, value }) ? whole.slice(0, whole.length - value.length) : whole))
}

function blankVariables<T extends { key?: unknown; value?: unknown }>(entries: readonly T[]): T[] {
  return entries.map((entry) => (isTypedCredential(entry) ? { ...entry, value: '' } : entry))
}

/** The key field names a variable: anything else is a key typed where a name belongs. */
const signingKeyIsLiteral = (key: ClientRequestDefinition['signing_key']): boolean =>
  key?.variable !== undefined && !/^\s*\{\{[^{}]*\}\}\s*$/.test(key.variable)

function holdsTypedCredential(definition: ClientRequestDefinition): boolean {
  return definition.metadata.some(isTypedCredential) || (definition.variables ?? []).some(isTypedCredential)
    || urlHoldsCredential(definition.url) || signingKeyIsLiteral(definition.signing_key)
}

/** `executionKey` is the whole request as sent. It holds no credential, or it is not stored. */
function storableKey(key: string | null): string | null {
  if (key === null) return null
  try {
    const [definition] = JSON.parse(key) as [ClientRequestDefinition]
    return holdsTypedCredential({ ...definition, metadata: definition.metadata ?? [] }) ? null : key
  } catch {
    return null
  }
}

/**
 * The Sent identity header as it may be stored: auto (a fresh id), or exactly the literal its row keeps in storage
 * anyway. A value filled from a variable (a {{ TOKEN }} may be a secret) or one the stored row no longer shows is
 * not stored.
 */
function storableIdentity(value: unknown, storedMetadata: RequestTab['definition']['metadata']): SentIdentityHeaders | undefined {
  const sent = parseSentIdentityHeaders(value)
  if (!sent) return undefined
  const row = (name: string) => storedMetadata.find((entry) => entry.enabled !== false && entry.key.trim().toLowerCase() === name.toLowerCase())?.value
  const safe = (name: keyof SentIdentityHeaders['source']): boolean => {
    if (sent.source[name] === 'auto') return true
    const typed = row(name)
    return typed !== undefined && typed === sent[name] && !typed.includes('{{')
  }
  return IDENTITY_HEADER_NAMES.every(safe) ? sent : undefined
}

function withoutTypedCredentials<T extends Pick<RequestTab, 'definition' | 'result' | 'resultFor'>>(tab: T): T {
  const { definition, result } = tab
  const request = result?.request
  const { signing_key: signingKey, ...kept } = definition
  const metadata = blankMetadata(definition.metadata)
  return {
    ...tab,
    resultFor: storableKey(tab.resultFor),
    definition: {
      ...kept,
      ...(signingKey === undefined || signingKeyIsLiteral(signingKey) ? {} : { signing_key: signingKey }),
      url: withoutUrlCredential(definition.url),
      metadata,
      variables: definition.variables && blankVariables(definition.variables),
    },
    result: result && {
      // What was sent has the pair's values filled in (URL, headers, body): only the tab's own template is
      // stored, and the page keeps the sent request while it lives. The Sent identity header is kept when it
      // holds nothing the stored tab does not, see storableIdentity.
      ...result,
      sent_identity_headers: storableIdentity(result.sent_identity_headers, metadata),
      target_url: '',
      request: typeof request?.transport === 'string' ? { transport: request.transport } : {},
      headers: result.headers && Object.fromEntries(Object.entries(result.headers).filter(([name]) => !CREDENTIAL_NAME.test(name))),
    },
  }
}

/** Reloading now would lose something: a typed credential, or everything when the storage has failed. */
export function reloadWouldLose(tabs: readonly RequestTab[], storageFailed: boolean): boolean {
  if (tabs.some((tab) => holdsTypedCredential(tab.definition))) return true
  if (!storageFailed) return false
  return tabs.length > 1 || JSON.stringify(tabs[0]?.definition) !== JSON.stringify(emptyDefinition(tabs[0]?.definition.protocol))
}

interface StoredTabs {
  version: 1
  activeTabId: string
  tabs: Array<Omit<RequestTab, 'calling' | 'callId'>>
}

/** The Client's keys in Penguin's app storage. A write the database refused is a storage failure like any other. */
export function browserTabStorage(): TabStorage {
  const key = tabStorageKey()
  return appStorage([key, `${key}:signing`], () => fallBack(null))
}

function keysOf(storage: TabStorage, prefix: string): string[] {
  const keys: string[] = []
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index)
    if (key?.startsWith(prefix)) keys.push(key)
  }
  return keys
}

/**
 * Remove every key under `prefix` but `keep`'s, trying each one; false when
 * anything failed (listing or any removal).
 */
function removeTabKeys(storage: TabStorage, prefix: string, keep?: (key: string) => boolean): boolean {
  let keys: string[]
  try {
    keys = keysOf(storage, prefix)
  } catch {
    return false
  }
  let ok = true
  for (const key of keys) {
    if (keep?.(key)) continue
    try {
      storage.removeItem(key)
    } catch {
      ok = false
    }
  }
  return ok
}

// The memory-only fallback is page-level state: it outlives the Client page component until the app reloads.
let storageFailed = false
let wipePending = false
/** The storage to clear; `null`: Penguin's app storage, re-acquired on every try. */
let wipeTarget: TabStorage | null = null
let wipeTimer: ReturnType<typeof setTimeout> | null = null
const WIPE_RETRY_MS = 1_000

/** True once any tab-storage call failed on this page: tabs stay in memory only. */
export function tabStorageFailed(): boolean {
  return storageFailed
}

const failureListeners = new Set<() => void>()

/** Hear the switch to memory only, including a database write that failed after `saveTabs` returned. */
export function onTabStorageFailure(listener: () => void): () => void {
  failureListeners.add(listener)
  return () => { failureListeners.delete(listener) }
}

/** Tests only: a fresh page. */
export function resetTabStorageFailure(): void {
  storageFailed = false
  wipePending = false
  wipeTarget = null
  if (wipeTimer) clearTimeout(wipeTimer)
  wipeTimer = null
}

function wipe(): void {
  const storage = wipeTarget ?? browserTabStorage()
  if (storage && removeTabKeys(storage, TAB_STORAGE_PREFIX)) {
    wipePending = false
    return
  }
  // Unavailable, or something survived (a transient error): keep trying
  // while the page lives, so no snapshot is left once the storage recovers.
  wipePending = true
  if (!wipeTimer) {
    wipeTimer = setTimeout(() => {
      wipeTimer = null
      if (wipePending) wipe()
    }, WIPE_RETRY_MS)
  }
}

/**
 * THE one entry for every tab-storage error (a failed read, write, listing or removal): tabs stay in memory only for
 * the rest of the run, and the tab keys are cleared — now, and retried every second until it succeeds.
 */
function fallBack(storage: TabStorage | null): void {
  const first = !storageFailed
  storageFailed = true
  if (storage) wipeTarget = storage
  wipe()
  if (first) for (const listener of failureListeners) listener()
}

function isDefinition(value: unknown): value is ClientRequestDefinition {
  const candidate = value as Partial<ClientRequestDefinition> | null
  return typeof candidate === 'object' && candidate !== null
    && (candidate.protocol === 'grpc' || candidate.protocol === 'grpc-web' || candidate.protocol === 'sdk')
    && typeof candidate.url === 'string' && typeof candidate.body === 'string' && Array.isArray(candidate.metadata)
    && typeof candidate.package === 'object' && candidate.package !== null
}

/** The stored tabs of `key`, or `null` (nothing stored, or not readable). */
export function loadTabs(storage: TabStorage | null, key: string | null): TabsState | null {
  if (!storage || !key || storageFailed) return null
  let raw: string | null
  try {
    raw = storage.getItem(key)
  } catch {
    // A read error is not "nothing stored": fall back.
    fallBack(storage)
    return null
  }
  if (!raw) return null
  let parsed: StoredTabs
  try {
    parsed = JSON.parse(raw) as StoredTabs
  } catch {
    return null
  }
  if (parsed?.version !== 1 || !Array.isArray(parsed.tabs)) return null
  const tabs: RequestTab[] = parsed.tabs
    .filter((tab) => typeof tab?.id === 'string' && isDefinition(tab.definition))
    .map((tab) => ({
      id: tab.id,
      definition: { variables: [], ...tab.definition, ...transportField(transportOf(tab.definition)), body: bodyForEditor(tab.definition.body) },
      environmentId: typeof tab.environmentId === 'string' ? tab.environmentId : null,
      result: tab.result && typeof tab.result === 'object' ? tab.result : null,
      resultFor: typeof tab.resultFor === 'string' ? tab.resultFor : null,
      // A call never survives a reload: its tab is idle again.
      callId: null,
      calling: false,
      ...(tab.exactPackage === true ? { exactPackage: true } : {}),
    }))
  if (tabs.length === 0) return null
  const activeTabId = tabs.some((tab) => tab.id === parsed.activeTabId) ? parsed.activeTabId : tabs[0]!.id
  return { tabs, activeTabId }
}

/**
 * Store the tabs of `key`. When the browser refuses the size, responses are
 * dropped first (the inactive tabs', then the active one's) — the requests
 * themselves are kept. False when nothing could be stored (or the page is
 * already in the memory-only fallback): this tab's keys are then cleared
 * (nothing stale is kept) and tabs stay in memory only.
 */
export function saveTabs(storage: TabStorage | null, key: string | null, state: TabsState): boolean {
  if (!storage || !key || storageFailed) return false
  const strip = (keep: (tab: RequestTab) => boolean): StoredTabs => ({
    version: 1,
    activeTabId: state.activeTabId,
    tabs: state.tabs.map(({ calling: _calling, callId: _callId, ...tab }) =>
      keep(tab as RequestTab) ? withoutTypedCredentials(tab) : { ...withoutTypedCredentials(tab), result: null, resultFor: null }),
  })
  for (const stored of [strip(() => true), strip((tab) => tab.id === state.activeTabId), strip(() => false)]) {
    try {
      storage.setItem(key, JSON.stringify(stored))
      return true
    } catch (error) {
      // Over quota: try again with less. Any other error is a storage failure, not a size problem.
      if (!isQuotaError(error)) break
    }
  }
  fallBack(storage)
  return false
}

/** The browser refused the size (Chrome / WebKit QuotaExceededError, Firefox NS_ERROR_DOM_QUOTA_REACHED). */
function isQuotaError(error: unknown): boolean {
  return error instanceof DOMException
    && (error.name === 'QuotaExceededError' || error.name === 'NS_ERROR_DOM_QUOTA_REACHED' || error.code === 22 || error.code === 1014)
}

// --- a renamed site or environment ----------------------------------------------------------

/** A site, or one environment of it (`env`), as a rename names it. */
export interface RenamedPlace { site: string; env?: string }

/** A tab's (or the kept pick's) `SITE/ENV` once `from` is called `to`; any other choice as it is. */
export function renamedChoice(choice: string | null, from: RenamedPlace, to: RenamedPlace): string | null {
  const pair = pairOf(choice)
  if (!pair || !sameKey(pair.site, from.site) || (from.env !== undefined && !sameKey(pair.environment, from.env))) return choice
  return pairChoice({ site: to.site, environment: to.env ?? pair.environment })
}

const renameListeners = new Set<(from: RenamedPlace, to: RenamedPlace) => void>()

/** The open Client page hears a rename, to move its tabs (the stored ones are moved by `renameTabPlaces`). */
export function onPlaceRenamed(listener: (from: RenamedPlace, to: RenamedPlace) => void): () => void {
  renameListeners.add(listener)
  return () => { renameListeners.delete(listener) }
}

/**
 * A site or environment was renamed (Rust moved its lists): the stored tabs, the kept pick and the open tabs follow,
 * so a tab neither reads as removed nor lands later on a new, unrelated place of the old name.
 */
export function renameTabPlaces(from: RenamedPlace, to: RenamedPlace): void {
  const storage = browserTabStorage()
  const key = tabStorageKey()
  if (!storageFailed) {
    try {
      const raw = storage.getItem(key)
      const parsed = raw ? JSON.parse(raw) as StoredTabs : null
      if (parsed?.version === 1 && Array.isArray(parsed.tabs)) {
        const tabs = parsed.tabs.map((tab) => typeof tab?.environmentId === 'string' ? { ...tab, environmentId: renamedChoice(tab.environmentId, from, to) } : tab)
        if (JSON.stringify(tabs) !== JSON.stringify(parsed.tabs)) storage.setItem(key, JSON.stringify({ ...parsed, tabs }))
      }
    } catch {
      // Unreadable: loadTabs drops it as it would anyway; an open page saves its moved tabs over it.
    }
  }
  try {
    const places = appStorage([PLACE_STORAGE_KEY])
    const kept = places.getItem(PLACE_STORAGE_KEY)
    const moved = renamedChoice(kept, from, to)
    if (moved !== null && moved !== kept) places.setItem(PLACE_STORAGE_KEY, moved)
  } catch {
    // The kept pick is a convenience: one that cannot move is not used once its place is gone (placeOn).
  }
  for (const listener of renameListeners) listener(from, to)
}
