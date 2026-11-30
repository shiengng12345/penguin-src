// The object view's right-click copy menu (the JSON viewer's): key, value, "key": value and path, an unpacked JSON
// string copied as the JSON it holds and a long number with all its digits.
import { fireEvent, render, screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ObjectValue } from './SlsObject'
import { jsonIn, plainOf } from './slsJson'

const writeText = vi.fn(async () => undefined)
beforeEach(() => {
  writeText.mockClear()
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
})

const content = JSON.stringify({ level: 'INFO', payload: JSON.stringify({ items: [{ id: 'a' }] }) }).replace('"INFO"', '"INFO","amount":12345678901234567890')
const view = (): void => { render(<ObjectValue json={jsonIn(content)!} name="content" wrap={false} raw={<span>raw</span>} onPick={() => undefined} />) }
const rowOf = (text: string): HTMLElement => screen.getAllByTestId('sls-object-value').find((one) => one.textContent === text)!.closest<HTMLElement>('div[class], div')!.parentElement!
const menu = (): HTMLElement => screen.getByTestId('json-row-menu')
const pick = (name: RegExp): void => { fireEvent.click(within(menu()).getByRole('menuitem', { name })) }

describe('SLS object view: right-click copies', () => {
  it('a long number: its key, its value with every digit, the pair and its path', () => {
    view()
    fireEvent.contextMenu(rowOf('12345678901234567890'))
    expect(within(menu()).getAllByRole('menuitem')).toHaveLength(4)
    pick(/^复制值|^Copy value/)
    expect(writeText).toHaveBeenLastCalledWith('12345678901234567890')
    fireEvent.contextMenu(rowOf('12345678901234567890'))
    pick(/"key": value|"键": 值|键值/i)
    expect(writeText).toHaveBeenLastCalledWith('"amount": 12345678901234567890')
    fireEvent.contextMenu(rowOf('12345678901234567890'))
    pick(/路径|path/i)
    expect(writeText).toHaveBeenLastCalledWith('amount')
  })

  it('inside an unpacked JSON string: the path walks into it, a list by index', () => {
    view()
    fireEvent.click(screen.getByRole('button', { name: /expand|全部展开/i, hidden: true }))
    fireEvent.contextMenu(rowOf('"a"'))
    pick(/路径|path/i)
    expect(writeText).toHaveBeenLastCalledWith('payload.items[0].id')
  })

  it('plainOf: unpacked strings as their JSON, long numbers exact', () => {
    const value = jsonIn(content)!.value
    expect(JSON.stringify(plainOf(value))).toBe('{"level":"INFO","amount":12345678901234567890,"payload":{"items":[{"id":"a"}]}}')
  })
})
