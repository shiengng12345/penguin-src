import { render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { PageHeader } from './page'

describe('the page header trail', () => {
  afterEach(() => { vi.restoreAllMocks() })

  it('keeps two crumbs with the same label apart (a Pulsar named Pulsar under the Pulsar list)', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    render(<PageHeader title="x" crumbs={[{ label: 'Pulsar', href: '#/broker' }, { label: 'Pulsar' }]} />)
    expect(screen.getAllByText('Pulsar').length).toBeGreaterThanOrEqual(2)
    expect(errors.mock.calls.some((call) => call.some((part) => String(part).includes('same key')))).toBe(false)
  })
})
