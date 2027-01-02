// A JSON response body shows in Penguin's JSON viewer (every row copyable); 查找 shows the pretty text with the text
// find while it is open; 原文 and non-JSON bodies stay text.
import { fireEvent, render, screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, it } from 'vitest'

import { RestResponsePanel } from './RestResponsePanel'
import type { RestResponse } from './rest-types'

const response = (body: string): RestResponse => ({ status: 200, headers: [], body, bodyEncoding: 'utf8', bodyBytes: body.length, elapsedMs: 5, truncated: false })
const panel = (body: string): void => { render(<RestResponsePanel response={response(body)} sendError={null} sending={false} url="u" envName="e" runs={[]} />) }

// jsdom has no scrolling.
beforeEach(() => { Element.prototype.scrollIntoView = () => undefined })

describe('REST response body in the JSON viewer', () => {
  it('a JSON body: one row per line, each with its path; the find button turns to the text find and back', () => {
    panel('{"order":{"id":"A1","amount":5}}')
    const viewer = screen.getByTestId('rest-resp-json')
    expect(within(viewer).getAllByTestId('json-row').map((row) => row.dataset.path)).toEqual(['', 'order', 'order.id', 'order.amount', 'order', ''])
    fireEvent.click(screen.getByRole('button', { name: /find|查找/i }))
    expect(screen.queryByTestId('rest-resp-json')).toBeNull()
    const find = screen.getAllByRole('textbox').at(-1)!
    fireEvent.change(find, { target: { value: 'A1' } })
    expect(screen.getByText('1/1')).toBeTruthy()
    // The list of what was found goes first, then the find.
    fireEvent.keyDown(find, { key: 'Escape' })
    expect(screen.queryByTestId('rest-resp-json')).toBeNull()
    fireEvent.keyDown(find, { key: 'Escape' })
    expect(screen.getByTestId('rest-resp-json')).toBeTruthy()
  })

  it('not JSON: the text as it came', () => {
    panel('plain words')
    expect(screen.queryByTestId('rest-resp-json')).toBeNull()
    expect(screen.getByText('plain words')).toBeTruthy()
  })
})
