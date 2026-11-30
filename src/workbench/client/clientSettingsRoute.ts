// The Client's links into Settings. The Client's environments are edited in Settings › 站点与环境
// (`#settings/sites/<site>/<env>`); an old `#penguin/settings/…` (or `#client/…`) address is still understood and
// sent there.
import type { ClientProtocol } from './clientApi'

export const SETTINGS_SECTIONS = ['environments'] as const
export type SettingsSection = (typeof SETTINGS_SECTIONS)[number]

export interface SettingsRoute {
  section: SettingsSection
  /** A form inside the section: `new`, or `edit/<row id>`. */
  page: string | null
}

export const WORKBENCH_HASH = '#penguin'

/** Where Settings shows a pair's values: `edit/<SITE>/<ENV>` opens that site × environment, anything else the list. */
export function settingsHash(_section: SettingsSection, page?: string): string {
  const edit = /^edit\/([^/]+)\/([^/]+)$/.exec(page ?? '')
  return edit ? `#settings/sites/${encodeURIComponent(edit[1]!)}/${encodeURIComponent(edit[2]!)}` : '#settings/sites'
}

/** Where Settings shows one site × environment: that one, whether or not it has Client values yet. */
export const pairSettingsHash = (pair: { site: string; environment: string }): string => settingsHash('environments', `edit/${pair.site}/${pair.environment}`)

export function parseSettingsHash(hash: string): SettingsRoute | null {
  const match = /^#(?:penguin|client)\/settings(?:\/([^/]*)(?:\/(.+))?)?$/.exec(hash)
  if (!match) return null
  const known = SETTINGS_SECTIONS.includes(match[1] as SettingsSection)
  return { section: known ? (match[1] as SettingsSection) : 'environments', page: known ? match[2] ?? null : null }
}

/** `#penguin/open/<protocol>/<package>/<version>/<service>/<method>`: a tab with that method (a link into the Client from elsewhere in Penguin). */
export interface OpenMethodRoute {
  protocol: ClientProtocol
  package: string
  version: string
  service: string
  method: string
}

const OPEN_PROTOCOLS: readonly ClientProtocol[] = ['grpc', 'grpc-web', 'sdk']

export function parseOpenMethodHash(hash: string): OpenMethodRoute | null {
  const match = /^#(?:penguin|client)\/open\/([^/]+)\/([^/]+)\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(hash)
  if (!match) return null
  let parts: string[]
  try { parts = match.slice(1).map((part) => decodeURIComponent(part)) } catch { return null }
  const [protocol, pkg, version, service, method] = parts as [string, string, string, string, string]
  return OPEN_PROTOCOLS.includes(protocol as ClientProtocol) ? { protocol: protocol as ClientProtocol, package: pkg, version, service, method } : null
}

/** What the Client shows for the address: a method to open, or the settings over the workbench (else the workbench alone). */
export function clientModuleRoute(hash: string): { openMethod?: OpenMethodRoute; settings?: SettingsRoute } {
  const openMethod = parseOpenMethodHash(hash)
  if (openMethod) return { openMethod }
  const settings = parseSettingsHash(hash)
  return settings ? { settings } : {}
}
