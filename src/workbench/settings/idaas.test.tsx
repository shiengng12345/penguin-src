import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const tauri = vi.hoisted(() => ({
  calls: [] as Array<{ cmd: string; args: Record<string, unknown> }>,
  answer: (_cmd: string, _args: Record<string, unknown>): unknown => undefined,
}))
const storageAtStart = vi.hoisted(() => (cmd: string): unknown => (cmd === 'db_list_app_values' ? {} : cmd.startsWith('db_list_') ? [] : cmd.startsWith('db_count_') ? 0 : undefined))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => { tauri.calls.push({ cmd, args }); return (await tauri.answer(cmd, args)) ?? storageAtStart(cmd) }),
}))

import { deletePersistedValue, setPersistedValue } from '@/lib/app-persistence'
import { setLanguage } from '@/workbench/lib/i18n'
import { resetOpsCache } from '../vault/opsCache'
import { OPS_LOCAL_KEY } from '../vault/opsLocal'
import { OpsModule } from '../vault/OpsModule'
import { SlsConnection } from '../vault/sls/SlsConnection'
import type { OpsError } from '../vault/opsApi'
import { AdminCopy, IdaasCard } from './IdaasLogin'
import { ProblemNote } from '../vault/parts'
import { POLL_MS, maskAccount, resetIdaasForTests, type IdaasLogin, type IdaasRole, type IdaasStatus } from './idaasApi'

const NOW = new Date(2026, 10, 30, 12, 0, 0).getTime()
const NOW_S = NOW / 1000
const DOMAIN = 'idaas.example.test'
const LINK = `https://${DOMAIN}/login/device?user_code=ABC-123`
const ROLES: IdaasRole[] = [
  { arn: 'acs:ram::111122223333:role/a', accountName: 'Alpha', accountId: '111122223333', templateName: 'Tmpl-A', roleName: 'role-a' },
  { arn: 'acs:ram::444455556666:role/b', accountName: 'Beta', accountId: '444455556666', templateName: 'Tmpl-B', roleName: 'role-b' },
]
const OUT: IdaasStatus = { domain: DOMAIN, signedIn: false, slsAuthMode: 'idaas' }
const IN: IdaasStatus = { domain: DOMAIN, signedIn: true, user: { name: 'Test Person' }, selectedRole: { arn: ROLES[0]!.arn, accountName: 'Alpha', accountId: '111122223333', templateName: 'Tmpl-A', roleName: 'role-a' }, slsAuthMode: 'idaas', stsExpiresAt: NOW_S + 42 * 60 }
const waitingLogin = (browserOpened: boolean): IdaasLogin => ({ state: 'waiting', link: LINK, userCode: 'ABC-123', expiresAt: NOW_S + 600, browserOpened })
const opsError = (code: string): OpsError => ({ code, message_zh: code, message_en: code, retryable: false })

let status: IdaasStatus = OUT
const plainOf = (cmd: string) => tauri.calls.filter((c) => c.cmd === cmd).map((c) => c.args)
const count = (cmd: string) => plainOf(cmd).length

function answer(patch: Record<string, (args: Record<string, unknown>) => unknown> = {}) {
  return (cmd: string, args: Record<string, unknown>): unknown => {
    if (patch[cmd]) return patch[cmd]!(args)
    switch (cmd) {
      case 'aliyun_idaas_status': return status
      case 'aliyun_idaas_start_login': status = { ...status, login: waitingLogin(args.openBrowser as boolean) }; return status.login
      case 'aliyun_idaas_cancel_login': status = { ...status, login: { ...status.login!, state: 'cancelled' } }; return null
      case 'aliyun_idaas_list_roles': return ROLES
      case 'aliyun_idaas_select_role': { const role = ROLES.find((r) => r.arn === args.arn)!; status = { ...status, selectedRole: role }; return null }
      case 'aliyun_idaas_sign_out': status = { ...OUT }; return null
      case 'aliyun_idaas_set_domain': status = { ...status, domain: args.domain as string }; return null
      case 'sls_set_auth_mode': status = { ...status, slsAuthMode: args.mode as IdaasStatus['slsAuthMode'] }; return null
      case 'sites_list': return []
      case 'sls_settings_get': return { endpoint: 'ap-southeast-1.log.aliyuncs.com', region: 'ap-southeast-1', defaultProject: 'demo-prod-logs' }
      case 'grafana_url_get': return null
      case 'jenkins_url_get': return null
      case 'ops_credential_status': return { set: false }
      case 'sls_projects': return { total: 1, projects: [{ name: 'demo-prod-logs', description: '', region: 'ap-southeast-1', status: 'Normal' }] }
      case 'sls_logstores': return { total: 1, logstores: ['payment-service-prod'] }
      case 'sls_index': return { fullText: true, fields: [], hints: [] }
      case 'sls_histogram': return { buckets: [], total: 0, complete: true }
      case 'sls_logs': return { logs: [], count: 0, complete: true, processedRows: 0, elapsedMs: 1 }
      default: return undefined
    }
  }
}

