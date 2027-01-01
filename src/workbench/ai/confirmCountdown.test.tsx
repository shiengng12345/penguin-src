// The confirm popup's 1-second countdown re-renders the dialog; the vault_patch cards (every JSON row once a fold is
// opened on a big secret) must not re-render with it (final review perf-popup-countdown-rerenders-patchjson).
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async (cmd: string) => (cmd === 'db_list_app_values' ? {} : cmd.startsWith('db_list_') ? [] : undefined)) }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }))

const drawn = vi.hoisted(() => ({ count: 0 }))
vi.mock('./PatchJson', async (importOriginal) => {
  const real = await importOriginal<typeof import('./PatchJson')>()
  return { ...real, PatchJson: (props: Parameters<typeof real.PatchJson>[0]) => { drawn.count += 1; return real.PatchJson(props) } }
})

import { AiConfirmDialog } from './AiConfirmHost'
import type { ConfirmRequest, ConfirmSummary } from './aiApi'

const two = Object.values(import.meta.glob<ConfirmSummary>('./__fixtures__/vault-patch-two.json', { eager: true, import: 'default' }))[0]!

afterEach(() => cleanup())

describe('the confirm popup countdown', () => {
  it('ticks without drawing the secrets\' JSON again', () => {
    const request: ConfirmRequest = { id: 'p1', client: 'claude-code', tool: 'vault_patch', capability: 'vault.write_value', site: 'CP', env: 'UAT', summary: two, timeoutSeconds: 300, canRemember: false }
    const start = Date.now()
    const waiting = { request, until: start + 300_000 }
    const onAnswer = vi.fn()
    const view = render(<AiConfirmDialog waiting={waiting} more={0} now={start} onAnswer={onAnswer} />)
    const first = drawn.count
    expect(first).toBeGreaterThan(0)
    view.rerender(<AiConfirmDialog waiting={waiting} more={0} now={start + 1000} onAnswer={onAnswer} />)
    view.rerender(<AiConfirmDialog waiting={waiting} more={0} now={start + 2000} onAnswer={onAnswer} />)
    expect(screen.getByTestId('ai-confirm-countdown').textContent).toContain('298')
    expect(drawn.count).toBe(first)
  })
})
