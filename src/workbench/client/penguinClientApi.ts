// The Client's calls, answered on this machine by Penguin's own code: the packages through package-manager (npm in
// Penguin's package folders) and the registry search, the environments through Penguin's environment lists (store +
// environment-persistence), and a request through the gRPC-Web/Connect proxy client, the native gRPC sidecar or the
// JS-SDK sidecar. Every answer has the ClientResult shape the page reads, so a refusal is said the same way as before.
import { useMemo } from 'react'
import { protocolFromSnsoftPackageName } from '@penguin/core'
import type { ResponseState } from '@penguin/core'

import { persistedWritesSettled, reloadPersistedValues } from '@/lib/app-persistence'
import { loadEnvironmentSnapshot, persistEnvironmentSnapshot } from '@/lib/environment-persistence'
import { ENVIRONMENT_VALUE_KEYS } from '@/lib/persistence-keys'
import { generateEnvId } from '@/lib/environment-store'
import { isEmptyAuthHeader, UNRESOLVED_TEMPLATE_PATTERN } from '@/lib/header-utils'
import { generatePenguinRequestId, PENGUIN_REQUEST_ID_HEADER } from '@/lib/penguin-request-id'
import { proxyFetch } from '@/lib/proxy-fetch'
import { buildPackageSpec, type RegistryPackage } from '@/lib/registry-search-core'
import { useAppStore, type Environment, type HistoryEntry, type InstalledPackage, type ProtocolTab } from '@/lib/store'
import type {
  ClientCallRecord, ClientEnvironment, ClientExecuteInput, ClientNetworkCheck, ClientOutcome, ClientPackageInstalled, ClientPinnedPackage,
  ClientProtocol, ClientRegistryListing, ClientRegistryPackage, ClientRequestDefinition, ClientResult, ClientService, ClientVariable,
  EnvironmentPair, IdentityHeaderName, SentIdentityHeaders,
} from './clientApi'
import { t } from '../lib/i18n'
import { IDENTITY_HEADER_NAMES, newCallId, registryListing } from './clientApi'
import { interpolate } from './clientAssist'
import {
  ENVIRONMENT_PROTOCOLS, environmentRemovals, environmentRows, environmentWrites, keepCodes, listedEnvironments, listedFor, rowIdOf, storedEnvironments,
  type EnvironmentLists, type ListedEnvironment, type ListWrite, type StoredEnvironment,
} from './penguinEnvironments'
import { deleteSigningKey, isSigningKeyVariable, signingKeyStatus, signingKeyValue as readSigningKey, SIGNING_KEY_SET, keysIntoKeychain as keysIntoStore, writeSigningKey, type SigningReference } from './requestSigning'
import { isIdentityVariable, placeholderName, withVariables, type SigningNames } from './requestSigningForm'

// --- results ------------------------------------------------------------------------------------

const ok = <T>(data: T): ClientResult<T> => ({ ok: true, data, status: 200 })

/** A tab's site × environment that is no longer in Settings, said plainly (never a bare `SITE/ENV`). */
export const placeGone = (pair: EnvironmentPair): string => t('env.gone', { site: pair.site, env: pair.environment })

