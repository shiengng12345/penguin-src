import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import { setLanguage } from '../lib/i18n'
import { BrokerLiveEnd } from './BrokerLiveEnd'

const closing = (kind: string) => ({ kind: 'closing' as const, closing: { reason: 'READER_ENDED' as const, class: kind, message: null, admin_detail: null } })

describe('a live session the client ended', () => {
  afterEach(() => { cleanup(); setLanguage('en') })

  it.each([
    ['RESPONSE_CAPPED', 'The broker sent more than allowed at once.', 'Broker 一次发来的内容超过上限。'],
    ['MALFORMED', 'The broker sent something that cannot be read.', 'Broker 发来了无法读取的内容。'],
  ])('%s is said in words, never as the bare code', (kind, en, zh) => {
    setLanguage('en')
    render(<BrokerLiveEnd ending={closing(kind)} />)
    expect(screen.getByText(en)).toBeTruthy()
    expect(screen.queryByText(kind)).toBeNull()
    cleanup()
    setLanguage('zh')
    render(<BrokerLiveEnd ending={closing(kind)} />)
    expect(screen.getByText(zh)).toBeTruthy()
    expect(screen.queryByText(kind)).toBeNull()
  })
})