const writeText = vi.fn(async (_text: string) => undefined)

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
  vi.setSystemTime(NOW)
  setLanguage('zh', { remember: false })
  resetIdaasForTests()
  resetOpsCache()
  status = OUT
  tauri.calls = []
  tauri.answer = answer()
  writeText.mockClear()
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
  window.HTMLElement.prototype.scrollIntoView = vi.fn()
})
afterEach(() => { resetIdaasForTests(); vi.useRealTimers(); setLanguage('en', { remember: false }) })

describe('阿里云账号（IDaaS） card', () => {
  it('not signed in: the domain, 未登录, and both ways in', async () => {
    render(<IdaasCard />)
    expect((await screen.findByTestId('idaas-badge')).textContent).toBe('未登录')
    expect(screen.getByTestId('idaas-domain-value').textContent).toBe(DOMAIN)
    expect(screen.getByTestId('idaas-browser').textContent).toBe('用浏览器登录')
    expect(screen.getByTestId('idaas-copy-link').textContent).toBe('复制登录链接')
    expect(screen.queryByTestId('idaas-sign-out')).toBeNull()
  })

  it('a sign-in that ran out says 登录已过期', async () => {
    status = { ...OUT, user: { name: 'Test Person' } }
    render(<IdaasCard />)
    expect((await screen.findByTestId('idaas-badge')).textContent).toBe('登录已过期')
  })

  it('用浏览器登录 asks Rust to open the browser, and the popup waits with the link, the code and a countdown', async () => {
    render(<IdaasCard />)
    fireEvent.click(await screen.findByTestId('idaas-browser'))
    const popup = await screen.findByTestId('idaas-login')
    expect(plainOf('aliyun_idaas_start_login')).toEqual([{ openBrowser: true }])
    expect(within(popup).getByText('请在浏览器里确认')).toBeTruthy()
    expect(within(popup).getByText('已经帮你打开 IDaaS 的确认页，点「确认」就好，这里会自己继续。')).toBeTruthy()
    expect(within(popup).getByTestId('idaas-login-link').textContent).toBe(LINK)
    expect(within(popup).getByTestId('idaas-login-code').textContent).toBe('ABC-123')
    expect(within(popup).getByTestId('idaas-login-left').textContent).toBe('10:00 后失效')
    expect(writeText).not.toHaveBeenCalled()
    // 复制链接 copies the link; 再打开一次 asks Rust to open a browser again.
    fireEvent.click(within(popup).getByTestId('idaas-login-copy'))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(LINK))
    fireEvent.click(within(popup).getByTestId('idaas-login-reopen'))
    await waitFor(() => expect(plainOf('aliyun_idaas_open_login_link')).toHaveLength(1))
    expect(plainOf('aliyun_idaas_start_login')).toEqual([{ openBrowser: true }])
  })

  it('复制登录链接 starts the sign-in without the browser and copies its link', async () => {
    render(<IdaasCard />)
    fireEvent.click(await screen.findByTestId('idaas-copy-link'))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(LINK))
    expect(plainOf('aliyun_idaas_start_login')).toEqual([{ openBrowser: false }])
    expect(within(await screen.findByTestId('idaas-login')).getByText('登录链接已复制，贴到浏览器打开，点「确认」就好，这里会自己继续。')).toBeTruthy()
  })

  it('waiting → done (asked every 2 s) → the real roles, none preselected → 用这个角色 selects it', async () => {
    render(<IdaasCard />)
    fireEvent.click(await screen.findByTestId('idaas-browser'))
    await screen.findByTestId('idaas-login')
    const before = count('aliyun_idaas_status')
    await act(async () => { vi.advanceTimersByTime(POLL_MS) })
    expect(count('aliyun_idaas_status')).toBe(before + 1)
    // The person confirmed in the browser.
    status = { ...IN, selectedRole: undefined, login: { ...status.login!, state: 'done' } }
    await act(async () => { vi.advanceTimersByTime(POLL_MS) })
    const picker = await screen.findByTestId('idaas-roles')
    expect(screen.queryByTestId('idaas-login')).toBeNull()
    expect(within(picker).getByText('✓ 登录成功，选一个角色')).toBeTruthy()
    const options = await within(picker).findAllByTestId('idaas-role-option')
    expect(options.map((one) => one.textContent)).toEqual(['AlphaTmpl-A · 阿里云账号 1111…3333', 'BetaTmpl-B · 阿里云账号 4444…6666'])
    expect(options.map((one) => one.getAttribute('aria-checked'))).toEqual(['false', 'false'])
    expect((within(picker).getByTestId('idaas-roles-use') as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(options[1]!)
    fireEvent.click(within(picker).getByTestId('idaas-roles-use'))
    await waitFor(() => expect(screen.queryByTestId('idaas-roles')).toBeNull())
    expect(plainOf('aliyun_idaas_select_role')).toEqual([{ arn: ROLES[1]!.arn }])
    // Done waiting: no more asking.
    const after = count('aliyun_idaas_status')
    await act(async () => { vi.advanceTimersByTime(POLL_MS * 3) })
    expect(count('aliyun_idaas_status')).toBe(after)
  })

  it('取消 stops the sign-in and closes the popup', async () => {
    render(<IdaasCard />)
    fireEvent.click(await screen.findByTestId('idaas-browser'))
    fireEvent.click(within(await screen.findByTestId('idaas-login')).getByTestId('idaas-login-cancel'))
    await waitFor(() => expect(screen.queryByTestId('idaas-login')).toBeNull())
    expect(count('aliyun_idaas_cancel_login')).toBe(1)
  })

  it('a link that expired says so and offers 重新登录', async () => {
    render(<IdaasCard />)
    fireEvent.click(await screen.findByTestId('idaas-browser'))
    await screen.findByTestId('idaas-login')
    status = { ...status, login: { ...status.login!, state: 'expired' } }
    await act(async () => { vi.advanceTimersByTime(POLL_MS) })
    expect((await screen.findByTestId('idaas-login-failed')).textContent).toContain('登录链接过期了')
    fireEvent.click(screen.getByTestId('idaas-login-retry'))
    await waitFor(() => expect(count('aliyun_idaas_start_login')).toBe(2))
  })

  it('signed in: who, the role (换角色 with the current one picked), the credentials\' minutes; 退出登录 asks first', async () => {
    status = IN
    render(<IdaasCard />)
    expect((await screen.findByTestId('idaas-badge')).textContent).toBe('已连接 · 自动续期')
    expect(screen.getByTestId('idaas-user').textContent).toBe('登录的人Test Person')
    expect(screen.getByTestId('idaas-role').textContent).toBe('当前角色Alpha · Tmpl-A换角色')
    expect(screen.getByTestId('idaas-sts').textContent).toBe('临时凭据还有 42 分钟，到期前自动换新')
    fireEvent.click(screen.getByTestId('idaas-change-role'))
    const picker = await screen.findByTestId('idaas-roles')
    expect(within(picker).getByText('选一个角色')).toBeTruthy()
    const options = await within(picker).findAllByTestId('idaas-role-option')
    expect(options.map((one) => one.getAttribute('aria-checked'))).toEqual(['true', 'false'])
    fireEvent.click(within(picker).getByTestId('idaas-roles-later'))
    await waitFor(() => expect(screen.queryByTestId('idaas-roles')).toBeNull())
    expect(count('aliyun_idaas_select_role')).toBe(0)

    fireEvent.click(screen.getByTestId('idaas-sign-out'))
    expect(count('aliyun_idaas_sign_out')).toBe(0)
    expect(screen.getByRole('dialog', { name: '退出 IDaaS 登录？' })).toBeTruthy()
    fireEvent.click(screen.getByTestId('idaas-sign-out-confirm'))
    await waitFor(() => expect(screen.getByTestId('idaas-badge').textContent).toBe('未登录'))
    expect(count('aliyun_idaas_sign_out')).toBe(1)
  })

  it('修改 saves another IDaaS address', async () => {
    render(<IdaasCard />)
    fireEvent.click(await screen.findByTestId('idaas-domain-edit'))
    fireEvent.change(screen.getByTestId('idaas-domain-input'), { target: { value: ' other.example.test ' } })
    fireEvent.click(screen.getByTestId('idaas-domain-save'))
    await waitFor(() => expect(screen.getByTestId('idaas-domain-value').textContent).toBe('other.example.test'))
    expect(plainOf('aliyun_idaas_set_domain')).toEqual([{ domain: 'other.example.test' }])
  })

  it('masks an account id as the mock does', () => {
    expect(maskAccount('5754000000004793')).toBe('5754…4793')
    expect(maskAccount('1234')).toBe('1234')
  })
})

