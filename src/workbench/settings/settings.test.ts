import { beforeEach, describe, expect, it, vi } from 'vitest'

const tauri = vi.hoisted(() => ({ calls: [] as Array<{ cmd: string; args: Record<string, unknown> }>, answer: (_cmd: string, _args: Record<string, unknown>): unknown => null }))
// Penguin's app storage and store read their values, saved requests and history at start: none here.
const storageAtStart = vi.hoisted(() => (cmd: string): unknown => (cmd === 'db_list_app_values' ? {} : cmd.startsWith('db_list_') ? [] : cmd.startsWith('db_count_') ? 0 : undefined))
vi.mock('@tauri-apps/api/core', () => ({
  isTauri: () => false,
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => { tauri.calls.push({ cmd, args }); return (await tauri.answer(cmd, args)) ?? storageAtStart(cmd) }),
}))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => undefined) }))

import { configSites, configJenkinsUrl, mergeConfigEnvironments } from '@/lib/config-sync'
import { BUILT_IN_DEFAULTS, validDefaults } from '../broker/connectionFormDefaults'
import { SIGNING_KEY_SET } from '../client/requestSigning'
import { listSites, resetSitesForTests, type SiteEnv } from '../sites/sitesApi'
import { redact, redactedDetail } from './redact'
import { useAppStore } from '@/lib/store'
import { problemsOf, saveClientValues, seenClientRow } from './sections/SitesSection'
import { aiToolState, mcpSentence } from './sections/GeneralSections'
import { signingIdentities } from './sections/ModuleSections'
import { en as EN } from '../lib/i18n/en'
import { zh as ZH } from '../lib/i18n/zh'
import { parseSettingsRoute, settingsRouteHash } from './settingsRoute'
import { EXPORT_KIND, exportFileName, transferError } from './settingsTransfer'
import { CREDENTIAL_NAME } from '../lib/credentialName'

const env = (name: string, patch: Partial<SiteEnv> = {}): SiteEnv => ({ env: name, vaultUrl: null, argoUrl: null, pulsars: [], vaultStatus: null, argoStatus: null, ...patch })

beforeEach(() => {
  tauri.calls = []
  tauri.answer = () => null
  resetSitesForTests()
})

describe('error details', () => {
  it('never show a credential', () => {
    const raw = [
      'GET http://fpmsdev:hunter2@jenkins.example/job failed',
      'Authorization: Bearer abcdefghijklmnop',
      '{"password":"p@ss","token": "t0k3n", "user":"me"}',
      'X-Vault-Token=hvs.CAESIabcdefghijklmnopqrstuvwxyz0123456789',
      'jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
      'key 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      'at /Users/someone/.penguin/bridge.token',
    ].join('\n')
    const clean = redact(raw)
    for (const secret of ['hunter2', 'abcdefghijklmnop', 'p@ss', 't0k3n', 'hvs.CAES', 'eyJhbGci', '0123456789abcdef0123', 'someone']) expect(clean).not.toContain(secret)
    expect(clean).toContain('jenkins.example/job failed')
    expect(clean).toContain('"user":"me"')
  })

  it('are short: a folded line, never a dump', () => {
    expect(redactedDetail('x'.repeat(5000)).length).toBeLessThanOrEqual(601)
    expect(redactedDetail(new Error('boom'))).toBe('boom')
    expect(redactedDetail({ token: 'abc', code: 'E' })).not.toContain('abc')
  })
})

describe('the settings address', () => {
  it('reads a section, a site and an environment, and old names', () => {
    expect(parseSettingsRoute('#settings')).toEqual({ section: 'sites', site: null, env: null })
    expect(parseSettingsRoute('#settings/sites/CP/QAT')).toEqual({ section: 'sites', site: 'CP', env: 'QAT' })
    expect(parseSettingsRoute('#settings/mcp')).toEqual({ section: 'ai', site: null, env: null })
    expect(parseSettingsRoute('#settings/client-signing/x')).toEqual({ section: 'client-signing', site: null, env: null })
    expect(parseSettingsRoute('#settings/nope')).toEqual({ section: 'sites', site: null, env: null })
    expect(parseSettingsRoute('#settings/sites/%E0%A4')).toEqual({ section: 'sites', site: null, env: null })
    expect(settingsRouteHash({ section: 'sites', site: 'CP', env: 'QAT' })).toBe('#settings/sites/CP/QAT')
    expect(settingsRouteHash({ section: 'data' })).toBe('#settings/data')
    // One cell of 连接与凭据: the system, site and environment travel with it, and come back as they went.
    const cell = settingsRouteHash({ section: 'connections', site: 'C P', env: 'QAT', system: 'argocd' })
    expect(cell).toBe('#settings/connections/argocd/C%20P/QAT')
    expect(parseSettingsRoute(cell)).toEqual({ section: 'connections', site: 'C P', env: 'QAT', system: 'argocd' })
    expect(parseSettingsRoute('#settings/connections/jenkins/CP/QAT')).toEqual({ section: 'connections', site: null, env: null })
    expect(parseSettingsRoute('#settings/connections/vault/CP')).toEqual({ section: 'connections', site: null, env: null })
    // The 平台 card's form (the strip's 换令牌 from any page); only that exact address.
    expect(settingsRouteHash({ section: 'connections', platform: true })).toBe('#settings/connections/platform')
    expect(parseSettingsRoute('#settings/connections/platform')).toEqual({ section: 'connections', site: null, env: null, platform: true })
    expect(parseSettingsRoute('#settings/connections/platform/x')).toEqual({ section: 'connections', site: null, env: null })
    expect(parseSettingsRoute('#settings/sites/platform')).toEqual({ section: 'sites', site: 'platform', env: null })
  })
})

