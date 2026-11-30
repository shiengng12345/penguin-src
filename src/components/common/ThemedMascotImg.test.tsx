import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { EmptyScene } from '@/workbench/components/page'
import { mascotSrc, ThemedMascotImg, type MascotPose } from './ThemedMascotImg'

const POSES: MascotPose[] = ['wave', 'ski', 'umbrella', 'backpack', 'cheer', 'explorer', 'snowball']

describe('mascots', () => {
  it('every pose points at a shipped image', () => {
    for (const pose of POSES) {
      expect(mascotSrc(pose)).toBe(`/mascots/${pose}.png`)
      expect(existsSync(resolve(__dirname, '../../../public', `mascots/${pose}.png`))).toBe(true)
    }
  })

  it('ThemedMascotImg takes a pose or a path', () => {
    const { container } = render(<><ThemedMascotImg pose="ski" alt="" /><ThemedMascotImg base="/penguin.png" alt="" /></>)
    expect([...container.querySelectorAll('img')].map((img) => img.getAttribute('src'))).toEqual(['/mascots/ski.png', '/penguin.png'])
  })

  it('EmptyScene: wave by default, backpack with steps, the pose when given', () => {
    const src = (node: React.ReactElement): string | null => render(node).container.querySelector('img')!.getAttribute('src')
    expect(src(<EmptyScene title="t" lead="l" />)).toBe('/mascots/wave.png')
    expect(src(<EmptyScene title="t" lead="l" steps={[{ title: 'one' }]} />)).toBe('/mascots/backpack.png')
    expect(src(<EmptyScene title="t" lead="l" steps={[{ title: 'one' }]} pose="explorer" />)).toBe('/mascots/explorer.png')
  })
})