describe('SLS connection page (the owner\'s mock)', () => {
  const card = (onGoLogs?: () => void) => render(<SlsConnection settings={{ endpoint: 'ap-southeast-1.log.aliyuncs.com', region: 'ap-southeast-1' }} held={{ set: false } as never} onSettings={() => undefined} onChanged={() => undefined} onGoLogs={onGoLogs} testId="sls" />)

  it('signed in: 已连上, who (domain under it), the role (template · masked account), the credentials\' minutes; 去查日志', async () => {
    status = IN
    const go = vi.fn()
    card(go)
    await waitFor(() => expect(screen.getByTestId('sls-state').textContent).toBe('已连上，可以查日志'))
    expect(screen.getByTestId('sls-title').textContent).toBe('SLS 日志连接')
    expect(screen.getByTestId('sls-scene-ok')).toBeTruthy()
    expect(screen.queryByTestId('sls-scene-unknown')).toBeNull()
    expect(screen.getByTestId('sls-tile-idaas').getAttribute('aria-checked')).toBe('true')
    expect(screen.getByTestId('sls-tile-key').getAttribute('aria-checked')).toBe('false')
    expect(screen.getByTestId('sls-idaas-who').textContent).toBe(`登录的人Test Person${DOMAIN}`)
    expect(screen.getByTestId('sls-role').textContent).toBe('用的角色AlphaTmpl-A · 1111…3333')
    expect(screen.getByTestId('sls-idaas-sts').textContent).toBe('临时凭据42 分钟到期前自动换新')
    expect(screen.queryByTestId('sls-rows')).toBeNull()
    expect(screen.getByTestId('sls-endpoint-value').textContent).toBe('ap-southeast-1.log.aliyuncs.com')
    expect(screen.getByTestId('sls-same').textContent).toContain('和 设置 › 连接与凭据 里是同一份，改哪边都一样')
    fireEvent.click(screen.getByTestId('sls-go-logs'))
    expect(go).toHaveBeenCalledTimes(1)
  })

  it('a tile switches the way: AccessKey asks sls_set_auth_mode and shows the AccessKey with its warning; IDaaS switches back', async () => {
    status = IN
    card()
    fireEvent.click(await screen.findByTestId('sls-tile-key'))
    await waitFor(() => expect(screen.getByTestId('sls-rows')).toBeTruthy())
    expect(plainOf('sls_set_auth_mode')).toEqual([{ mode: 'access_key' }])
    expect(screen.getByTestId('sls-tile-key').getAttribute('aria-checked')).toBe('true')
    expect(screen.getByTestId('sls-key-warn').textContent).toBe('AccessKey 由阿里云账号管理员发放，停用或轮换后这里就连不上。能用 IDaaS 登录的话建议用上面的。')
    expect(screen.queryByTestId('sls-idaas')).toBeNull()
    // The chosen tile again does nothing; the other switches back.
    fireEvent.click(screen.getByTestId('sls-tile-key'))
    fireEvent.click(screen.getByTestId('sls-tile-idaas'))
    await waitFor(() => expect(screen.getByTestId('sls-idaas')).toBeTruthy())
    expect(plainOf('sls_set_auth_mode')).toEqual([{ mode: 'access_key' }, { mode: 'idaas' }])
  })

  it('IDaaS not signed in: 还没连上, a question mark, and both ways in on the card', async () => {
    card()
    await waitFor(() => expect(screen.getByTestId('sls-idaas-login')).toBeTruthy())
    expect(screen.getByTestId('sls-state').textContent).toBe('还没连上')
    expect(screen.getByTestId('sls-state-note').textContent).toBe('登录 IDaaS 后就能用')
    expect(screen.getByTestId('sls-scene-unknown')).toBeTruthy()
    expect(screen.getByTestId('sls-idaas-login').textContent).toContain('用公司 IDaaS 登录一次')
    expect(screen.getByTestId('sls-idaas-browser').textContent).toBe('用浏览器登录')
    fireEvent.click(screen.getByTestId('sls-idaas-browser'))
    expect(await screen.findByTestId('idaas-login')).toBeTruthy()
    expect(plainOf('aliyun_idaas_start_login')).toEqual([{ openBrowser: true }])
    fireEvent.click(screen.getByTestId('idaas-login-cancel'))
    await waitFor(() => expect(screen.queryByTestId('idaas-login')).toBeNull())
    fireEvent.click(screen.getByTestId('sls-idaas-copy-link'))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(LINK))
    expect(plainOf('aliyun_idaas_start_login')).toEqual([{ openBrowser: true }, { openBrowser: false }])
  })

  it('退出 IDaaS 登录 asks first, then signs out', async () => {
    status = IN
    card()
    fireEvent.click(await screen.findByTestId('sls-sign-out'))
    expect(count('aliyun_idaas_sign_out')).toBe(0)
    fireEvent.click(screen.getByTestId('sls-sign-out-confirm'))
    await waitFor(() => expect(screen.getByTestId('sls-idaas-login')).toBeTruthy())
    expect(count('aliyun_idaas_sign_out')).toBe(1)
  })

  it('换角色 opens the role picker', async () => {
    status = IN
    card()
    fireEvent.click(await screen.findByTestId('sls-change-role'))
    expect(await screen.findByTestId('idaas-roles')).toBeTruthy()
  })

  it('IDaaS: the log address is edited in place', async () => {
    status = IN
    const onSettings = vi.fn()
    tauri.answer = answer({ sls_settings_set: (args) => args.settings })
    render(<SlsConnection settings={{ endpoint: 'ap-southeast-1.log.aliyuncs.com', region: 'ap-southeast-1' }} held={{ set: false } as never} onSettings={onSettings} onChanged={() => undefined} testId="sls" />)
    fireEvent.click(await screen.findByTestId('sls-addr-edit'))
    fireEvent.change(screen.getByTestId('sls-addr-input'), { target: { value: ' cn-hongkong.log.aliyuncs.com ' } })
    fireEvent.click(screen.getByTestId('sls-addr-save'))
    await waitFor(() => expect(plainOf('sls_settings_set')).toEqual([{ settings: { endpoint: 'cn-hongkong.log.aliyuncs.com', region: 'cn-hongkong', defaultProject: null } }]))
    await waitFor(() => expect(onSettings).toHaveBeenCalledWith({ endpoint: 'cn-hongkong.log.aliyuncs.com', region: 'cn-hongkong', defaultProject: null }))
  })

  it('AccessKey chosen: the form still saves the key', async () => {
    status = { ...OUT, slsAuthMode: 'access_key' }
    tauri.answer = answer({ sls_settings_set: (args) => args.settings, sls_credential_set: () => ({ set: true }), sls_regions: () => [{ region: 'ap-southeast-1', endpoint: 'ap-southeast-1.log.aliyuncs.com', projects: 1 }] })
    card()
    fireEvent.click(await screen.findByTestId('sls-edit'))
    const form = screen.getByTestId('sls-form')
    expect(within(form).getByTestId('sls-key-warn')).toBeTruthy()
    fireEvent.change(within(form).getByTestId('sls-key-id'), { target: { value: 'LTAI-id' } })
    fireEvent.change(within(form).getByTestId('sls-key-secret'), { target: { value: 'the-secret' } })
    fireEvent.click(within(form).getByTestId('sls-save'))
    await waitFor(() => expect(plainOf('sls_credential_set')).toEqual([{ accessKeyId: 'LTAI-id', accessKeySecret: 'the-secret', securityToken: null, expectedEndpoint: 'ap-southeast-1.log.aliyuncs.com' }]))
  })

  it('without IDaaS in the build (Rust says nothing): AccessKey only, no tiles', async () => {
    tauri.answer = answer({ aliyun_idaas_status: () => undefined })
    card()
    await screen.findByTestId('sls-rows')
    expect(screen.queryByTestId('sls-mode')).toBeNull()
  })
})

