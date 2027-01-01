// An AI settings change the owner approved, applied by this window with the same functions Settings calls, so the page
// and the database never disagree (src-tauri/src/ai_bridge/tools/settings.rs sends it, after its own checks). A
// credential is never set, removed or renamed here (except a request signing key, written once and never returned),
// and an environment that holds one keeps its address.
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'

import { restHistoryMax, setRestHistoryMax, REST_HISTORY_SIZES } from '@/components/rest/rest-history'
import { restStoreSettled } from '@/components/rest/rest-store'
import { useAppStore, type MetadataEntry } from '@/lib/store'
import { isAppLayout, isAppTheme } from '@/lib/theme'
import { connectionDefaults, setConnectionDefaults } from '../broker/connectionFormDefaults'
import { clientApi, environmentLists, environmentListsSettled } from '../client/penguinClientApi'
import { environmentRows, environmentValues, listedEnvironments, listedFor, rowIdOf, siteOf, type EnvironmentLists, type StoredEnvironment } from '../client/penguinEnvironments'
import { SIGNING_KEY_SET } from '../client/requestSigning'
import { renameTabPlaces, type RenamedPlace } from '../client/clientTabs'
import { identityNames, validService, type SigningNames } from '../client/requestSigningForm'
import { variableNames } from '../client/clientAssist'
import { getLanguage, setLanguage } from '../lib/i18n'
import { reloadSiteFollowers } from '../sites/siteCascade'
import { writeSlsDisplay, writeStructureSettings } from '../vault/opsLocal'
import { listSites, whileCascading, writing } from '../sites/sitesApi'
import { settingsReplacing } from './settingsTransfer'
import { CREDENTIAL_NAME } from '../lib/credentialName'

export const APPLY_EVENT = 'settings-ai-apply'
const HISTORY_SIZES = [100, 200, 500, 1000]
const HEADER_PROTOCOLS = ['grpc-web', 'grpc', 'sdk'] as const
/** The variables an environment's credentials are sent to (Rust `ClientEnv::url`), and any that can build one:
 *  request URLs are filled from every variable (`{{HOST}}`), so a host-like name or value counts too, as does a value
 *  with a character that ends or rewrites a host (`attacker.example#` in `https://{{TENANT}}.api.example.com`) and a
 *  variable an address of the environment uses. The same rule as a v2 settings import (settings_transfer.rs
 *  `address_change`). */
