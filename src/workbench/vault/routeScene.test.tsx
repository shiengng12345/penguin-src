// The path a request takes (Settings › 连接与凭据, the Broker's connections page): a page with data, so drawn flat —
// no penguin, no card, no shadow (ui-premium/RULES.md: the mascot only as the app icon and in one empty state).
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => null) }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => undefined) }))

import { RouteScene } from './RouteScene'

afterEach(cleanup)

describe('RouteScene', () => {
  it('in every state of the network: no mascot, no card, no shadow; the computer is a plain icon', () => {
    for (const link of ['checking', 'open', 'partial', 'blocked'] as const) {
      const view = render(<RouteScene link={link} rows={[]} testId="scene" />)
      const scene = screen.getByTestId('scene')
      expect(scene.dataset.link).toBe(link)
      expect(scene.querySelector('img, image')).toBeNull()
      expect(scene.outerHTML).not.toMatch(/shadow-|pg-ly-sheet/)
      expect(scene.querySelector('svg')).not.toBeNull()
      view.unmount()
    }
  })
})
