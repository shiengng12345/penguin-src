// The one-screen what's-new sheet: once per version, each card lands on the shell's real route, both languages,
// and the old step-by-step tutorial left nothing behind.
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const ipc = vi.hoisted(() => ({ calls: [] as string[], mcpFails: false, version: '2.0.0', changed: [] as string[], configured: true }))
vi.mock('@tauri-apps/api/core', () => ({
  isTauri: () => false,
  invoke: vi.fn(async (cmd: string) => {
    ipc.calls.push(cmd)
    if (cmd === 'mcp_install_to_local_clients') {
      if (ipc.mcpFails) throw new Error('no client')
      return { message: '', wroteConfig: true, changedClients: ipc.changed, unchangedClients: [], skippedClients: [] }
    }
    if (cmd === 'mcp_status') return { claude_desktop_configured: false, claude_code_configured: ipc.configured, codex_configured: ipc.configured, gemini_configured: false, antigravity_configured: false }
    if (cmd === 'db_list_app_values') return {}
    if (cmd.startsWith('db_list_')) return []
    if (cmd.startsWith('db_count_')) return 0
    if (cmd.startsWith('db_')) return null
    throw new Error(`no stand-in for ${cmd}`)
  }),
}))
vi.mock('@tauri-apps/api/app', () => ({ getVersion: vi.fn(async () => ipc.version) }))
const copied = vi.hoisted(() => vi.fn(async (_text: string) => undefined))
vi.mock('@/workbench/lib/clipboard', () => ({ copyTextToClipboard: copied }))

import { deletePersistedValue, getPersistedValue, setPersistedValue } from '@/lib/app-persistence'
import { APP_VALUE_KEYS } from '@/lib/persistence-keys'
import { setLanguage, t } from '@/workbench/lib/i18n'
import { moduleOfHash } from '@/workbench/shell/modules'
import { parseSettingsRoute } from '@/workbench/settings/settingsRoute'
import { SaseReady } from '@/workbench/ai/SaseGate'
import { McpIntroDialog, ReleaseWelcomeDialog, WHATS_NEW } from './ReleaseWelcomeDialog'
import { MCP_MODULES, ToolsIntroBody } from './McpIntro'

const openMcp = vi.fn()
const show = async (): Promise<void> => {
  render(<ReleaseWelcomeDialog onOpenMcpSettings={openMcp} />)
  await screen.findByTestId('whats-new')
}

beforeEach(() => {
  ipc.calls.length = 0
  ipc.mcpFails = false
  ipc.version = '2.0.0'
  ipc.changed = []
  ipc.configured = true
  copied.mockClear()
  openMcp.mockReset()
  setPersistedValue(APP_VALUE_KEYS.releaseWelcomeSeenVersion, '1.9.0')
  // A Mac that already went through the first run: later versions show page 1 only.
  setPersistedValue(APP_VALUE_KEYS.mcpIntroSeen, '1')
  window.location.hash = ''
})
afterEach(() => setLanguage('en', { remember: false }))

