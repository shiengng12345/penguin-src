import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useState, type ReactElement } from 'react'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string) => (cmd === 'bot_list_templates'
    ? [
        { id: 'tpl_text', name: 'Plain', kind: 'text', variables: [], starter: false },
        { id: 'tpl_card', name: 'On-call card', kind: 'blocks', variables: ['level', 'alert', 'owner'], starter: false },
        { id: 'starter_alert', name: '告警', kind: 'blocks', variables: ['link'], starter: true },
      ]
    : undefined)),
}))

import { GrafanaPushCard, guess } from './GrafanaPushCard'
import type { PushCard } from './grafanaPushApi'

function Host(props: { seen(value: PushCard | null): void }): ReactElement {
  const [value, setValue] = useState<PushCard | null>(null)
  return <GrafanaPushCard value={value} onChange={(next) => { setValue(next); props.seen(next) }} />
}

describe('告警推送 card template', () => {
  it('guesses fields from variable names', () => {
    expect(guess('summary')).toBe('summary')
    expect(guess('Level')).toBe('severity')
    expect(guess('owner')).toBeUndefined()
  })

  it('lists card templates only, pre-maps what it can, and maps the rest by hand', async () => {
    const seen = vi.fn()
    render(<Host seen={seen} />)
    const select = await screen.findByTestId('push-card-template')
    await waitFor(() => expect(select.querySelectorAll('option')).toHaveLength(3))
    expect(screen.queryByText('Plain')).toBeNull()
    fireEvent.change(select, { target: { value: 'tpl_card' } })
    expect(seen).toHaveBeenLastCalledWith({ templateId: 'tpl_card', vars: { level: 'severity', alert: 'name' } })
    fireEvent.change(screen.getByTestId('push-card-var-owner'), { target: { value: 'rule' } })
    expect(seen).toHaveBeenLastCalledWith({ templateId: 'tpl_card', vars: { level: 'severity', alert: 'name', owner: 'rule' } })
    fireEvent.change(select, { target: { value: '' } })
    expect(seen).toHaveBeenLastCalledWith(null)
    expect(screen.queryByTestId('push-card-vars')).toBeNull()
  })
})
