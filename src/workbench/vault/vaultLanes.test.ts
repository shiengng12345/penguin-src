import { describe, expect, it } from 'vitest'

import { keyMatches, laneTree, sharedLength } from './vaultLanes'

describe('a mount read as lanes', () => {
  it('finds each lane across namespaces, folders inside folders too, and keeps the top-level secrets apart', () => {
    const tree: Record<string, string[]> = { '': ['MCP', 'auth/', 'team/'], 'auth/': ['uat-swim', 'uat'], 'team/': ['deep/'], 'team/deep/': ['uat'] }
    const { lanes, loose } = laneTree((folder) => tree[folder])
    expect([...lanes]).toEqual([['uat', ['auth', 'team/deep']], ['uat-swim', ['auth']]])
    expect(loose).toEqual(['MCP'])
  })
  it('knows the part of a name that repeats another lane', () => {
    const lanes = new Map([['uat', 1], ['uat-swim', 1], ['uat-swim-kyc', 1], ['prod-a', 1]])
    expect(['uat', 'uat-swim', 'uat-swim-kyc', 'prod-a'].map((lane) => sharedLength(lane, lanes))).toEqual([0, 4, 9, 0])
  })
})

describe('searching keys', () => {
  it('matches names at any depth, ignoring case, and never a value', () => {
    const text = JSON.stringify({ REQUEST_SIGNING: { keys: ['sign: "x": y'] }, other: 'signing', 'say "Sign"': 1 }, null, 2)
    expect(keyMatches(text, 'sign').map((one) => text.slice(one.from, one.to))).toEqual(['SIGN', 'Sign'])
    expect(keyMatches(text, '  ')).toEqual([])
  })
})