describe('Ops › 日志 with IDaaS', () => {
  beforeEach(() => {
    deletePersistedValue(OPS_LOCAL_KEY)
    setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ system: 'sls', sls: { cases: [{ id: 'c1', name: 'Case', tabs: [{ id: 'ta', project: 'demo-prod-logs', logstore: 'payment-service-prod', query: 'level: ERROR' }], active: 'ta' }], caseId: 'c1' } }))
  })

  it('the top bar says the role; picking another switches to it and reads the projects again', async () => {
    status = IN
    render(<OpsModule active />)
    expect((await screen.findByTestId('sls-role-name')).textContent).toBe('角色：Alpha · Tmpl-A')
    const reads = count('sls_projects')
    fireEvent.click(screen.getByTestId('sls-role'))
    const options = await screen.findAllByTestId('sls-role-option')
    expect(options.map((one) => one.textContent)).toEqual(['Alpha · Tmpl-A', 'Beta · Tmpl-B'])
    fireEvent.click(options[1]!)
    await waitFor(() => expect(screen.getByTestId('sls-role-name').textContent).toBe('角色：Beta · Tmpl-B'))
    expect(plainOf('aliyun_idaas_select_role')).toEqual([{ arn: ROLES[1]!.arn }])
    await waitFor(() => expect(count('sls_projects')).toBe(reads + 1))
  })

  it('IDAAS_LOGIN_REQUIRED: the expired page, 重新登录 IDaaS opens the sign-in, and the search is kept', async () => {
    status = { ...OUT, user: { name: 'Test Person' } }
    let expired = true
    tauri.answer = answer({ sls_projects: () => { if (expired) throw opsError('IDAAS_LOGIN_REQUIRED'); return answer()('sls_projects', {}) } })
    render(<OpsModule active />)
    const page = await screen.findByTestId('sls-idaas-expired')
    expect(within(page).getByText('IDaaS 登录已过期')).toBeTruthy()
    // A problem, not an empty page: no penguin (RULES.md).
    expect(page.querySelector('img')).toBeNull()
    expect(within(page).getByText('重新登录一次就能继续查日志，你现在的搜索条件会保留。')).toBeTruthy()
    fireEvent.click(within(page).getByTestId('sls-idaas-relogin'))
    await screen.findByTestId('idaas-login')
    expect(plainOf('aliyun_idaas_start_login')).toEqual([{ openBrowser: true }])
    expired = false
    status = { ...IN, login: { ...status.login!, state: 'done' } }
    await act(async () => { vi.advanceTimersByTime(POLL_MS) })
    const picker = await screen.findByTestId('idaas-roles')
    await within(picker).findAllByTestId('idaas-role-option')
    fireEvent.click(within(picker).getByTestId('idaas-roles-use'))
    await waitFor(() => expect(screen.queryByTestId('sls-idaas-expired')).toBeNull())
    expect(((await screen.findByTestId('sls-query')) as HTMLTextAreaElement).value).toBe('level: ERROR')
  })
})