function failure(code: string, message: string, retryable = false): Extract<ClientResult<never>, { ok: false }> {
  return { ok: false, status: 0, code, message, retryable }
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

// --- packages -----------------------------------------------------------------------------------

const PROTOCOLS: readonly ClientProtocol[] = ['grpc-web', 'grpc', 'sdk']

/** The installed packages of one protocol, as Penguin's store keeps them. */
function storedPackages(protocol: ClientProtocol): InstalledPackage[] {
  const state = useAppStore.getState()
  return protocol === 'grpc-web' ? state.grpcWebPackages : protocol === 'grpc' ? state.grpcPackages : state.sdkPackages
}

function storePackages(protocol: ClientProtocol, packages: InstalledPackage[]): void {
  const state = useAppStore.getState()
  const sorted = [...packages].sort((a, b) => a.name.localeCompare(b.name))
  if (protocol === 'grpc-web') state.setGrpcWebPackages(sorted)
  else if (protocol === 'grpc') state.setGrpcPackages(sorted)
  else state.setSdkPackages(sorted)
}

/** Every installed package of every protocol, read again from the package folders (and kept in Penguin's store). */
async function listPackages(): Promise<ClientResult<ClientPinnedPackage[]>> {
  try {
    const { listInstalledPackages } = await import('@/lib/package-manager')
    const lists = await Promise.all(PROTOCOLS.map((protocol) => listInstalledPackages(protocol)))
    PROTOCOLS.forEach((protocol, index) => storePackages(protocol, lists[index]!))
    return ok(PROTOCOLS.flatMap((protocol) => storedPackages(protocol).map((pkg): ClientPinnedPackage => ({ protocol, package: { name: pkg.name, version: pkg.version } }))))
  } catch (error) {
    return failure('PACKAGES_UNREADABLE', messageOf(error), true)
  }
}

/** A package's services and methods, as Penguin parsed them when it listed the package. */
async function describePackage(protocol: ClientProtocol, pkg: { name: string; version: string }): Promise<ClientResult<ClientService[]>> {
  const found = storedPackages(protocol).find((candidate) => candidate.name === pkg.name && candidate.version === pkg.version)
  if (!found) return failure('NOT_INSTALLED', `${pkg.name}@${pkg.version}`)
  // Penguin's parsed methods are the Client's shape already (a field model with nested fields, enums and maps).
  return ok(found.services as ClientService[])
}

/** One install, through Penguin's npm install of the package's protocol; its log is the failure's detail. */
async function installPackage(name: string, versionOrTag: string): Promise<ClientResult<ClientPackageInstalled>> {
  const protocol = protocolFromSnsoftPackageName(name)
  if (!protocol) return failure('NOT_A_CLIENT_PACKAGE', name)
  const log: string[] = []
  try {
    const { installPackage: install } = await import('@/lib/package-manager')
    const installed = await install(protocol, buildPackageSpec(name, versionOrTag), (line) => log.push(line))
    if (!installed) return failure('INSTALL_FAILED', installLogSummary(log))
  } catch (error) {
    return failure('INSTALL_FAILED', messageOf(error))
  }
  const listed = await listPackages()
  const version = listed.ok ? listed.data.find((entry) => entry.protocol === protocol && entry.package.name === name)?.package.version : undefined
  if (!version) return failure('INSTALL_FAILED', installLogSummary(log))
  return ok({ selection: { package_name: name, protocol, version } })
}

/** What an install's log says went wrong: the lines before Penguin's own "Common causes" advice. */
export function installLogSummary(log: readonly string[]): string {
  const end = log.findIndex((line) => line.startsWith('Common causes'))
  const lines = (end < 0 ? log : log.slice(0, end)).map((line) => line.trim()).filter(Boolean)
  return lines.slice(-4).join(' ')
}

async function uninstallPackage(protocol: ClientProtocol, name: string): Promise<ClientResult<{ removed: true }>> {
  const log: string[] = []
  try {
    const { uninstallPackage: uninstall } = await import('@/lib/package-manager')
    if (!(await uninstall(protocol, name, (line) => log.push(line)))) return failure('UNINSTALL_FAILED', installLogSummary(log))
  } catch (error) {
    return failure('UNINSTALL_FAILED', messageOf(error))
  }
  await listPackages()
  return ok({ removed: true })
}

// --- the registry -------------------------------------------------------------------------------

function registryPackage(pkg: RegistryPackage): ClientRegistryPackage {
  return {
    name: pkg.name,
    latest_version: pkg.latest_version,
    newest_version: pkg.newest_version,
    description: pkg.description,
    tags: pkg.tags,
    versions: pkg.versions ?? [],
    dist_tags: pkg.dist_tags ?? {},
  }
}

/** Why a registry read failed, as the installer's codes say it. */
export function registryErrorCode(message: string): string {
  if (/\b401\b|unauthori[sz]ed/i.test(message)) return 'unauthorized'
  if (/\b403\b|forbidden/i.test(message)) return 'forbidden'
  if (/\b429\b|rate.?limit/i.test(message)) return 'rate_limited'
  return 'unavailable'
}

interface RegistryRead {
  list: RegistryPackage[] | null
  at: number | null
  running: Promise<void> | null
  error: string | null
}

const registry: RegistryRead = { list: null, at: null, running: null, error: null }

/** Starts one live read (a refresh forces a new one); its answer lands in `registry`. */
function readRegistry(force: boolean): Promise<void> {
  if (registry.running && !force) return registry.running
  const running = import('@/lib/registry-search')
    .then((search) => search.fetchRegistryPackages({ force }))
    .then((list) => { registry.list = list; registry.at = Date.now(); registry.error = null })
    .catch((error: unknown) => { registry.error = messageOf(error) })
    .finally(() => { if (registry.running === running) registry.running = null })
  registry.running = running
  return running
}

/** How long a live read may take before the kept list shows instead. */
const LIVE_HEAD_START_MS = 50

/** A list older than this is read again in the background when the installer asks. */
export const REGISTRY_FRESH_MS = 60_000

/**
 * The installer list. Until a live read lands, the last list Penguin kept (its disk cache) shows at once, marked stale
 * and `refreshing` while a read runs: the dialog asks again until it lands. A registry that refuses with no live list
 * read yet is said as unavailable ("Search unavailable"): the disk cache never stands in for it. Once a live list
 * exists, a later failed read is said beside it. A refresh always reads the registry again.
 */
async function packageRegistry(refresh = false, now = Date.now()): Promise<ClientResult<ClientRegistryListing>> {
  if (refresh || registry.at === null || now - registry.at > REGISTRY_FRESH_MS) void readRegistry(refresh)
  const errors = (): Array<{ name: string; code: string }> => (registry.error ? [{ name: 'registry', code: registryErrorCode(registry.error) }] : [])
  if (registry.list === null) {
    // A live answer that comes at once (Penguin's search already holds it) is shown as it is, not as a cache.
    if (registry.running) await Promise.race([registry.running, new Promise((resolve) => setTimeout(resolve, LIVE_HEAD_START_MS))])
    const { loadCachedRegistryPackages } = await import('@/lib/registry-search')
    const cached = registry.list === null && registry.error === null ? await loadCachedRegistryPackages() : null
    if (registry.list === null && registry.error === null && cached && cached.length > 0) {
      return ok(registryListing(cached.map(registryPackage), { stale: true, refreshing: registry.running !== null, errors: errors() }))
    }
    if (registry.list === null && registry.running) await registry.running
  }
  if (registry.list === null) return failure('REGISTRY_UNAVAILABLE', registry.error ?? 'unavailable', true)
  return ok(registryListing(registry.list.map(registryPackage), { fresh_as_of: registry.at, stale: errors().length > 0, refreshing: registry.running !== null, errors: errors() }))
}

/** Tests only: forget what the registry said. */
export function resetRegistryRead(): void {
  registry.list = null
  registry.at = null
  registry.running = null
  registry.error = null
}

// --- environments -------------------------------------------------------------------------------

/** Penguin's three environment lists, as its store holds them now. */
export function environmentLists(): EnvironmentLists {
  const state = useAppStore.getState()
  return { 'grpc-web': state.grpcWebEnvironments, grpc: state.grpcEnvironments, sdk: state.sdkEnvironments }
}

function activeEnvironmentId(protocol: ClientProtocol): string | null {
  const state = useAppStore.getState()
  return protocol === 'grpc-web' ? state.grpcWebActiveEnvId : protocol === 'grpc' ? state.grpcActiveEnvId : state.sdkActiveEnvId
}

/** One list into Penguin's store and its storage, the way Penguin's environment manager writes it. */
function writeList(write: ListWrite): void {
  const environments = write.environments as Environment[]
  const state = useAppStore.getState()
  if (write.protocol === 'grpc-web') state.setGrpcWebEnvironments(environments)
  else if (write.protocol === 'grpc') state.setGrpcEnvironments(environments)
  else state.setSdkEnvironments(environments)
  const active = activeEnvironmentId(write.protocol)
  const stillThere = active !== null && environments.some((environment) => environment.id === active)
  if (!stillThere && active !== null) {
    if (write.protocol === 'grpc-web') state.setGrpcWebActiveEnvId(null)
    else if (write.protocol === 'grpc') state.setGrpcActiveEnvId(null)
    else state.setSdkActiveEnvId(null)
  }
  persistEnvironmentSnapshot(write.protocol as ProtocolTab, environments, stillThere ? active : null)
}

function rowFor(listed: ListedEnvironment): ClientEnvironment | undefined {
  return environmentRows(environmentLists()).find((row) => row.id === rowIdOf(listed))
}

async function listEnvironments(): Promise<ClientResult<ClientEnvironment[]>> {
  return ok(environmentRows(environmentLists()))
}

/** A row's values, written into the lists they belong to; refused when the row changed since it was read. */
async function saveValues(pair: EnvironmentPair, variables: ClientVariable[], expectedVersion: number | null, color?: string): Promise<ClientResult<ClientEnvironment>> {
  const lists = environmentLists()
  const listed = listedFor(lists, pair)
  if (!listed) return failure('NOT_FOUND', placeGone(pair))
  const before = rowFor(listed)
  if (expectedVersion !== null && before && before.version !== expectedVersion) return failure('CONFLICT', `${pair.site}/${pair.environment}`, true)
  const kept = await keysIntoKeychain(lists, listed, variables)
  if (!kept.ok) return kept
  // The row's own colour is sent back with every save: only a different one is a recolour, so lists of the same
  // name whose colour differs keep theirs.
  const recolor = color !== undefined && color !== before?.color ? color : undefined
  await writeListsDroppingKeys(environmentWrites(lists, listed, kept.data, generateEnvId, recolor))
  const after = rowFor(listed)
  return after ? ok(after) : failure('NOT_FOUND', placeGone(pair))
}

// --- signing keys in environments ---------------------------------------------------------------

/**
 * A signing key typed as a value (the environment editor) never lands in the lists: it goes to the keychain for every
 * stored environment of this one, and the value becomes SIGNING_KEY_SET. Refused, with Rust's reason, when invalid.
 */
async function keysIntoKeychain(lists: EnvironmentLists, listed: ListedEnvironment, next: ClientVariable[]): Promise<ClientResult<ClientVariable[]>> {
  try {
    return ok(await keysIntoStore(storedEnvironments(lists, listed).map((stored) => stored.id), next))
  } catch (error) {
    return failure('SIGNING_KEY_REFUSED', messageOf(error))
  }
}

/** Every stored environment's keychain-held key, as `envId` + variable (lower case). */
function keychainHeld(lists: EnvironmentLists): Map<string, { envId: string; variable: string }> {
  const held = new Map<string, { envId: string; variable: string }>()
  for (const protocol of ENVIRONMENT_PROTOCOLS) {
    for (const stored of lists[protocol]) {
      for (const variable of stored.variables) {
        if (variable.value === SIGNING_KEY_SET && isSigningKeyVariable(variable.key)) held.set(`${stored.id}\u0000${variable.key.toLowerCase()}`, { envId: stored.id, variable: variable.key })
      }
    }
  }
  return held
}

const LIST_KEYS = ENVIRONMENT_PROTOCOLS.map((protocol) => ENVIRONMENT_VALUE_KEYS[protocol])

/** Once the lists' queued writes have landed (before Rust changes them). */
export const environmentListsSettled = (): Promise<void> => persistedWritesSettled(LIST_KEYS)

/** The lists as the database holds them now (Rust moved or removed a site's entries); a signing key whose
 *  environment went leaves the keychain. */
export async function reloadEnvironmentLists(): Promise<void> {
  await reloadPersistedValues(LIST_KEYS)
  const lists = environmentLists()
  const writes = ENVIRONMENT_PROTOCOLS.map((protocol) => ({ protocol, environments: loadEnvironmentSnapshot(protocol).environments as StoredEnvironment[] }))
    .filter((write) => JSON.stringify(write.environments) !== JSON.stringify(lists[write.protocol]))
  await writeListsDroppingKeys(writes, false)
}

/** Writes the lists; a key whose value is gone (variable or environment removed) leaves the keychain too. */
export async function writeEnvironmentLists(writes: readonly ListWrite[]): Promise<void> {
  await writeListsDroppingKeys(writes)
}

/** `keep`: every environment listed before keeps its code (`keepCodes`); a reload takes the database as it is. */
async function writeListsDroppingKeys(writes: readonly ListWrite[], keep = true): Promise<void> {
  const current = environmentLists()
  const before = keychainHeld(current)
  if (keep) {
    const next = { ...current }
    for (const write of writes) next[write.protocol] = write.environments
    const kept = keepCodes(listedEnvironments(current), next)
    const written = new Set(writes.map((write) => write.protocol))
    for (const protocol of ENVIRONMENT_PROTOCOLS) if (written.has(protocol) || kept[protocol] !== current[protocol]) writeList({ protocol, environments: [...kept[protocol]] })
  } else {
    for (const write of writes) writeList(write)
  }
  const after = keychainHeld(environmentLists())
  for (const [id, { envId, variable }] of before) {
    // shortcut: a failed removal is left to the sweep at the next app start (client_signing.rs), not retried here.
    if (!after.has(id)) await deleteSigningKey(envId, variable).catch(() => undefined)
  }
}

/**
 * One signing identity for a pair: the key (when one was typed) into the keychain first, then the service name and
 * the key's SIGNING_KEY_SET into the pair's values. Nothing is written when the keychain refuses the key, except that
 * a site environment with no values yet keeps the service name its first save created.
 */
async function saveSigningIdentity(pair: EnvironmentPair, names: SigningNames, service: string, key: string | null, beforeKey?: () => string | null): Promise<ClientResult<ClientEnvironment>> {
  let lists = environmentLists()
  const listed = listedFor(lists, pair)
  if (!listed) return failure('NOT_FOUND', placeGone(pair))
  if (key !== null) {
    if (storedEnvironments(lists, listed).length === 0) {
      // A site environment with no Client values yet: its rows come first, so the keychain has environments to keep the key for.
      const created = await saveValues(pair, withVariables([], [{ key: names.service, value: service }]), null)
      if (!created.ok) return created
      lists = environmentLists()
    }
    // The caller's last word right before the key leaves (an AI copy: the addresses are still the approved ones).
    const refused = beforeKey?.() ?? null
    if (refused !== null) return failure('SIGNING_KEY_REFUSED', refused)
    try {
      await writeSigningKey(storedEnvironments(lists, listed).map((stored) => stored.id), names.key, service, key)
    } catch (error) {
      return failure('SIGNING_KEY_REFUSED', messageOf(error))
    }
  }
  const values = [{ key: names.service, value: service }, ...(key === null ? [] : [{ key: names.key, value: SIGNING_KEY_SET }])]
  return saveValues(pair, withVariables(rowFor(listed)?.variables ?? [], values), null)
}

/** Where a native gRPC send reads a key variable: the first stored environment (gRPC's list first) that names it. */
function keyHolder(pair: EnvironmentPair | null, variable: string): { envId: string; value: string } | null {
  const lists = environmentLists()
  const listed = pair ? listedFor(lists, pair) : null
  if (!listed) return null
  for (const stored of storedEnvironments(lists, listed, 'grpc')) {
    const found = stored.variables.find((candidate) => candidate.key.toLowerCase() === variable.toLowerCase())
    if (found) return { envId: stored.id, value: found.value }
  }
  return null
}

/** Whether this pair's key for `variable` is in the keychain (a key still kept as plain text is not). */
async function signingKeySet(pair: EnvironmentPair, variable: string): Promise<boolean> {
  const holder = keyHolder(pair, variable)
  if (holder?.value !== SIGNING_KEY_SET) return false
  return signingKeyStatus(holder.envId, variable)
}

/** This pair's key for `variable` as it is stored (null: none), for Settings › 站点与环境, which shows it in full. */
async function signingKeyValue(pair: EnvironmentPair, variable: string): Promise<string | null> {
  const holder = keyHolder(pair, variable)
  if (!holder) return null
  // An older setup may still keep the key as the variable's own value.
  return holder.value === SIGNING_KEY_SET ? readSigningKey(holder.envId, variable) : holder.value || null
}

const pairOfRow = (id: string): EnvironmentPair | null => {
  const at = id.indexOf('/')
  return at < 0 ? null : { site: id.slice(0, at), environment: id.slice(at + 1) }
}

async function createEnvironment(pair: EnvironmentPair, color: string, variables: ClientVariable[]): Promise<ClientResult<ClientEnvironment>> {
  return saveValues(pair, variables, null, color)
}

async function updateEnvironment(id: string, expectedVersion: number, color: string, variables: ClientVariable[]): Promise<ClientResult<ClientEnvironment>> {
  const pair = pairOfRow(id)
  if (!pair) return failure('NOT_FOUND', id)
  return saveValues(pair, variables, expectedVersion, color)
}

async function deleteEnvironment(id: string): Promise<ClientResult<{ deleted: boolean }>> {
  const pair = pairOfRow(id)
  const lists = environmentLists()
  const listed = pair ? listedFor(lists, pair) : null
  if (!listed) return failure('NOT_FOUND', id)
  await writeListsDroppingKeys(environmentRemovals(lists, listed))
  return ok({ deleted: true })
}

/** The values a call of this protocol fills in for its pair: the protocol's own list first. */
export function pairValuesFor(pair: EnvironmentPair | null, protocol: ClientProtocol): ClientVariable[] {
  if (!pair) return []
  const lists = environmentLists()
  const listed = listedFor(lists, pair)
  if (!listed) return []
  return environmentRows(lists, protocol).find((row) => row.id === rowIdOf(listed))?.variables ?? []
}

// --- calls --------------------------------------------------------------------------------------

const RECORD_PROTOCOL: Record<ClientProtocol, string> = { 'grpc-web': 'GRPC_WEB', grpc: 'GRPC', sdk: 'SDK' }
const DEFAULT_TIMEOUT_MS = 30_000

/** Calls under way, by call id: cancelling aborts the proxy request or kills the sidecar. */
const running = new Map<string, AbortController>()

interface Prepared {
  callId: string
  definition: ClientRequestDefinition
  pair: EnvironmentPair | null
  variables: ClientVariable[]
  url: string
  servicePath: string
}

function prepare(input: ClientExecuteInput): Prepared {
  const { definition } = input
  const pair = input.site && input.environment ? { site: input.site, environment: input.environment } : null
  // The request's own variables win over the pair's (the first value found is used).
  const variables = [...(definition.variables ?? []), ...pairValuesFor(pair, definition.protocol)]
  return {
    callId: input.call_id ?? newCallId(), definition, pair, variables,
    url: interpolate(definition.url, variables).trim(), servicePath: interpolate(definition.service_path ?? '', variables),
  }
}

/** Every enabled header row, its values filled in. */
function filledHeaders(definition: ClientRequestDefinition, variables: readonly ClientVariable[]): Array<{ key: string; value: string }> {
  return definition.metadata
    .filter((entry) => entry.enabled !== false && entry.key.trim() !== '')
    .map((entry) => ({ key: entry.key.trim(), value: interpolate(entry.value ?? '', variables) }))
}

/**
 * Penguin's send rules: a header whose `{{VAR}}` has no value is not sent,
 * nor an Authorization with no credential (empty, or a bare scheme such as `Bearer`).
 */
const isSent = (header: { key: string; value: string }): boolean => !UNRESOLVED_TEMPLATE_PATTERN.test(header.value) && !isEmptyAuthHeader(header.key, header.value)

/** The enabled headers a call leaves out because a `{{VAR}}` in them has no value (said on the page before a send). */
export function unresolvedHeaders(definition: ClientRequestDefinition, variables: readonly ClientVariable[]): string[] {
  return filledHeaders(definition, variables).filter((header) => UNRESOLVED_TEMPLATE_PATTERN.test(header.value)).map((header) => header.key)
}

const identityName = (key: string): IdentityHeaderName | undefined => IDENTITY_HEADER_NAMES.find((name) => name.toLowerCase() === key.toLowerCase())

/** The typed headers a call sends: the enabled rows Penguin's rules let through, values filled in (an empty identity row is dropped). */
function typedMetadata(definition: ClientRequestDefinition, variables: readonly ClientVariable[]): Array<{ key: string; value: string }> {
  return filledHeaders(definition, variables).filter((header) => isSent(header) && !(identityName(header.key) && header.value.trim() === ''))
}

/**
 * The headers a call sends (the identity rule): the typed ones as written, then each of requestId /
 * x-penguin-id / reqId the user did not fill, all carrying one id: the user's requestId, else x-penguin-id, else
 * reqId, else a fresh `penguin-<UUIDv7>`. Two enabled rows naming the same identity header are refused.
 */
export function sentMetadata(definition: ClientRequestDefinition, variables: readonly ClientVariable[], freshId: () => string): ClientResult<{ metadata: Array<{ key: string; value: string; enabled: true }>; sent: SentIdentityHeaders }> {
  const typed = typedMetadata(definition, variables)
  for (const name of IDENTITY_HEADER_NAMES) {
    const rows = definition.metadata.flatMap((entry, index) => (entry.enabled !== false && identityName(entry.key.trim()) === name ? [index + 1] : []))
    if (rows.length > 1) return failure('VALIDATION_FAILED', `${name} is set in more than one enabled header row (rows ${rows.join(', ')}); keep one`) // i18n-ignore: a refusal's own words, shown as its error
  }
  const own = (name: IdentityHeaderName) => typed.find((header) => identityName(header.key) === name)?.value
  const shared = own('requestId') ?? own('x-penguin-id') ?? own('reqId') ?? freshId()
  const sent = { source: {} } as SentIdentityHeaders
  const added: Array<{ key: string; value: string }> = []
  for (const name of IDENTITY_HEADER_NAMES) {
    const value = own(name)
    sent[name] = value ?? shared
    sent.source[name] = value === undefined ? 'auto' : 'user'
    if (value === undefined) added.push({ key: name, value: shared })
  }
  return ok({ metadata: [...typed, ...added].map((header) => ({ ...header, enabled: true as const })), sent })
}

/** What the call ran, as its record names it: the service path for gRPC / gRPC-Web, `Service.method` for the JS-SDK. */
export function operationOf(prepared: Pick<Prepared, 'definition' | 'servicePath'>): string {
  const { definition } = prepared
  return definition.protocol === 'sdk' ? `${definition.service_name ?? ''}.${definition.method_name ?? ''}` : prepared.servicePath
}

/**
 * The call record, as the reference server writes it: the status and status code exactly as the client reported them
 * (200 for an OK gRPC-Web / JS-SDK answer), and the x-penguin-id this call added (`sent_identity_headers`).
 */
function record(prepared: Prepared, request: Record<string, unknown>, outcome: ClientOutcome, response: ResponseState, startedAt: number, sent: SentIdentityHeaders): ClientCallRecord {
  const { definition } = prepared
  return {
    call_id: prepared.callId,
    protocol: RECORD_PROTOCOL[definition.protocol],
    package_name: definition.package.name,
    package_version: definition.package.version,
    target_url: prepared.url,
    operation: operationOf(prepared),
    request,
    outcome,
    status: response.status,
    status_code: response.statusCode,
    error: response.error ?? null,
    body: response.body,
    body_truncated: response.bodyTruncated === true,
    headers: response.headers ?? {},
    duration_ms: response.duration,
    created_at_ms: startedAt,
    sent_identity_headers: sent,
    ...(response.wire ? { wire: response.wire } : {}),
    ...(definition.protocol === 'grpc' ? { hmac_enabled: definition.hmac_enabled === true, signed: response.signed === true } : {}),
  }
}

/** The installed method a definition names, as Penguin's store parsed it (null when it is not installed). */
function installedMethod(definition: ClientRequestDefinition): { service: string; method: HistoryEntry['selectedMethod'] } | null {
  const pkg = storedPackages(definition.protocol).find((candidate) => candidate.name === definition.package.name && candidate.version === definition.package.version)
  for (const service of pkg?.services ?? []) {
    const method = service.methods.find((candidate) => (definition.method_full_name
      ? candidate.fullName === definition.method_full_name
      : service.name === definition.service_name && candidate.name === definition.method_name))
    if (method) return { service: service.fullName, method }
  }
  return null
}

/**
 * Penguin's request history entry for one call, as its send path writes it: the request as typed
 * (URL and body with their `{{VAR}}`s), the headers actually sent, and the method so the entry can be opened again.
 * The history panel and the MCP tool `search_request_history` read these.
 */
function historyEntry(definition: ClientRequestDefinition, metadata: ReadonlyArray<{ key: string; value: string }>): HistoryEntry {
  const found = installedMethod(definition)
  const methodFullName = found?.method?.fullName ?? definition.method_full_name ?? [definition.service_name, definition.method_name].filter(Boolean).join('.')
  return {
    id: `hist_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    timestamp: Date.now(),
    protocol: definition.protocol,
    methodFullName,
    serviceName: found?.service ?? definition.service_name ?? methodFullName.split('.').slice(0, -1).join('.'),
    packageName: definition.package.name,
    url: definition.url,
    metadata: metadata.map(({ key, value }) => ({ key, value, enabled: true })),
    requestBody: definition.body,
    transport: definition.protocol === 'grpc-web' ? (definition.transport === 'connect' ? 'connect' : 'grpc-web') : undefined,
    selectedMethod: found?.method ?? null,
  }
}

/** The answer kept with the history entry, carrying the x-penguin-id that was sent (as Penguin's send path does). */
function rememberResponse(entry: HistoryEntry, response: ResponseState, requestId: string): void {
  useAppStore.getState().attachHistoryResponse(entry.id, { ...response, headers: { ...response.headers, [PENGUIN_REQUEST_ID_HEADER]: requestId } })
}

/**
 * Signing on: what names the key for Rust, which reads it from the keychain and signs in the sidecar (native gRPC
 * unary only). A call that cannot be signed is refused here or in Rust, never sent unsigned.
 */
function signingReference(prepared: Prepared): ClientResult<SigningReference | null> {
  const { definition } = prepared
  if (definition.hmac_enabled !== true) return ok(null)
  if (definition.protocol !== 'grpc') return failure('SIGNING_GRPC_ONLY', definition.protocol)
  const serviceName = placeholderName(definition.signing_service)
  const keyName = placeholderName(definition.signing_key?.variable)
  const own = (name: string | null): boolean => name !== null && (definition.variables ?? []).some((variable) => variable.key.toLowerCase() === name.toLowerCase())
  // An identity's two variables, and any key, are the selected environment's: the request's own do not stand in.
  if ((isIdentityVariable(serviceName) && own(serviceName)) || (isIdentityVariable(keyName) && own(keyName))) {
    return failure('SIGNING_REFUSED', "a signing identity comes from the selected environment, not from the request's own variables; nothing was sent") // i18n-ignore: a refusal's own words, shown as its error
  }
  if (own(keyName)) return failure('SIGNING_REFUSED', "the signing key comes from the selected environment's values, not from the request's own variables; nothing was sent") // i18n-ignore: a refusal's own words, shown as its error
  const service = interpolate(definition.signing_service ?? '', prepared.variables)
  const holder = keyName === null ? null : keyHolder(prepared.pair, keyName)
  if (holder && holder.value.trim() === '') return failure('SIGNING_REFUSED', "HMAC is on but this environment's signing key's variable is defined with a blank value; nothing was sent") // i18n-ignore: a refusal's own words, shown as its error
  if (holder && holder.value !== SIGNING_KEY_SET) {
    return failure('SIGNING_REFUSED', "the signing key is kept in this environment as plain text: save it again in the HMAC form so Penguin keeps it properly; nothing was sent") // i18n-ignore: a refusal's own words, shown as its error
  }
  return ok({ service, envId: holder?.envId ?? null, variable: keyName })
}

/** A call that ran past its timeout, in the reference runtime's words (client-runtime `SandboxExit::TimedOut`). */
export const CALL_TIMEOUT = { status: 'TIMEOUT', code: 0, error: 'The call did not finish within its timeout; the target may still have received it.' } as const // i18n-ignore: a call record's own words, as the reference runtime says them

/**
 * The gRPC-Web client stopped before any request left this machine (Penguin's proxy shim says so with
 * `x-penguin-fetch-called: false`): the body is not valid JSON, the path or the method is unknown. That is a refusal
 * of the request, not a failed call.
 */
export function refusedBeforeSend(response: Pick<ResponseState, 'status' | 'headers'>): boolean {
  return response.status === 'ERROR' && response.headers?.['x-penguin-fetch-called'] === 'false'
}

async function execute(input: ClientExecuteInput): Promise<ClientResult<ClientCallRecord>> {
  const prepared = prepare(input)
  const { definition, variables, url, servicePath } = prepared
  const body = interpolate(definition.body, variables)
  const signing = signingReference(prepared)
  if (!signing.ok) return signing
  const headers = sentMetadata(definition, variables, () => generatePenguinRequestId().value)
  if (!headers.ok) return headers
  const { metadata, sent } = headers.data
  const requestId = sent['x-penguin-id'] ?? ''
  // The request as the record keeps it: the typed headers only (the added identity headers and the signing headers are added
  // to every call, not written by anyone), a typed signature never in clear.
  const request: Record<string, unknown> = {
    url,
    ...(definition.protocol === 'sdk' ? { service_name: definition.service_name, method_name: definition.method_name } : { service_path: servicePath }),
    metadata: typedMetadata(definition, variables).map(({ key, value }) => ({ key, value: key.toLowerCase() === 'x-hmac-signature' ? '[REDACTED]' : value })),
    body,
    ...(definition.protocol === 'grpc-web' ? { transport: definition.transport === 'connect' ? 'connect' : 'grpc-web' } : {}),
  }
  const history = historyEntry(definition, metadata)
  useAppStore.getState().addHistory(history)
  const controller = new AbortController()
  running.set(prepared.callId, controller)
  let timedOut = false
  const timeoutMs = definition.timeout_ms ?? DEFAULT_TIMEOUT_MS
  const timer = setTimeout(() => { timedOut = true; controller.abort() }, timeoutMs)
  const startedAt = Date.now()
  const stopped = (): ClientCallRecord => record(prepared, request, timedOut ? 'TIMED_OUT' : 'CANCELLED', timedOut
    ? { status: CALL_TIMEOUT.status, statusCode: CALL_TIMEOUT.code, body: '', headers: {}, duration: Date.now() - startedAt, error: CALL_TIMEOUT.error }
    : { status: 'CANCELLED', statusCode: 0, body: '', headers: {}, duration: Date.now() - startedAt, error: 'Request cancelled' }, startedAt, sent) // i18n-ignore: a call record's own words, as the call says them
  // A cancel keeps no answer in history, as in Penguin's send path; a timeout keeps the timeout.
  const stoppedAndKept = (): ClientCallRecord => {
    const stoppedRecord = stopped()
    if (timedOut) rememberResponse(history, { status: stoppedRecord.status, statusCode: stoppedRecord.status_code, body: '', headers: {}, duration: stoppedRecord.duration_ms, error: stoppedRecord.error ?? undefined }, requestId)
    return stoppedRecord
  }
  try {
    let response: ResponseState
    if (definition.protocol === 'grpc-web') {
      const { callConnect, callGrpcWeb } = await import('@/lib/grpc-web-client')
      response = await (definition.transport === 'connect' ? callConnect : callGrpcWeb)({ url, servicePath, body, metadata, packageName: definition.package.name }, controller.signal)
    } else if (definition.protocol === 'grpc') {
      const { getPackagesDir } = await import('@/lib/package-manager')
      const { callGrpcNative } = await import('@/lib/grpc-native-client')
      response = await callGrpcNative({ url, servicePath, body, metadata, packagesDir: await getPackagesDir('grpc') }, controller.signal, signing.data ?? undefined)
    } else {
      const { getPackagesDir } = await import('@/lib/package-manager')
      const { callSdk } = await import('@/lib/sdk-client')
      response = await callSdk({ url, serviceName: definition.service_name ?? '', methodName: definition.method_name ?? '', body, metadata, packagesDir: await getPackagesDir('sdk') }, controller.signal)
    }
    if (controller.signal.aborted) return ok(stoppedAndKept())
    rememberResponse(history, response, requestId)
    if (refusedBeforeSend(response)) return failure('VALIDATION_FAILED', response.error ?? 'refused')
    return ok(record(prepared, request, response.status === 'ERROR' ? 'FAILED' : 'COMPLETED', response, startedAt, sent))
  } catch (error) {
    if (controller.signal.aborted) return ok(stoppedAndKept())
    const failed: ResponseState = { status: 'ERROR', statusCode: 0, body: '', headers: {}, duration: Date.now() - startedAt, error: messageOf(error) }
    rememberResponse(history, failed, requestId)
    return ok(record(prepared, request, 'FAILED', failed, startedAt, sent))
  } finally {
    clearTimeout(timer)
    running.delete(prepared.callId)
  }
}

async function cancel(callId: string): Promise<ClientResult<{ cancel_requested: boolean }>> {
  const controller = running.get(callId)
  if (!controller) return failure('NOT_RUNNING', callId)
  controller.abort()
  return ok({ cancel_requested: true })
}

// --- network check ------------------------------------------------------------------------------

const NETWORK_ATTEMPTS = 3
const NETWORK_TIMEOUT_MS = 5_000

/** Where a host is, by its address alone (no lookup is made): null for a name. */
export function hostScope(host: string): ClientNetworkCheck['scope'] {
  const name = host.replace(/^\[|\]$/g, '').toLowerCase()
  if (name === 'localhost' || name.endsWith('.localhost') || name === '::1' || name.startsWith('127.') || name === '0.0.0.0') return 'LOOPBACK'
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(name)
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])]
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) ? 'PRIVATE' : 'PUBLIC'
  }
  if (/^f[cd][0-9a-f]{2}:/.test(name) || name.startsWith('fe80:')) return 'PRIVATE'
  if (name.includes(':')) return 'PUBLIC'
  return null
}

/** The address as a URL; a bare `host:port` (a native gRPC address) is taken as plain HTTP. */
export function targetUrl(text: string): URL | null {
  for (const candidate of [text, `http://${text}`]) {
    try {
      const url = new URL(candidate)
      if (url.protocol === 'http:' || url.protocol === 'https:') return url
    } catch {
      // Not this spelling: try the next.
    }
  }
  return null
}

/**
 * The open tab's target, measured from this machine through Penguin's HTTP proxy, the way the check is reported
 * everywhere: three timed requests (`attempts_ms`, the fastest is the latency) and one download, the first answer's
 * bytes and the rate they came at (not the three answers added up).
 */
async function networkCheck(input: ClientExecuteInput): Promise<ClientResult<ClientNetworkCheck>> {
  const { url } = prepare(input)
  const target = targetUrl(url)
  if (!target) return failure('BAD_URL', url)
  const attemptsMs: number[] = []
  let download: { bytes: number; seconds: number } | null = null
  let error: string | null = null
  for (let attempt = 0; attempt < NETWORK_ATTEMPTS; attempt += 1) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), NETWORK_TIMEOUT_MS)
    const started = performance.now()
    try {
      const response = await proxyFetch(target.toString(), { method: 'GET', signal: controller.signal })
      const bytes = (await response.arrayBuffer()).byteLength
      const elapsed = performance.now() - started
      attemptsMs.push(Math.round(elapsed))
      download ??= { bytes, seconds: elapsed / 1000 }
    } catch (failed) {
      error = controller.signal.aborted ? `No answer within ${NETWORK_TIMEOUT_MS} ms` : messageOf(failed) // i18n-ignore: the check's own words, shown as its error
    } finally {
      clearTimeout(timer)
    }
  }
  const reachable = attemptsMs.length > 0
  const bytes = download?.bytes ?? 0
  return ok({
    url: target.toString(),
    target: target.host,
    scope: hostScope(target.hostname),
    reachable,
    attempts_ms: attemptsMs,
    attempts: NETWORK_ATTEMPTS,
    latency_ms: reachable ? Math.min(...attemptsMs) : null,
    download_bytes: bytes,
    download_mbps: download && bytes > 0 && download.seconds > 0 ? Math.round(((bytes * 8) / download.seconds / 1_000_000) * 100) / 100 : null,
    error: reachable ? null : error,
  })
}

