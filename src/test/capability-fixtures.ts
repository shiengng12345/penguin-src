// What Rust's `ops_capabilities` answers, for the UI tests and the screenshot harness: the file Rust writes and pins
// to its own table (src-tauri/tests/fixtures/platform/capabilities, test
// `the_fixture_the_pages_are_tested_against_is_what_ops_capabilities_answers`). Nothing here knows an operation.
import places from '../../src-tauri/tests/fixtures/platform/capabilities/places.json'
import type { SiteEnv } from '@/workbench/sites/sitesApi'
import type { Capabilities } from '@/workbench/vault/opsApi'

/** Rust's answers by case, Vault and Argo CD set up alike in each: direct; through the platform with both direct
 *  connections saved, and with none (a token that may change things, and one that may only view); the same two with
 *  an expired token, and with one the platform refused. */
export const PLACES = places as unknown as Record<'direct' | 'both' | 'platformOnly' | 'viewOnly' | 'expired' | 'expiredOnly' | 'rejected' | 'rejectedOnly', Capabilities>

/** The answer for a place as it is set up: each system from the case that matches its way and whether its direct
 *  connection is saved (Rust decides each system by itself), the token's state and `stopped` from a case of a system
 *  that goes through the platform (none: as Rust says of a place all direct). `token`: what the platform token may do. */
export function capabilitiesAt(site: string, env: SiteEnv, token: 'full' | 'viewOnly' | 'expired' | 'rejected' = 'full'): Capabilities {
  const caseOf = (system: 'vault' | 'argocd'): keyof typeof PLACES => {
    const way = (system === 'vault' ? env.vaultRoute : env.argoRoute) ?? 'direct'
    const direct = (system === 'vault' ? env.vaultUrl : env.argoUrl) !== null
    if (way === 'direct') return 'direct'
    if (token === 'expired' || token === 'rejected') return direct ? token : `${token}Only`
    return direct ? 'both' : token === 'viewOnly' ? 'viewOnly' : 'platformOnly'
  }
  const through = (['vault', 'argocd'] as const).map(caseOf).find((one) => one !== 'direct')
  const { token: state, stopped } = PLACES[through ?? (token === 'expired' || token === 'rejected' ? token : 'direct')]
  return { ...PLACES.direct, site, env: env.env, vault: PLACES[caseOf('vault')].vault, argocd: PLACES[caseOf('argocd')].argocd, token: state, stopped: through !== undefined && stopped }
}
