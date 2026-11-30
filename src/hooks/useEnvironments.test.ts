import { describe, expect, it, vi } from 'vitest'

// Startup must not pre-fill environments, sites or the Jenkins address, even when a config file exists.
const tauri = vi.hoisted(() => ({ calls: [] as Array<{ cmd: string; args: Record<string, unknown> }> }))
const CONFIG = vi.hoisted(() => JSON.stringify({
  sites: [{ key: 'NP', environments: [{ env: 'UAT', argoUrl: 'http://argo.example' }] }],
  jenkinsUrl: 'http://jenkins.example',
}))
vi.mock('@tauri-apps/api/core', () => ({
  isTauri: () => false,
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => {
    tauri.calls.push({ cmd, args })
    if (cmd === 'read_config') return CONFIG
    if (cmd === 'db_list_app_values') return {}
    if (cmd === 'sites_merge') return { addedSites: ['NP'], addedEnvironments: ['NP/UAT'], conflicts: [] }
    if (cmd === 'sites_list') return []
    if (cmd.startsWith('db_list_')) return []
    if (cmd.startsWith('db_count_')) return 0
    return null
  }),
}))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => undefined) }))

describe('startup', () => {
  it('pre-fills nothing: no config read, no sites or Jenkins address written, and the window becomes ready for AI settings changes', async () => {
    await import('./useEnvironments')
    await vi.waitFor(() => expect(tauri.calls.some((c) => c.cmd === 'settings_ai_ready')).toBe(true))
    expect(tauri.calls.some((c) => c.cmd === 'read_config' || c.cmd === 'sites_merge' || c.cmd === 'jenkins_url_set')).toBe(false)
  })
})