describe('the what\'s-new page', () => {
  it('shows once per version and refreshes the MCP config; after Get started it never shows again for that version', async () => {
    const first = render(<ReleaseWelcomeDialog onOpenMcpSettings={openMcp} />)
    expect(await screen.findByText("What's new in this version")).toBeTruthy()
    expect(screen.getByText('Penguin v2.0.0 · Updated')).toBeTruthy()
    await waitFor(() => expect(screen.getByTestId('whats-new-mcp').getAttribute('data-state')).toBe('ready'))
    expect(ipc.calls).toContain('mcp_install_to_local_clients')
    fireEvent.click(screen.getByTestId('whats-new-done'))
    expect(screen.queryByTestId('whats-new')).toBeNull()
    expect(getPersistedValue(APP_VALUE_KEYS.releaseWelcomeSeenVersion)).toBe('2.0.0')
    first.unmount()

    ipc.calls.length = 0
    render(<ReleaseWelcomeDialog onOpenMcpSettings={openMcp} />)
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    expect(screen.queryByTestId('whats-new')).toBeNull()
    expect(ipc.calls).not.toContain('mcp_install_to_local_clients')
  })

  it('Escape dismisses it for good too', async () => {
    await show()
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByTestId('whats-new')).toBeNull())
    expect(getPersistedValue(APP_VALUE_KEYS.releaseWelcomeSeenVersion)).toBe('2.0.0')
  })

  it('opens with focus on Get started, not on the ×', async () => {
    await show()
    expect(document.activeElement).toBe(screen.getByTestId('whats-new-done'))
    // Tab moves on through the cards and the × without leaving the sheet; Enter on a card is its click.
    const sheet = screen.getByTestId('whats-new')
    fireEvent.keyDown(document.activeElement!, { key: 'Tab' })
    expect(sheet.contains(document.activeElement)).toBe(true)
  })

  it('each card goes to its place, on the shell\'s own routes, and acknowledges the version', async () => {
    const expected: Record<string, string> = {
      vault: '#vault', sites: '#settings/sites', ai: '#settings/ai-permissions', sase: '#settings/sase', language: '#settings/appearance',
    }
    expect(WHATS_NEW.map((item) => item.id)).toEqual(Object.keys(expected))
    for (const item of WHATS_NEW) {
      setPersistedValue(APP_VALUE_KEYS.releaseWelcomeSeenVersion, '1.9.0')
      const view = render(<ReleaseWelcomeDialog onOpenMcpSettings={openMcp} />)
      const go = await screen.findByTestId(`whats-new-go-${item.id}`)
      // A real button whose name is its own title, with its sentence as the description.
      expect(go.tagName).toBe('BUTTON')
      expect(screen.getByRole('button', { name: t(`whatsNew.${item.id}_title`) })).toBe(go)
      expect(document.getElementById(go.getAttribute('aria-describedby') ?? '')?.textContent).toBe(t(`whatsNew.${item.id}`))
      fireEvent.click(go)
      expect(window.location.hash).toBe(expected[item.id])
      expect(screen.queryByTestId('whats-new')).toBeNull()
      expect(getPersistedValue(APP_VALUE_KEYS.releaseWelcomeSeenVersion)).toBe('2.0.0')
      view.unmount()
    }
    // The hashes are real: the Vault module, and Settings sections the router knows (not its fallback).
    expect(moduleOfHash(expected.vault)).toBe('vault')
    for (const [id, section] of [['sites', 'sites'], ['ai', 'ai-permissions'], ['sase', 'sase'], ['language', 'appearance']]) {
      expect(parseSettingsRoute(expected[id]).section).toBe(section)
    }
  })

  it('offers AI access settings when the MCP refresh fails', async () => {
    ipc.mcpFails = true
    await show()
    fireEvent.click(await screen.findByTestId('whats-new-open-mcp'))
    expect(openMcp).toHaveBeenCalledTimes(1)
    expect(getPersistedValue(APP_VALUE_KEYS.releaseWelcomeSeenVersion)).toBe('2.0.0')
  })

  it('is in Chinese by default and in English when the app is in English', async () => {
    setLanguage('zh', { remember: false })
    await show()
    expect(screen.getByText('这个版本有什么新东西')).toBeTruthy()
    expect(screen.getByText('Penguin v2.0.0 · 更新完成')).toBeTruthy()
    for (const title of ['Vault、Argo CD、Jenkins', '站点与环境', 'AI 权限表', 'SASE 检查', '中文界面']) expect(screen.getByText(title)).toBeTruthy()
    expect(screen.getByText('AI 只做你允许的事，看不到 Vault 的值，要动手会先问你。')).toBeTruthy()
    expect(screen.getByText('设置 › 站点与环境')).toBeTruthy()
    expect(screen.getByText('开始使用')).toBeTruthy()
    act(() => setLanguage('en', { remember: false }))
    expect(screen.getByText("What's new in this version")).toBeTruthy()
    expect(screen.getByText('AI permissions')).toBeTruthy()
    expect(screen.getByText('Get started')).toBeTruthy()
    expect(screen.queryByText('开始使用')).toBeNull()
  })

  it('shows real thumbnails that ship in public/, small and at 2× size', async () => {
    await show()
    const sheet = screen.getByTestId('whats-new')
    const srcs = Array.from(sheet.querySelectorAll('img')).map((img) => img.getAttribute('src') ?? '').filter((src) => src.startsWith('/whats-new/'))
    expect(srcs).toEqual(WHATS_NEW.flatMap((item) => item.shots))
    expect(srcs).toHaveLength(6)
    for (const src of srcs) {
      const file = readFileSync(join('public', src))
      expect(file.length).toBeLessThanOrEqual(120 * 1024)
      // PNG header width: 2× the 275px card (550) or 2× the 300px fanned shot (600).
      expect([550, 600]).toContain(file.readUInt32BE(16))
    }
  })
})

