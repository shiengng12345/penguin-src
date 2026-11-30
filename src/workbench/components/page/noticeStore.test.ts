import { afterEach, describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import { Notifications } from './Notifications'
import { dismissNotice, noticesNow, notify } from './noticeStore'

describe('notifications', () => {
  afterEach(() => dismissNotice())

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
})
