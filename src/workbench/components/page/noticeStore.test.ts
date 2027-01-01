import { act, render, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createElement, type ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import { Notifications } from './Notifications'
import { dismissNotice, noticesNow, notify } from './noticeStore'

describe('notifications', () => {
  afterEach(() => { dismissNotice(); vi.restoreAllMocks() })

  it('stacks; dismissing one leaves the others', () => {
    notify('success', 'one')
    const first = noticesNow()[0].id
    notify('error', 'two')
    expect(noticesNow().map((notice) => notice.text)).toEqual(['one', 'two'])
    dismissNotice(first)
    expect(noticesNow().map((notice) => notice.text)).toEqual(['two'])
  })

  it('the same words again replace the old one; at most four stay', () => {
    notify('info', 'same')
    notify('info', 'same')
    expect(noticesNow()).toHaveLength(1)
    for (const text of ['a', 'b', 'c', 'd']) notify('info', text)
    expect(noticesNow().map((notice) => notice.text)).toEqual(['a', 'b', 'c', 'd'])
  })

  it('with no notice only the empty polite region is there', () => {
    const html = renderToStaticMarkup(createElement(Notifications))
    expect(html).toContain('aria-live="polite"')
    expect(html).not.toContain('role=')
  })

  it('a toast that would cover an open popup\'s header (its 刷新 and ×) sits below it, and goes back up once the popup closes', async () => {
    const box = (top: number, left: number, width: number, height: number): DOMRect => ({ top, left, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) })
    // As at 1280 px: the popup's header across the top middle, the toasts top right, under the page's header.
    let headerTop = 84
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) { return this.tagName === 'HEADER' ? box(headerTop, 260, 760, 54) : box(96, 848, 400, 52) })
    const popup = createElement('section', { role: 'dialog', 'aria-modal': 'true' }, createElement('header', null, createElement('button', { type: 'button', 'data-pg-close': '' })))
    const Page = (props: { open: boolean }): ReactElement => createElement('div', null, props.open ? popup : null, createElement(Notifications))
    const view = render(createElement(Page, { open: true }))
    const stack = (): HTMLElement => view.container.querySelector<HTMLElement>('[aria-live="polite"]')!.parentElement!
    act(() => notify('info', 'gone'))
    expect(stack().style.top).toBe('146px')
    view.rerender(createElement(Page, { open: false }))
    await waitFor(() => expect(stack().style.top).toBe(''))
    // A popup whose header is lower down leaves them where they are.
    headerTop = 300
    view.rerender(createElement(Page, { open: true }))
    act(() => notify('info', 'again'))
    expect(stack().style.top).toBe('')
  })
})
