// The HMAC form's rules, and what a tab remembers per package. A request names its key only by a
// variable's name. A signing identity is named by its service, not by a proto: `HMAC_<ALIAS>_SERVICE`
// holds the name and `HMAC_<ALIAS>_KEY` the key, both values of the site and environment.
import type { ClientEnvironment, ClientPackageRef, ClientRequestDefinition, ClientSigningKey, ClientVariable, EnvironmentPair } from './clientApi'
import { tabStorageFailed, type TabStorage } from './clientTabs'
import { pairLabel, pairRows, pairValues } from './environmentPair'

const PLACEHOLDER = /^\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}$/

/** The variable's name when the text is exactly `{{ NAME }}`. */
export function placeholderName(text: string | undefined): string | null {
  return PLACEHOLDER.exec((text ?? '').trim())?.[1] ?? null
}

/** SPEC §9, as the Go client checks it: the text itself, never decoded. */
export function validKeyText(text: string): boolean {
  return /^[0-9a-f]{64}$/.test(text)
}

/** A service name: what the receiver's Vault calls it, and something an alias can be made from. */
export function validService(text: string): boolean {
  return /^[!-~]{1,128}$/.test(text) && !text.includes('{{') && /[A-Za-z0-9]/.test(text)
}

export interface SigningNames { service: string; key: string }

/** `HMAC_<ALIAS>_SERVICE` fits in 64 characters. */
const ALIAS_MAX = 51

export function signingAlias(service: string): string {
  return service.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, ALIAS_MAX).replace(/_+$/, '')
}

/** The two variables a new identity is stored in. */
export function identityNames(service: string): SigningNames {
  const alias = signingAlias(service)
  return { service: `HMAC_${alias}_SERVICE`, key: `HMAC_${alias}_KEY` }
}

const IDENTITY = /^HMAC_(.+)_(?:SERVICE|KEY)$/i
const OLDER = /^(.+)_HMAC_(?:SERVICE|KEY)$/i

/** A variable of an identity: only the selected environment may give it. */
export function isIdentityVariable(name: string | null): boolean {
  return name !== null && IDENTITY.test(name)
}

const sameName = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()

function literalOf(variables: readonly ClientVariable[], name: string): string {
  return variables.find((variable) => sameName(variable.key, name))?.value?.trim() ?? ''
}

/** What signs under this name here: a value of the pair. */
function keyHere(place: Pick<SigningPlace, 'variables'>, name: string): ClientSigningKey | null {
  return literalOf(place.variables, name) ? { variable: `{{ ${name} }}` } : null
}

/** The tab's site and environment, as the form works with it. */
export interface SigningPlace {
  pair: EnvironmentPair
  label: string
  /** The pair's row, when there is one. */
  mine?: ClientEnvironment
  /** The pair's values as a send reads them. */
  variables: ClientVariable[]
}

/** The tab's pair as the form works with it; null with no site and environment chosen. */
export function signingPlace(environments: readonly ClientEnvironment[], selected: string): SigningPlace | null {
  const { pair, mine } = pairRows(selected, environments)
  if (!pair) return null
  return { pair, label: pairLabel(pair), mine, variables: pairValues(selected, environments) }
}

export const TYPED_IDENTITY = 'typed'

/** A signing identity in one environment: an alias's pair, or an older setup's two variables. */
export interface SigningIdentity {
  id: string
  /** What a person reads: the service name, or an older setup's variable names. */
  label: string
  names: SigningNames
  /** This environment's own values, blank when it lacks them. */
  service: string
  key: ClientSigningKey | null
  /** The service name another environment uses, offered when this one has none. */
  suggestedService: string
  canEditService: boolean
  canEditKey: boolean
}

function pairOf(name: string): SigningNames | null {
  const alias = IDENTITY.exec(name)?.[1]
  if (alias) return { service: `HMAC_${alias}_SERVICE`, key: `HMAC_${alias}_KEY` }
  const prefix = OLDER.exec(name)?.[1]
  return prefix ? { service: `${prefix}_HMAC_SERVICE`, key: `${prefix}_HMAC_KEY` } : null
}