export const clientApi = {
  listPackages,
  describePackage,
  installPackage,
  uninstallPackage,
  packageRegistry,
  listEnvironments,
  createEnvironment,
  updateEnvironment,
  deleteEnvironment,
  saveSigningIdentity,
  signingKeySet,
  signingKeyValue,
  execute,
  cancel,
  networkCheck,
}

export { ENVIRONMENT_PROTOCOLS }

/** The installed packages as Penguin's store holds them now: the page follows every change (an install anywhere). */
export function useClientPackages(): ClientPinnedPackage[] {
  const grpcWeb = useAppStore((state) => state.grpcWebPackages)
  const grpc = useAppStore((state) => state.grpcPackages)
  const sdk = useAppStore((state) => state.sdkPackages)
  return useMemo(() => [
    ...grpcWeb.map((pkg): ClientPinnedPackage => ({ protocol: 'grpc-web', package: { name: pkg.name, version: pkg.version } })),
    ...grpc.map((pkg): ClientPinnedPackage => ({ protocol: 'grpc', package: { name: pkg.name, version: pkg.version } })),
    ...sdk.map((pkg): ClientPinnedPackage => ({ protocol: 'sdk', package: { name: pkg.name, version: pkg.version } })),
  ], [grpcWeb, grpc, sdk])
}

/** The old Client's active environment per protocol, for the one-time carry-over of its tabs. */
export function activeEnvironmentIds(): Record<ClientProtocol, string | null> {
  return { 'grpc-web': activeEnvironmentId('grpc-web'), grpc: activeEnvironmentId('grpc'), sdk: activeEnvironmentId('sdk') }
}
