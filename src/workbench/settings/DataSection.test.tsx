// Settings › 数据与缓存: export asks first and lets Rust write the file; import shows what the file holds, asks once
// more, and offers 撤销导入. Rust and the native dialogs are stand-ins here.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

type Args = Record<string, unknown>
const ipc = vi.hoisted(() => ({ calls: [] as Array<[string, Args]>, handlers: new Map<string, (args: Args) => unknown>() }))
// CodeMirror needs a real layout; a plain box with the same value/onChange stands in.
vi.mock('@/components/ui/json-editor', () => ({
  JsonEditor: (props: { value: string; onChange(text: string): void }) => <textarea value={props.value} onChange={(event) => props.onChange(event.target.value)} />,
}))
const dialog = vi.hoisted(() => ({ save: vi.fn(async (): Promise<string | null> => null), open: vi.fn(async (): Promise<string | null> => null) }))
vi.mock('@tauri-apps/api/core', () => ({
  isTauri: () => false,
  invoke: vi.fn(async (cmd: string, args: Args = {}) => {
    ipc.calls.push([cmd, args])
    const handler = ipc.handlers.get(cmd)
    if (handler) return handler(args)
    if (cmd === 'db_list_app_values') return {}
    if (cmd.startsWith('db_list_')) return []
    if (cmd.startsWith('db_')) return null
    throw new Error(`no stand-in for ${cmd}`)
  }),
}))
vi.mock('@tauri-apps/plugin-dialog', () => dialog)
vi.mock('@tauri-apps/api/app', () => ({ getVersion: vi.fn(async () => '9.9.9') }))

import { DataSection, tidyJson } from './sections/GeneralSections'
import { setLanguage } from '../lib/i18n'

const commands = () => ipc.calls.map(([cmd]) => cmd).filter((cmd) => cmd.startsWith('settings_'))

beforeEach(() => {
  ipc.calls.length = 0
  ipc.handlers.clear()
  ipc.handlers.set('settings_import_backup_latest', () => null)
  dialog.save.mockReset().mockResolvedValue(null)
  dialog.open.mockReset().mockResolvedValue(null)
  sessionStorage.clear()
})