const pairId = (names: SigningNames): string => `${names.service}|${names.key}`.toLowerCase()

/** The request's two variables; null when it holds a typed value instead. */
export function requestNames(definition: Pick<ClientRequestDefinition, 'signing_service' | 'signing_key'>): SigningNames | null {
  const service = placeholderName(definition.signing_service)
  const key = placeholderName(definition.signing_key?.variable)
  return service !== null && key !== null ? { service, key } : null
}

/** What the form starts on: the request's identity, or nothing chosen yet. */
export function requestIdentityId(definition: Pick<ClientRequestDefinition, 'signing_service' | 'signing_key'>): string | null {
  const names = requestNames(definition)
  if (names) return pairId(names)
  return definition.signing_service || definition.signing_key ? TYPED_IDENTITY : null
}

/** How a person reads an identity anywhere: its service name, wherever one is set, else its alias; an older setup by its variables. */
export function identityLabel(names: SigningNames, variableLists: ReadonlyArray<readonly ClientVariable[]>): string {
  if (!isIdentityVariable(names.service)) return `${names.service} · ${names.key}`
  for (const variables of variableLists) {
    const service = literalOf(variables, names.service)
    if (service) return service
  }
  return (IDENTITY.exec(names.service)?.[1] ?? names.service).toLowerCase()
}

/** A setup with a service typed into the request: it signs the same everywhere until the person saves something else. */
export function typedIdentity(definition: Pick<ClientRequestDefinition, 'signing_service' | 'signing_key'>, place: Pick<SigningPlace, 'variables'>): SigningIdentity | null {
  if (requestIdentityId(definition) !== TYPED_IDENTITY) return null
  const serviceName = placeholderName(definition.signing_service)
  const keyName = placeholderName(definition.signing_key?.variable)
  const service = serviceName !== null ? literalOf(place.variables, serviceName) : definition.signing_service ?? ''
  return {
    id: TYPED_IDENTITY, label: service || serviceName || keyName || TYPED_IDENTITY, names: { service: serviceName ?? '', key: keyName ?? '' }, service,
    key: keyName !== null ? keyHere(place, keyName) : null,
    suggestedService: '', canEditService: false, canEditKey: false,
  }
}

/** Every identity this site and environment holds, or the request refers to, by name. */
export function signingIdentities(
  definition: Pick<ClientRequestDefinition, 'signing_service' | 'signing_key'>,
  place: SigningPlace,
  environments: readonly ClientEnvironment[],
): SigningIdentity[] {
  const present = place.variables.map((variable) => variable.key)
  const pairs = new Map<string, SigningNames>()
  const own = requestNames(definition)
  if (own) pairs.set(pairId(own), own)
  for (const name of present) {
    const pair = pairOf(name)
    if (pair && !pairs.has(pairId(pair))) pairs.set(pairId(pair), pair)
  }
  const elsewhere = environments.map((environment) => environment.variables)
  const identities = [...pairs.entries()].map(([id, names]): SigningIdentity => {
    const service = literalOf(place.variables, names.service)
    return {
      id, names, service, key: keyHere(place, names.key),
      label: identityLabel(names, [place.variables, ...elsewhere]),
      suggestedService: elsewhere.map((variables) => literalOf(variables, names.service)).find(Boolean) ?? '',
      canEditService: true,
      canEditKey: true,
    }
  }).sort((a, b) => a.label.localeCompare(b.label))
  const typed = typedIdentity(definition, place)
  return typed ? [typed, ...identities] : identities
}

/** Replaces by name where each stands, or adds at the end: every other variable stays as it was. */
export function withVariables<T extends { key: string }>(current: readonly T[], next: readonly T[]): T[] {
  const replaced = current.map((variable) => next.find((candidate) => sameName(candidate.key, variable.key)) ?? variable)
  return [...replaced, ...next.filter((candidate) => !current.some((variable) => sameName(variable.key, candidate.key)))]
}

/**
 * The variables this request's signing needs and has no value for: the service among `services` (the
 * request's own count unless it is an identity's), the key among `keys` (the site and environment's only).
 */
