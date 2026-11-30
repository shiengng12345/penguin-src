import { describe, expect, it } from 'vitest'

import type { ClientEnvironment } from './clientApi'
import { choiceVersions, pairChoice, pairFields, pairOf, pairRows, pairValues } from './environmentPair'

const own = (id: string, site: string | null, environment: string | null, variables: ClientEnvironment['variables'] = [], version = 1): ClientEnvironment =>
  ({ id, name: site ? null : 'old', site_code: site, environment_code: environment, color: 'green', variables, version })

describe('a tab chooses a site and an environment', () => {
  it('keeps the two codes and nothing else', () => {
    expect(pairChoice({ site: 'CP', environment: 'QAT' })).toBe('CP/QAT')
    expect(pairOf('CP/QAT')).toEqual({ site: 'CP', environment: 'QAT' })
    for (const other of ['', null, 'org:1', 'CP', 'CP/QAT/X', 'C P/QAT', '6f1d2a4c-1b7e-4c0e-9a51-3d2f8b9c7e10']) expect(pairOf(other)).toBeNull()
  })

  it('reads the row for that pair and its values', () => {
    const mine = own('m', 'CP', 'QAT', [{ key: 'TAG', value: 'me' }, { key: 'MINE', value: 'only me' }])
    const found = pairRows('CP/QAT', [mine, own('x', 'NP', 'QAT')])
    expect(found.mine?.id).toBe('m')
    expect(pairValues('CP/QAT', [mine]).find((variable) => variable.key === 'TAG')?.value).toBe('me')
    expect(pairValues('NP/QAT', [mine])).toEqual([])
    expect(pairFields('CP/QAT')).toEqual({ site: 'CP', environment: 'QAT' })
    expect(pairFields(null)).toEqual({})
  })

  it('keys a result to the version of its pair\'s row', () => {
    const before = choiceVersions([own('m', 'CP', 'QAT')])
    const after = choiceVersions([own('m', 'CP', 'QAT', [], 2)])
    expect(before).toEqual([{ id: 'CP/QAT', version: '1' }])
    expect(after[0]!.version).not.toBe(before[0]!.version)
  })
})