describe('the strings', () => {
  it('have every key in both languages, with the same slots', () => {
    const keys = (Object.keys(EN) as Array<keyof typeof EN>).filter((key) => key.startsWith('settingsPage.'))
    expect(keys.length).toBeGreaterThan(200)
    const slots = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort()
    for (const key of keys) {
      expect(slots(EN[key]), key).toEqual(slots(ZH[key]))
      expect(ZH[key].trim(), key).not.toBe('')
      expect(EN[key].trim(), key).not.toBe('')
    }
  })
})

describe('the top sentence of a site × environment', () => {
  it('says the first problem in one sentence, Argo CD and Vault before Pulsars', () => {
    const qat = env('QAT', { argoStatus: { status: 'credentials_rejected', checkedAt: 1 }, vaultStatus: { status: 'ok', checkedAt: 1 }, pulsars: ['p'] })
    const problems = problemsOf('CP', qat, [{ id: 'p', name: 'Main', lastStatus: 'unreachable' } as never])
    expect(problems.map((one) => one.fix)).toEqual(['credentials', 'pulsar'])
    expect(problems[0]!.system).toBe('argocd')
    expect(problems[0]!.sentence).toMatch(/Argo CD/)
    expect(problems[0]!.sentence).toMatch(/CP/)
    expect(problemsOf('CP', env('QAT'), [])).toEqual([])
  })
})

describe('Client variables saved in 站点与环境', () => {
  const sites = [{ key: 'CP', environments: [env('QAT')] }]
  const red = () => useAppStore.getState().setGrpcEnvironments([{ id: 'g1', name: 'QAT', site: 'CP', color: 'red', variables: [{ key: 'GRPC_URL', value: 'qat:9090' }] } as never])

  it('keeps the colour the Client page gave the environment', async () => {
    tauri.answer = (cmd) => (cmd === 'sites_list' ? sites : null)
    await listSites()
    red()
    await saveClientValues('CP', 'QAT', seenClientRow('CP', 'QAT'), [{ key: 'GRPC_URL', value: 'qat:9091' }])
    expect(useAppStore.getState().grpcEnvironments.find((one) => one.name === 'QAT')).toMatchObject({ color: 'red', variables: [{ key: 'GRPC_URL', value: 'qat:9091' }] })
  })

  it('refuses, never overwrites, when the environment changed while the editor was open', async () => {
    tauri.answer = (cmd) => (cmd === 'sites_list' ? sites : null)
    await listSites()
    red()
    const seen = seenClientRow('CP', 'QAT')
    await saveClientValues('CP', 'QAT', seenClientRow('CP', 'QAT'), [{ key: 'GRPC_URL', value: 'from-elsewhere' }])
    await expect(saveClientValues('CP', 'QAT', seen, [{ key: 'GRPC_URL', value: 'mine' }])).rejects.toThrow(/刷新|reload/i)
    expect(useAppStore.getState().grpcEnvironments.find((one) => one.name === 'QAT')!.variables).toEqual([{ key: 'GRPC_URL', value: 'from-elsewhere' }])
  })
})

describe('the MCP card', () => {
  const status = { configured: true, launcherHealthy: true, initializeHealthy: true, clientRestartRequired: null, runtimeOutdated: null, bundled_server_path: '/b', node_path: '/n', launcher_path: '/l', claude_desktop_configured: true, claude_code_configured: true, codex_configured: true, gemini_configured: true, antigravity_configured: true, installed_clients: ['Claude Desktop', 'Claude Code', 'Codex CLI', 'Gemini CLI', 'Antigravity'] }
  const health = { initializeHealthy: true, clientRestartRequired: null, runtimeOutdated: null, error: null }
  it('is one sentence, the most important first', () => {
    expect(mcpSentence(status, health, false).tone).toBe('ok')
    expect(mcpSentence(status, 'checking', false).tone).toBe('quiet')
    expect(mcpSentence({ ...status, node_path: null }, health, false).tone).toBe('problem')
    expect(mcpSentence(status, 'failed', false).tone).toBe('problem')
    expect(mcpSentence(status, { ...health, runtimeOutdated: true }, false).tone).toBe('problem')
    expect(mcpSentence({ ...status, codex_configured: false }, health, false).tone).toBe('quiet')
  })
  it('counts only the AI tools installed on this machine, Gemini CLI and Antigravity included', () => {
    expect(mcpSentence({ ...status, gemini_configured: false }, health, false).tone).toBe('quiet')
    const noGoogle = { ...status, gemini_configured: false, antigravity_configured: false, installed_clients: ['Claude Desktop', 'Claude Code', 'Codex CLI'] }
    expect(mcpSentence(noGoogle, health, false).tone).toBe('ok')
    expect(aiToolState(noGoogle, 'gemini_configured')).toBe('absent')
    expect(aiToolState(status, 'antigravity_configured')).toBe('on')
    expect(aiToolState({ ...status, codex_configured: false }, 'codex_configured')).toBe('off')
    // Configured but no longer detected still reads as configured: the file is there.
    expect(aiToolState({ ...noGoogle, gemini_configured: true }, 'gemini_configured')).toBe('on')
    expect(mcpSentence({ ...status, installed_clients: [] , claude_desktop_configured: false, claude_code_configured: false, codex_configured: false, gemini_configured: false, antigravity_configured: false }, health, false).tone).toBe('quiet')
  })
})

