import { describe, expect, it } from 'vitest'

import { creatableOptions } from './CreatableSelect'

const options = (value: string, used: Array<{ name: string; why: string }> = []) =>
  creatableOptions({ suggestions: ['Dev', 'Staging', 'Production', 'staging', 'UAT'], used, value, createLabel: 'Create new…' })

describe('creatableOptions', () => {
  it('merges ignoring case and ends with Create new, set apart', () => {
    const list = options('')
    expect(list.map((option) => option.label)).toEqual(['Dev', 'Staging', 'Production', 'UAT', 'Create new…'])
    expect(list.at(-1)?.separated).toBe(true)
  })
  it('a name taken here is disabled and says why', () => {
    const list = options('', [{ name: 'STAGING', why: 'already used here' }, { name: 'Old', why: 'used by an archived one' }])
    expect(list.find((option) => option.value === 'Staging')).toMatchObject({ disabled: true, label: 'Staging (already used here)' })
    expect(list.find((option) => option.value === 'Old')).toMatchObject({ disabled: true })
  })
  it('editing: the current name is listed first and can stay selected, though it is taken', () => {
    const list = options('Blue', [{ name: 'blue', why: 'already used here' }])
    expect(list[0]).toMatchObject({ value: 'Blue', label: 'Blue' })
    expect(list[0]?.disabled).toBeUndefined()
  })
})