describe('an IDaaS problem in the middle of a search', () => {
  it('the error note offers 重新登录 IDaaS right there', async () => {
    render(<ProblemNote error={opsError('IDAAS_LOGIN_REQUIRED')} onRetry={vi.fn()} testId="sls-problem" />)
    const button = await screen.findByTestId('ops-idaas-relogin')
    expect(button.textContent).toBe('重新登录 IDaaS')
    expect(screen.queryByTestId('ops-fix-here')).toBeNull()
    fireEvent.click(button)
    await waitFor(() => expect(plainOf('aliyun_idaas_start_login')).toEqual([{ openBrowser: true }]))
    expect(await screen.findByTestId('idaas-login')).toBeTruthy()
  })

  it('no role chosen: the note offers 选一个角色', async () => {
    render(<ProblemNote error={opsError('IDAAS_ROLE_REQUIRED')} testId="sls-problem" />)
    fireEvent.click(await screen.findByTestId('ops-idaas-pick-role'))
    await waitFor(() => expect(count('aliyun_idaas_list_roles')).toBe(1))
  })

  it('other problems keep their own note', async () => {
    render(<ProblemNote error={opsError('TIMEOUT')} testId="sls-problem" />)
    await screen.findByTestId('sls-problem')
    expect(screen.queryByTestId('ops-idaas-relogin')).toBeNull()
  })
})

