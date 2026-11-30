// Ops › 日志's default project, set on screen: the 「默认」 mark in 切换, its button, and a side list that never moves
// when the default does. Made-up project names only.
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const tauri = vi.hoisted(() => ({
  calls: [] as Array<{ cmd: string; args: Record<string, unknown> }>,
  answer: (_cmd: string, _args: Record<string, unknown>): unknown => undefined,
}))
const storageAtStart = vi.hoisted(() => (cmd: string): unknown => (cmd === 'db_list_app_values' ? {} : cmd.startsWith('db_list_') ? [] : cmd.startsWith('db_count_') ? 0 : undefined))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => { tauri.calls.push({ cmd, args }); return (await tauri.answer(cmd, args)) ?? storageAtStart(cmd) }),
}))

import { deletePersistedValue, setPersistedValue } from '@/lib/app-persistence'
import { dismissNotice, noticesNow } from '../../components/page/noticeStore'
import { listSites } from '../../sites/sitesApi'
import { OpsModule } from '../OpsModule'
import { OPS_LOCAL_KEY } from '../opsLocal'
import { resetOpsCache } from '../opsCache'

let stored: { endpoint: string; region: string; defaultProject: string | null }
const sets = (): unknown[] => tauri.calls.filter((call) => call.cmd === 'sls_default_project_set').map((call) => call.args)
const answer = (cmd: string, args: Record<string, unknown>): unknown => {
  switch (cmd) {
    case 'sites_list': return []
    case 'sls_settings_get': return stored
    case 'sls_default_project_set': stored = { ...stored, defaultProject: (args.project as string | null) ?? null }; return stored
    case 'grafana_url_get': return null
    case 'jenkins_url_get': return null
    case 'ops_credential_status': return { set: true, username: 'id', kind: 'token', secret: 's', securityToken: null }
    case 'sls_projects': return { total: 2, defaultProject: stored.defaultProject, projects: [{ name: 'logs-one', description: '', region: 'ap-southeast-1', status: 'Normal' }, { name: 'logs-two', description: '', region: 'ap-southeast-1', status: 'Normal' }] }
    case 'sls_logstores': return { total: 1, logstores: ['app-log'] }
    case 'sls_regions': return []
    default: return undefined
  }
}
const panel = async (): Promise<HTMLElement> => { fireEvent.click(await screen.findByTestId('sls-switch')); return screen.getByTestId('sls-switch-panel') }
const rows = (box: HTMLElement): string[] => within(box).getAllByTestId('sls-switch-project').map((row) => row.textContent ?? '')
const hover = (box: HTMLElement, name: string): void => { fireEvent.mouseEnter(within(box).getAllByTestId('sls-switch-project').find((row) => row.textContent?.startsWith(name))!) }

beforeEach(() => {
  resetOpsCache()
  tauri.calls = []
  tauri.answer = answer
  stored = { endpoint: 'ap-southeast-1.log.aliyuncs.com', region: 'ap-southeast-1', defaultProject: 'logs-two' }
  deletePersistedValue(OPS_LOCAL_KEY)
  setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ system: 'sls' }))
  dismissNotice()
  window.HTMLElement.prototype.scrollIntoView = vi.fn()
})

describe('the SLS default project', () => {
  it('is marked 「默认」 in 切换, and the side list opens on it when nothing was browsed', async () => {
    render(<OpsModule active />)
    await waitFor(() => expect(screen.getByTestId('sls-project-name').textContent).toBe('logs-two'))
    expect(rows(await panel())).toEqual(['logs-oneap-southeast-1', 'logs-twoDefaultap-southeast-1'])
  })

  it('is set for the project shown with one press; the mark moves, the side list stays', async () => {
    render(<OpsModule active />)
    await waitFor(() => expect(screen.getByTestId('sls-project-name').textContent).toBe('logs-two'))
    const box = await panel()
    hover(box, 'logs-one')
    fireEvent.click(within(box).getByRole('button', { name: 'Make it the default' }))
    await waitFor(() => expect(sets()).toEqual([{ project: 'logs-one' }]))
    await waitFor(() => expect(noticesNow().map((notice) => notice.text)).toContain('logs-one is the default project now'))
    expect(screen.getByTestId('sls-project-name').textContent).toBe('logs-two')
    expect(rows(await panel())).toEqual(['logs-oneDefaultap-southeast-1', 'logs-twoap-southeast-1'])
  })

  it('is removed for the project shown that is the default', async () => {
    render(<OpsModule active />)
    const box = await panel()
    const row = within(box).getAllByTestId('sls-switch-row').find((one) => one.textContent?.startsWith('logs-two'))!
    expect(within(row).queryByRole('button', { name: 'Make it the default' })).toBeNull()
    fireEvent.click(within(row).getByRole('button', { name: 'Remove default' }))
    await waitFor(() => expect(sets()).toEqual([{ project: null }]))
    await waitFor(() => expect(noticesNow().map((notice) => notice.text)).toContain('No default project now'))
  })

  it('follows a change made elsewhere (the AI): the settings are read again when the sites list is', async () => {
    render(<OpsModule active />)
    await waitFor(() => expect(screen.getByTestId('sls-project-name').textContent).toBe('logs-two'))
    const reads = tauri.calls.filter((call) => call.cmd === 'sls_settings_get').length
    stored = { ...stored, defaultProject: 'logs-one' }
    await listSites()
    await waitFor(() => expect(tauri.calls.filter((call) => call.cmd === 'sls_settings_get').length).toBeGreaterThan(reads))
    await waitFor(() => expect(within(screen.getByTestId('sls-topbar')).queryByText('Default')).toBeNull())
    expect(rows(await panel())).toEqual(['logs-oneDefaultap-southeast-1', 'logs-twoap-southeast-1'])
    expect(screen.getByTestId('sls-project-name').textContent).toBe('logs-two')
  })
})
