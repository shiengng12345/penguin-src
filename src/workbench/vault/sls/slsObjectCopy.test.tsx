// The object view's right-click copy menu (the JSON viewer's): key, value, "key": value and path, an unpacked JSON
// string copied as the JSON it holds and a long number with all its digits.
import { fireEvent, render, screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { setLanguage } from '../../lib/i18n'
import { ObjectValue } from './SlsObject'
import { jsonIn, plainOf } from './slsJson'
import loose from './fixtures/looseLogs.json'

const writeText = vi.fn(async (_text: string) => undefined)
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

  // A made-up pino log whose msg is what Node's util.inspect wrote (the owner's screenshot, fixtures › ownerSingleLog).
  const cases = (loose as unknown as { cases: Array<{ id: string; text: string }> }).cases
  const OWNER = cases.find((one) => one.id === 'ownerSingleLog')!.text
  const INSPECT = (JSON.parse(OWNER) as { msg: string }).msg

  it('复制原文: a string read as Node\'s text copies as it was written, beside 复制 JSON', () => {
    render(<ObjectValue json={jsonIn(OWNER)!} name="content" source={OWNER} wrap={false} raw={<span>raw</span>} onPick={() => undefined} />)
    fireEvent.contextMenu(screen.getByTestId('sls-object-unpacked'))
    pick(/^复制值|^Copy value/)
    expect(JSON.parse(writeText.mock.lastCall![0])).toMatchObject({ serviceName: 'consumption.consumer', stack: { line: '22' } })
    fireEvent.contextMenu(screen.getByTestId('sls-object-unpacked'))
    fireEvent.click(within(menu()).getByTestId('sls-object-copy-source'))
    expect(writeText).toHaveBeenLastCalledWith(INSPECT)
    // The field itself was JSON with no label: its root copies only as JSON.
    fireEvent.contextMenu(screen.getByTestId('sls-object'))
    expect(within(menu()).queryByTestId('sls-object-copy-source')).toBeNull()
  })

  it('复制原文 on a field that was all Node\'s text: the whole field', () => {
    render(<ObjectValue json={jsonIn(INSPECT)!} name="content" source={INSPECT} wrap={false} raw={<span>raw</span>} onPick={() => undefined} />)
    fireEvent.contextMenu(screen.getByTestId('sls-object'))
    fireEvent.click(within(menu()).getByTestId('sls-object-copy-source'))
    expect(writeText).toHaveBeenLastCalledWith(INSPECT)
  })

  it('opens on NaN, a bigint and undefined, and on every line around them: NaN and a bigint copy as written, undefined as null', () => {
    const text = '{ total: { n: NaN, big: 12n, gone: undefined } }'
    render(<ObjectValue json={jsonIn(text)!} name="content" source={text} wrap={false} raw={<span>raw</span>} onPick={() => undefined} />)
    fireEvent.contextMenu(rowOf('NaN'))
    pick(/^复制值|^Copy value/)
    expect(writeText).toHaveBeenLastCalledWith('NaN')
    fireEvent.contextMenu(rowOf('12n'))
    pick(/^复制值|^Copy value/)
    expect(writeText).toHaveBeenLastCalledWith('12n')
    fireEvent.contextMenu(screen.getByTestId('sls-object'))
    pick(/^复制值|^Copy value/)
    expect(JSON.parse(writeText.mock.lastCall![0])).toEqual({ total: { n: 'NaN', big: '12n', gone: null } })
  })

  it('a placeholder names what it stands for in the interface language', () => {
    setLanguage('zh', { remember: false })
    try {
      render(<ObjectValue json={jsonIn('{ g: [Getter], s: Symbol(k) }')!} name="content" wrap={false} raw={<span>raw</span>} onPick={() => undefined} />)
      const title = (text: string): string | null => screen.getAllByTestId('sls-object-value').find((one) => one.textContent === text)!.getAttribute('title')
      expect(title('[Getter]')).toBe('Node 没有打印出的值（取值器），只能复制')
      expect(title('Symbol(k)')).toBe('Node 没有打印出的值（Symbol），只能复制')
    } finally { setLanguage('en', { remember: false }) }
  })
})
