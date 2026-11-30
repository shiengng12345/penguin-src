import { render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import { CardPreview } from './CardPreview'

const card = { header: { template: 'blue', title: { tag: 'plain_text', content: 'T' } }, elements: [] }

describe('the confirmation popup card preview', () => {
  afterEach(() => document.documentElement.removeAttribute('data-theme'))

  it('is dark when Penguin is dark (owner 11-29: 「要」)', () => {
    document.documentElement.setAttribute('data-theme', 'dark')
    render(<CardPreview card={card} botName="Bot" testId="p" />)
    expect(screen.getByTestId('p').hasAttribute('data-dark')).toBe(true)
  })

  it('stays light in the light theme', () => {
    document.documentElement.setAttribute('data-theme', 'light')
    render(<CardPreview card={card} botName="Bot" testId="p" />)
    expect(screen.getByTestId('p').hasAttribute('data-dark')).toBe(false)
  })
})