export function missingSigningVariables(definition: ClientRequestDefinition, services: readonly string[], keys: readonly string[]): string[] {
  if (definition.hmac_enabled !== true) return []
  const missing = (name: string | null, known: readonly string[]): name is string => name !== null && !known.some((candidate) => sameName(candidate, name))
  const service = placeholderName(definition.signing_service)
  const key = placeholderName(definition.signing_key?.variable)
  return [...(missing(service, services) ? [service] : []), ...(missing(key, keys) ? [key] : [])]
}

/** A request's own variable wins at send, so saving a setting takes away any that would hide it. */
export function withoutShadowingVariables(variables: readonly ClientVariable[] | undefined, signing: { signing_service?: string; signing_key?: ClientSigningKey }): ClientVariable[] | undefined {
  if (variables === undefined) return undefined
  const names = [placeholderName(signing.signing_service), placeholderName(signing.signing_key?.variable)].filter((name): name is string => name !== null).map((name) => name.toLowerCase())
  return variables.filter((variable) => !names.includes(variable.key.toLowerCase()))
}

export interface PackageSigning {
  hmac_enabled: boolean
  signing_service?: string
  signing_key?: ClientSigningKey
}

export type PackageSigningMemory = Record<string, PackageSigning>

function signingOf(definition: ClientRequestDefinition): PackageSigning {
  const key = definition.signing_key
  return {
    hmac_enabled: definition.hmac_enabled === true,
    ...(definition.signing_service === undefined ? {} : { signing_service: definition.signing_service }),
    // A name only: a literal typed where a name belongs, or anything else an object holds, is never remembered.
    ...(key === undefined || placeholderName(key.variable) === null ? {} : { signing_key: { variable: key.variable } }),
  }
}

export function rememberSigning(memory: PackageSigningMemory, definition: ClientRequestDefinition): PackageSigningMemory {
  const name = definition.package.name
  return name ? { ...memory, [name]: signingOf(definition) } : memory
}

/** Choosing a method: the same package keeps the tab's setting; another takes that package's last one, or off. */
export function signingForPackage(definition: ClientRequestDefinition, chosen: ClientPackageRef, memory: PackageSigningMemory): PackageSigning {
  if (definition.package.name === chosen.name) return signingOf(definition)
  return memory[chosen.name] ?? { hmac_enabled: false }
}

/** Beside the tabs of the same identity, cleared with them. */
export function signingMemoryKey(tabsKey: string): string {
  return `${tabsKey}:signing`
}

export function loadSigningMemory(storage: TabStorage | null, tabsKey: string | null): PackageSigningMemory {
  if (!storage || !tabsKey) return {}
  try {
    const parsed = JSON.parse(storage.getItem(signingMemoryKey(tabsKey)) ?? '{}') as Record<string, ClientRequestDefinition>
    const memory: PackageSigningMemory = {}
    for (const [name, value] of Object.entries(parsed)) {
      if (value && typeof value === 'object') memory[name] = signingOf(value)
    }
    return memory
  } catch {
    return {}
  }
}

/** Whose storage key a memory was read for: state outlives a switch of identity by one render. */
export interface OwnedSigningMemory {
  owner: string | null
  memory: PackageSigningMemory
}

export function ownedSigningMemory(state: OwnedSigningMemory, tabsKey: string | null): PackageSigningMemory {
  return state.owner === tabsKey ? state.memory : {}
}

export function saveOwnedSigningMemory(storage: TabStorage | null, tabsKey: string | null, state: OwnedSigningMemory): void {
  const memory = ownedSigningMemory(state, tabsKey)
  if (Object.keys(memory).length > 0) saveSigningMemory(storage, tabsKey, memory)
}

export function saveSigningMemory(storage: TabStorage | null, tabsKey: string | null, memory: PackageSigningMemory): void {
  if (!storage || !tabsKey || tabStorageFailed()) return
  try {
    storage.setItem(signingMemoryKey(tabsKey), JSON.stringify(memory))
  } catch {
    // shortcut: over quota the setting lasts until reload; tabs handle this with a fallback.
  }
}