// Owner report 2026-12-09: roles listed, the role picked, and the logs page said the sign-in expired, forever. A
// refusal of the role's temporary key is said as that, with IDaaS's words, wherever it shows.
const REFUSED: OpsError = {
  code: 'IDAAS_EXCHANGE_REFUSED',
  message_zh: 'IDaaS 拒绝了「换临时钥匙」（角色 Alpha · Tmpl-A）：HTTP 401，IDaaS 说：invalid_token。重新登录多半没用。',
  message_en: 'IDaaS refused obtain credential (role Alpha · Tmpl-A): HTTP 401, IDaaS said: invalid_token. Signing in again is unlikely to help.',
  retryable: true,
}

describe('a role IDaaS will not give a temporary key for', () => {
  beforeEach(() => {
    deletePersistedValue(OPS_LOCAL_KEY)
    setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ system: 'sls', sls: { cases: [{ id: 'c1', name: 'Case', tabs: [{ id: 'ta', project: 'demo-prod-logs', logstore: 'payment-service-prod', query: 'level: ERROR' }], active: 'ta' }], caseId: 'c1' } }))
  })

  it('the logs page says why, in IDaaS\'s words, and offers another role and 重试, never the expired page', async () => {
    status = IN
    let refused = true
    tauri.answer = answer({ sls_projects: () => { if (refused) throw REFUSED; return answer()('sls_projects', {}) } })
    render(<OpsModule active />)
    const page = await screen.findByTestId('sls-idaas-refused')
    expect(screen.queryByTestId('sls-idaas-expired')).toBeNull()
    expect(within(page).getByText('这个角色现在用不了')).toBeTruthy()
    expect(page.querySelector('img')).toBeNull()
    expect(within(page).getByText(REFUSED.message_zh)).toBeTruthy()
    // 重试 reads again.
    const reads = count('sls_projects')
    fireEvent.click(within(page).getByTestId('sls-idaas-retry'))
    await waitFor(() => expect(count('sls_projects')).toBe(reads + 1))
    // 换一个角色 opens the picker; a role that works brings the logs back.
    fireEvent.click(within(await screen.findByTestId('sls-idaas-refused')).getByTestId('sls-idaas-other-role'))
    const picker = await screen.findByTestId('idaas-roles')
    const options = await within(picker).findAllByTestId('idaas-role-option')
    refused = false
    fireEvent.click(options[1]!)
    fireEvent.click(within(picker).getByTestId('idaas-roles-use'))
    await waitFor(() => expect(screen.queryByTestId('sls-idaas-refused')).toBeNull())
    expect(plainOf('aliyun_idaas_select_role')).toEqual([{ arn: ROLES[1]!.arn }])
    expect(((await screen.findByTestId('sls-query')) as HTMLTextAreaElement).value).toBe('level: ERROR')
  })

  it('every new refusal code gets the role page; IDAAS_LOGIN_REQUIRED keeps the expired one', async () => {
    for (const code of ['IDAAS_ROLE_NOT_AUTHORIZED', 'IDAAS_SCOPE_MISSING', 'IDAAS_SERVER_MISCONFIGURED', 'IDAAS_API_REFUSED', 'IDAAS_STS_REJECTED']) {
      resetOpsCache()
      status = IN
      tauri.answer = answer({ sls_projects: () => { throw { ...REFUSED, code } } })
      const view = render(<OpsModule active />)
      expect(await screen.findByTestId('sls-idaas-refused')).toBeTruthy()
      expect(screen.queryByTestId('sls-idaas-expired')).toBeNull()
      view.unmount()
    }
  })

  it('用这个角色 tries the role at once: a refusal keeps the picker open with the reason, another role can be picked', async () => {
    status = { ...IN, selectedRole: undefined }
    let release: () => void = () => undefined
    tauri.answer = answer({
      aliyun_idaas_select_role: (args) => {
        if (args.arn === ROLES[0]!.arn) throw REFUSED
        return new Promise((resolve) => { release = () => { status = { ...status, selectedRole: ROLES[1] }; resolve(null) } })
      },
    })
    render(<IdaasCard />)
    fireEvent.click(await screen.findByTestId('idaas-change-role'))
    const picker = await screen.findByTestId('idaas-roles')
    const options = await within(picker).findAllByTestId('idaas-role-option')
    fireEvent.click(options[0]!)
    fireEvent.click(within(picker).getByTestId('idaas-roles-use'))
    expect((await within(picker).findByTestId('idaas-roles-error')).textContent).toBe(REFUSED.message_zh)
    expect(screen.getByTestId('idaas-roles')).toBeTruthy()
    // Another role: the button says it is trying, then the picker closes.
    fireEvent.click(options[1]!)
    fireEvent.click(within(picker).getByTestId('idaas-roles-use'))
    await waitFor(() => expect(within(picker).getByTestId('idaas-roles-use').textContent).toBe('正在用这个角色换临时钥匙…'))
    expect(within(picker).queryByTestId('idaas-roles-error')).toBeNull()
    await act(async () => { release() })
    await waitFor(() => expect(screen.queryByTestId('idaas-roles')).toBeNull())
    expect(plainOf('aliyun_idaas_select_role')).toEqual([{ arn: ROLES[0]!.arn }, { arn: ROLES[1]!.arn }])
  })

  it('Settings says the last refusal in one line, and nothing once it is gone', async () => {
    status = { ...IN, lastExchangeError: { code: REFUSED.code, message_zh: REFUSED.message_zh, message_en: REFUSED.message_en, at: NOW_S - 60 } }
    const view = render(<IdaasCard />)
    const line = await screen.findByTestId('idaas-exchange-error')
    expect(line.textContent).toBe(`上次换钥匙${REFUSED.message_zh}`)
    expect(screen.getByTestId('idaas-badge').textContent).toBe('已连接 · 自动续期')
    view.unmount()
    resetIdaasForTests()
    status = IN
    render(<IdaasCard />)
    await screen.findByTestId('idaas-user')
    expect(screen.queryByTestId('idaas-exchange-error')).toBeNull()
  })

  it('a refusal in the middle of a search offers another role, not a new sign-in', async () => {
    render(<ProblemNote error={REFUSED} onRetry={vi.fn()} testId="sls-problem" />)
    const button = await screen.findByTestId('ops-idaas-other-role')
    expect(button.textContent).toBe('换一个角色')
    expect(screen.queryByTestId('ops-idaas-relogin')).toBeNull()
    fireEvent.click(button)
    await waitFor(() => expect(count('aliyun_idaas_list_roles')).toBe(1))
    expect(await screen.findByTestId('idaas-roles')).toBeTruthy()
  })
})

