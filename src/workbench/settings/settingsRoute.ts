// Settings' address: `#settings/<section>`, for 站点与环境 `#settings/sites/<site>/<env>`, for one cell of 连接与凭据
// `#settings/connections/<vault|argocd>/<site>/<env>`, and for the 平台 card's form (换令牌) `#settings/connections/platform`.

export const SECTIONS = [
  'sites', 'appearance', 'connections', 'requests', 'ai', 'ai-permissions', 'ai-audit', 'sase', 'lark-login', 'data', 'shortcuts',
  'client-requests', 'client-signing', 'broker-defaults',
] as const

export type SettingsSection = (typeof SECTIONS)[number]

export interface SettingsRoute {
  section: SettingsSection
  site: string | null
  env: string | null
  /** 连接与凭据: the system whose cell for `site` · `env` opens. */
  system?: CellSystem
  /** 连接与凭据: the 平台 card's form opens (with the new token's field when a token is saved: 换令牌). */
  platform?: true
}

export type CellSystem = 'vault' | 'argocd'
const CELL_SYSTEMS: readonly string[] = ['vault', 'argocd'] satisfies CellSystem[]

/** Older names that still arrive (App opens `#settings/mcp`). */
const ALIASES: Record<string, SettingsSection> = { mcp: 'ai', environments: 'sites' }

function decode(part: string | undefined): string | null {
  if (part === undefined || part === '') return null
  try { return decodeURIComponent(part) } catch { return null }
}

export function parseSettingsRoute(hash: string): SettingsRoute {
  const parts = hash.replace(/^#/, '').split('/')
  if (parts[0] !== 'settings') return { section: 'sites', site: null, env: null }
  const named = parts[1] ?? ''
  const section = (SECTIONS as readonly string[]).includes(named) ? (named as SettingsSection) : ALIASES[named] ?? 'sites'
  if (section === 'sites') return { section, site: decode(parts[2]), env: decode(parts[3]) }
  if (section === 'connections' && CELL_SYSTEMS.includes(parts[2] ?? '')) {
    const site = decode(parts[3])
    const env = decode(parts[4])
    if (site !== null && env !== null) return { section, site, env, system: parts[2] as CellSystem }
  }
  if (section === 'connections' && parts[2] === 'platform' && parts.length === 3) return { section, site: null, env: null, platform: true }
  return { section, site: null, env: null }
}

export function settingsRouteHash(route: Partial<SettingsRoute> & { section: SettingsSection }): string {
  if (route.section === 'connections' && route.platform) return '#settings/connections/platform'
  if (route.section === 'connections' && route.system && route.site && route.env) {
    return `#settings/connections/${route.system}/${encodeURIComponent(route.site)}/${encodeURIComponent(route.env)}`
  }
  if (route.section !== 'sites' || !route.site) return `#settings/${route.section}`
  return `#settings/sites/${encodeURIComponent(route.site)}${route.env ? `/${encodeURIComponent(route.env)}` : ''}`
}