describe('signing identities', () => {
  it('lists each HMAC_<ALIAS>_SERVICE per site × environment', () => {
    const rows = [{ id: 'CP/QAT', name: null, site_code: 'CP', environment_code: 'QAT', color: 'g', version: 1, variables: [{ key: 'HMAC_PAY_SERVICE', value: 'payment' }, { key: 'HMAC_PAY_KEY', value: SIGNING_KEY_SET }, { key: 'URL', value: 'x' }] }]
    expect(signingIdentities(rows)).toEqual([{ id: 'CP/QAT|PAY', place: 'CP / QAT', alias: 'PAY', service: 'payment', keyVariable: 'HMAC_PAY_KEY', site: 'CP', env: 'QAT' }])
  })
})

describe('Broker connection defaults', () => {
  it('accept only names Pulsar accepts and a sane timeout', () => {
    expect(validDefaults(BUILT_IN_DEFAULTS)).toEqual(BUILT_IN_DEFAULTS)
    expect(validDefaults({ ...BUILT_IN_DEFAULTS, tenant: 'a/b' })).toBeNull()
    expect(validDefaults({ ...BUILT_IN_DEFAULTS, timeoutMs: 500 })).toBeNull()
    expect(validDefaults({ ...BUILT_IN_DEFAULTS, tlsVerify: 'yes' })).toBeNull()
    expect(validDefaults(null)).toBeNull()
  })
})

describe('the shared config carries sites', () => {
  it('reads sites, environments and addresses, leaving bad entries out', () => {
    const config = {
      sites: [
        { key: 'CP', environments: [{ env: 'QAT', vaultUrl: 'http://v', argoUrl: null }, { env: 'bad env' }, { env: 'UAT', vaultUrl: 7 }] },
        { key: 'no good' },
        'junk',
      ],
      jenkinsUrl: ' http://jenkins ',
    }
    expect(configSites(config)).toEqual([{ key: 'CP', environments: [{ env: 'QAT', vaultUrl: 'http://v', argoUrl: null }] }])
    expect(configJenkinsUrl(config)).toBe('http://jenkins')
    expect(configSites({})).toEqual([])
  })

  it('an environment of the same name on another site is another environment', () => {
    const local = [{ id: 'a', name: 'QAT', color: 'green', variables: [{ key: 'URL', value: 'x' }] }]
    const result = mergeConfigEnvironments(local, [{ name: 'QAT', site: 'CP', variables: { URL: 'y' } }, { name: 'QAT', variables: { URL: 'x' } }], 'grpc-web')
    expect(result.added).toEqual(['QAT'])
    expect(result.environments.at(-1)).toMatchObject({ name: 'QAT', site: 'CP', id: 'remote-grpc-web-cp-qat' })
    expect(result.skipped).toEqual(['QAT'])
  })
})

describe('export and import', () => {
  it('names the file plainly, with the date, and says it holds passwords', () => {
    expect(exportFileName(new Date(2026, 0, 5))).toBe('penguin-全部设置-含密码-2026-01-05.json')
  })

  it('reads the refusal Rust starts its message with', () => {
    expect(transferError(new Error('NEWER_VERSION: this file is format v4'))).toBe('NEWER_VERSION')
    expect(transferError('NOT_SETTINGS_FILE: not JSON')).toBe('NOT_SETTINGS_FILE')
    expect(transferError('IMPORT_FAILED_RESTORED: boom')).toBe('IMPORT_FAILED_RESTORED')
    expect(transferError('IMPORT_FAILED: boom; putting the backup back failed too')).toBe('IMPORT_FAILED')
    expect(transferError('disk full')).toBeNull()
  })

  it('still knows a credential name (the AI never sets one)', () => {
    for (const name of ['TOKEN', 'Authorization', 'db_password', 'HMAC_PAY_KEY', 'X_HMAC_KEY', 'api-key', 'client_secret']) expect(CREDENTIAL_NAME.test(name), name).toBe(true)
    for (const name of ['URL', 'GRPC_URL', 'HMAC_PAY_SERVICE', 'TENANT_CODE']) expect(CREDENTIAL_NAME.test(name), name).toBe(false)
    expect(EXPORT_KIND).toBe('penguin-settings')
  })
})
