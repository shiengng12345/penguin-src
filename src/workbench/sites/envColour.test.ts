import { describe, expect, it } from 'vitest'

import { envColour, envDotColour } from './envColour'

describe('an environment\'s colour', () => {
  it('QAT, UAT and STRESS have their own, whatever the case or spaces', () => {
    expect(envColour('QAT')).toBe('qat')
    expect(envColour('qat')).toBe('qat')
    expect(envColour(' Qat ')).toBe('qat')
    expect(envColour('UAT')).toBe('uat')
    expect(envColour('stress')).toBe('stress')
    expect(envDotColour('UAT')).toBe('var(--pg-env-uat)')
  })

  it('any other name takes one of the five palette colours, the same every time and in any case', () => {
    const names = ['DEV', 'SIT', 'PRE', 'LOAD', 'DEMO', 'TRAINING', 'QAT2', 'UAT-B', '测试', 'x']
    for (const name of names) {
      const colour = envColour(name)
      expect(colour, name).toMatch(/^p[0-4]$/)
      expect(envColour(name.toLowerCase()), name).toBe(colour)
      expect(envColour(name), name).toBe(colour)
    }
    // Spread over the palette, not all on one colour.
    expect(new Set(names.map(envColour)).size).toBeGreaterThan(2)
  })

  it('is never a status colour', () => {
    for (const name of ['QAT', 'DEV', 'ERR', 'OK', 'PROD']) expect(envDotColour(name)).toMatch(/^var\(--pg-env-/)
  })
})
