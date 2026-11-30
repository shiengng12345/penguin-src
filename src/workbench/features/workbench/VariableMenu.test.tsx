import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { useState, type ReactElement } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { variableRows } from './variableCompletion'
import { VariableInput } from './variableFormat'
import { VariableCompletionContext, type VariableCompletionValue } from './VariableSuggest'
import type { VariableTarget } from './VariableAddForm'

type Save = (target: VariableTarget, value: string, name: string) => Promise<boolean>

function contextFor(place: string | null, save: Save): VariableCompletionValue {
  return {
    rows: variableRows({ personal: place === null ? [] : [{ key: 'URL', value: 'https://cp-qat' }], request: [] }),
    placeChosen: place !== null,
    add: { place, canMine: true, canRequest: true, save },
  }
}

function Field(props: { context: VariableCompletionValue; initial: string }): ReactElement {
  const [value, setValue] = useState(props.initial)
  return (
    <VariableCompletionContext.Provider value={props.context}>
      <VariableInput aria-label="Address" value={value} onChange={setValue} />
    </VariableCompletionContext.Provider>
  )
}

/** The field with its caret at `caret`, and the `{{` list asked for there. */
function openAt(text: string, caret: number, context: VariableCompletionValue): HTMLInputElement {
  render(<Field context={context} initial={text} />)
  const input = screen.getByLabelText('Address') as HTMLInputElement
  input.focus()
  input.setSelectionRange(caret, caret)
  fireEvent.click(input)
  return input
}

describe('the {{ list: adding a variable', () => {
  // jsdom measures no text: the list is placed at the field's start, without its noise.
  beforeEach(() => { vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null) })

  it('ends with 「新增变量到 <site · env>」', () => {
    openAt('{{  }}', 3, contextFor('CP · QAT', vi.fn<Save>(async () => true)))
    const list = screen.getByTestId('variable-list')
    expect(within(list).getByRole('option', { name: /URL/ })).toBeTruthy()
    expect(within(list).getByTestId('variable-add').textContent).toBe('Add a variable to CP · QAT')
    expect(screen.queryByTestId('variable-list-unknown')).toBeNull()
  })

  it('a typed name nothing is called is said, and its add row is highlighted: Enter opens the centred popup', () => {
    const input = openAt('{{ PLAYER_URL', 13, contextFor('CP · QAT', vi.fn<Save>(async () => true)))
    expect(screen.getByTestId('variable-list-unknown').textContent).toBe('No variable named PLAYER_URL0')
    const add = screen.getByTestId('variable-add')
    expect(add.textContent).toContain('Add PLAYER_URL to CP · QAT')
    expect(add.getAttribute('aria-selected')).toBe('true')
    fireEvent.keyDown(input, { key: 'Enter' })
    const dialog = screen.getByRole('dialog', { name: 'New variable' })
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    expect(screen.queryByTestId('variable-list')).toBeNull()
    expect((within(dialog).getByLabelText('Variable name') as HTMLInputElement).value).toBe('PLAYER_URL')
    expect(within(dialog).getByTestId('variable-add-ready').textContent).toBe('Usable as {{ PLAYER_URL }} as soon as it is saved.')
    expect(within(dialog).getByRole('radio', { name: 'CP · QAT environment' }).getAttribute('aria-checked')).toBe('true')
    expect(within(dialog).getByRole('radio', { name: 'This request' })).toBeTruthy()
  })

  it('存好并插入 saves to the environment, then writes {{ NAME }} where it was typed', async () => {
    const save = vi.fn<Save>(async () => true)
    const input = openAt('{{ PLAYER_URL', 13, contextFor('CP · QAT', save))
    fireEvent.keyDown(input, { key: 'Enter' })
    const dialog = screen.getByRole('dialog')
    fireEvent.change(within(dialog).getByLabelText('Value of PLAYER_URL'), { target: { value: 'https://player.cp-qat' } })
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: /Save and insert/ })) })
    expect(save).toHaveBeenCalledWith('mine', 'https://player.cp-qat', 'PLAYER_URL')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(input.value).toBe('{{ PLAYER_URL }}')
  })

  it('the other choice keeps it in this request; a name it cannot take is said and not saved', async () => {
    const save = vi.fn<Save>(async () => true)
    const input = openAt('https://x/{{  }}', 13, contextFor('CP · QAT', save))
    fireEvent.click(screen.getByTestId('variable-add'))
    const dialog = screen.getByRole('dialog')
    const name = within(dialog).getByLabelText('Variable name') as HTMLInputElement
    expect(name.value).toBe('')
    fireEvent.change(name, { target: { value: 'BAD NAME' } })
    fireEvent.change(within(dialog).getByLabelText('Value of BAD NAME'), { target: { value: 'v' } })
    expect(within(dialog).getByTestId('variable-name-bad')).toBeTruthy()
    expect((within(dialog).getByRole('button', { name: /Save and insert/ }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(name, { target: { value: 'TRACE_ID' } })
    fireEvent.click(within(dialog).getByRole('radio', { name: 'This request' }))
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: /Save and insert/ })) })
    expect(save).toHaveBeenCalledWith('request', 'v', 'TRACE_ID')
    expect(input.value).toBe('https://x/{{ TRACE_ID }}')
  })

  it('without a site and environment only this request is offered; 取消 and Escape close the popup and save nothing', () => {
    const save = vi.fn<Save>(async () => true)
    const input = openAt('{{ TOKEN', 8, contextFor(null, save))
    expect(screen.getByTestId('variable-add').textContent).toContain('Add TOKEN')
    expect(screen.getByTestId('variable-add').textContent).not.toContain(' to ')
    fireEvent.keyDown(input, { key: 'Enter' })
    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getAllByRole('radio').map((one) => one.textContent)).toEqual(['This request'])
    fireEvent.click(within(dialog).getByRole('button', { name: /Cancel/ }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(input)
    fireEvent.click(input)
    fireEvent.keyDown(input, { key: 'Enter' })
    fireEvent.keyDown(within(screen.getByRole('dialog')).getByLabelText('Value of TOKEN'), { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(save).not.toHaveBeenCalled()
    expect(input.value).toBe('{{ TOKEN')
  })
})
