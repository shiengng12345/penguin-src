import { render, screen } from '@testing-library/react'
import { expect, it } from 'vitest'

import { HeaderRows } from './ClientHeaderRows'

it('a filled header row hides its boxes until hover or focus, a new one shows where to type', () => {
  render(<HeaderRows metadata={[{ key: 'eId', value: '', enabled: true }, { key: '', value: '', enabled: true }]} onChange={() => undefined} isEmptyVariable={() => false} variableHint={() => ''} />)
  const [filled, blank] = screen.getAllByTestId('client-metadata-row').map((row) => [...row.querySelectorAll('input:not([type=checkbox])')])
  for (const input of filled!) expect(input.classList.contains('md:border-transparent')).toBe(true)
  for (const input of blank!) expect(input.classList.contains('md:border-transparent')).toBe(false)
  for (const input of [...filled!, ...blank!]) expect(input.classList.contains('text-center')).toBe(false)
})