const ADDRESS = /^(GRPC_URL|URL|SDK_URL)$|URL|URI|HOST|ENDPOINT|DOMAIN|ADDR|ORIGIN|BASE/i
const ADDRESS_VALUE = /:\/\/|^[\w-]+(\.[\w-]+)+(:\d+)?(\/\S*)?$|^[\w-]+:\d+$|[#?@/\\:]/i
export const isAddress = (name: string, value: string | undefined, referenced: readonly string[] = []): boolean =>
  ADDRESS.test(name.trim()) || (value !== undefined && ADDRESS_VALUE.test(value.trim()))
  || referenced.some((text) => variableNames(text).some((used) => same(used, name)))

export interface ApplyRequest { id?: string; op: string; args?: Record<string, unknown> }
interface Change { set?: Record<string, string>; remove?: string[] }

const same = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase()

function refuseCredentials(change: Change): void {
  for (const name of [...Object.keys(change.set ?? {}), ...(change.remove ?? [])]) {
    if (CREDENTIAL_NAME.test(name.trim())) throw new Error(`${name} holds a credential; only the owner sets it, in Settings`)
  }
}

/** `rows` with `change` laid over it: a set name keeps its place (and any other field), a new one goes last. */
export function applyChange<R extends { key: string; value: string }>(rows: readonly R[], change: Change, make: (key: string, value: string) => R): R[] {
  const kept = rows.filter((row) => !(change.remove ?? []).some((name) => same(name, row.key)))
  const next = kept.map((row) => {
    const hit = Object.entries(change.set ?? {}).find(([name]) => same(name, row.key))
    return hit ? { ...row, value: hit[1] } : row
  })
  for (const [name, value] of Object.entries(change.set ?? {})) {
    if (!next.some((row) => same(row.key, name))) next.push(make(name, value))
  }
  return next
}

function appearance(args: Record<string, unknown>): unknown {
  const state = useAppStore.getState()
  if (args.theme !== undefined) {
    if (typeof args.theme !== 'string' || !isAppTheme(args.theme)) throw new Error(`theme ${String(args.theme)} is not one of Penguin's themes`)
    state.setTheme(args.theme)
  }
  if (args.layout !== undefined) {
    if (typeof args.layout !== 'string' || !isAppLayout(args.layout)) throw new Error('layout is tako or avren')
    state.setLayout(args.layout)
  }
  if (args.userName !== undefined) {
    if (typeof args.userName !== 'string' || args.userName.trim() === '' || args.userName.length > 80) throw new Error('userName is 1-80 characters')
    state.setUserName(args.userName.trim())
  }
  if (args.language !== undefined) {
    if (args.language !== 'zh' && args.language !== 'en') throw new Error('language is zh or en')
    setLanguage(args.language)
  }
  const now = useAppStore.getState()
  return { theme: now.theme, layout: now.layout, userName: now.userName, language: getLanguage() }
}

function requests(args: Record<string, unknown>): unknown {
  const state = useAppStore.getState()
  if (args.defaultWebTransport !== undefined) {
    if (args.defaultWebTransport !== 'grpc-web' && args.defaultWebTransport !== 'connect') throw new Error('defaultWebTransport is grpc-web or connect')
    state.setDefaultWebTransport(args.defaultWebTransport)
  }
  if (args.clientHistorySize !== undefined) {
    if (!HISTORY_SIZES.includes(args.clientHistorySize as number)) throw new Error('clientHistorySize is 100, 200, 500 or 1000')
    state.setMaxHistorySize(args.clientHistorySize as number)
  }
  if (args.restHistorySize !== undefined) {
    if (!(REST_HISTORY_SIZES as readonly number[]).includes(args.restHistorySize as number)) throw new Error('restHistorySize is 100, 200, 500 or 1000')
    setRestHistoryMax(args.restHistorySize as number)
  }
  const headers = args.defaultHeaders as (Change & { protocol?: string }) | undefined
  if (headers !== undefined) {
    const protocol = HEADER_PROTOCOLS.find((one) => one === headers.protocol)
    if (!protocol) throw new Error('defaultHeaders.protocol is grpc-web, grpc or sdk')
    refuseCredentials(headers)
    state.setDefaultHeaders(protocol, applyChange<MetadataEntry>(state.defaultHeaders[protocol] ?? [], headers, (key, value) => ({ key, value, enabled: true })))
  }
  const now = useAppStore.getState()
  return {
    defaultWebTransport: now.defaultWebTransport,
    clientHistorySize: now.maxHistorySize,
    restHistorySize: restHistoryMax(),
    ...(headers?.protocol ? { headerNames: (now.defaultHeaders[headers.protocol as (typeof HEADER_PROTOCOLS)[number]] ?? []).map((header) => header.key) } : {}),
  }
}

function brokerDefaults(args: Record<string, unknown>): unknown {
  const next = { ...connectionDefaults(), ...args }
  try { setConnectionDefaults(next) } catch { throw new Error('those connection defaults are not valid (tenant and namespace: 1-64 letters, digits, _ . -; timeoutMs 1000-120000; tlsVerify true or false)') }
  return connectionDefaults()
}

async function clientEnv(args: Record<string, unknown>): Promise<unknown> {
  const site = String(args.site ?? '')
  const env = String(args.env ?? '')
  const change: Change = { set: args.set as Change['set'], remove: args.remove as Change['remove'] }
  refuseCredentials(change)
  await listSites()
  const lists = environmentLists()
  const listed = listedFor(lists, { site, environment: env })
  if (!listed) throw new Error(`${site} × ${env} is not in Settings › 站点与环境; add it first (site_env_upsert)`)
  const current = environmentValues(lists, listed)
  const holdsCredential = current.some((one) => CREDENTIAL_NAME.test(one.key.trim()) && one.value.trim() !== '')
  const valueOf = (name: string) => current.find((one) => same(one.key, name))?.value
  // The addresses as they are and as the change would leave them: a variable either uses can move a request.
  const referenced = [...current, ...Object.entries(change.set ?? {}).map(([key, value]) => ({ key, value }))]
    .filter((one) => ADDRESS.test(one.key.trim())).map((one) => one.value)
  const touchesAddress =
    Object.entries(change.set ?? {}).some(([name, value]) => isAddress(name, value, referenced) || isAddress(name, valueOf(name), referenced)) ||
    (change.remove ?? []).some((name) => isAddress(name, valueOf(name), referenced))
  if (holdsCredential && touchesAddress) {
    throw new Error(`${site} × ${env} holds a credential, which Penguin sends only to its address; the owner changes that address in Settings`)
  }
  const color = environmentRows(lists).find((row) => row.id === rowIdOf(listed))?.color ?? 'green'
  const next = applyChange(current, change, (key, value) => ({ key, value }))
  const result = await clientApi.createEnvironment({ site, environment: env }, color, next)
  if (!result.ok) throw new Error(result.message)
  return { site: listed.site, env: listed.code, variables: result.data.variables.map((one) => one.key) }
}

const SERVICE_VARIABLE = /^HMAC_(.+)_SERVICE$/i

/** Where a key saved for this site × environment is sent: each list's own address (Rust `ClientEnv::url`), with the
 *  `{{NAME}}`s in it filled from that environment (Rust `ClientEnv::resolved_url`), so a change of a variable it uses
 *  is a change of address too. `env` is the listed code, which is not the stored name when that is not one plain word
 *  (`QA T` is QA_T). */
export function signingAddresses(lists: EnvironmentLists, site: string, env: string): string[] {
  const value = (stored: StoredEnvironment, name: string): string | undefined =>
    stored.variables.find((one) => same(one.key, name))?.value.trim() || undefined
  const variable = (stored: StoredEnvironment, name: string): string | undefined => {
    const url = value(stored, name)
    return url?.replace(/\{\{\s*(\w+)\s*\}\}/g, (_whole: string, used: string) => value(stored, used) ?? `{{${used}}}`)
  }
  const names = listedEnvironments(lists, site).filter((listed) => same(listed.code, env)).map((listed) => listed.name)
  const addresses = (Object.keys(lists) as (keyof EnvironmentLists)[]).flatMap((protocol) => lists[protocol]
    .filter((stored) => same(siteOf(stored), site) && names.some((name) => same(stored.name, name)))
    .map((stored) => (protocol === 'grpc' ? variable(stored, 'GRPC_URL') : undefined) ?? variable(stored, 'URL'))
    .filter((url): url is string => url !== undefined))
  return [...new Set(addresses)].sort()
}

/** The identity whose service name is `service` in these values. */
function identityOf(values: readonly { key: string; value: string }[], service: string): SigningNames | null {
  const found = values.find((one) => SERVICE_VARIABLE.test(one.key.trim()) && one.value.trim() === service)
  const alias = found && SERVICE_VARIABLE.exec(found.key.trim())?.[1]
  return alias ? { service: `HMAC_${alias}_SERVICE`, key: `HMAC_${alias}_KEY` } : null
}

/**
 * Request signing for a site × environment, written as the Client signing dialog writes it (saveSigningIdentity): the
 * key into this machine's keychain, the service name and the key's "set" mark into the values. The key is never
 * returned. `renameFrom` gives an existing identity a new service name.
 */
async function signing(args: Record<string, unknown>): Promise<unknown> {
  const site = String(args.site ?? '')
  const env = String(args.env ?? '')
  const service = String(args.service ?? '')
  const renameFrom = typeof args.renameFrom === 'string' ? args.renameFrom : null
  const key = typeof args.key === 'string' ? args.key : null
  if (!validService(service)) throw new Error('the service name must be the name in the receiver\'s Vault: visible ASCII, no spaces')
  await listSites()
  const lists = environmentLists()
  const listed = listedFor(lists, { site, environment: env })
  if (!listed) throw new Error(`${site} × ${env} is not in Settings › 站点与环境; add it first (site_env_upsert)`)
  const current = environmentValues(lists, listed)
  const existing = identityOf(current, renameFrom ?? service)
  if (renameFrom !== null && !existing) throw new Error(`${site} × ${env} has no signing identity ${renameFrom}`)
  const names = existing ?? identityNames(service)
  const other = identityOf(current, service)
  if (other && existing && other.service.toLowerCase() !== existing.service.toLowerCase()) throw new Error(`${site} × ${env} already has a signing identity ${service}`)
  if (!existing && current.some((one) => same(one.key, names.service) && one.value.trim() !== '')) {
    throw new Error(`${names.service} already holds another service in ${site} × ${env}; rename that identity instead (renameFrom)`)
  }
  const keySaved = current.some((one) => same(one.key, names.key) && one.value === SIGNING_KEY_SET)
  if (key === null && !keySaved) {
    throw new Error(`${service} has no key saved for ${site} × ${env} yet; give its key`)
  }
  // A saved key is gone for good once overwritten: only when the owner's dialog said it replaces one (Rust sets it).
  if (key !== null && keySaved && args.replaceKey !== true) {
    throw new Error(`${site} × ${env} already has a signing key for ${service}, and the owner was not asked to replace it; nothing was saved`)
  }
  // The owner approved the key for the addresses the dialog named; one changed since (another AI change) must not get it.
  // Checked now and again right before the keychain write, after any row the save creates first.
  const approved = Array.isArray(args.expectAddresses) ? [...new Set(args.expectAddresses.map(String))].sort() : null
  // The refusal is the AI's (English, an Error's text), like every other one here.
  const moved = (): string | null => !approved || approved.join('\n') !== signingAddresses(environmentLists(), site, env).join('\n')
    ? new Error(`the address of ${site} × ${env} changed after the owner approved; nothing was saved`).message
    : null
  const refused = key === null ? null : moved()
  if (refused !== null) throw new Error(refused)
  const result = await clientApi.saveSigningIdentity({ site, environment: env }, names, service, key, key === null ? undefined : moved)
  if (!result.ok) throw new Error(result.message)
  return { site: listed.site, env: listed.code, service, keySaved: key !== null }
}

function followRename(renamed: unknown): void {
  const place = (value: unknown): RenamedPlace | null => {
    const one = value as { site?: unknown; env?: unknown } | null
    return typeof one?.site === 'string' ? { site: one.site, ...(typeof one.env === 'string' ? { env: one.env } : {}) } : null
  }
  const { from, to } = (renamed ?? {}) as { from?: unknown; to?: unknown }
  const [a, b] = [place(from), place(to)]
  if (a && b) renameTabPlaces(a, b)
}

/** Runs one approved change; throws (with a sentence the AI gets back) when it cannot. */
export async function applyAiSettings(op: string, args: Record<string, unknown> = {}): Promise<unknown> {
  switch (op) {
    case 'appearance': return appearance(args)
    case 'requests': return requests(args)
    case 'broker_defaults': return brokerDefaults(args)
    case 'sls_display': return writeSlsDisplay(args)
    case 'structure_report': return writeStructureSettings(args)
    case 'client_env': return clientEnv(args)
    case 'signing': return signing(args)
    // The AI is about to change a site: this window's queued list writes land first, so Rust moves them too and none
    // lands after its move (siteCascade.ts `followed` does the same for the owner's changes).
    case 'sites_prepare': await Promise.all([environmentListsSettled(), restStoreSettled()]); return null
    // The AI changed a site: Rust already moved what was on it; the lists here are read again, then the sites, with
    // landing waiting until both are (siteCascade.ts says why). A fresh read: one already under way may predate it.
    // A rename moves the Client tabs and the kept pick on the old name too, as the owner's rename does.
    case 'sites': await writing(() => whileCascading(async () => { await reloadSiteFollowers(); followRename(args.renamed); return invoke('sites_list') })); return null
    default: throw new Error(`unknown settings change ${op}`)
  }
}

/** The change being applied: the next one waits for it, so a check one change makes (a signing key's addresses, a
 *  credential holding an address) is never split by another change landing in its awaits. */
let running: Promise<void> = Promise.resolve()

/** Answers one request from Rust, after the ones before it; a request without an id (a sites refresh) needs no answer. */
export function answer(request: ApplyRequest): Promise<void> {
  const turn = running.then(async () => {
    let result: unknown = null
    let error: string | null = null
    try {
      if (settingsReplacing()) throw new Error('Penguin is importing settings (or undoing an import); nothing was changed. Try again once it has finished.')
      result = await applyAiSettings(request.op, request.args)
    } catch (failure) { error = failure instanceof Error ? failure.message : String(failure) }
    if (request.id) await invoke('settings_ai_applied', { id: request.id, result, error })
  })
  running = turn.catch(() => undefined)
  return turn
}

let started = false

/** Once per window: listen, then tell Rust this window can apply changes. Outside Tauri it does nothing. */
export function startAiSettingsApply(): void {
  if (started) return
  started = true
  void listen<ApplyRequest>(APPLY_EVENT, (event) => { void answer(event.payload).catch(() => undefined) })
    .then(() => invoke('settings_ai_ready'))
    .catch(() => { started = false })
}