// Owner 12-09 14:27: the cloud account's registered IDaaS certificate fingerprint went stale. The sign-in and the role
// are fine; the admin needs the text Rust wrote (`details.forAdmin`), and 重试 works once they fixed it.
const FOR_ADMIN = {
  zh: 'Penguin：IDaaS「换临时钥匙」失败\n云账号：Alpha（UID 111122223333）\n角色：role-a\nIDaaS 原话：HTTP 401，[redacted] - code: 401, The https fingerprint of this discovery is invalid\nrequest id：6F1C2A3B-4D5E\n时间：2026-11-30 12:00:00 (UTC+8) / 2026-11-30 04:00:00 (UTC)\n处理：请在这个云账号的 RAM › SSO 管理 › OIDC 里，给 IDaaS 的 OIDC 提供商加上新的证书指纹（旧的先保留）。',
  en: 'Penguin: IDaaS obtain credential failed\nCloud account: Alpha (UID 111122223333)\nRole: role-a\nIDaaS said: HTTP 401, [redacted] - code: 401, The https fingerprint of this discovery is invalid\nRequest id: 6F1C2A3B-4D5E\nTime: 2026-11-30 12:00:00 (UTC+8) / 2026-11-30 04:00:00 (UTC)\nFix: in this cloud account\'s RAM › SSO › OIDC, add IDaaS\'s new certificate fingerprint to its OIDC provider (keep the old one).',
}
const FINGERPRINT: OpsError = {
  code: 'IDAAS_FEDERATION_FINGERPRINT',
  message_zh: 'IDaaS 拒绝了「换临时钥匙」（角色 Alpha · Tmpl-A）：HTTP 401，IDaaS 说：The https fingerprint of this discovery is invalid。登录仍然有效，角色也还在。需要管理员在这个云账号的 RAM › SSO 管理 › OIDC 里加上新的指纹（旧的先保留）。（request id：6F1C2A3B-4D5E）',
  message_en: 'IDaaS refused obtain credential (role Alpha · Tmpl-A): HTTP 401, IDaaS said: The https fingerprint of this discovery is invalid. The sign-in is still valid and the role is kept. (request id: 6F1C2A3B-4D5E)',
  retryable: false,
  details: { requestId: '6F1C2A3B-4D5E', forAdmin: FOR_ADMIN },
}

