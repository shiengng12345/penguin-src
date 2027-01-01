import { cleanup, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, describe, expect, it } from 'vitest'

import { ShellSlot, ShellSlotsProvider, type ShellSlotTargets } from './slots'

afterEach(() => cleanup())

function Frame(props: { children: React.ReactNode }) {
  const [sites, setSites] = useState<HTMLElement | null>(null)
  const targets: ShellSlotTargets = { sites, tools: null, statusStart: null, statusEnd: null }
  return (
    <ShellSlotsProvider value={targets}>
      <aside ref={setSites} data-testid="target" />
      <main data-testid="page">{props.children}</main>
    </ShellSlotsProvider>
  )
}

describe('the frame\'s slots', () => {
  it('draws the children in the frame\'s element when the frame gives one', () => {
    render(<Frame><ShellSlot name="sites"><p data-testid="filled">x</p></ShellSlot></Frame>)
    expect(screen.getByTestId('target').contains(screen.getByTestId('filled'))).toBe(true)
    expect(screen.getByTestId('page').contains(screen.getByTestId('filled'))).toBe(false)
  })

  it('keeps them in place without a frame (a test, a harness)', () => {
    render(<div data-testid="alone"><ShellSlot name="sites"><p data-testid="filled">x</p></ShellSlot></div>)
    expect(screen.getByTestId('alone').contains(screen.getByTestId('filled'))).toBe(true)
  })

  it('draws nothing while inactive (a module kept hidden), with or without a frame', () => {
    render(<Frame><ShellSlot name="sites" active={false}><p data-testid="filled">x</p></ShellSlot></Frame>)
    expect(screen.queryByTestId('filled')).toBeNull()
    expect(screen.getByTestId('target').childElementCount).toBe(0)
    cleanup()
    render(<ShellSlot name="sites" active={false}><p data-testid="filled">x</p></ShellSlot>)
    expect(screen.queryByTestId('filled')).toBeNull()
  })

  it('draws nothing in a slot the frame does not have (Tako has no tools slot)', () => {
    render(<Frame><ShellSlot name="tools"><p data-testid="filled">x</p></ShellSlot></Frame>)
    expect(screen.queryByTestId('filled')).toBeNull()
  })
})