describe('Settings › 数据与缓存', () => {
  it('export warns about plain-text passwords before the save dialog, and Rust writes the chosen file', async () => {
    ipc.handlers.set('settings_export_all', () => ({ sites: 1 }))
    render(<DataSection />)
    fireEvent.click(screen.getByRole('button', { name: 'Export all settings…' }))
    expect(screen.getByTestId('settings-export-confirm').textContent).toContain('passwords and tokens you ticked, in plain text')
    expect(commands()).not.toContain('settings_export_all')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Understood, choose where to save' })) })
    // Rust opens the save dialog itself: the page suggests a name, never a path.
    expect(ipc.calls.find(([cmd]) => cmd === 'settings_export_all')).toEqual(['settings_export_all', { defaultName: expect.stringMatching(/^penguin-全部设置-含密码-\d{4}-\d{2}-\d{2}\.json$/), leftOut: [] }])
    expect(dialog.save).not.toHaveBeenCalled()
  })

  it('copies the settings as JSON, shows them, and pastes JSON back into the same preview and import', async () => {
    ipc.handlers.set('settings_export_text', () => ({ counts: { sites: 1 }, text: '{"kind":"penguin-settings"}' }))
    const write = vi.fn(async () => undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: write } })
    render(<DataSection />)
    fireEvent.click(screen.getByRole('button', { name: 'Export all settings…' }))
    await act(async () => { fireEvent.click(screen.getByTestId('settings-export-copy')) })
    expect(ipc.calls.find(([cmd]) => cmd === 'settings_export_text')).toEqual(['settings_export_text', { leftOut: [] }])
    expect(write).toHaveBeenCalledWith('{"kind":"penguin-settings"}')
    expect(screen.getByTestId('settings-export-json').textContent).toContain('"kind":"penguin-settings"')
    ipc.handlers.set('settings_import_preview_text', () => ({ version: 3, exportedAt: null, appVersion: null, counts: { sites: 1 }, aiLoosened: [], aiAllows: [], digest: 'pasted' }))
    ipc.handlers.set('settings_import_apply', () => ({ counts: { sites: 1 }, warnings: [], backupId: '1' }))
    const reload = vi.fn()
    Object.defineProperty(window, 'location', { configurable: true, value: { ...window.location, reload } })
    fireEvent.click(screen.getByTestId('settings-import-paste'))
    const box = within(screen.getByTestId('settings-import-paste-panel')).getByRole('textbox')
    fireEvent.paste(box)
    fireEvent.change(box, { target: { value: ' {"kind":"penguin-settings"} ' } })
    expect(box).toHaveValue('{\n  "kind": "penguin-settings"\n}')
    await act(async () => { fireEvent.click(screen.getByTestId('settings-import-paste-check')) })
    expect(ipc.calls.find(([cmd]) => cmd === 'settings_import_preview_text')).toEqual(['settings_import_preview_text', { text: '{\n  "kind": "penguin-settings"\n}' }])
    expect(screen.getByTestId('settings-import-preview').textContent).toContain('Sites1')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Import' })) })
    expect(ipc.calls.find(([cmd]) => cmd === 'settings_import_apply')).toEqual(['settings_import_apply', { digest: 'pasted', picks: null }])
    expect(reload).toHaveBeenCalled()
  })

  it('the export checklist starts with everything ticked; what the owner unticks is left out of the file', async () => {
    ipc.handlers.set('settings_export_all', () => ({ sites: 1 }))
    setLanguage('zh')
    try {
      render(<DataSection />)
      fireEvent.click(screen.getByRole('button', { name: '导出全部设置…' }))
      const list = screen.getByTestId('settings-export-choices')
      const labels = within(list).getAllByRole('checkbox').map((box) => box.closest('label')?.textContent)
      expect(labels).toEqual(['站点与环境', 'Client', 'REST', 'Broker / Pulsar', 'AI 权限', '网络检查', 'Vault', 'Argo CD', 'Jenkins', 'Grafana', 'SLS（阿里云日志）', '平台令牌', 'Pulsar 令牌', 'REST 密钥', '请求签名', 'Client 环境变量和默认请求头里的密码、令牌（包括默认请求头里手动填的 Cookie）'])
      expect(within(list).getAllByRole('checkbox').every((box) => (box as HTMLInputElement).checked)).toBe(true)
      const choice = (id: string) => screen.getByTestId(`settings-export-choice-${id}`) as HTMLInputElement
      // Vault, Argo CD, Jenkins and the platform go out with 站点与环境 (the Jenkins and platform addresses are in it): locked with it.
      fireEvent.click(choice('sites'))
      for (const id of ['vault', 'argocd', 'jenkins', 'grafana', 'sls', 'platform']) expect(choice(id).disabled).toBe(true)
      expect(choice('jenkins').closest('label')?.textContent).toContain('站点与环境 没勾，这项也不会导出')
      fireEvent.click(choice('sites'))
      fireEvent.click(choice('jenkins'))
      fireEvent.click(choice('ai'))
      // An area unticked takes its own credential with it: shown unticked and locked, and said why.
      fireEvent.click(choice('broker'))
      expect(choice('pulsarTokens').checked).toBe(false)
      expect(choice('pulsarTokens').disabled).toBe(true)
      expect(choice('pulsarTokens').closest('label')?.textContent).toContain('Broker / Pulsar 没勾，这项也不会导出')
      // Ticked again: so is its credential (it was never unticked itself).
      fireEvent.click(choice('broker'))
      expect(choice('pulsarTokens').checked).toBe(true)
      fireEvent.click(choice('signingKeys'))
      // Client credentials (finding 2): their own tick, locked with the Client area.
      fireEvent.click(choice('client'))
      expect(choice('clientSecrets').disabled).toBe(true)
      fireEvent.click(choice('client'))
      fireEvent.click(choice('clientSecrets'))
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: '知道了，选择保存位置' })) })
      expect(ipc.calls.find(([cmd]) => cmd === 'settings_export_all')?.[1].leftOut).toEqual(['jenkins', 'ai', 'signingKeys', 'clientSecrets'])
      // Opened again: everything ticked again.
      fireEvent.click(screen.getByRole('button', { name: '导出全部设置…' }))
      expect(within(screen.getByTestId('settings-export-choices')).getAllByRole('checkbox').every((box) => (box as HTMLInputElement).checked)).toBe(true)
    } finally { setLanguage('en') }
  })

  it('with nothing ticked there is nothing to export: the button waits and says why', () => {
    render(<DataSection />)
    fireEvent.click(screen.getByRole('button', { name: 'Export all settings…' }))
    for (const id of ['sites', 'client', 'rest', 'broker', 'ai']) fireEvent.click(screen.getByTestId(`settings-export-choice-${id}`))
    // Vault, Argo CD and Jenkins went out with the sites: no credential goes out on its own.
    for (const id of ['vault', 'argocd', 'jenkins']) expect((screen.getByTestId(`settings-export-choice-${id}`) as HTMLInputElement).disabled).toBe(true)
    expect(screen.queryByTestId('settings-export-nothing')).toBeNull()
    fireEvent.click(screen.getByTestId('settings-export-choice-sase'))
    expect(screen.getByTestId('settings-export-nothing').textContent).toBe('Tick at least one item to export.')
    expect((screen.getByRole('button', { name: 'Understood, choose where to save' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('a closed save dialog writes nothing', async () => {
    ipc.handlers.set('settings_export_all', () => null)
    render(<DataSection />)
    fireEvent.click(screen.getByRole('button', { name: 'Export all settings…' }))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Understood, choose where to save' })) })
    expect(screen.queryByText('Exported.')).toBeNull()
  })

  it('compares each thing with this computer, takes the side clicked and sends every pick with the import', async () => {
    const items = [
      { id: 'env:CP/QAT', area: 'sites', label: 'CP · QAT', state: 'differs', here: [{ key: 'vaultUrl', text: 'http://vault2.example' }, { key: 'vault.secret', text: 'hvs.same' }], file: [{ key: 'vaultUrl', text: 'http://vault.example' }, { key: 'vault.secret', text: 'hvs.same' }] },
      { id: 'env:CP/UAT', area: 'sites', label: 'CP · UAT', state: 'onlyHere', here: [{ key: 'vaultUrl', text: 'http://uat.example' }], file: null },
      { id: 'headers:grpc-web', area: 'client', label: 'grpc-web', state: 'same', here: [], file: [] },
    ]
    ipc.handlers.set('settings_import_preview', () => ({ version: 3, exportedAt: null, appVersion: null, counts: { sites: 1 }, local: { sites: 1 }, aiLoosened: [], aiAllows: [], sase: null, digest: 'cmp', items }))
    ipc.handlers.set('settings_import_apply', () => ({ counts: { sites: 1 }, warnings: [], backupId: 'b' }))
    Object.defineProperty(window, 'location', { configurable: true, value: { ...window.location, reload: vi.fn() } })
    render(<DataSection />)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Choose file…' })) })
    const summary = () => screen.getByTestId('settings-import-summary').textContent
    // Not picked: the file's for what differs, this computer's for what only it has. Same ones are hidden at first.
    expect(screen.getByTestId('cmp-file-env:CP/QAT').getAttribute('aria-checked')).toBe('true')
    expect(screen.getByTestId('cmp-here-env:CP/UAT').getAttribute('aria-checked')).toBe('true')
    expect(screen.queryByTestId('cmp-same-headers:grpc-web')).toBeNull()
    expect(summary()).toContain('Change 1')
    expect(summary()).toContain('Keep here 1')
    // The address that differs is marked; the token both sides share is not.
    expect(screen.getByTestId('cmp-file-env:CP/QAT').textContent).toContain('Vault address')
    fireEvent.click(screen.getByTestId('cmp-here-env:CP/QAT'))
    fireEvent.click(screen.getByTestId('cmp-file-env:CP/UAT'))
    expect(summary()).toContain('Remove 1')
    expect(summary()).toContain('Keep here 1')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Import' })) })
    expect(ipc.calls.find(([cmd]) => cmd === 'settings_import_apply')).toEqual(['settings_import_apply', { digest: 'cmp', picks: { 'env:CP/QAT': 'here', 'env:CP/UAT': 'file' } }])
  })

  it('an import identical to this computer has nothing to import', async () => {
    const items = [{ id: 'env:CP/QAT', area: 'sites', label: 'CP · QAT', state: 'same', here: [], file: [] }]
    ipc.handlers.set('settings_import_preview', () => ({ version: 3, exportedAt: null, appVersion: null, counts: { sites: 1 }, local: { sites: 1 }, aiLoosened: [], aiAllows: [], sase: null, digest: 'same', items }))
    render(<DataSection />)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Choose file…' })) })
    expect(screen.getByTestId('settings-import-summary').textContent).toContain('nothing to import')
    expect((screen.getByRole('button', { name: 'Import' }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByTestId('cmp-same-env:CP/QAT')).toBeTruthy()
  })

  it('import shows the counts and the AI allows, replaces only after the final confirm, then reloads at once and shows the result after', async () => {
    ipc.handlers.set('settings_import_preview', () => ({ version: 3, exportedAt: 1_700_000_000_000, appVersion: '1.16.0', counts: { sites: 2, brokerConnections: 1 }, aiLoosened: [], aiAllows: [{ module: 'vault', op: 'destroy', site: 'CP', env: 'QAT' }, { module: 'vault', op: 'list', site: '', env: '' }], digest: 'abc123' }))
    const applied = { counts: { sites: 2, brokerConnections: 1 }, warnings: [{ kind: 'aiUnknownOp', module: 'x', op: 'y' }], backupId: '1700000000123' }
    ipc.handlers.set('settings_import_apply', () => applied)
    const reload = vi.fn()
    Object.defineProperty(window, 'location', { configurable: true, value: { ...window.location, reload } })
    const view = render(<DataSection />)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Choose file…' })) })
    const preview = screen.getByTestId('settings-import-preview')
    expect(preview.textContent).toContain('Sites2')
    expect(preview.textContent).toContain('Pulsar connections1')
    // In the words AI permissions uses, with where: never the operation's id.
    const allows = screen.getByTestId('settings-import-ai-allows').textContent
    expect(allows).toContain('after importing, the AI can run them without asking:Vault · Destroy permanently · site CP · environment QATCannot be undone')
    expect(allows).toContain('· every site and environment')
    expect(allows).not.toContain('vault.destroy')
    expect(preview.textContent).toContain('Importing replaces the settings listed above; everything else stays as it is (backed up automatically, can be undone)')
    expect(commands()).not.toContain('settings_import_apply')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Import' })) })
    expect(ipc.calls.find(([cmd]) => cmd === 'settings_import_apply')).toEqual(['settings_import_apply', { digest: 'abc123', picks: null }])
    // Rust picked the file in its own dialog: no path ever leaves the page.
    expect(ipc.calls.find(([cmd]) => cmd === 'settings_import_preview')).toEqual(['settings_import_preview', {}])
    expect(dialog.open).not.toHaveBeenCalled()
    expect(reload).toHaveBeenCalled()
    // After the reload: the result once, in words.
    view.unmount()
    render(<DataSection />)
    // An operation this Penguin has no name for keeps its id.
    expect(screen.getByTestId('settings-import-result').textContent).toContain('AI permission “x.y”: this Penguin has no such operation, so it was left out')
    // The file lands in the other Penguin once (the scene plays it, the far computer turns green), then the scene is
    // still again. No penguin picture in the scene (RULES.md: mascot only twice).
    expect(screen.getByTestId('settings-import-landing')).toBeTruthy()
    expect(screen.getByTestId('settings-data-there').className).toContain('text-[var(--pg-ok)]')
    expect(screen.getByTestId('settings-data-scene').querySelector('img')).toBeNull()
    await act(async () => { await new Promise((done) => setTimeout(done, 2700)) })
    expect(screen.queryByTestId('settings-import-landing')).toBeNull()
    // Another file can be picked at once; picking clears the old result.
    ipc.handlers.set('settings_import_preview', () => null)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Choose file…' })) })
    expect(screen.queryByTestId('settings-import-result')).toBeNull()
    cleanup()
    render(<DataSection />)
    expect(screen.queryByTestId('settings-import-result')).toBeNull()
  })

  it('the preview says how the file changes the network check\'s extra addresses, and nothing about ranges', async () => {
    ipc.handlers.set('settings_import_preview', () => ({ version: 3, exportedAt: null, appVersion: null, counts: { saseConfig: 1 }, aiLoosened: [], aiAllows: [], sase: { targetsAdded: ['more.example:443'], targetsRemoved: [] }, digest: 'd' }))
    setLanguage('zh')
    try {
      render(<DataSection />)
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: '选择文件…' })) })
      const note = screen.getByTestId('settings-import-sase').textContent
      expect(note).toContain('导入后，网络检查会这样改变：')
      expect(note).toContain('新增的检查地址：more.example:443')
      expect(note).not.toContain('去掉的检查地址')
      expect(note).not.toMatch(/SASE|范围/)
      expect(screen.queryByTestId('settings-import-sase-wide')).toBeNull()
    } finally { setLanguage('en') }
  })

  it('a file that leaves the network check as it is (an old file whose ranges are ignored) says nothing about it', async () => {
    ipc.handlers.set('settings_import_preview', () => ({ version: 3, exportedAt: null, appVersion: null, counts: { sites: 1 }, aiLoosened: [], aiAllows: [], sase: null, digest: 'd' }))
    render(<DataSection />)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Choose file…' })) })
    expect(screen.getByTestId('settings-import-preview')).toBeTruthy()
    expect(screen.queryByTestId('settings-import-sase')).toBeNull()
  })

  it('an older file with bots says once, before and after, that its bots and alert push settings are skipped', async () => {
    ipc.handlers.set('settings_import_preview', () => ({ version: 3, exportedAt: null, appVersion: null, counts: { sites: 1 }, local: { sites: 1 }, aiLoosened: [], aiAllows: [], sase: null, botsIgnored: true, digest: 'd', items: [] }))
    setLanguage('zh')
    try {
      const view = render(<DataSection />)
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: '选择文件…' })) })
      const note = '这个文件里的机器人和告警推送设置已经不用了，导入时跳过，这台电脑上原来保存的也不会改动。'
      expect(screen.getByTestId('settings-import-bots-ignored').textContent).toBe(note)
      view.unmount()
      sessionStorage.setItem('penguin.settings-import-result', JSON.stringify({ counts: { sites: 1 }, warnings: [{ kind: 'botsIgnored' }], backupId: '1' }))
      render(<DataSection />)
      expect(screen.getByTestId('settings-import-result').textContent).toContain(note)
    } finally { setLanguage('en') }
  })

  it('a file without bots says nothing about them', async () => {
    ipc.handlers.set('settings_import_preview', () => ({ version: 3, exportedAt: null, appVersion: null, counts: { sites: 1 }, local: { sites: 1 }, aiLoosened: [], aiAllows: [], sase: null, botsIgnored: false, digest: 'd', items: [] }))
    render(<DataSection />)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Choose file…' })) })
    expect(screen.getByTestId('settings-import-preview')).toBeTruthy()
    expect(screen.queryByTestId('settings-import-bots-ignored')).toBeNull()
  })

  it('promises undo only as long as the backup lasts, not “any time”', () => {
    setLanguage('zh')
    try {
      render(<DataSection />)
      const help = screen.getByTestId('settings-data').textContent
      expect(help).toContain('7 天内、且没有改过凭据时可以撤销')
      expect(help).not.toContain('随时')
    } finally { setLanguage('en') }
  })

  it('says import warnings in Chinese', async () => {
    sessionStorage.setItem('penguin.settings-import-result', JSON.stringify({ counts: {}, warnings: [{ kind: 'bindingFailed', connection: 'c1', site: 'CP', env: 'QAT' }, { kind: 'addressKept', system: 'vault', site: 'CP', env: 'QAT' }, { kind: 'addressKept', system: 'client', site: 'CP', env: 'UAT' }, { kind: 'aiRejected', module: 'vault', op: 'copy_to_keychain', site: 'CP', env: '' }, { kind: 'slsLogstoresLeft', site: 'CP', env: 'QAT', left: 2 }], backupId: '1' }))
    setLanguage('zh')
    try {
      render(<DataSection />)
      expect(screen.getByTestId('settings-import-result').textContent).toContain('导入时有这些需要注意：Pulsar 连接 c1 没能绑定到 CP QAT，已跳过')
      expect(screen.getByTestId('settings-import-result').textContent).toContain('文件里 CP QAT 的 Vault 地址和这里的不同，保留了这里的地址')
      expect(screen.getByTestId('settings-import-result').textContent).toContain('文件里 CP UAT 的 Client 地址和这里的不同，保留了这里的地址')
      expect(screen.getByTestId('settings-import-result').textContent).toContain('AI 权限「Vault · 从 Vault 复制密钥到 Penguin」（站点 CP 的所有环境）不能这样设置，已跳过')
      expect(screen.getByTestId('settings-import-result').textContent).toContain('CP QAT 的 SLS 日志最多 50 个，文件里还有 2 个没有加进来')
    } finally { setLanguage('en') }
  })

  it('names the AI operations a file would allow in Chinese, with where', async () => {
    ipc.handlers.set('settings_import_preview', () => ({ version: 3, exportedAt: null, appVersion: null, counts: {}, aiLoosened: [], aiAllows: [{ module: 'vault', op: 'destroy', site: 'CP', env: 'QAT' }], digest: 'd' }))
    setLanguage('zh')
    try {
      render(<DataSection />)
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: '选择文件…' })) })
      expect(screen.getByTestId('settings-import-ai-allows').textContent).toContain('Vault · 永久销毁 · 站点 CP · 环境 QAT无法恢复')
      expect(screen.queryByTestId('settings-import-ai-loosened')).toBeNull()
    } finally { setLanguage('en') }
  })

  it('names an allow for reading Vault values in a file, with what it means', async () => {
    ipc.handlers.set('settings_import_preview', () => ({ version: 3, exportedAt: null, appVersion: null, counts: {}, aiLoosened: [], aiAllows: [{ module: 'vault', op: 'reveal_values', site: '', env: '' }], digest: 'd' }))
    setLanguage('zh')
    try {
      render(<DataSection />)
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: '选择文件…' })) })
      expect(screen.getByTestId('settings-import-ai-allows').textContent).toContain('Vault · 读取密钥的值 · 所有站点和环境AI 会看到这些值')
    } finally { setLanguage('en') }
  })

  it('names every other loosening of the AI limits, and what dropping the owner’s 禁止 on reading Vault values lets through', async () => {
    ipc.handlers.set('settings_import_preview', () => ({ version: 3, exportedAt: null, appVersion: null, counts: { aiPermissions: 2 }, aiAllows: [], aiLoosened: [
      { module: 'vault', op: 'destroy', site: '', env: '', now: 'deny', after: 'ask', denyDropped: false },
      { module: 'vault', op: 'read_value', site: 'CP', env: 'QAT', now: 'deny', after: 'deny', denyDropped: true },
    ], digest: 'd' }))
    setLanguage('zh')
    try {
      render(<DataSection />)
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: '选择文件…' })) })
      const loosened = screen.getByTestId('settings-import-ai-loosened')
      expect(loosened.textContent).toContain('导入后，AI 在这些地方的限制会放宽')
      expect(within(loosened).getAllByRole('listitem').map((item) => item.textContent)).toEqual([
        'Vault · 永久销毁 · 所有站点和环境现在是“禁止”，导入后是“先问我”',
        'Vault · 读取键名和版本 · 站点 CP · 环境 QAT现在是“禁止”，导入后是“禁止”你自己设的“禁止”会被去掉去掉后，AI 又可以请求把这里 Vault 里的值复制进 Penguin',
      ])
      expect(screen.queryByTestId('settings-import-ai-allows')).toBeNull()
    } finally { setLanguage('en') }
  })

  it('while an import runs, neither an undo nor an export can start, and choosing a file closes an open undo confirm', async () => {
    ipc.handlers.set('settings_import_backup_latest', () => ({ id: '1', at: 1_700_000_000_123 }))
    ipc.handlers.set('settings_import_preview', () => ({ version: 3, exportedAt: null, appVersion: null, counts: { sites: 1 }, aiLoosened: [], aiAllows: [], digest: 'd' }))
    let finish: (() => void) | undefined
    ipc.handlers.set('settings_import_apply', () => new Promise((resolve) => { finish = () => resolve({ counts: {}, warnings: [], backupId: '2' }) }))
    Object.defineProperty(window, 'location', { configurable: true, value: { ...window.location, reload: vi.fn() } })
    render(<DataSection />)
    await waitFor(() => expect(screen.getByTestId('settings-import-undo')).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: 'Undo import' }))
    expect(screen.getByTestId('settings-undo-confirm')).toBeTruthy()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Choose file…' })) })
    expect(screen.queryByTestId('settings-undo-confirm')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Export all settings…' }))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Import' })) })
    expect(finish).toBeDefined()
    expect((screen.getByRole('button', { name: 'Understood, choose where to save' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(within(screen.getByTestId('settings-export-confirm')).getByRole('button', { name: 'Cancel' }))
    expect((screen.getByRole('button', { name: 'Export all settings…' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'Undo import' }) as HTMLButtonElement).disabled).toBe(true)
    expect(commands()).not.toContain('settings_import_undo')
    await act(async () => { finish!() })
  })

  it('an undo under way closes its confirm, and its trigger waits', async () => {
    ipc.handlers.set('settings_import_backup_latest', () => ({ id: '1', at: 1_700_000_000_123 }))
    let finish: (() => void) | undefined
    ipc.handlers.set('settings_import_undo', () => new Promise((resolve) => { finish = () => resolve({ counts: {}, warnings: [], backupId: null }) }))
    Object.defineProperty(window, 'location', { configurable: true, value: { ...window.location, reload: vi.fn() } })
    render(<DataSection />)
    await waitFor(() => expect(screen.getByTestId('settings-import-undo')).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: 'Undo import' }))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Yes, undo' })) })
    // One undo under way: the confirm closed, and its trigger waits.
    expect(screen.queryByRole('button', { name: 'Yes, undo' })).toBeNull()
    expect((screen.getByRole('button', { name: 'Undoing…' }) as HTMLButtonElement).disabled).toBe(true)
    await act(async () => { finish!() })
  })

  it('an undo whose backup is gone says so plainly, and 撤销导入 is offered no more', async () => {
    ipc.handlers.set('settings_import_backup_latest', () => ({ id: '1', at: 1_700_000_000_123 }))
    ipc.handlers.set('settings_import_undo', () => { throw new Error('UNDO_GONE: that backup is no longer there') })
    render(<DataSection />)
    await waitFor(() => expect(screen.getByTestId('settings-import-undo')).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: 'Undo import' }))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Yes, undo' })) })
    expect(screen.getByTestId('settings-error').textContent).toContain('That backup is no longer there (a credential changed, or it is more than 7 days old)')
    expect(screen.queryByTestId('settings-import-undo')).toBeNull()
  })

  it('a file from a newer Penguin is refused in one sentence, and nothing is imported', async () => {
    ipc.handlers.set('settings_import_preview', () => { throw new Error('NEWER_VERSION: format v4') })
    render(<DataSection />)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Choose file…' })) })
    expect(screen.getByTestId('settings-error').textContent).toContain('This file comes from a newer Penguin')
    expect(commands()).not.toContain('settings_import_apply')
  })

  it('undo asks first, then puts the backup back and reloads; afterwards it is offered no more', async () => {
    let latest: unknown = { id: '1700000000123', at: 1_700_000_000_123 }
    ipc.handlers.set('settings_import_backup_latest', () => latest)
    ipc.handlers.set('settings_import_undo', () => { latest = null; return { counts: {}, warnings: [{ kind: 'aiRejected', module: 'vault', op: 'destroy', site: 'CP', env: 'QAT' }], backupId: null } })
    const reload = vi.fn()
    Object.defineProperty(window, 'location', { configurable: true, value: { ...window.location, reload } })
    const view = render(<DataSection />)
    await waitFor(() => expect(screen.getByTestId('settings-import-undo')).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: 'Undo import' }))
    expect(screen.getByTestId('settings-undo-confirm').textContent).toContain('Undo replaces all your settings with the backup from')
    expect(commands()).not.toContain('settings_import_undo')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Yes, undo' })) })
    expect(ipc.calls.find(([cmd]) => cmd === 'settings_import_undo')).toEqual(['settings_import_undo', { backupId: '1700000000123' }])
    expect(reload).toHaveBeenCalled()
    view.unmount()
    render(<DataSection />)
    await act(async () => {})
    expect(screen.queryByTestId('settings-import-undo')).toBeNull()
    // After the reload it says the undo happened, and what it left out.
    const result = screen.getByTestId('settings-import-result').textContent
    expect(result).toContain('Import undone')
    expect(result).toContain('AI permission “Vault · Destroy permanently” (site CP · environment QAT) cannot be set like that')
  })

  it('a failed undo says the settings are as they were before the undo, not before the import', async () => {
    ipc.handlers.set('settings_import_backup_latest', () => ({ id: '1', at: 1_700_000_000_123 }))
    ipc.handlers.set('settings_import_undo', () => { throw new Error('IMPORT_FAILED_RESTORED: disk full') })
    render(<DataSection />)
    await waitFor(() => expect(screen.getByTestId('settings-import-undo')).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: 'Undo import' }))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Yes, undo' })) })
    expect(screen.getByTestId('settings-error').textContent).toContain('The undo did not finish. Your settings are as they were before it.')
  })

  it('an import whose backup could not be put back reloads every page, then says so plainly', async () => {
    ipc.handlers.set('settings_import_preview', () => ({ version: 3, exportedAt: null, appVersion: null, counts: { sites: 1 }, aiLoosened: [], aiAllows: [], digest: 'd' }))
    ipc.handlers.set('settings_import_apply', () => { throw new Error('IMPORT_FAILED: x; putting the backup back failed too (y); backup pre-import-1 is in /b') })
    const reload = vi.fn()
    Object.defineProperty(window, 'location', { configurable: true, value: { ...window.location, reload } })
    const view = render(<DataSection />)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Choose file…' })) })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Import' })) })
    // The database is half-imported: the pages must read it again before anything writes over it.
    expect(reload).toHaveBeenCalled()
    view.unmount()
    render(<DataSection />)
    expect(screen.getByTestId('settings-error').textContent).toContain('putting the backup back failed too, so some settings may have changed')
    cleanup()
    render(<DataSection />)
    expect(screen.queryByTestId('settings-error')).toBeNull()
  })

  it('a half-finished undo reloads too, and says the undo failed', async () => {
    ipc.handlers.set('settings_import_backup_latest', () => ({ id: '1', at: 1_700_000_000_123 }))
    ipc.handlers.set('settings_import_undo', () => { throw new Error('IMPORT_FAILED: x; putting the backup back failed too (y)') })
    const reload = vi.fn()
    Object.defineProperty(window, 'location', { configurable: true, value: { ...window.location, reload } })
    const view = render(<DataSection />)
    await waitFor(() => expect(screen.getByTestId('settings-import-undo')).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: 'Undo import' }))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Yes, undo' })) })
    expect(reload).toHaveBeenCalled()
    view.unmount()
    render(<DataSection />)
    expect(screen.getByTestId('settings-error').textContent).toContain('putting the backup back failed too')
  })

  it('the export and undo confirms take keyboard focus, and cancel gives it back to the button that opened them', async () => {
    ipc.handlers.set('settings_import_backup_latest', () => ({ id: '1', at: 1_700_000_000_123 }))
    render(<DataSection />)
    fireEvent.click(screen.getByRole('button', { name: 'Export all settings…' }))
    // Focus lands on the checklist, not the confirm: Enter does not export before the boxes were seen.
    expect(document.activeElement).toBe(within(screen.getByTestId('settings-export-choices')).getAllByRole('checkbox')[0])
    // Only the warning is in danger colours, and the dialog reads it out.
    const dialog = screen.getByRole('alertdialog')
    expect(dialog.className).not.toContain('destructive')
    const warning = screen.getByTestId('settings-export-warning')
    expect(dialog.getAttribute('aria-describedby')).toBe(warning.id)
    expect(warning.className).toContain('text-destructive')
    fireEvent.click(within(screen.getByTestId('settings-export-confirm')).getByRole('button', { name: 'Cancel' }))
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Export all settings…' }))
    await waitFor(() => expect(screen.getByTestId('settings-import-undo')).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: 'Undo import' }))
    // Focus on Cancel, never on the danger button: one Enter must not replace every setting.
    expect(document.activeElement).toBe(within(screen.getByTestId('settings-undo-confirm')).getByRole('button', { name: 'Cancel' }))
    // The dialog reads its warning out.
    const undoDialog = screen.getByRole('alertdialog')
    expect(document.getElementById(undoDialog.getAttribute('aria-describedby') ?? '')?.textContent).toContain('Undo replaces all your settings with the backup from')
    fireEvent.click(within(screen.getByTestId('settings-undo-confirm')).getByRole('button', { name: 'Cancel' }))
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Undo import' }))
  })

  it('Esc cancels the export and undo confirms, and gives focus back to the button that opened them', async () => {
    ipc.handlers.set('settings_import_backup_latest', () => ({ id: '1', at: 1_700_000_000_123 }))
    render(<DataSection />)
    fireEvent.click(screen.getByRole('button', { name: 'Export all settings…' }))
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(screen.queryByTestId('settings-export-confirm')).toBeNull()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Export all settings…' }))
    await waitFor(() => expect(screen.getByTestId('settings-import-undo')).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: 'Undo import' }))
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(screen.queryByTestId('settings-undo-confirm')).toBeNull()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Undo import' }))
    expect(commands()).not.toContain('settings_import_undo')
  })

  it('the red plain-text warning shows only while a password or token is still ticked', () => {
    render(<DataSection />)
    fireEvent.click(screen.getByRole('button', { name: 'Export all settings…' }))
    // Every credential unticked one by one; Vault, Argo CD and Jenkins go with 站点与环境.
    for (const id of ['pulsarTokens', 'restSecrets', 'signingKeys', 'clientSecrets']) fireEvent.click(screen.getByTestId(`settings-export-choice-${id}`))
    expect(screen.getByTestId('settings-export-warning')).toBeTruthy()
    fireEvent.click(screen.getByTestId('settings-export-choice-sites'))
    expect(screen.queryByTestId('settings-export-warning')).toBeNull()
    const quiet = screen.getByTestId('settings-export-no-secrets')
    expect(quiet.textContent).toBe('No password or token is ticked, so the file holds none.')
    expect(screen.getByRole('alertdialog').getAttribute('aria-describedby')).toBe(quiet.id)
    // A credential ticked again: the warning is back.
    fireEvent.click(screen.getByTestId('settings-export-choice-restSecrets'))
    expect(screen.getByTestId('settings-export-warning')).toBeTruthy()
  })

  it('choosing a file moves focus into the preview, and its cancel gives it back to “Choose file…”', async () => {
    ipc.handlers.set('settings_import_preview', () => ({ version: 3, exportedAt: null, appVersion: null, counts: { sites: 1 }, aiLoosened: [], aiAllows: [], digest: 'd' }))
    render(<DataSection />)
    const choose = screen.getByRole('button', { name: 'Choose file…' })
    choose.focus()
    await act(async () => { fireEvent.click(choose) })
    expect(document.activeElement).toBe(screen.getByTestId('settings-import-preview-title'))
    fireEvent.click(within(screen.getByTestId('settings-import-preview')).getByRole('button', { name: 'Cancel' }))
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Choose file…' }))
  })

  it('import and undo wait until a Client list write still on its way has landed', async () => {
    const { setPersistedValue } = await import('@/lib/app-persistence')
    let release: (() => void) | undefined
    ipc.handlers.set('db_set_app_value', (args) => (args.key === 'penguin-grpc-web-environments' ? new Promise((resolve) => { release = () => resolve(null) }) : null))
    ipc.handlers.set('settings_import_apply', () => ({ counts: {}, warnings: [], backupId: '1' }))
    ipc.handlers.set('settings_import_undo', () => ({ counts: {}, warnings: [], backupId: '1' }))
    const { applyImportFile, undoImport } = await import('./settingsTransfer')
    for (const run of [() => applyImportFile({ digest: 'd' } as never), () => undoImport('1')]) {
      const replaced = () => commands().filter((cmd) => cmd === 'settings_import_apply' || cmd === 'settings_import_undo').length
      release = undefined
      setPersistedValue('penguin-grpc-web-environments', JSON.stringify([{ id: 'w', name: 'QAT', site: 'CP', color: 'blue', variables: [] }]))
      await waitFor(() => expect(release).toBeDefined())
      const before = replaced()
      const done = run()
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(replaced(), 'not sent while the write is on its way').toBe(before)
      release!()
      await done
      expect(replaced()).toBe(before + 1)
    }
  })

  it('a file from an older Penguin says its Client environments are merged, not replaced', async () => {
    ipc.handlers.set('settings_import_preview', () => ({ version: 2, exportedAt: null, appVersion: null, counts: { clientEnvironments: 2 }, aiLoosened: [], aiAllows: [], digest: 'd' }))
    render(<DataSection />)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Choose file…' })) })
    const note = screen.getByTestId('settings-import-v2')
    expect(note.textContent).toContain('it is merged in, and the sites, environments and passwords here all stay')
    // The two exceptions, each its own line.
    expect(note.querySelectorAll('li')).toHaveLength(2)
    // A merge replaces nothing here: no "here → file", no deletion warning.
    expect(screen.getByTestId('settings-transfer-counts').textContent).not.toContain('here')
    expect(screen.queryByTestId('settings-import-emptied')).toBeNull()
  })

  it('an older file is worded as a merge from title to warning, never as a replace', async () => {
    ipc.handlers.set('settings_import_preview', () => ({ version: 2, exportedAt: null, appVersion: null, counts: { clientEnvironments: 2 }, aiLoosened: [], aiAllows: [], digest: 'd' }))
    setLanguage('zh')
    try {
      render(<DataSection />)
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: '选择文件…' })) })
      expect(screen.getByTestId('settings-import-preview-title').textContent).toContain('合并')
      expect(screen.getByTestId('settings-import-warning').textContent).toContain('合并')
      expect(screen.getByTestId('settings-import-preview').textContent).not.toContain('替换')
    } finally { setLanguage('en') }
  })

  it('a file with no settings in it cannot be imported', async () => {
    ipc.handlers.set('settings_import_preview', () => ({ version: 3, exportedAt: null, appVersion: null, counts: {}, aiLoosened: [], aiAllows: [], digest: 'd' }))
    render(<DataSection />)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Choose file…' })) })
    expect(screen.getByTestId('settings-import-preview').textContent).toContain('This file has no settings to import.')
    expect((screen.getByTestId('settings-import-apply') as HTMLButtonElement).disabled).toBe(true)
  })

  it('the counts fall to one column at narrow widths, like the export checklist', async () => {
    ipc.handlers.set('settings_import_preview', () => ({ version: 3, exportedAt: null, appVersion: null, counts: { sites: 1 }, aiLoosened: [], aiAllows: [], digest: 'd' }))
    render(<DataSection />)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Choose file…' })) })
    expect(screen.getByTestId('settings-transfer-counts').className).toContain('max-md:grid-cols-1')
  })

  it('shows what this machine has next to what the file has, and says plainly when an area here is deleted', async () => {
    ipc.handlers.set('settings_import_preview', () => ({ version: 3, exportedAt: null, appVersion: null, counts: { sites: 0, siteEnvironments: 0, brokerConnections: 2 }, local: { sites: 5, siteEnvironments: 9, brokerConnections: 1 }, aiLoosened: [], aiAllows: [], sase: null, digest: 'd' }))
    setLanguage('zh')
    try {
      render(<DataSection />)
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: '选择文件…' })) })
      expect(screen.getByTestId('settings-transfer-counts').textContent).toContain('本机 5 → 文件 0')
      expect(screen.getByTestId('settings-transfer-counts').textContent).toContain('本机 1 → 文件 2')
      const emptied = screen.getByTestId('settings-import-emptied')
      expect(emptied.textContent).toContain('会删除本机全部 5 个站点')
      expect(emptied.textContent).toContain('会删除本机全部 9 个站点环境')
      expect(emptied.querySelectorAll('li')).toHaveLength(2)
    } finally { setLanguage('en') }
  })
})

describe('tidyJson', () => {
  it('lays whole JSON out, leaves half-typed text and long numbers alone', () => {
    expect(tidyJson('{"a":[1,2]}')).toBe('{\n  "a": [\n    1,\n    2\n  ]\n}')
    expect(tidyJson('{"a":')).toBe('{"a":')
    expect(tidyJson('{"id":12345678901234567890}')).toBe('{"id":12345678901234567890}')
  })
})
