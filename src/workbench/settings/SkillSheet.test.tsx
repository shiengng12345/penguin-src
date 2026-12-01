// Settings › AI 接入 › Penguin Skill (mock A): a row per skill folder, its state, install / uninstall by the owner, and a
// question before files Penguin did not write are replaced.
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

type Args = Record<string, unknown>
const ipc = vi.hoisted(() => ({ calls: [] as Array<[string, Args]>, rows: [] as unknown[] }))
vi.mock('@tauri-apps/api/core', () => ({
  isTauri: () => false,
  invoke: vi.fn(async (cmd: string, args: Args = {}) => {
    ipc.calls.push([cmd, args])
    if (cmd === 'penguin_skill_status') return ipc.rows
    if (cmd === 'penguin_skill_install' || cmd === 'penguin_skill_uninstall') return cmd === 'penguin_skill_uninstall' ? { removedFiles: ['SKILL.md'], keptFiles: [] } : {}
    throw new Error(`no stand-in for ${cmd}`)
  }),
}))

import { setLanguage } from '../lib/i18n'
import { SkillSheet, type SkillRow } from './sections/SkillSheet'

const row = (patch: Partial<SkillRow>): SkillRow => ({ client: 'claude_code', label: 'Claude Code', path: '/home/me/.claude/skills/penguin', clientDetected: true, installed: false,
  installedVersion: null, bundledVersion: '2.0.1+abc', outOfDate: false, modifiedFiles: [], missingFiles: [], conflict: false, uninstalledByUser: false, ...patch })

beforeEach(() => { ipc.calls.length = 0; setLanguage('en', { remember: false }) })

describe('Settings › Penguin Skill', () => {
  it('shows each folder with its state; install and uninstall are the owner\'s clicks', async () => {
    ipc.rows = [row({ installed: true, installedVersion: '2.0.1+abc' }), row({ client: 'agents', label: 'Codex · Gemini CLI', path: '/home/me/.agents/skills/penguin' })]
    render(<SkillSheet />)
    const claude = await screen.findByTestId('ai-skill-claude_code')
    const agents = screen.getByTestId('ai-skill-agents')
    expect(within(claude).getByTestId('ai-skill-state').textContent).toBe('Installed · 2.0.1')
    expect(within(agents).getByTestId('ai-skill-state').textContent).toBe('Not installed')
    expect(screen.getByTestId('ai-skill').textContent).toContain('CLAUDE.md / AGENTS.md / GEMINI.md')
    fireEvent.click(within(agents).getByTestId('ai-skill-install'))
    await waitFor(() => expect(ipc.calls).toContainEqual(['penguin_skill_install', { client: 'agents', overwriteModified: false }]))
    fireEvent.click(within(claude).getByTestId('ai-skill-uninstall'))
    await waitFor(() => expect(ipc.calls).toContainEqual(['penguin_skill_uninstall', { client: 'claude_code' }]))
  })

  it('asks before replacing files Penguin did not write, and replaces them only when told', async () => {
    ipc.rows = [row({ modifiedFiles: ['SKILL.md'] })]
    render(<SkillSheet />)
    fireEvent.click(await screen.findByTestId('ai-skill-install'))
    expect(screen.getByRole('dialog').textContent).toContain('SKILL.md')
    expect(ipc.calls.some(([cmd]) => cmd === 'penguin_skill_install')).toBe(false)
    fireEvent.click(screen.getByTestId('ai-skill-overwrite'))
    await waitFor(() => expect(ipc.calls).toContainEqual(['penguin_skill_install', { client: 'claude_code', overwriteModified: true }]))
  })

  it('an installed one with a newer bundled skill offers 更新', async () => {
    ipc.rows = [row({ installed: true, installedVersion: '2.0.0+old', outOfDate: true })]
    render(<SkillSheet />)
    expect((await screen.findByTestId('ai-skill-install')).textContent).toBe('Update')
    expect(screen.getByTestId('ai-skill-state').textContent).toBe('Installed · 2.0.0 · newer one ready')
  })
})