describe('a stale IDaaS certificate fingerprint', () => {
  beforeEach(() => {
    deletePersistedValue(OPS_LOCAL_KEY)
    setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ system: 'sls', sls: { cases: [{ id: 'c1', name: 'Case', tabs: [{ id: 'ta', project: 'demo-prod-logs', logstore: 'payment-service-prod', query: 'level: ERROR' }], active: 'ta' }], caseId: 'c1' } }))
  })

  it('the logs page says it, copies the text for the admin, and 重试 reloads only once it works, never a sign-in', async () => {
    status = IN
    let refused = true
    tauri.answer = answer({ sls_projects: () => { if (refused) throw FINGERPRINT; return answer()('sls_projects', {}) } })
    render(<OpsModule active />)
    const page = await screen.findByTestId('sls-idaas-refused')
    expect(screen.queryByTestId('sls-idaas-expired')).toBeNull()
    expect(within(page).getByText(FINGERPRINT.message_zh)).toBeTruthy()
    fireEvent.click(within(page).getByTestId('sls-idaas-copy-admin'))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(FOR_ADMIN.zh))
    expect(within(page).getByTestId('sls-idaas-copy-admin').textContent).toBe('复制给管理员')
    // 重试 refused again: one more read, the same page.
    const reads = count('sls_projects')
    fireEvent.click(within(page).getByTestId('sls-idaas-retry'))
    await waitFor(() => expect(count('sls_projects')).toBe(reads + 1))
    expect(await screen.findByTestId('sls-idaas-refused')).toBeTruthy()
    // 重试 once the admin fixed it: the logs come back with the same search.
    refused = false
    fireEvent.click(within(await screen.findByTestId('sls-idaas-refused')).getByTestId('sls-idaas-retry'))
    expect(((await screen.findByTestId('sls-query')) as HTMLTextAreaElement).value).toBe('level: ERROR')
    expect(screen.queryByTestId('sls-idaas-refused')).toBeNull()
    expect(count('aliyun_idaas_start_login')).toBe(0)
  })

  it('the role picker keeps the reason with 复制给管理员 and 重试; a 重试 that works closes it', async () => {
    status = { ...IN, selectedRole: undefined }
    let refused = true
    tauri.answer = answer({ aliyun_idaas_select_role: (args) => { if (refused) throw FINGERPRINT; return answer()('aliyun_idaas_select_role', args) } })
    render(<IdaasCard />)
    fireEvent.click(await screen.findByTestId('idaas-change-role'))
    const picker = await screen.findByTestId('idaas-roles')
    fireEvent.click((await within(picker).findAllByTestId('idaas-role-option'))[0]!)
    fireEvent.click(within(picker).getByTestId('idaas-roles-use'))
    expect((await within(picker).findByTestId('idaas-roles-error')).textContent).toBe(FINGERPRINT.message_zh)
    fireEvent.click(within(picker).getByTestId('idaas-roles-copy-admin'))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(FOR_ADMIN.zh))
    // 重试 refused again: still open, with the reason.
    fireEvent.click(within(picker).getByTestId('idaas-roles-retry'))
    await waitFor(() => expect(count('aliyun_idaas_select_role')).toBe(2))
    const again = await within(picker).findByTestId('idaas-roles-retry')
    expect(within(picker).getByTestId('idaas-roles-error').textContent).toBe(FINGERPRINT.message_zh)
    refused = false
    fireEvent.click(again)
    await waitFor(() => expect(screen.queryByTestId('idaas-roles')).toBeNull())
    expect(plainOf('aliyun_idaas_select_role')).toEqual([{ arn: ROLES[0]!.arn }, { arn: ROLES[0]!.arn }, { arn: ROLES[0]!.arn }])
  })

  it('a refusal in the middle of a search also copies the text for the admin', async () => {
    render(<ProblemNote error={FINGERPRINT} onRetry={vi.fn()} testId="sls-problem" />)
    fireEvent.click(await screen.findByTestId('ops-idaas-copy-admin'))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(FOR_ADMIN.zh))
    expect(screen.queryByTestId('ops-idaas-relogin')).toBeNull()
  })

  it('a refusal without a text for the admin offers no copy; English copies the English text', async () => {
    const view = render(<AdminCopy error={{ ...FINGERPRINT, details: undefined }} testId="copy" />)
    expect(screen.queryByTestId('copy')).toBeNull()
    view.unmount()
    setLanguage('en', { remember: false })
    render(<AdminCopy error={FINGERPRINT} testId="copy" />)
    expect(screen.getByTestId('copy').textContent).toBe('Copy for admin')
    fireEvent.click(screen.getByTestId('copy'))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(FOR_ADMIN.en))
  })
})