describe('the first run on a Mac: 新版本有什么 → 要先连 SASE → MCP 能做什么 → 只提供工具', () => {
  afterEach(() => { vi.useRealTimers() })
  // A fresh Mac: the key was never written.
  const unseen = (): void => deletePersistedValue(APP_VALUE_KEYS.mcpIntroSeen)

  it('waits for the SASE gate: nothing renders (or plays) behind it', async () => {
    unseen()
    const view = render(<SaseReady.Provider value={false}><ReleaseWelcomeDialog onOpenMcpSettings={openMcp} /></SaseReady.Provider>)
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    expect(screen.queryByTestId('whats-new')).toBeNull()
    view.rerender(<SaseReady.Provider value={true}><ReleaseWelcomeDialog onOpenMcpSettings={openMcp} /></SaseReady.Provider>)
    expect(await screen.findByTestId('whats-new')).toBeTruthy()
  })

  it('cannot be skipped: no ×, Esc or outside click on any page; 8 s on MCP, then 只提供工具 whose exit needs the tick', async () => {
    unseen()
    ipc.changed = ['Claude Code']
    // Even a version already seen shows the first run.
    setPersistedValue(APP_VALUE_KEYS.releaseWelcomeSeenVersion, '2.0.0')
    await show()
    const noExit = (id: string): void => {
      const sheet = screen.getByTestId(id)
      expect(sheet.querySelector('[data-pg-close]')).toBeNull()
      fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
      fireEvent.click(sheet.previousElementSibling!)
      expect(screen.getByTestId(id)).toBeTruthy()
    }
    noExit('whats-new')
    expect(screen.getByTestId('language-pill')).toBeTruthy()
    const dotsAt = (): string => screen.getByTestId('first-run-dots').getAttribute('aria-label') ?? ''
    expect(dotsAt()).toBe('Page 1 of 4')
    expect(screen.getByTestId('whats-new-done').textContent).toBe('Next')
    fireEvent.click(screen.getByTestId('whats-new-done'))
    noExit('first-run-sase')
    expect(screen.getByText('Penguin needs SASE to be connected')).toBeTruthy()
    // Back and forth.
    fireEvent.click(screen.getByTestId('first-run-back'))
    expect(screen.getByTestId('whats-new')).toBeTruthy()
    fireEvent.click(screen.getByTestId('whats-new-done'))
    vi.useFakeTimers()
    fireEvent.click(screen.getByTestId('first-run-next'))
    noExit('mcp-intro')
    const done = screen.getByTestId('mcp-intro-done')
    expect(done).toBeDisabled()
    expect(done.textContent).toBe('Done, next (8)')
    expect(dotsAt()).toBe('Page 3 of 4')
    for (let second = 0; second < 7; second += 1) await act(async () => { vi.advanceTimersByTime(1000) })
    expect(done).toBeDisabled()
    expect(done.textContent).toBe('Done, next (1)')
    await act(async () => { vi.advanceTimersByTime(1000) })
    expect(done).toBeEnabled()
    vi.useRealTimers()
    // 已配置, never 已连接; the install just changed a config: restart the AI chat.
    await waitFor(() => expect(screen.getByTestId('mcp-intro-status').getAttribute('data-state')).toBe('configured'))
    expect(screen.getByTestId('mcp-intro-status').textContent).toContain('Claude Code and Codex set up on this Mac')
    expect(screen.getByTestId('mcp-intro-restart')).toBeTruthy()
    fireEvent.click(done)
    expect(screen.queryByTestId('mcp-intro')).toBeNull()
    // 只提供工具: 开始使用 Penguin stays off until 「我知道了」 is ticked, and is the only exit.
    noExit('first-run-tools')
    expect(dotsAt()).toBe('Page 4 of 4')
    expect(screen.getByText('only provides the tools')).toBeTruthy()
    expect(screen.getByTestId('tools-intro-art').textContent).toContain("You're in charge")
    expect(screen.queryByTestId('first-run-next')).toBeNull()
    const start = screen.getByTestId('first-run-start')
    expect(start.textContent).toBe('Start using Penguin')
    expect(start).toBeDisabled()
    fireEvent.click(start)
    expect(screen.getByTestId('first-run-tools')).toBeTruthy()
    const agree = screen.getByTestId('tools-intro-agree')
    fireEvent.click(agree)
    expect(agree).toBeChecked()
    expect(start).toBeEnabled()
    fireEvent.click(agree)
    expect(start).toBeDisabled()
    fireEvent.click(agree)
    // Back to MCP and on again keeps the tick (the countdown already ran).
    fireEvent.click(screen.getByTestId('first-run-back'))
    fireEvent.click(screen.getByTestId('mcp-intro-done'))
    expect(screen.getByTestId('tools-intro-agree')).toBeChecked()
    expect(getPersistedValue(APP_VALUE_KEYS.mcpIntroSeen)).toBeNull()
    fireEvent.click(screen.getByTestId('first-run-start'))
    expect(screen.queryByTestId('first-run-tools')).toBeNull()
    expect(getPersistedValue(APP_VALUE_KEYS.mcpIntroSeen)).toBe('1')
    expect(getPersistedValue(APP_VALUE_KEYS.releaseWelcomeSeenVersion)).toBe('2.0.0')
  })

  it('the MCP page: 11 items, switching, writes tagged, prompts with chips, copy → Copied for 1.5 s, seen n/11', async () => {
    ipc.configured = false
    render(<McpIntroDialog onClose={() => {}} />)
    expect(MCP_MODULES).toHaveLength(11)
    expect(MCP_MODULES[0]!.id).toBe('open')
    for (const item of MCP_MODULES) expect(screen.getByTestId(`mcp-intro-item-${item.id}`)).toBeTruthy()
    expect(screen.getByTestId('mcp-intro-name').textContent).toBe('Open in Penguin')
    expect(screen.getByTestId('mcp-intro-seen').textContent).toContain('Seen 1/11')
    expect(screen.getByTestId('mcp-intro-prompt').textContent).toMatch(/^Use Penguin/)
    fireEvent.click(screen.getByTestId('mcp-intro-item-broker'))
    expect(screen.getByTestId('mcp-intro-name').textContent).toBe('Broker')
    expect(screen.getByTestId('mcp-intro-detail').getAttribute('data-module')).toBe('broker')
    expect(screen.getAllByTestId('mcp-intro-writes')).toHaveLength(1)
    expect(screen.getAllByTestId('mcp-intro-chip').map((chip) => chip.textContent)).toEqual(['topic'])
    expect(screen.getByTestId('mcp-intro-illustration').textContent).toContain('Penguin · Broker')
    expect(screen.getByTestId('mcp-intro-seen').textContent).toContain('Seen 2/11')
    vi.useFakeTimers()
    fireEvent.click(screen.getByTestId('mcp-intro-copy'))
    await act(async () => { await Promise.resolve() })
    expect(copied).toHaveBeenCalledWith('Use Penguin to check the backlog of <topic> and show the last 10 messages')
    expect(screen.getByTestId('mcp-intro-copy').textContent).toBe('Copied')
    await act(async () => { vi.advanceTimersByTime(1500) })
    expect(screen.getByTestId('mcp-intro-copy').textContent).toBe('Copy')
    vi.useRealTimers()
    // Nothing configured: the yellow hint.
    await waitFor(() => expect(screen.getByTestId('mcp-intro-status').getAttribute('data-state')).toBe('none'))
    // Every item has its words and its picture, in both languages.
    for (const language of ['en', 'zh'] as const) {
      act(() => setLanguage(language, { remember: false }))
      for (const item of MCP_MODULES) {
        fireEvent.click(screen.getByTestId(`mcp-intro-item-${item.id}`))
        expect(screen.getByTestId('mcp-intro-name').textContent).not.toBe('')
        expect(screen.getByTestId('mcp-intro-prompt').textContent).toMatch(language === 'en' ? /^Use Penguin/ : /^用 Penguin/)
        expect(screen.getByTestId('mcp-intro-illustration').textContent).not.toBe('')
      }
    }
    expect(screen.getByTestId('mcp-intro-seen').textContent).toContain('11/11')
  })

  it('the 只提供工具 page says the mock\'s words in Chinese', () => {
    setLanguage('zh', { remember: false })
    render(<ToolsIntroBody agreed={false} onAgree={() => {}} />)
    for (const text of ['开始之前，再说清楚一件事', '只提供工具', '正式站（生产环境）', '账号和凭据', 'AI 的操作', '我知道了：Penguin 只提供工具，使用后果由我自己负责']) expect(screen.getByText(text)).toBeTruthy()
    for (const chip of ['正式站', '凭据', 'AI', '你来掌舵']) expect(screen.getByTestId('tools-intro-art').textContent).toContain(chip)
  })

  it('opened from Settings it is the MCP page alone, closable at once', async () => {
    const close = vi.fn()
    render(<McpIntroDialog onClose={close} />)
    expect(screen.getByTestId('mcp-intro-done')).toBeEnabled()
    expect(screen.queryByTestId('first-run-dots')).toBeNull()
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    expect(close).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByTestId('mcp-intro').querySelector('[data-pg-close]')!)
    expect(close).toHaveBeenCalledTimes(2)
  })

  it('later versions show page 1 only, closable', async () => {
    setPersistedValue(APP_VALUE_KEYS.mcpIntroSeen, '1')
    await show()
    expect(screen.getByTestId('whats-new').querySelector('[data-pg-close]')).toBeTruthy()
    expect(screen.getByTestId('whats-new-done').textContent).toBe('Get started')
    fireEvent.click(screen.getByTestId('whats-new-done'))
    expect(screen.queryByTestId('whats-new')).toBeNull()
    expect(screen.queryByTestId('first-run-sase')).toBeNull()
  })
})

describe('the old step-by-step tutorial', () => {
  const files = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? files(path) : /\.(tsx?|css)$/.test(name) ? [path] : []
  })
  it('left no references behind in src or the e2e harnesses', () => {
    const dead = /InteractiveTutorial|onboarding\/Tutorial|onboarding\/Welcome|data-tour|showTutorial|TUTORIAL_KEY|tutorialSeen|penguin-tutorial-seen/
    const self = join('src', 'components', 'onboarding', 'ReleaseWelcomeDialog.test.tsx')
    const hits = [...files('src'), ...files('e2e')].filter((file) => file !== self && dead.test(readFileSync(file, 'utf8')))
    expect(hits).toEqual([])
  })
})
