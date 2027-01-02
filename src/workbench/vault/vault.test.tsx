import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ReactElement } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { resetOpsCache } from './opsCache'

const tauri = vi.hoisted(() => ({
  calls: [] as Array<{ cmd: string; args: Record<string, unknown> }>,
  answer: (_cmd: string, _args: Record<string, unknown>): unknown => undefined,
}))
// Penguin's app storage and store read their values, saved requests and history at start: none here.
const storageAtStart = vi.hoisted(() => (cmd: string): unknown => (cmd === 'db_list_app_values' ? {} : cmd.startsWith('db_list_') ? [] : cmd.startsWith('db_count_') ? 0 : undefined))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => { tauri.calls.push({ cmd, args }); return (await tauri.answer(cmd, args)) ?? (cmd === 'ops_capabilities' ? PLACES.direct : storageAtStart(cmd)) }),
}))

// What Rust answers for a place reached directly (every operation direct), unless a test says otherwise.
import { PLACES } from '@/test/capability-fixtures'
import type { CapabilityRow } from '../ai/aiApi'
import { noticesNow } from '../components/page'
import { listSites, type Site } from '../sites/sitesApi'
import { ArgoPane } from './ArgoPane'
import { Caps } from './capabilities'
import { JenkinsPane } from './JenkinsPane'
import { startingParams } from './JenkinsTrigger'
import { OpsModule, startPlace } from './OpsModule'
import { setLanguage } from '../lib/i18n'
import { ShellSlotsProvider } from '../shell/slots'
import { en as EN } from '../lib/i18n/en'
import { zh as ZH } from '../lib/i18n/zh'
import type { ArgoApp, ArgoAppDetail, ArgoTreeNode, JenkinsJobDetail, OpsError } from './opsApi'
import { deletePersistedValue, setPersistedValue } from '@/lib/app-persistence'
import { clockOf } from './argoLogs'
import { isErrorLine } from './jenkinsConsole'
import { appendConsole, eachLimited, OPS_LOCAL_KEY, readLocal, rememberParams, toggleFavourite, touchRecent } from './opsLocal'
import { aiReach, VaultPane } from './VaultPane'
import { VaultReview } from './VaultReview'
import { openLink, openTarget, resetOpenTargets } from '../openLink'
import { changedOnly, changes, compareRows, diffMarks, fieldDiff, missingObject, parseSecret, pretty, withCopies } from './vaultJson'

const env = (name: string, vault: string | null, argo: string | null) => ({ env: name, vaultUrl: vault, argoUrl: argo, pulsars: [], vaultStatus: null, argoStatus: null })
const SITES: Site[] = [
  { key: 'CP', environments: [env('QAT', 'http://cp-vault-qat.example.invalid', 'http://cp-argocd-qat.example.invalid'), env('UAT', 'http://cp-vault-uat.example.invalid', null)] },
  { key: 'NP', environments: [env('UAT', 'http://np-vault-uat.example.invalid', null)] },
]
const CP_UAT = { site: 'CP', env: 'UAT' }
const NP_UAT = { site: 'NP', env: 'UAT' }

const opsError = (code: string, en: string): OpsError => ({ code, message_zh: en, message_en: en, retryable: false })
const secret = (path: string, data: Record<string, unknown>, version: number) => ({ path, data, version, createdTime: '2026-11-23T00:00:00Z', deleted: false, destroyed: false })
const callsOf = (cmd: string) => tauri.calls.filter((call) => call.cmd === cmd).map((call) => call.args.args as Record<string, unknown>)

beforeEach(() => {
  resetOpsCache()
  tauri.calls = []
  tauri.answer = () => undefined
  deletePersistedValue(OPS_LOCAL_KEY)
})

describe('a secret as JSON', () => {
  it('compares field by field and tints only the lines that change', () => {
    const before = { A: '1', B: '2', GONE: 'x' }
    const after = { A: '1', B: '3', NEW: 'y' }
    expect(fieldDiff(before, after)).toEqual({ changed: ['B'], added: ['NEW'], removed: ['GONE'] })
    const marks = diffMarks(before, after)
    // pretty() puts A on line 2, B on 3, GONE / NEW on 4.
    expect([...marks.left]).toEqual([[3, 'changed'], [4, 'removed']])
    expect([...marks.right]).toEqual([[3, 'changed'], [4, 'added']])
  })

  // The owner's case (2026-12-24): one line changed inside a field holding a 26-key object.
  const ENDPOINTS = Object.fromEntries(Array.from({ length: 26 }, (_, i) => [`SERVICE_${String.fromCharCode(65 + i)}`, `https://svc-${i}.example.net/api/v1/endpoint-with-a-long-name-${i}`]))
  const OWNER_BEFORE = { APP_NAME: 'demo', SERVICE_ENDPOINTS: ENDPOINTS, TIMEOUT_MS: 3000 }
  const OWNER_AFTER = { ...OWNER_BEFORE, SERVICE_ENDPOINTS: { ...ENDPOINTS, SERVICE_H: 'https://svc-7.example.net/api/v2/endpoint-with-a-long-name-7' } }
  const lineOf = (data: Record<string, unknown>, text: string): number => pretty(data).split('\n').findIndex((line) => line.includes(text)) + 1

  it('marks only the line that changed inside a block, counts it once, and lights the characters that differ', () => {
    expect(fieldDiff(OWNER_BEFORE, OWNER_AFTER)).toEqual({ changed: ['SERVICE_ENDPOINTS.SERVICE_H'], added: [], removed: [] })
    const marks = diffMarks(OWNER_BEFORE, OWNER_AFTER)
    const at = lineOf(OWNER_BEFORE, '"SERVICE_H"')
    expect(at).toBe(lineOf(OWNER_AFTER, '"SERVICE_H"'))
    // Not the block's "SERVICE_ENDPOINTS": { and } lines, not its 25 other keys.
    expect([...marks.left]).toEqual([[at, 'changed']])
    expect([...marks.right]).toEqual([[at, 'changed']])
    const cut = (data: Record<string, unknown>, span: [number, number]) => pretty(data).split('\n')[at - 1]!.slice(...span)
    expect(cut(OWNER_BEFORE, marks.spans.left.get(at)!)).toBe('1')
    expect(cut(OWNER_AFTER, marks.spans.right.get(at)!)).toBe('2')
    // Changes only: that one key inside its block, on each side.
    expect(changedOnly(OWNER_BEFORE, OWNER_AFTER)).toEqual({ before: { SERVICE_ENDPOINTS: { SERVICE_H: ENDPOINTS.SERVICE_H } }, after: { SERVICE_ENDPOINTS: { SERVICE_H: OWNER_AFTER.SERVICE_ENDPOINTS.SERVICE_H } } })
  })

  it('marks a key added or removed inside a block on its own side only, a block added whole on all its lines', () => {
    const before = { S: { a: 1, b: 2 }, T: { x: 1 } }
    const after = { S: { a: 1, c: 3 }, T: { x: 1, N: { p: 1, q: 2 } } }
    expect(fieldDiff(before, after)).toEqual({ changed: [], added: ['S.c', 'T.N'], removed: ['S.b'] })
    const marks = diffMarks(before, after)
    expect([...marks.left]).toEqual([[lineOf(before, '"b"'), 'removed']])
    const n = lineOf(after, '"N"')
    expect([...marks.right].sort(([a], [b]) => a - b)).toEqual([[lineOf(after, '"c"'), 'added'], [n, 'added'], [n + 1, 'added'], [n + 2, 'added'], [n + 3, 'added']])
    expect(marks.spans.left.size + marks.spans.right.size).toBe(0)
    expect(changedOnly(before, after)).toEqual({ before: { S: { b: 2 }, T: {} }, after: { S: { c: 3 }, T: { N: { p: 1, q: 2 } } } })
  })

  it('marks in a list only the items put in, taken out or changed, never the whole list, and keeps their places in changes only', () => {
    const before = { L: ['a', 'b', 'c'], M: [1, 2] }
    const lineIn = (data: Record<string, unknown>, text: string, from = 0): number => pretty(data).split('\n').findIndex((line, i) => i >= from && line.includes(text)) + 1
    // Same length, one item changed: that item, its differing characters lit.
    const same = { L: ['a', 'x', 'c'], M: [1, 2] }
    expect(fieldDiff(before, same)).toEqual({ changed: ['L[1]'], added: [], removed: [] })
    const sameMarks = diffMarks(before, same)
    expect([...sameMarks.left]).toEqual([[lineOf(before, '"b"'), 'changed']])
    expect([...sameMarks.right]).toEqual([[lineOf(same, '"x"'), 'changed']])
    expect(sameMarks.spans.right.get(lineOf(same, '"x"'))).toEqual([5, 6])
    expect(changedOnly(before, same)).toEqual({ before: { L: { '[1]': 'b' } }, after: { L: { '[1]': 'x' } } })
    // One put in at the end: that item only (the line before it only gains a comma).
    const end = { L: ['a', 'b', 'c'], M: [1, 2, 3] }
    expect(fieldDiff(before, end)).toEqual({ changed: [], added: ['M[2]'], removed: [] })
    const endMarks = diffMarks(before, end)
    expect([...endMarks.left]).toEqual([])
    expect([...endMarks.right]).toEqual([[lineIn(end, '3', lineOf(end, '"M"')), 'added']])
    expect(changedOnly(before, end)).toEqual({ before: { M: {} }, after: { M: { '[2]': 3 } } })
    // One put in the middle: that item only, not the ones after it (they only moved down one place).
    const middle = { L: ['a', 'new', 'b', 'c'], M: [1, 2] }
    expect(fieldDiff(before, middle)).toEqual({ changed: [], added: ['L[1]'], removed: [] })
    const midMarks = diffMarks(before, middle)
    expect([...midMarks.left]).toEqual([])
    expect([...midMarks.right]).toEqual([[lineOf(middle, '"new"'), 'added']])
    expect(changedOnly(before, middle)).toEqual({ before: { L: {} }, after: { L: { '[1]': 'new' } } })
    // One taken out of the middle: that item only, on the left.
    const out = { L: ['a', 'c'], M: [1, 2] }
    expect(fieldDiff(before, out)).toEqual({ changed: [], added: [], removed: ['L[1]'] })
    const outMarks = diffMarks(before, out)
    expect([...outMarks.left]).toEqual([[lineOf(before, '"b"'), 'removed']])
    expect([...outMarks.right]).toEqual([])
    expect(changedOnly(before, out)).toEqual({ before: { L: { '[1]': 'b' } }, after: { L: {} } })
    // Put in and changed beside it: both, each once.
    const both = { L: ['a', 'B', 'new', 'c'], M: [1, 2] }
    expect(fieldDiff(before, both)).toEqual({ changed: ['L[1]'], added: ['L[2]'], removed: [] })
    // A list of blocks: one put in the middle marks its own lines, not the blocks after it.
    const blocks = { H: [{ n: 'a', p: 1 }, { n: 'c', p: 3 }] }
    const blocksAfter = { H: [{ n: 'a', p: 1 }, { n: 'b', p: 2 }, { n: 'c', p: 3 }] }
    expect(fieldDiff(blocks, blocksAfter)).toEqual({ changed: [], added: ['H[1]'], removed: [] })
    const b = lineOf(blocksAfter, '"b"') - 1
    expect([...diffMarks(blocks, blocksAfter).right.keys()]).toEqual([b, b + 1, b + 2, b + 3])
  })

  it('still marks a top-level value, and a value that changed kind, whole', () => {
    const before = { A: { x: 1, y: 2 }, B: 'b' }
    const after = { A: 'flat', B: 'b' }
    expect(fieldDiff(before, after)).toEqual({ changed: ['A'], added: [], removed: [] })
    const marks = diffMarks(before, after)
    expect([...marks.left.keys()]).toEqual([2, 3, 4, 5])
    expect([...marks.right.keys()]).toEqual([2])
    // A key moved inside a block is no change: Vault keeps no order.
    expect(fieldDiff({ A: { x: 1, y: 2 } }, { A: { y: 2, x: 1 } })).toEqual({ changed: [], added: [], removed: [] })
  })

  it('two edits in one list mark only those two items, the alike ones between them standing across from themselves (recheck M1)', () => {
    const H = Array.from({ length: 14 }, (_, i) => `h${String(i + 1).padStart(2, '0')}`)
    const before = { B: H }
    // A broker swapped: one taken out of the middle, one put at the end.
    const swapped = { B: [...H.slice(0, 5), ...H.slice(6), 'h15'] }
    expect(fieldDiff(before, swapped)).toEqual({ changed: [], added: ['B[13]'], removed: ['B[5]'] })
    const marks = diffMarks(before, swapped)
    expect([...marks.left]).toEqual([[lineOf(before, '"h06"'), 'removed']])
    expect([...marks.right]).toEqual([[lineOf(swapped, '"h15"'), 'added']])
    expect(marks.spans.left.size + marks.spans.right.size).toBe(0)
    expect(changedOnly(before, swapped)).toEqual({ before: { B: { '[5]': 'h06' } }, after: { B: { '[13]': 'h15' } } })
    // One put in near the start and the last taken out; both ends taken out.
    expect(fieldDiff({ B: ['a', 'b', 'c', 'd', 'e'] }, { B: ['a', 'X', 'b', 'c', 'd'] })).toEqual({ changed: [], added: ['B[1]'], removed: ['B[4]'] })
    expect(fieldDiff({ B: ['a', 'b', 'c'] }, { B: ['b'] })).toEqual({ changed: [], added: [], removed: ['B[0]', 'B[2]'] })
    // Taken out and put in at one place after an earlier edit moved the places: no value changed kind there.
    expect(fieldDiff({ B: ['k', 'A', 'B', 'm'] }, { B: ['N', 'k', 'C', 'm'] })).toEqual({ changed: [], added: ['B[0]', 'B[2]'], removed: ['B[1]', 'B[2]'] })
    // A list item that changed kind is one change.
    expect(fieldDiff({ H: ['a', 's', 'c'] }, { H: ['a', { x: 1 }, 'c'] })).toEqual({ changed: ['H[1]'], added: [], removed: [] })
  })

  it('an entry changed after one put in or taken out before it is that change, on its own lines on each side (recheck K2)', () => {
    const o = (host: string, port: number) => ({ host: `${host}.example.net`, port })
    const before = { B: [o('a', 1), o('b', 1), o('c', 1), o('d', 1)] }
    // The owner's complaint: a host put in first, another's port changed.
    const after = { B: [o('n', 1), o('a', 1), o('b', 2), o('c', 1), o('d', 1)] }
    expect(fieldDiff(before, after)).toEqual({ changed: ['B[2].port'], added: ['B[0]'], removed: [] })
    expect(changes(before, after)).toEqual([{ mark: 'added', at: ['B', 0] }, { mark: 'changed', at: ['B', 1, 'port'], there: ['B', 2, 'port'] }])
    // Each side tints its own line of b's port and nothing of a, c or d; the new host whole on the right.
    const left = pretty(before).split('\n')
    const right = pretty(after).split('\n')
    const port = (lines: string[], host: string) => lines.findIndex((line) => line.includes(`"${host}.example.net"`)) + 2
    const marks = diffMarks(before, after)
    expect([...marks.left]).toEqual([[port(left, 'b'), 'changed']])
    expect([...marks.right]).toEqual([...[3, 4, 5, 6].map((n) => [n, 'added']), [port(right, 'b'), 'changed']])
    expect([left[port(left, 'b') - 1]!.trim(), right[port(right, 'b') - 1]!.trim()]).toEqual(['"port": 1', '"port": 2'])
    // Changes only: the entry under one name on both sides, its places on each (first, the left's).
    expect(changedOnly(before, after)).toEqual({ before: { B: { '[1→2]': { port: 1 } } }, after: { B: { '[0]': o('n', 1), '[1→2]': { port: 2 } } } })
    // Taken out first, the last one changed.
    expect(fieldDiff({ B: [o('a', 1), o('b', 1), o('c', 1)] }, { B: [o('b', 1), o('c', 2)] })).toEqual({ changed: ['B[1].port'], added: [], removed: ['B[0]'] })
  })

  it('lists the changes in the order the panes show them (the key path line names the first two)', () => {
    expect(changes({ A: 1, B: 2, C: 3 }, { B: 2, C: 4, D: 5 })).toEqual([{ mark: 'removed', at: ['A'] }, { mark: 'changed', at: ['C'] }, { mark: 'added', at: ['D'] }])
  })

  it('aligns a large secret without looking each key up from the top (recheck S2: the editor runs it on every key typed)', () => {
    const before = Object.fromEntries(Array.from({ length: 3000 }, (_, i) => [`KEY_${i}`, `value-${i}`]))
    const looks = vi.spyOn(Array.prototype, 'indexOf')
    const diff = fieldDiff(before, { ...before, KEY_5: 'changed' })
    const calls = looks.mock.calls.length
    looks.mockRestore()
    expect(diff).toEqual({ changed: ['KEY_5'], added: [], removed: [] })
    expect(calls).toBeLessThan(100)
  })

  it('finds every change\'s lines in one pass, so a 3,000-key secret\'s review opens without a pause (final check F10)', () => {
    const before = Object.fromEntries(Array.from({ length: 3000 }, (_, i) => [`KEY_${String(i).padStart(5, '0')}`, i % 7 === 0 ? { NESTED: i, MORE: [i] } : `value-${i}`]))
    const after = { ...before, KEY_02800: { NESTED: 2800, MORE: [-1] }, KEY_02999: 'changed' }
    const lines = pretty(before).split('\n').length
    const looks = vi.spyOn(JSON, 'stringify')
    const marks = diffMarks(before, after)
    const shown = changedOnly(before, after)
    const calls = looks.mock.calls.length
    looks.mockRestore()
    // A few strings per line (looked for from the top for every key, it was millions).
    expect(calls).toBeLessThan(8 * lines)
    const text = pretty(before).split('\n')
    const more = text.findIndex((line) => line.startsWith('  "KEY_02800"')) + 4
    expect(text[more - 1]!.trim()).toBe('2800')
    expect([...marks.left]).toEqual([[more, 'changed'], [lines - 1, 'changed']])
    expect(shown.after).toEqual({ KEY_02800: { MORE: { '[0]': -1 } }, KEY_02999: 'changed' })
  })

  it('accepts only a JSON object', () => {
    expect(parseSecret('{"A": 1}')).toEqual({ ok: true, data: { A: 1 } })
    expect(parseSecret('[1]')).toEqual({ ok: false, error: 'object' })
    expect(parseSecret('{').ok).toBe(false)
  })

  it('aligns two sites by key and builds the flat missing-config object', () => {
    const cp = { DB_HOST: 'pg-cp', PASSKEY_ORIGIN: 'https://cp', PASSKEY_RP_ID: 'cp' }
    const np = { DB_HOST: 'pg-np', LEGACY: 'x' }
    expect(compareRows(cp, np).map((row) => [row.key, row.state])).toEqual([['DB_HOST', 'both'], ['PASSKEY_ORIGIN', 'missing'], ['PASSKEY_RP_ID', 'missing'], ['LEGACY', 'extra']])
    // Flat: no path layer. Empty by default, the left's values on request, the not-yet-copied ones on request.
    expect(missingObject(cp, np, 'empty', 'all', new Set())).toEqual({ PASSKEY_ORIGIN: '', PASSKEY_RP_ID: '' })
    expect(missingObject(cp, np, 'left', 'notCopied', new Set(['PASSKEY_ORIGIN']))).toEqual({ PASSKEY_RP_ID: 'cp' })
    expect(withCopies(np, new Map([['PASSKEY_ORIGIN', 'https://np']]))).toEqual({ DB_HOST: 'pg-np', LEGACY: 'x', PASSKEY_ORIGIN: 'https://np' })
  })
})

describe('per-person conveniences', () => {
  it('remembers favourites, recent jobs and trigger parameters, never a password', () => {
    toggleFavourite('FPMS_NT/deploy')
    touchRecent('A/one'); touchRecent('B/two'); touchRecent('A/one')
    rememberParams('FPMS_NT/deploy', { SITE: 'CP', SECRET: 'p4ss' }, ['SECRET'])
    expect(readLocal()).toEqual({ favourites: ['FPMS_NT/deploy'], recent: ['A/one', 'B/two'], params: { 'FPMS_NT/deploy': { SITE: 'CP' } } })
    toggleFavourite('FPMS_NT/deploy')
    expect(readLocal().favourites).toEqual([])
  })

  it('finds the first error line in a console, not a passing summary', () => {
    expect(['Tests run: 212, Failures: 0', 'BUILD 0 errors', 'Pushing', 'denied: requested access is denied', 'Finished: FAILURE'].findIndex(isErrorLine)).toBe(3)
    expect(['ok', 'Finished: SUCCESS'].findIndex(isErrorLine)).toBe(-1)
  })

  it('opens on the place used last, else the first place with that system set', () => {
    expect(startPlace(SITES, { site: 'NP', env: 'UAT' }, 'vault')).toEqual(NP_UAT)
    expect(startPlace(SITES, { site: 'GONE', env: 'UAT' }, 'argocd')).toEqual({ site: 'CP', env: 'QAT' })
    expect(startPlace([], undefined, 'vault')).toEqual({ site: '', env: '' })
  })

  it('starts a trigger from each default, as Jenkins\' own form does (never the last build)', () => {
    const detail: JenkinsJobDetail = { fullName: 'j', buildable: true, builds: [], lastParameters: { ENV: 'UAT' }, parameters: [
      { name: 'SITE', kind: 'StringParameterDefinition', description: '', default: 'CP', choices: [], multiple: false },
      { name: 'ENV', kind: 'ChoiceParameterDefinition', description: '', default: 'QAT', choices: ['QAT', 'UAT'], multiple: false },
      { name: 'BRANCH', kind: 'StringParameterDefinition', description: '', default: null, choices: [], multiple: false },
    ] }
    expect(startingParams(detail)).toEqual({ SITE: 'CP', ENV: 'QAT', BRANCH: '' })
  })
})

describe('bounded work', () => {
  it('keeps only the newest console lines and continues a line cut between pieces', () => {
    let log = appendConsole({ lines: [''], dropped: 0 }, 'a\nb', 3)
    log = appendConsole(log, 'c\nd\ne', 3)
    expect(log).toEqual({ lines: ['bc', 'd', 'e'], dropped: 1 })
    const big = appendConsole({ lines: [''], dropped: 0 }, 'x\n'.repeat(120_000))
    expect(big.lines.length).toBe(50_000)
    expect(big.dropped).toBe(70_001)
  })

  it('reads at most six folders at once', async () => {
    let running = 0
    let most = 0
    await eachLimited(Array.from({ length: 300 }, (_, i) => i), 6, async () => {
      running += 1
      most = Math.max(most, running)
      await new Promise((resolve) => setTimeout(resolve, 0))
      running -= 1
    })
    expect(most).toBe(6)
  })
})

describe('the AI note under a secret', () => {
  const row = (op: string, perm: CapabilityRow['perm'], overrides: CapabilityRow['overrides'] = []): CapabilityRow =>
    ({ module: 'vault', op, default: 'deny', needsSite: true, perm, invalid: false, overrides, tools: [] })
  it('takes the nearest override: site × env, then site, then the row', () => {
    const rows = [row('reveal_values', 'deny', [{ site: 'CP', env: null, perm: 'ask' }, { site: 'cp', env: 'uat', perm: 'allow' }]), row('write_value', 'deny')]
    expect(aiReach(rows, CP_UAT)).toEqual({ read: 'allow', write: 'deny' })
    expect(aiReach(rows, { site: 'CP', env: 'QAT' })).toEqual({ read: 'ask', write: 'deny' })
    expect(aiReach(rows, NP_UAT)).toEqual({ read: 'deny', write: 'deny' })
    expect(aiReach([], NP_UAT)).toEqual({ read: 'deny', write: 'deny' })
  })
  it('reads the values row: 允许 on key names alone lets the AI read no value', () => {
    expect(aiReach([row('read_value', 'allow'), row('write_value', 'deny')], CP_UAT)).toEqual({ read: 'deny', write: 'deny' })
    expect(aiReach([row('read_value', 'deny'), row('reveal_values', 'ask'), row('write_value', 'deny')], CP_UAT)).toEqual({ read: 'ask', write: 'deny' })
  })
})

describe('the words', () => {
  it('has both languages for every key, with the same placeholders', () => {
    const keys = (Object.keys(EN) as Array<keyof typeof EN>).filter((key) => key.startsWith('ops.'))
    expect(keys.length).toBeGreaterThan(200)
    for (const key of keys) {
      const zh = ZH[key]
      const en: string = EN[key]
      expect(zh.length, key).toBeGreaterThan(0)
      expect(en.length, key).toBeGreaterThan(0)
      const slots = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort()
      expect(slots(zh), key).toEqual(slots(en))
    }
  })
})

describe('Vault', () => {
  const answerVault = (cmd: string, args: Record<string, unknown>): unknown => {
    const a = args.args as Record<string, unknown> | undefined
    if (cmd === 'vault_mounts') return [{ path: 'FPMS-NT-V2', version: '2' }]
    if (cmd === 'vault_list') return a?.path === '' ? ['auth/', 'common/'] : a?.path === 'auth/' ? ['uat', 'uat-swim-kyc'] : ['uat']
    if (cmd === 'vault_read') return secret(String(a?.path), { DB_HOST: 'pg-cp-uat.internal:5432', DB_PASSWORD: 'hunter2-full-value' }, 12)
    // Key names allowed, values not: the note under a secret follows the values row.
    if (cmd === 'ai_permissions_list') return [
      { module: 'vault', op: 'read_value', default: 'deny', needsSite: true, perm: 'allow', invalid: false, overrides: [], tools: [] },
      { module: 'vault', op: 'reveal_values', default: 'ask', needsSite: true, perm: 'deny', invalid: false, overrides: [], tools: [] },
    ]
    return undefined
  }

  it('picks a lane, then a namespace that has it, and shows a secret with every value in full', async () => {
    tauri.answer = answerVault
    render(<VaultPane place={CP_UAT} vaultUrl="http://cp-vault-uat.example.invalid" onCompare={() => undefined} />)
    const rows = (id: string) => screen.queryAllByTestId(id).map((row) => row.textContent)
    // A lane with how many namespaces have it, and no namespace yet.
    await waitFor(() => expect(rows('vault-lane-row')).toEqual(['uat2', 'uat-swim-kyc1']))
    expect(rows('vault-secret-row')).toEqual([])
    fireEvent.click(screen.getAllByTestId('vault-lane-row')[0]!)
    expect(screen.getAllByTestId('vault-secret-row').map((row) => row.lastChild!.textContent)).toEqual(['auth', 'common'])
    fireEvent.click(screen.getByTestId('vault-lane-back'))
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'KYC' } })
    expect(rows('vault-lane-row')).toEqual(['uat-swim-kyc1'])
    fireEvent.click(screen.getAllByTestId('vault-lane-row')[0]!)
    // The search was the lanes': the namespaces start whole.
    expect(screen.getByRole('searchbox')).toHaveValue('')
    fireEvent.click(screen.getAllByTestId('vault-secret-row')[0]!)
    await waitFor(() => expect(screen.getByTestId('vault-json').textContent).toContain('hunter2-full-value'))
    expect(callsOf('vault_read').at(-1)).toEqual({ site: 'CP', env: 'UAT', mount: 'FPMS-NT-V2', path: 'auth/uat-swim-kyc' })
    await waitFor(() => expect(screen.getByTestId('vault-ai-note').textContent).toMatch(/names/i))
    // Searching a key: names only, and Enter goes to the next.
    const find = screen.getByRole('textbox', { name: EN['json.find'] })
    const found = () => screen.getAllByTestId('json-row').filter((row) => row.dataset.found === 'true').map((row) => row.dataset.path)
    fireEvent.change(find, { target: { value: 'db_' } })
    expect(found()).toEqual(['DB_HOST', 'DB_PASSWORD'])
    fireEvent.keyDown(find, { key: 'Enter' })
    fireEvent.keyDown(find, { key: 'Enter' })
    expect(screen.getAllByTestId('json-row').find((row) => row.dataset.path === 'DB_PASSWORD')!.getAttribute('aria-selected')).toBe('true')
    fireEvent.change(find, { target: { value: 'hunter2' } })
    expect(found()).toEqual([])
  })

  it.each([
    ['deny', 'deny', 'ops.vault.ai_names_only'],
    ['ask', 'deny', 'ops.vault.ai_reads_ask'],
    ['allow', 'deny', 'ops.vault.ai_reads'],
    ['deny', 'ask', 'ops.vault.ai_writes'],
    ['ask', 'allow', 'ops.vault.ai_reads_ask_writes'],
    ['allow', 'ask', 'ops.vault.ai_reads_writes'],
  ] as const)('the note under a secret says both things: reading %s, changing %s', async (read, write, key) => {
    const row = (op: string, perm: CapabilityRow['perm']): CapabilityRow => ({ module: 'vault', op, default: 'deny', needsSite: true, perm, invalid: false, overrides: [], tools: [] })
    tauri.answer = (cmd, args) => (cmd === 'ai_permissions_list' ? [row('reveal_values', read), row('write_value', write)] : answerVault(cmd, args))
    render(<VaultPane place={CP_UAT} vaultUrl={null} onCompare={() => undefined} />)
    await waitFor(() => expect(screen.getAllByTestId('vault-lane-row')).toHaveLength(2))
    fireEvent.click(screen.getAllByTestId('vault-lane-row')[0]!)
    fireEvent.click(screen.getAllByTestId('vault-secret-row')[0]!)
    // The whole sentence and no other: reading on 允许 says the AI is not asking, also when it may change values.
    await waitFor(() => expect(screen.getByTestId('vault-ai-note').textContent).toBe(`${EN[key]}${EN['ops.vault.change_ai']}`))
  })

  it('changes one value in place and saves it through the review as a new version', async () => {
    tauri.answer = (cmd, args) => (cmd === 'vault_write' ? { version: 13 } : answerVault(cmd, args))
    render(<VaultPane place={CP_UAT} vaultUrl={null} onCompare={() => undefined} />)
    await waitFor(() => expect(screen.getAllByTestId('vault-lane-row')).toHaveLength(2))
    fireEvent.click(screen.getAllByTestId('vault-lane-row')[0]!)
    fireEvent.click(screen.getAllByTestId('vault-secret-row')[0]!)
    await waitFor(() => screen.getByTestId('vault-json'))
    const host = screen.getAllByTestId('json-row').find((row) => row.dataset.path === 'DB_HOST')!
    fireEvent.click(within(host).getByRole('button', { name: EN['json.edit'] }))
    const input = screen.getByRole('textbox', { name: EN['json.value_of'].replace('{path}', 'DB_HOST') })
    fireEvent.change(input, { target: { value: 'pg-new.internal:5432' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    const bar = screen.getByTestId('vault-inline-pending')
    expect(bar.textContent).toContain('DB_HOST')
    fireEvent.click(within(bar).getByRole('button', { name: EN['ops.compare.review_save'] }))
    await waitFor(() => screen.getByTestId('vault-review'))
    fireEvent.click(screen.getByTestId('vault-save'))
    await waitFor(() => expect(callsOf('vault_write')).toHaveLength(1))
    expect(callsOf('vault_write')[0]).toEqual({ site: 'CP', env: 'UAT', mount: 'FPMS-NT-V2', path: 'auth/uat', cas: 12, data: { DB_HOST: 'pg-new.internal:5432', DB_PASSWORD: 'hunter2-full-value' } })
  })

  it('keeps a secret that is in no namespace, reads folders inside folders, and says which could not be read', async () => {
    tauri.answer = (cmd, args) => {
      const path = (args.args as { path?: string } | undefined)?.path
      if (cmd !== 'vault_list') return answerVault(cmd, args)
      if (path === 'locked/') throw opsError('FORBIDDEN', 'Not allowed here.')
      return path === '' ? ['MCP', 'team/', 'locked/'] : path === 'team/' ? ['auth/'] : ['uat']
    }
    render(<VaultPane place={CP_UAT} vaultUrl={null} onCompare={() => undefined} />)
    fireEvent.click(await screen.findByTestId('vault-lane-row'))
    expect(screen.getByTestId('vault-secret-row').lastChild!.textContent).toBe('team/auth')
    expect(screen.getByTestId('vault-folders-failed').textContent).toContain('Not allowed here.')
    fireEvent.click(screen.getByTestId('vault-lane-back'))
    fireEvent.click(screen.getByTestId('vault-secret-row'))
    await waitFor(() => expect(callsOf('vault_read').at(-1)).toMatchObject({ path: 'MCP' }))
  })

  it('reads a mount of 300 service folders 8 at a time, keeping all 8 busy until the last', async () => {
    let running = 0
    let most = 0
    const pending: Array<() => void> = []
    tauri.answer = async (cmd, args) => {
      const a = args.args as Record<string, unknown> | undefined
      if (cmd !== 'vault_list') return answerVault(cmd, args)
      if (a?.path === '') return Array.from({ length: 300 }, (_, i) => `service-${i}/`)
      running += 1
      most = Math.max(most, running)
      await new Promise<void>((resolve) => pending.push(resolve))
      running -= 1
      return ['uat']
    }
    render(<VaultPane place={CP_UAT} vaultUrl={null} onCompare={() => undefined} />)
    for (let answered = 0; answered < 300; answered++) {
      await waitFor(() => expect(pending.length).toBeGreaterThan(0))
      // The pipe stays full: while folders remain, 8 are asked before any answer comes.
      if (answered <= 300 - 8) expect(running).toBe(8)
      act(() => pending.shift()!())
    }
    await waitFor(() => expect(screen.getByTestId('vault-lane-row').textContent).toBe('uat300'))
    expect(most).toBe(8)
    expect(callsOf('vault_list')).toHaveLength(301)
  })

  it('opens the editor on the secret as JSON', async () => {
    tauri.answer = answerVault
    render(<VaultPane place={CP_UAT} vaultUrl={null} onCompare={() => undefined} />)
    fireEvent.click((await screen.findAllByTestId('vault-lane-row'))[0]!)
    fireEvent.click(screen.getAllByTestId('vault-secret-row')[0]!)
    await waitFor(() => screen.getByTestId('vault-edit'))
    fireEvent.click(screen.getByTestId('vault-edit'))
    expect(screen.getByTestId('vault-editor').textContent).toContain('hunter2-full-value')
    expect(screen.getByTestId('vault-json-valid')).toBeInTheDocument()
    // Nothing changed yet: nothing to review.
    expect(screen.getByTestId('vault-review-open')).toBeDisabled()
  })

  it('has a pinned search next to Format: every match lit, current/total, Enter and Shift+Enter, ⌘F', async () => {
    tauri.answer = answerVault
    render(<VaultPane place={CP_UAT} vaultUrl={null} onCompare={() => undefined} />)
    fireEvent.click((await screen.findAllByTestId('vault-lane-row'))[0]!)
    fireEvent.click(screen.getAllByTestId('vault-secret-row')[0]!)
    await waitFor(() => screen.getByTestId('vault-edit'))
    fireEvent.click(screen.getByTestId('vault-edit'))
    const editor = screen.getByTestId('vault-editor')
    const bar = within(screen.getByTestId('vault-editor-toolbar')).getByTestId('find-bar')
    // In the toolbar row with Format, outside the editor's scrolling: scrolling the text never moves it.
    expect(bar.closest('.cm-editor, .cm-scroller')).toBeNull()
    const input = within(bar).getByTestId('find-input')
    expect(input).not.toHaveAttribute('placeholder')
    fireEvent.keyDown(editor.querySelector('.cm-content')!, { key: 'f', metaKey: true })
    expect(document.activeElement).toBe(input)
    fireEvent.change(input, { target: { value: '"' } })
    const total = editor.querySelectorAll('[data-found]').length
    expect(total).toBeGreaterThan(1)
    expect(within(bar).getByTestId('find-count').textContent).toBe(`1/${total}`)
    // The first ↩ goes to the one lit in the list and closes it; the next ones step on.
    fireEvent.keyDown(input, { key: 'Enter' })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(within(bar).getByTestId('find-count').textContent).toBe(`2/${total}`)
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })
    expect(within(bar).getByTestId('find-count').textContent).toBe(`${total}/${total}`)
    expect(editor.querySelectorAll('[data-found="here"]')).toHaveLength(1)
  })

  it('takes ⌘F that App\'s own handler, registered first, already prevented (the browser\'s find, in every module)', async () => {
    const app = (event: KeyboardEvent): void => { if (event.metaKey && event.key === 'f') event.preventDefault() }
    document.addEventListener('keydown', app)
    try {
      tauri.answer = answerVault
      render(<VaultPane place={CP_UAT} vaultUrl={null} onCompare={() => undefined} />)
      fireEvent.click((await screen.findAllByTestId('vault-lane-row'))[0]!)
      fireEvent.click(screen.getAllByTestId('vault-secret-row')[0]!)
      await waitFor(() => screen.getByTestId('vault-edit'))
      fireEvent.click(screen.getByTestId('vault-edit'))
      const input = within(screen.getByTestId('vault-editor-toolbar')).getByTestId('find-input')
      expect(fireEvent.keyDown(document.body, { key: 'f', metaKey: true })).toBe(false)
      expect(document.activeElement).toBe(input)
    } finally {
      document.removeEventListener('keydown', app)
    }
  })

  it('saves through the side-by-side review with the base version, and never overwrites a newer one', async () => {
    let online = 12
    tauri.answer = (cmd, args) => {
      const a = args.args as Record<string, unknown>
      if (cmd === 'vault_write') {
        if (a.cas !== online) throw opsError('CONFLICT', 'Someone saved a newer version.')
        online += 1
        return { version: online }
      }
      if (cmd === 'vault_read') return secret('auth/uat', { A: 'theirs' }, online)
      return undefined
    }
    online = 13 // someone saved after the person opened version 12
    const saved = vi.fn()
    render(<VaultReview place={CP_UAT} caps={null} mount="FPMS-NT-V2" path="auth/uat" before={{ A: '1', B: '2' }} after={{ A: '1', B: '3' }} baseVersion={12} onSaved={saved} onBack={() => undefined} onDiscard={() => undefined} />)
    expect(screen.getByTestId('vault-diff-counts').textContent).toMatch(/1.*changed/i)
    expect(screen.getByTestId('vault-review-left').querySelector('[data-mark="changed"]')?.textContent).toContain('"B": "2"')
    expect(screen.getByTestId('vault-review-right').querySelector('[data-mark="changed"]')?.textContent).toContain('"B": "3"')
    fireEvent.click(screen.getByTestId('vault-save'))
    await waitFor(() => screen.getByTestId('vault-conflict'))
    expect(saved).not.toHaveBeenCalled()
    expect(callsOf('vault_write')[0]).toEqual({ site: 'CP', env: 'UAT', mount: 'FPMS-NT-V2', path: 'auth/uat', data: { A: '1', B: '3' }, cas: 12 })
    // Compare again: the newer version becomes the left side, the person's change stays on the right.
    fireEvent.click(within(screen.getByTestId('vault-conflict')).getByRole('button'))
    await waitFor(() => expect(screen.getByTestId('vault-review-left').textContent).toContain('theirs'))
    fireEvent.click(screen.getByTestId('vault-save'))
    await waitFor(() => expect(saved).toHaveBeenCalledWith(14))
    expect(callsOf('vault_write')[1]!.cas).toBe(13)
  })

  it('a new secret whose path turned out to hold one the platform only lets be viewed: said, and nothing is saved over it', async () => {
    tauri.answer = (cmd) => {
      if (cmd === 'vault_write') throw opsError('CONFLICT', 'Someone saved a newer version.')
      if (cmd === 'vault_read') return { ...secret('auth/new', { A: '*******' }, 4), masked: true }
      return undefined
    }
    const saved = vi.fn()
    render(<VaultReview place={CP_UAT} caps={null} mount="FPMS-NT-V2" path="auth/new" before={null} after={{ A: 'mine' }} baseVersion={0} onSaved={saved} onBack={() => undefined} onDiscard={() => undefined} />)
    // Before: a new secret's save, counted against nothing and said as such.
    expect(screen.getByTestId('vault-diff-counts').textContent).toMatch(/1.*added/)
    expect(screen.getByTestId('fill-toggle')).toBeInTheDocument()
    expect(screen.getByTestId('vault-cas-note').textContent).toBe(EN['ops.vault.cas_note_new'])
    fireEvent.click(screen.getByTestId('vault-save'))
    await waitFor(() => screen.getByTestId('vault-conflict'))
    fireEvent.click(within(screen.getByTestId('vault-conflict')).getByRole('button'))
    expect((await screen.findByTestId('vault-review-masked')).textContent).toBe(EN['ops.vault.review_masked'])
    // The note does not say values show as ******* (none are shown here at all).
    for (const words of [EN, ZH]) expect(words['ops.vault.review_masked']).not.toContain('*******')
    // No save offered, and the masked version's side shows no values at all (no empty {} either): the note that says
    // why stands where they would be.
    expect(screen.queryByTestId('vault-save')).toBeNull()
    expect(screen.queryByTestId('vault-review-left')).toBeNull()
    expect(screen.getByTestId('vault-review-panes').contains(screen.getByTestId('vault-review-masked'))).toBe(true)
    expect(screen.getByTestId('vault-review-panes').textContent!.replace(EN['ops.vault.review_masked'], '')).not.toContain('*******')
    expect(screen.getByTestId('vault-review-right').textContent).toContain('"A": "mine"')
    // Nothing is compared: no look for what one side lacks, no "changes only".
    expect(screen.queryByTestId('fill-toggle')).toBeNull()
    expect(screen.queryByRole('button', { name: EN['ops.vault.changes_only'] })).toBeNull()
    // The left side does not say there is nothing above a note that says one is there: it names the version online.
    expect(screen.getByTestId('vault-review-left-head').textContent).not.toContain(EN['ops.vault.nothing_yet'])
    await waitFor(() => expect(screen.getByTestId('vault-review-left-head').textContent).toContain('Version 4'))
    // What is offered is said, nothing else: no grey strip of counts against a side not shown (the search stands
    // alone), no note on how a save is checked.
    expect(screen.queryByTestId('vault-diff-counts')).toBeNull()
    expect(screen.getByTestId('vault-review-find')).toBeInTheDocument()
    expect(screen.queryByTestId('vault-cas-note')).toBeNull()
    expect(screen.getByTestId('vault-review-panes').querySelector('[data-mark]')).toBeNull()
    expect(callsOf('vault_write')).toHaveLength(1)
    expect(saved).not.toHaveBeenCalled()
  })

  it('opens the first KV v2 mount Vault lists; nothing is preset', async () => {
    tauri.answer = (cmd, args) => cmd === 'vault_mounts' ? [{ path: 'kv-one', version: '1' }, { path: 'team-kv', version: '2' }] : answerVault(cmd, args)
    render(<VaultPane place={CP_UAT} vaultUrl={null} onCompare={() => undefined} />)
    await waitFor(() => expect(callsOf('vault_list')[0]).toEqual({ site: 'CP', env: 'UAT', mount: 'team-kv', path: '' }))
    expect(callsOf('vault_list').every((call) => call.mount === 'team-kv')).toBe(true)
  })

  it('when no mount can be listed, reads nothing until the person types one', async () => {
    tauri.answer = (cmd, args) => {
      if (cmd === 'vault_mounts') throw opsError('FORBIDDEN', 'Not allowed to list mounts.')
      return answerVault(cmd, args)
    }
    render(<VaultPane place={CP_UAT} vaultUrl={null} onCompare={() => undefined} />)
    expect((await screen.findByTestId('ops-problem')).textContent).toContain('Not allowed to list mounts.')
    expect(callsOf('vault_list')).toEqual([])
    fireEvent.change(screen.getByTestId('vault-mount-input'), { target: { value: ' my-kv ' } })
    fireEvent.submit(screen.getByTestId('vault-mount-form'))
    await waitFor(() => expect(callsOf('vault_list')[0]).toEqual({ site: 'CP', env: 'UAT', mount: 'my-kv', path: '' }))
  })

  it('a mount open and the list of mounts unread: no box to name one until asked for; a refresh lists them again and the one open stays', async () => {
    setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ vaultMount: { 'CP/UAT': 'team-kv' } }))
    let listed = false
    tauri.answer = (cmd, args) => {
      if (cmd !== 'vault_mounts') return answerVault(cmd, args)
      if (!listed) throw opsError('UNREACHABLE', 'No answer.')
      return [{ path: 'other-kv', version: '2' }, { path: 'team-kv', version: '2' }]
    }
    render(<VaultPane place={CP_UAT} vaultUrl={null} onCompare={() => undefined} />)
    await screen.findAllByTestId('vault-lane-row')
    expect(screen.queryByTestId('vault-mount-form')).toBeNull()
    fireEvent.click(screen.getByTestId('vault-level'))
    expect(screen.getByTestId('vault-mount-form').textContent).toContain(EN['ops.vault.mount_type'])
    fireEvent.click(screen.getByTestId('vault-level'))
    expect(screen.queryByTestId('vault-mount-form')).toBeNull()
    listed = true
    fireEvent.click(within(screen.getByTestId('vault-list')).getByRole('button', { name: EN['ops.common.refresh'] }))
    expect(await screen.findByTestId('vault-mount')).toBeTruthy()
    expect(screen.getByTestId('vault-level').textContent).toBe('team-kv')
    expect(callsOf('vault_list').every((call) => call.mount === 'team-kv')).toBe(true)
  })

  it('with no KV v2 mount listed, asks for one in plain words', async () => {
    tauri.answer = (cmd, args) => cmd === 'vault_mounts' ? [] : answerVault(cmd, args)
    render(<VaultPane place={CP_UAT} vaultUrl={null} onCompare={() => undefined} />)
    expect((await screen.findByTestId('vault-no-mount')).textContent).toBe('No mount could be read. Type a mount name above.')
    expect(callsOf('vault_list')).toEqual([])
  })

  it('hint text names no example paths', async () => {
    for (const words of [EN, ZH]) for (const key of ['ops.vault.find_lane', 'ops.compare.pick_both'] as const) expect(words[key], key).not.toMatch(/auth\//)
    tauri.answer = answerVault
    render(<VaultPane place={CP_UAT} vaultUrl={null} onCompare={() => undefined} />)
    fireEvent.click((await screen.findAllByTestId('vault-lane-row'))[0]!)
    fireEvent.click(screen.getByRole('button', { name: 'New secret' }))
    expect(screen.getByTestId('vault-new').querySelector('input')!.getAttribute('placeholder')).toBeNull()
  })

  it('says in one sentence what to do when the address cannot be reached; no "Open SASE" any more', async () => {
    tauri.answer = (cmd) => {
      if (cmd === 'vault_list') throw opsError('UNREACHABLE', 'Cannot reach Vault (vault.example.invalid).')
      if (cmd === 'vault_mounts') throw opsError('UNREACHABLE', 'Cannot reach Vault (vault.example.invalid).')
      return undefined
    }
    render(<VaultPane place={CP_UAT} vaultUrl={null} onCompare={() => undefined} />)
    const note = await screen.findByTestId('ops-problem')
    expect(note.dataset.code).toBe('UNREACHABLE')
    expect(note.textContent).toContain('Cannot reach Vault (vault.example.invalid).')
    expect(within(note).queryByRole('button', { name: 'Open SASE' })).toBeNull()
    // Not the platform token's refusal: nothing to replace.
    expect(within(note).queryByTestId('ops-renew-token')).toBeNull()
  })

  it('a read refused for the platform token says so and offers 换令牌, the 平台 form\'s address; any other refusal does not', async () => {
    for (const [code, said] of [['PLATFORM_TOKEN_EXPIRED', 'The platform token has expired'], ['PLATFORM_TOKEN_REJECTED', 'The platform does not accept this platform token']] as const) {
      tauri.answer = (cmd) => { if (cmd === 'vault_list' || cmd === 'vault_mounts') throw opsError(code, said); return undefined }
      render(<VaultPane place={CP_UAT} vaultUrl={null} onCompare={() => undefined} />)
      const note = await screen.findByTestId('ops-problem')
      expect(note.dataset.code).toBe(code)
      expect(note.textContent).toContain(said)
      const renew = within(note).getByTestId('ops-renew-token')
      expect(renew.textContent).toBe('Replace token')
      expect(renew.getAttribute('href')).toBe('#settings/connections/platform')
      cleanup()
    }
    tauri.answer = (cmd) => { if (cmd === 'vault_list' || cmd === 'vault_mounts') throw opsError('PLATFORM_OFF', 'The platform is not set up'); return undefined }
    render(<VaultPane place={CP_UAT} vaultUrl={null} onCompare={() => undefined} />)
    expect(within(await screen.findByTestId('ops-problem')).queryByTestId('ops-renew-token')).toBeNull()
  })

  it('in a narrow window the list and the secret scroll as one page, so the secret is not a thin strip under the list', async () => {
    tauri.answer = answerVault
    render(<VaultPane place={CP_UAT} vaultUrl={null} onCompare={() => undefined} />)
    const page = (await screen.findByTestId('vault-list')).parentElement!
    const main = page.querySelector(':scope > main')!
    expect(page.className.split(/\s+/)).toEqual(expect.arrayContaining(['max-md:flex-col', 'max-md:overflow-y-auto']))
    expect(main.className.split(/\s+/)).toEqual(expect.arrayContaining(['overflow-y-auto', 'max-md:flex-none', 'max-md:min-h-full', 'max-md:overflow-visible']))
  })
})

describe('Argo CD', () => {
  const app = (name: string, level: 'problem' | 'busy' | 'ok', health: string): ArgoApp =>
    ({ name, project: 'default', namespace: 'fpms', health, sync: 'Synced', operation: null, revision: 'abc1234', autoSync: false, verdict: { level, zh: `${name} 句`, en: `${name} sentence` } })
  const tree = (uid: string, kind: string, patch: Partial<ArgoTreeNode>): ArgoTreeNode =>
    ({ uid, group: '', kind, namespace: 'fpms', name: uid, health: '', message: '', reason: null, parents: [], createdAt: null, revision: null, version: 'v1', images: [], nodeName: null, containers: null, ...patch })
  const detail = (name: string): ArgoAppDetail => ({
    ...app(name, 'problem', 'Degraded'), repo: 'git@example.invalid:fpms/deploy.git', path: 'qat/fpms-nt', targetRevision: 'main', operationMessage: null, operationFinishedAt: null, conditions: [],
    resources: [{ group: 'apps', kind: 'Deployment', namespace: 'fpms', name: 'ccms', health: 'Degraded', message: 'ImagePullBackOff', sync: 'Synced' }],
    pods: [{ name: 'ccms-7bc8-bad', namespace: 'fpms', health: 'Degraded' }, { name: 'ccms-7bc8-ok', namespace: 'fpms', health: 'Healthy' }],
    tree: [
      tree('dep', 'Deployment', { name: 'ccms', health: 'Degraded' }),
      tree('rs', 'ReplicaSet', { name: 'ccms-7bc8', parents: ['dep'], revision: '12' }),
      tree('old', 'ReplicaSet', { name: 'ccms-6aa1', parents: ['dep'], revision: '11' }),
      tree('p1', 'Pod', { name: 'ccms-7bc8-ok', parents: ['rs'], health: 'Healthy' }),
      tree('p2', 'Pod', { name: 'ccms-7bc8-bad', parents: ['rs'], health: 'Degraded', reason: 'ImagePullBackOff', message: 'Back-off pulling image' }),
      tree('sec', 'Secret', { name: 'ccms-env' }),
    ],
    history: [{ id: 5, revision: 'abc1234', deployedAt: '2026-11-23T00:00:00Z', repo: '', path: 'qat' }, { id: 4, revision: 'def5678', deployedAt: '2026-11-22T00:00:00Z', repo: '', path: 'qat' }],
  })

  it('puts problem apps first, shows how the app stands in its bar (no sentence), and syncs only after asking', async () => {
    tauri.answer = (cmd, args) => {
      const a = args.args as Record<string, unknown>
      if (cmd === 'argocd_list_apps') return [app('fpms-nt', 'problem', 'Degraded'), app('auth', 'ok', 'Healthy')]
      if (cmd === 'argocd_app') return detail(String(a.app))
      if (cmd === 'argocd_sync') return app(String(a.app), 'busy', 'Progressing')
      return undefined
    }
    render(<ArgoPane place={{ site: 'CP', env: 'QAT' }} argoUrl="http://cp-argocd-qat.example.invalid" />)
    await waitFor(() => expect(screen.getAllByTestId('argo-app-row').map((row) => row.firstElementChild!.textContent)).toEqual(['fpms-nt', 'auth']))
    // Each row shows the revision Argo CD deployed, short.
    expect(screen.getAllByTestId('argo-app-rev').map((rev) => rev.textContent)).toEqual(['abc1234', 'abc1234'])
    expect(screen.getAllByTestId('argo-app-row')[0]!.querySelector('svg')!.getAttribute('aria-label')).toBe('Has a problem')
    await waitFor(() => expect(screen.getByTestId('argo-bar-health').textContent).toBe('Has a problem'))
    expect(screen.queryByTestId('argo-verdict')).toBeNull()
    expect(screen.getByTestId('argo-app').textContent).not.toContain('fpms-nt sentence')
    // An app opens on its map; its overview lists what is wrong.
    expect(screen.getByRole('tab', { selected: true }).textContent).toBe(EN['ops.argo.tab_map'])
    fireEvent.click(screen.getByRole('tab', { name: EN['ops.argo.tab_overview'] }))
    expect(screen.getByTestId('argo-resources').textContent).toContain('ImagePullBackOff')
    fireEvent.click(screen.getByTestId('argo-sync'))
    expect(callsOf('argocd_sync')).toHaveLength(0)
    fireEvent.click(screen.getByTestId('argo-sync-confirm'))
    await waitFor(() => expect(callsOf('argocd_sync')).toEqual([{ site: 'CP', env: 'QAT', app: 'fpms-nt' }]))
  })

  // Owner 2026-11-30: no rollback and no delete anywhere in the Argo page (an AI's argocd_rollback asks in its own popup).
  it('offers neither rollback nor delete, in any tab', async () => {
    tauri.answer = (cmd, args) => {
      if (cmd === 'argocd_list_apps') return [app('fpms-nt', 'problem', 'Degraded')]
      if (cmd === 'argocd_app') return detail(String((args.args as Record<string, unknown>).app))
      return undefined
    }
    render(<ArgoPane place={{ site: 'CP', env: 'QAT' }} argoUrl={null} />)
    await screen.findByTestId('argo-app-bar')
    for (const tab of ['Overview', 'History']) {
      fireEvent.click(screen.getByRole('tab', { name: tab }))
      expect(screen.queryByRole('button', { name: /roll ?back|delete/i })).toBeNull()
    }
  })

  it('filters apps by health and sync with counts, any within a group and both across groups', async () => {
    tauri.answer = (cmd, args) => {
      if (cmd === 'argocd_list_apps') return [app('fpms-nt', 'problem', 'Degraded'), { ...app('wallet', 'busy', 'Healthy'), sync: 'OutOfSync' }, app('auth', 'ok', 'Healthy')]
      if (cmd === 'argocd_app') return detail(String((args.args as Record<string, unknown>).app))
      return undefined
    }
    render(<ArgoPane place={{ site: 'CP', env: 'QAT' }} argoUrl={null} />)
    await waitFor(() => expect(screen.getAllByTestId('argo-app-row')).toHaveLength(3))
    expect(screen.queryByTestId('argo-filter')).toBeNull()
    fireEvent.click(screen.getByTestId('argo-filter-button'))
    const option = (state: string): HTMLElement => screen.getAllByTestId('argo-filter-option').find((one) => one.dataset.state === state)!
    expect(['Degraded', 'Healthy', 'Missing', 'OutOfSync', 'Synced'].map((s) => option(s).textContent!.match(/\d+$/)![0])).toEqual(['1', '2', '0', '1', '2'])
    const names = (): string[] => screen.getAllByTestId('argo-app-row').map((row) => row.firstElementChild!.textContent!)
    fireEvent.click(option('Healthy'))
    expect(names()).toEqual(['wallet', 'auth'])
    fireEvent.click(option('Degraded'))
    expect(names()).toEqual(['fpms-nt', 'wallet', 'auth'])
    fireEvent.click(option('OutOfSync'))
    expect(names()).toEqual(['wallet'])
    expect(screen.getByTestId('argo-filter-button').textContent).toBe('Filter3')
    fireEvent.click(option('Degraded'))
    fireEvent.click(option('Healthy'))
    fireEvent.click(option('OutOfSync'))
    fireEvent.click(option('Missing'))
    expect(screen.getByTestId('argo-no-match')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('argo-filter-clear'))
    expect(names()).toHaveLength(3)
  })

  it('restarts and syncs a workload from its card, and restarts a pod from its panel, each only after asking', async () => {
    tauri.answer = (cmd, args) => {
      const a = args.args as Record<string, unknown>
      if (cmd === 'argocd_list_apps') return [app('fpms-nt', 'problem', 'Degraded')]
      if (cmd === 'argocd_app') return detail(String(a.app))
      if (cmd === 'argocd_sync_resource') return app('fpms-nt', 'busy', 'Progressing')
      if (cmd === 'argocd_restart' || cmd === 'argocd_restart_pod') return { done: true }
      if (cmd === 'argocd_pod') return { name: a.pod, namespace: a.namespace, phase: 'Running', nodeName: null, startedAt: null, containers: [] }
      if (cmd === 'argocd_events') return []
      return undefined
    }
    render(<Caps.Provider value={PLACES.direct}><ArgoPane place={{ site: 'CP', env: 'QAT' }} argoUrl={null} /></Caps.Provider>)
    fireEvent.click(await screen.findByRole('tab', { name: 'Map' }))
    const loads = (): number => callsOf('argocd_app').length
    const before = loads()
    fireEvent.click(screen.getByTestId('argo-map-restart'))
    expect(screen.getByTestId('argo-action-text').textContent).toContain('CP QAT')
    expect(callsOf('argocd_restart')).toHaveLength(0)
    fireEvent.click(screen.getByTestId('argo-action-confirm'))
    await waitFor(() => expect(callsOf('argocd_restart')).toEqual([{ site: 'CP', env: 'QAT', app: 'fpms-nt', group: '', kind: 'Deployment', version: 'v1', resource: 'ccms', namespace: 'fpms' }]))
    await waitFor(() => expect(loads()).toBeGreaterThan(before))
    fireEvent.click(screen.getByTestId('argo-map-sync'))
    fireEvent.click(screen.getByTestId('argo-action-confirm'))
    await waitFor(() => expect(callsOf('argocd_sync_resource')).toEqual([{ site: 'CP', env: 'QAT', app: 'fpms-nt', group: '', kind: 'Deployment', resource: 'ccms', namespace: 'fpms' }]))
    // From the pod's panel: restart this pod, or sync the workload it belongs to.
    fireEvent.click(screen.getAllByTestId('argo-map-pod').find((p) => p.dataset.tone === 'bad')!)
    const drawer = await screen.findByTestId('argo-node-drawer')
    expect(within(drawer).getByTestId('argo-node-sync').textContent).toBe('Sync ccms')
    fireEvent.click(within(drawer).getByTestId('argo-node-restart-pod'))
    fireEvent.click(await screen.findByTestId('argo-action-confirm'))
    await waitFor(() => expect(callsOf('argocd_restart_pod')).toEqual([{ site: 'CP', env: 'QAT', app: 'fpms-nt', pod: 'ccms-7bc8-bad', namespace: 'fpms' }]))
    // A ReplicaSet's panel has a log too: its pods to pick from, the broken one first.
    fireEvent.keyDown(screen.getByTestId('argo-node-drawer'), { key: 'Escape' })
    await waitFor(() => expect(screen.queryByTestId('argo-node-drawer')).toBeNull())
    fireEvent.click(screen.getAllByTestId('argo-map-node').find((n) => n.dataset.key === 'rs')!)
    fireEvent.click(within(await screen.findByTestId('argo-node-drawer')).getByTestId('argo-node-tab-logs'))
    expect([...screen.getByTestId('argo-node-pod-pick').querySelectorAll('[role="radio"]')].map((b) => [b.textContent, b.getAttribute('aria-checked')])).toEqual([['ccms-7bc8-bad', 'true'], ['ccms-7bc8-ok', 'false']])
  })

  it('filters the relationship map to the workloads in one state, with counts', async () => {
    const withHealthy = (name: string): ArgoAppDetail => ({ ...detail(name), tree: [...detail(name).tree,
      tree('ss', 'StatefulSet', { name: 'ledger', health: 'Healthy' }), tree('ss-0', 'Pod', { name: 'ledger-0', parents: ['ss'], health: 'Healthy' })] })
    tauri.answer = (cmd, args) => cmd === 'argocd_list_apps' ? [app('fpms-nt', 'problem', 'Degraded')] : cmd === 'argocd_app' ? withHealthy(String((args.args as Record<string, unknown>).app)) : undefined
    render(<ArgoPane place={{ site: 'CP', env: 'QAT' }} argoUrl={null} />)
    fireEvent.click(await screen.findByRole('tab', { name: 'Map' }))
    const keys = (): string[] => screen.getAllByTestId('argo-map-node').map((n) => n.dataset.key!).filter((k) => !k.startsWith('#'))
    expect(screen.getByTestId('argo-map-filter').textContent).toBe('All2Problems1Rolling out0Healthy1')
    expect(screen.getByTestId('argo-map-show-busy')).toBeDisabled()
    fireEvent.click(screen.getByTestId('argo-map-show-ok'))
    expect(keys()).toEqual(['ss', 'ss#pods'])
    expect(screen.queryByTestId('argo-map-group-all')).toBeNull()
    fireEvent.click(screen.getByTestId('argo-map-show-bad'))
    expect(keys()).toEqual(['dep', 'rs'])
    fireEvent.click(screen.getByTestId('argo-map-show-all'))
    expect(keys()).toEqual(['dep', 'rs', 'ss', 'ss#pods'])
  })

  it('lists one kind of the fine resources in a sheet: newest first, found by name, the one picked beside the list; a resource row opens it too', async () => {
    const withMaps = (name: string): ArgoAppDetail => ({ ...detail(name),
      resources: [...detail(name).resources, { group: '', kind: 'ConfigMap', namespace: 'fpms', name: 'env-js', health: '', message: '', sync: 'Synced' }],
      tree: [...detail(name).tree,
        tree('cm1', 'ConfigMap', { name: 'env-js', createdAt: '2025-09-10T09:19:01Z' }),
        tree('cm2', 'ConfigMap', { name: 'irms-api-host-config', createdAt: '2026-05-20T00:00:00Z' }),
        tree('cm3', 'ConfigMap', { name: 'config-json', createdAt: '2025-09-10T09:19:01Z' })] })
    tauri.answer = (cmd, args) => {
      const a = args.args as Record<string, unknown>
      if (cmd === 'argocd_list_apps') return [app('fpms-nt', 'problem', 'Degraded')]
      if (cmd === 'argocd_app') return withMaps(String(a.app))
      if (cmd === 'argocd_events') return []
      if (cmd === 'argocd_manifest') return { apiVersion: 'v1', kind: a.kind, metadata: { name: a.resource } }
      return undefined
    }
    render(<ArgoPane place={{ site: 'CP', env: 'QAT' }} argoUrl={null} />)
    fireEvent.click(await screen.findByRole('tab', { name: 'Map' }))
    const card = screen.getAllByTestId('argo-map-node').find((n) => n.dataset.key === '#kind:ConfigMap')!
    expect(card.textContent).toContain('3 × ConfigMap')
    expect(within(card).getByTestId('argo-map-group-band').textContent).toBe('All fineconfig-jsonenv-js+1')
    fireEvent.click(within(card).getByTestId('argo-map-group-all'))
    const sheet = await screen.findByTestId('argo-kind-sheet')
    const names = (): string[] => within(sheet).queryAllByTestId('argo-kind-row').map((r) => r.querySelector('span span')!.textContent!)
    expect(names()).toEqual(['irms-api-host-config', 'config-json', 'env-js'])
    // The newest is shown first; picking another swaps the right side, nothing closes.
    await waitFor(() => expect(callsOf('argocd_manifest').at(-1)).toMatchObject({ kind: 'ConfigMap', resource: 'irms-api-host-config' }))
    fireEvent.click(within(sheet).getAllByTestId('argo-kind-row')[2]!)
    await waitFor(() => expect(callsOf('argocd_manifest').at(-1)).toMatchObject({ kind: 'ConfigMap', resource: 'env-js' }))
    expect(within(sheet).getAllByTestId('argo-kind-row')[2]!.getAttribute('aria-current')).toBe('true')
    expect(within(sheet).getByTestId('argo-node-view').textContent).toContain('env-js')
    fireEvent.change(within(sheet).getByTestId('argo-kind-find'), { target: { value: 'IRMS' } })
    expect(names()).toEqual(['irms-api-host-config'])
    fireEvent.change(within(sheet).getByTestId('argo-kind-find'), { target: { value: 'nope' } })
    expect(within(sheet).getByTestId('argo-kind-none').textContent).toBe('No name holds “nope”.')
    fireEvent.keyDown(sheet, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByTestId('argo-kind-sheet')).toBeNull())
    // A row of 资源 opens it at that one; closing goes back to 资源.
    fireEvent.click(screen.getByRole('tab', { name: 'Resources' }))
    fireEvent.click(screen.getAllByTestId('argo-resource-open').find((b) => b.textContent?.includes('env-js'))!)
    const again = await screen.findByTestId('argo-kind-sheet')
    expect(within(again).getAllByTestId('argo-kind-row').find((r) => r.getAttribute('aria-current'))!.textContent).toContain('env-js')
    fireEvent.click(within(again).getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(screen.queryByTestId('argo-kind-sheet')).toBeNull())
    expect(screen.getByRole('tab', { name: 'Resources' }).getAttribute('aria-selected')).toBe('true')
  })

  it('finds a pod by name in the map: every workload stays, the place holding the pod is the one found, the pod is marked and brought into view', async () => {
    window.HTMLElement.prototype.scrollIntoView = vi.fn()
    const withLedger = (name: string): ArgoAppDetail => ({ ...detail(name), tree: [...detail(name).tree,
      tree('ss', 'StatefulSet', { name: 'ledger', health: 'Healthy' }), tree('ss-0', 'Pod', { name: 'ledger-0', parents: ['ss'], health: 'Healthy' })] })
    tauri.answer = (cmd, args) => cmd === 'argocd_list_apps' ? [app('fpms-nt', 'problem', 'Degraded')] : cmd === 'argocd_app' ? withLedger(String((args.args as Record<string, unknown>).app)) : undefined
    render(<ArgoPane place={{ site: 'CP', env: 'QAT' }} argoUrl={null} />)
    await screen.findByTestId('argo-map')
    const keys = (): string[] => screen.getAllByTestId('argo-map-node').map((n) => n.dataset.key!).filter((k) => !k.startsWith('#'))
    fireEvent.change(screen.getByTestId('argo-map-find-input'), { target: { value: 'LEDGER-0' } })
    expect(keys()).toEqual(['dep', 'rs', 'ss', 'ss#pods'])
    expect(screen.getByTestId('argo-map-find-count').textContent).toBe('1/1')
    expect(screen.getAllByTestId('argo-map-node').filter((n) => n.dataset.find).map((n) => [n.dataset.key, n.dataset.find])).toEqual([['ss#pods', 'current']])
    expect(screen.getAllByTestId('argo-map-pod').filter((p) => p.dataset.match).map((p) => p.title)).toEqual(['ledger-0'])
    await waitFor(() => expect(window.HTMLElement.prototype.scrollIntoView).toHaveBeenCalled())
    // The list of what was found goes first.
    fireEvent.keyDown(screen.getByTestId('argo-map-find-input'), { key: 'Escape' })
    fireEvent.keyDown(screen.getByTestId('argo-map-find-input'), { key: 'Escape' })
    expect(keys()).toEqual(['dep', 'rs', 'ss', 'ss#pods'])
    expect(screen.queryByTestId('argo-map-find-count')).toBeNull()
  })

  it('in a narrow window the app list and the app scroll as one page, so the map is not a thin strip under a long list', async () => {
    tauri.answer = (cmd, args) => cmd === 'argocd_list_apps' ? [app('fpms-nt', 'problem', 'Degraded')] : cmd === 'argocd_app' ? detail(String((args.args as Record<string, unknown>).app)) : undefined
    render(<ArgoPane place={{ site: 'CP', env: 'QAT' }} argoUrl={null} />)
    await screen.findByTestId('argo-map')
    const page = screen.getByTestId('argo-list').parentElement!
    const main = page.querySelector('main')!
    expect(page.className.split(/\s+/)).toEqual(expect.arrayContaining(['max-md:flex-col', 'max-md:overflow-y-auto']))
    expect(main.className.split(/\s+/)).toEqual(expect.arrayContaining(['overflow-y-auto', 'max-md:flex-none', 'max-md:min-h-full', 'max-md:overflow-visible']))
  })

  it('draws the relationship map with folding wires, and opens a pod in a side panel with its summary, events and log', async () => {
    window.HTMLElement.prototype.scrollIntoView = vi.fn()
    tauri.answer = (cmd, args) => {
      const a = args.args as Record<string, unknown>
      if (cmd === 'argocd_list_apps') return [app('fpms-nt', 'problem', 'Degraded')]
      if (cmd === 'argocd_app') return detail(String(a.app))
      if (cmd === 'argocd_pod') return { name: a.pod, namespace: a.namespace, phase: 'Pending', nodeName: 'node-a', startedAt: null,
        containers: [{ name: 'ccms', image: 'registry.example.invalid/ccms:abc', ready: false, restarts: 4, state: 'waiting', reason: 'ImagePullBackOff', message: 'Back-off pulling image', since: null }] }
      if (cmd === 'argocd_events') return [{ kind: 'Warning', reason: 'BackOff', message: 'Back-off pulling image', count: 3, first: null, last: null }]
      if (cmd === 'argocd_manifest') return { apiVersion: 'v1', kind: 'Pod', metadata: { name: a.resource, namespace: a.namespace }, spec: { nodeName: 'node-a' } }
      if (cmd === 'argocd_logs') return [{ content: JSON.stringify({ time: '2026-11-25T17:30:01Z', level: 'error', msg: 'pull failed', image: 'ccms' }), time: '' }, { content: 'plain line', time: '' }]
      return undefined
    }
    render(<ArgoPane place={{ site: 'CP', env: 'QAT' }} argoUrl={null} />)
    fireEvent.click(await screen.findByRole('tab', { name: 'Map' }))
    expect(screen.getByTestId('argo-map').dataset.style).toBe('tree')
    expect(screen.getByTestId('argo-map-lead').textContent).toBe("1 of 2 pods won't start.")
    expect(screen.getAllByTestId('argo-map-node').filter((n) => n.dataset.trouble).map((n) => n.dataset.key)).toEqual(['#app', 'dep', 'rs'])
    const nodeOf = (key: string): HTMLElement | undefined => screen.queryAllByTestId('argo-map-node').find((n) => n.dataset.key === key)
    // Every card says how its pods stand; the version's band also shows them as squares.
    expect(within(nodeOf('rs')!).getByTestId('argo-map-band').textContent).toContain('1 of 2 pods with a problem')
    expect(within(nodeOf('#app')!).getByTestId('argo-map-band').textContent).toContain('1 of 2 pods with a problem')
    expect(nodeOf('#kind:Secret')!.textContent).toContain('1 × Secret')
    expect(screen.getByTestId('argo-map-olds').textContent).toBe('1 old versions, no pods')
    // Nothing opens by itself; folding hides a workload's versions.
    expect(screen.queryByTestId('argo-node-drawer')).toBeNull()
    fireEvent.click(screen.getByTestId('argo-map-fold'))
    expect(nodeOf('rs')).toBeUndefined()
    fireEvent.click(screen.getByTestId('argo-map-fold'))
    // A version's foot opens its pod's log directly.
    fireEvent.click(within(nodeOf('rs')!).getByTestId('argo-map-open-logs'))
    expect(within(await screen.findByTestId('argo-node-drawer')).getByTestId('argo-node-tab-logs').getAttribute('aria-selected')).toBe('true')
    fireEvent.keyDown(screen.getByTestId('argo-node-drawer'), { key: 'Escape' })
    await waitFor(() => expect(screen.queryByTestId('argo-node-drawer')).toBeNull())
    // The broken pod opens in the side panel: its containers read live, its events, its log read as JSON.
    fireEvent.click(screen.getAllByTestId('argo-map-pod').find((p) => p.dataset.tone === 'bad')!)
    const drawer = await screen.findByTestId('argo-node-drawer')
    await waitFor(() => expect(within(drawer).getByTestId('argo-node-container').textContent).toMatch(/^ccmsContainer is waiting because of ImagePullBackOff\. It is not started and not ready\.$/))
    expect(callsOf('argocd_pod')).toEqual([{ site: 'CP', env: 'QAT', app: 'fpms-nt', pod: 'ccms-7bc8-bad', namespace: 'fpms' }])
    fireEvent.click(within(drawer).getByTestId('argo-node-tab-events'))
    expect((await within(drawer).findByTestId('argo-node-events')).textContent).toContain('BackOff×3')
    fireEvent.click(within(drawer).getByTestId('argo-node-tab-logs'))
    await waitFor(() => expect(within(drawer).getAllByTestId('argo-log-line').map((l) => l.textContent)).toEqual([`${clockOf('2026-11-25T17:30:01Z')}ERRORpull failed image=ccms`, 'plain line']))
    fireEvent.click(within(drawer).getByTestId('argo-logs-errors'))
    expect(within(drawer).getAllByTestId('argo-log-line')).toHaveLength(1)
    fireEvent.change(within(drawer).getByTestId('argo-logs-find'), { target: { value: 'pull' } })
    expect(within(drawer).getByTestId('argo-logs-count').textContent).toBe('1 line')
    // The manifest is on 概要, under the summary rows.
    fireEvent.click(within(drawer).getByTestId('argo-node-tab-summary'))
    expect((await within(drawer).findByTestId('argo-node-manifest')).textContent).toContain('kind: Pod')
    fireEvent.change(within(drawer).getByTestId('argo-manifest-find'), { target: { value: 'node' } })
    expect(within(drawer).getByTestId('argo-manifest-count').textContent).toBe('1/2')
    // The first ↩ goes to the one lit in the list and closes it; the next ones step on.
    fireEvent.keyDown(within(drawer).getByTestId('argo-manifest-find'), { key: 'Enter' })
    fireEvent.keyDown(within(drawer).getByTestId('argo-manifest-find'), { key: 'Enter' })
    expect(within(drawer).getByTestId('argo-manifest-count').textContent).toBe('2/2')
    expect(within(drawer).getByTestId('argo-node-manifest').querySelectorAll('mark')).toHaveLength(2)
    // Read once on opening: coming back to 概要 shows what was read.
    expect(callsOf('argocd_manifest').filter((c) => c.kind === 'Pod')).toEqual(Array(1).fill({ site: 'CP', env: 'QAT', app: 'fpms-nt', kind: 'Pod', group: '', version: 'v1', resource: 'ccms-7bc8-bad', namespace: 'fpms' }))
    fireEvent.keyDown(drawer, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByTestId('argo-node-drawer')).toBeNull())
    fireEvent.click(screen.getByTestId('argo-map-style-rows'))
    expect(screen.getByTestId('argo-map').dataset.style).toBe('rows')
    expect(screen.getAllByTestId('argo-map-node').map((n) => n.textContent)).toEqual(['ccmsVersion 12，2 pods'])
  })
})

describe('Jenkins', () => {
  const JOB = 'FPMS_NT/player-service-deploy'
  const param = (name: string, kind: string, patch: Record<string, unknown> = {}) => ({ name, kind, description: '', default: null, choices: [], multiple: false, ...patch })
  const builds = (extra: Record<string, unknown> = {}) => ({ fullName: JOB, buildable: true, lastParameters: { SITE: 'CP', ENV: 'QAT', SERVICES: 'auth' },
    builds: [{ number: 241, result: 'FAILURE', building: false, timestamp: Date.now() - 180_000, durationMs: 134_000, by: 'Started by upstream project "FPMS_NT/swim-pr" build number 27,066', parameters: { SITE: 'CP', ENV: 'QAT', SERVICES: 'auth', OLD_FLAG: 'x' } },
      { number: 240, result: 'SUCCESS', building: false, timestamp: Date.now() - 2 * 86_400_000, durationMs: 90_000, by: 'zehan', parameters: {} }],
    parameters: [param('SITE', 'StringParameterDefinition', { default: 'CP' }), param('ENV', 'ChoiceParameterDefinition', { default: 'QAT', choices: ['QAT', 'UAT'] }),
      param('TOKEN', 'PasswordParameterDefinition'), param('SERVICES', 'CascadeChoiceParameter')], ...extra })
  const jobs = [{ name: 'FPMS_NT', fullName: 'FPMS_NT', kind: 'folder', status: 'unknown', depth: 0 }, { name: 'player-service-deploy', fullName: JOB, kind: 'job', status: 'failed', depth: 1 }]

  it('in a narrow window the job list and the job scroll as one page, so the job is not a thin strip under the list', async () => {
    tauri.answer = (cmd) => (cmd === 'jenkins_list_jobs' ? jobs : undefined)
    render(<JenkinsPane jenkinsUrl="http://jenkins.example.invalid" />)
    const page = (await screen.findByTestId('jenkins-list')).parentElement!
    const main = page.querySelector(':scope > main')!
    expect(page.className.split(/\s+/)).toEqual(expect.arrayContaining(['max-md:flex-col', 'max-md:overflow-y-auto']))
    expect(main.className.split(/\s+/)).toEqual(expect.arrayContaining(['overflow-y-auto', 'max-md:flex-none', 'max-md:min-h-full', 'max-md:overflow-visible']))
  })

  it('lists every build by day, opens a console only for the build picked, and follows it from its offset', async () => {
    window.HTMLElement.prototype.scrollIntoView = vi.fn()
    setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ recent: [JOB] }))
    const pieces = [{ text: 'Building\nPushing image\n', next: 22, more: true }, { text: 'denied: requested access to the resource is denied\nFinished: FAILURE\n', next: 90, more: false }]
    tauri.answer = (cmd) => {
      if (cmd === 'jenkins_list_jobs') return jobs
      if (cmd === 'jenkins_builds') return builds()
      if (cmd === 'jenkins_console') return pieces.shift()
      return undefined
    }
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      render(<JenkinsPane jenkinsUrl="http://jenkins.example.invalid" />)
      const rows = await screen.findAllByTestId('jenkins-build-row')
      expect(rows.map((r) => [r.dataset.tone, r.textContent])).toEqual([['bad', expect.stringMatching(/^#241失败swim-pr #27066 触发|^#241FailedStarted by swim-pr #27066/)], ['ok', expect.stringMatching(/^#240(成功|Success)zehan/)]])
      expect(screen.getByTestId('jenkins-builds').textContent).toMatch(/Today.*#241.*#240/)
      expect(screen.queryByTestId('jenkins-console')).toBeNull()
      expect(callsOf('jenkins_builds')[0]).toEqual({ job: JOB, limit: 25 })
      fireEvent.click(rows[0]!)
      await waitFor(() => screen.getByTestId('jenkins-console'))
      await act(async () => { await vi.advanceTimersByTimeAsync(2000) })
      await waitFor(() => screen.getByTestId('jenkins-first-error'))
      expect(callsOf('jenkins_console').map((a) => a.start)).toEqual([0, 22])
      fireEvent.click(screen.getByTestId('jenkins-first-error'))
      expect(document.querySelector('[data-line="2"]')!.className).toContain('bg-destructive')
      expect(screen.getByTestId('jenkins-end').textContent).toContain('Build failed')
    } finally {
      vi.useRealTimers()
    }
    // The build's parameters, in the job's order, a password never shown, an empty one said so, a retired one last.
    fireEvent.click(screen.getByTestId('jenkins-tab-params'))
    expect(screen.getByTestId('jenkins-tab-params').textContent).toBe('Parameters (4)')
    expect([...screen.getByTestId('jenkins-build-params').querySelectorAll('dt')].map((d) => d.textContent)).toEqual(['SITE', 'ENV', 'TOKEN', 'SERVICES', 'OLD_FLAG'])
    expect([...screen.getByTestId('jenkins-build-params').querySelectorAll('dd')].map((d) => d.textContent)).toEqual(['CP', 'QAT', '(password, not shown)', 'auth1 in all', 'x'])
    expect(screen.getByTestId('jenkins-param-items-SERVICES').querySelectorAll('span.font-mono')).toHaveLength(1)
    expect(screen.getByTestId('jenkins-log')).not.toBeVisible()
    fireEvent.click(screen.getByTestId('jenkins-console-close'))
    expect(screen.queryByTestId('jenkins-console')).toBeNull()
  })

  it('folds a pipeline\'s stages, opens the failed one, and a search opens the stage it finds in', async () => {
    window.HTMLElement.prototype.scrollIntoView = vi.fn()
    setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ recent: [JOB] }))
    const log = ['[Pipeline] { (Checkout)', ' > git checkout -f abc', '[Pipeline] }', '[Pipeline] { (Install)', 'npm ERR! 404', '[Pipeline] }', 'Finished: FAILURE', ''].join('\n')
    tauri.answer = (cmd) => cmd === 'jenkins_list_jobs' ? jobs : cmd === 'jenkins_builds' ? builds() : cmd === 'jenkins_console' ? { text: log, next: log.length, more: false } : undefined
    render(<JenkinsPane jenkinsUrl={null} />)
    fireEvent.click((await screen.findAllByTestId('jenkins-build-row'))[0]!)
    await waitFor(() => expect(screen.getAllByTestId('jenkins-stage').map((s) => [s.dataset.state, s.getAttribute('aria-expanded')])).toEqual([['ok', 'false'], ['bad', 'true']]))
    expect(document.querySelector('[data-line="1"]')).toBeNull()
    fireEvent.change(screen.getByTestId('jenkins-find'), { target: { value: 'checkout -f' } })
    await waitFor(() => expect(document.querySelector('[data-line="1"]')).not.toBeNull())
    expect(screen.getByTestId('jenkins-find-count').textContent).toBe('1/1')
    expect(document.querySelector('[data-line="1"] mark')!.textContent).toBe('checkout -f')
  })

  // Owner 2026-11-29: Jenkins' own form starts from each parameter's default, never from the last build; Active Choices
  // lists read as Jenkins' form reads them (a cascade read again when what it depends on changes).
  const formParams = (services: string[]) => [
    param('SITE', 'StringParameterDefinition', { default: 'CP', control: 'text' }),
    param('ENV', 'ChoiceParameterDefinition', { default: 'QAT', choices: ['QAT', 'UAT'], control: 'select' }),
    param('TOKEN', 'PasswordParameterDefinition', { control: 'password' }),
    param('SERVICES', 'CascadeChoiceParameter', { choices: services, multiple: true, default: '', control: 'checklist', referenced: ['ENV'] }),
    param('BRANCH', 'DynamicReferenceParameter', { default: '', control: 'text', description: 'Please fill in branch' }),
    param('UPDATE_ALL', 'DynamicReferenceParameter', { default: 'false', control: 'toggle' }),
    param('MODE', 'DynamicReferenceParameter', { default: 'with_cache', choices: ['with_cache', 'without_cache'], labels: ['with cache (accelerate build)', 'without cache (clean build)'], control: 'select' }),
    param('TRIGGERED_BY', 'DynamicReferenceParameter', { default: 'dev', control: 'hidden' }),
    param('VERSION', 'StringParameterDefinition', { default: '', control: 'text', required: true }),
  ]

  it('opens with Jenkins\' defaults, fills the last build on request, reads a cascade list again, and needs what is required', async () => {
    setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ recent: [JOB], params: { [JOB]: { SITE: 'NP' } } }))
    const last = { SITE: 'CP', ENV: 'QAT', SERVICES: 'auth', BRANCH: 'bug-fix', UPDATE_ALL: 'false', MODE: 'without_cache', TRIGGERED_BY: '' }
    // The re-read for UAT answers only when let go: an unrelated edit meanwhile must not lose it.
    let answerUat = (): void => undefined
    tauri.answer = (cmd, args) => {
      const a = args.args as Record<string, unknown>
      if (cmd === 'jenkins_list_jobs') return jobs
      if (cmd === 'jenkins_builds') {
        if (!a.page_choices) return builds({ lastParameters: last })
        const env = (a.choice_values as Record<string, string> | undefined)?.ENV
        if (env === 'UAT') return new Promise((resolve) => { answerUat = () => resolve(builds({ lastParameters: last, parameters: formParams(['billing', 'wallet']) })) })
        return builds({ lastParameters: last, parameters: formParams(['auth', 'payment', 'wallet']) })
      }
      if (cmd === 'jenkins_trigger') return { queueId: 77 }
      return undefined
    }
    render(<JenkinsPane jenkinsUrl={null} />)
    fireEvent.click(await screen.findByTestId('jenkins-trigger'))
    const list = await screen.findByTestId('jenkins-checklist-SERVICES')
    // A centred popup in a narrow window too, never the whole screen.
    expect(screen.getByTestId('jenkins-params').closest('[role="dialog"]')).toHaveAttribute('data-pg-popup')
    // Each default, as Jenkins shows them: not last time's values, not what was typed here before.
    expect(within(screen.getByTestId('jenkins-param-SITE')).getByRole('combobox')).toHaveValue('CP')
    expect(within(screen.getByTestId('jenkins-param-BRANCH')).getByRole('textbox')).toHaveValue('')
    expect(within(list).getByText('0 of 3 picked')).toBeInTheDocument()
    expect(within(screen.getByTestId('jenkins-param-UPDATE_ALL')).getByRole('switch')).not.toBeChecked()
    expect(within(screen.getByTestId('jenkins-param-MODE')).getByRole('button', { name: 'MODE' }).textContent).toBe('with cache (accelerate build)')
    expect(screen.queryByTestId('jenkins-param-TRIGGERED_BY')).toBeNull()
    // Plain text parameters keep their description and no warning.
    expect(screen.getByTestId('jenkins-param-BRANCH').textContent).toBe('BRANCHPlease fill in branch')
    expect(screen.getByTestId('jenkins-params').textContent).not.toContain('type them')
    fireEvent.click(within(list).getByRole('button', { name: 'Select all' }))
    expect(within(list).getByText('3 of 3 picked')).toBeInTheDocument()
    // The last build's values on request, each changed field marked.
    fireEvent.click(screen.getByRole('button', { name: "Fill in #241's parameters" }))
    expect(within(screen.getByTestId('jenkins-param-BRANCH')).getByRole('textbox')).toHaveValue('bug-fix')
    expect(screen.getByTestId('jenkins-param-BRANCH').textContent).toContain('Was empty')
    expect(within(screen.getByTestId('jenkins-checklist-SERVICES')).getByText('1 of 3 picked')).toBeInTheDocument()
    // VERSION is required: no build until it is given.
    fireEvent.click(screen.getByTestId('jenkins-trigger-confirm'))
    expect(await screen.findByText('Required: fill it in to build.')).toBeInTheDocument()
    expect(callsOf('jenkins_trigger')).toHaveLength(0)
    // Another ENV: the services list depending on it is read again, picks it no longer has let go.
    fireEvent.click(within(screen.getByTestId('jenkins-param-ENV')).getByRole('button', { name: 'ENV' }))
    fireEvent.click(await screen.findByRole('option', { name: 'UAT' }))
    await waitFor(() => expect(callsOf('jenkins_builds').some((c) => (c.choice_values as Record<string, string> | undefined)?.ENV === 'UAT')).toBe(true))
    // Typed into another field while that read is out: its answer still lands.
    fireEvent.change(within(screen.getByTestId('jenkins-param-VERSION')).getByRole('textbox'), { target: { value: '1.0' } })
    await act(async () => { await new Promise((r) => setTimeout(r, 400)); answerUat() })
    await waitFor(() => expect(within(screen.getByTestId('jenkins-checklist-SERVICES')).getByText('0 of 2 picked')).toBeInTheDocument())
    expect(screen.getByTestId('jenkins-param-SERVICES').querySelector('[aria-busy]')).toBeNull()
    fireEvent.click(within(screen.getByTestId('jenkins-checklist-SERVICES')).getByRole('checkbox', { name: 'wallet' }))
    fireEvent.click(screen.getByTestId('jenkins-trigger-confirm'))
    await waitFor(() => expect(callsOf('jenkins_trigger')).toEqual([{ job: JOB, parameters: { SITE: 'CP', ENV: 'UAT', SERVICES: 'wallet', BRANCH: 'bug-fix', UPDATE_ALL: 'false', MODE: 'without_cache', TRIGGERED_BY: 'dev', VERSION: '1.0' } }]))
    // Said as the queue item it is, never as if it were a build number.
    await waitFor(() => expect(noticesNow().map((notice) => notice.text)).toContain('Queued (queue item 77)'))
  })

  it('reads the build form\'s lists as soon as the job opens, so 构建 opens on them with no second read', async () => {
    setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ recent: [JOB] }))
    tauri.answer = (cmd, args) => {
      const a = args.args as Record<string, unknown>
      if (cmd === 'jenkins_list_jobs') return jobs
      if (cmd === 'jenkins_builds') return a.page_choices ? builds({ parameters: formParams(['auth', 'payment', 'wallet']) }) : builds()
      return undefined
    }
    render(<JenkinsPane jenkinsUrl={null} />)
    const pageReads = (): Array<Record<string, unknown>> => callsOf('jenkins_builds').filter((c) => c.page_choices)
    // Before 构建 is pressed, with the values the form will open with (no password, nothing empty).
    await waitFor(() => expect(pageReads()).toEqual([{ job: JOB, limit: 1, page_choices: true, choice_values: { SITE: 'CP', ENV: 'QAT' } }]))
    await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
    fireEvent.click(screen.getByTestId('jenkins-trigger'))
    // At once: the lists are there, nothing waits, and the form did not read them again.
    expect(within(screen.getByTestId('jenkins-checklist-SERVICES')).getByText('0 of 3 picked')).toBeInTheDocument()
    expect(screen.queryAllByTestId(/^jenkins-skeleton-/)).toHaveLength(0)
    await act(async () => { await new Promise((r) => setTimeout(r, 50)) })
    expect(pageReads()).toHaveLength(1)
  })

  it('a list being read waits in its cell, in the shape it lands in; a change re-reads only the list depending on it', async () => {
    setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ recent: [JOB] }))
    const api = [param('ENV', 'ChoiceParameterDefinition', { default: 'QAT', choices: ['QAT', 'UAT'] }), param('NAMESPACE', 'CascadeChoiceParameter'), param('SERVICES', 'CascadeChoiceParameter')]
    const read = (services: string[]) => builds({ parameters: [
      param('ENV', 'ChoiceParameterDefinition', { default: 'QAT', choices: ['QAT', 'UAT'], control: 'select' }),
      param('NAMESPACE', 'CascadeChoiceParameter', { choices: ['ns-a', 'ns-b'], default: 'ns-a', control: 'select', referenced: ['ENV'] }),
      param('SERVICES', 'CascadeChoiceParameter', { choices: services, multiple: true, default: '', control: 'checklist', referenced: ['NAMESPACE'] }),
    ] })
    const answers: Array<() => void> = []
    tauri.answer = (cmd, args) => {
      const a = args.args as Record<string, unknown>
      if (cmd === 'jenkins_list_jobs') return jobs
      if (cmd !== 'jenkins_builds') return undefined
      if (!a.page_choices) return builds({ parameters: api })
      const ns = (a.choice_values as Record<string, string>).NAMESPACE
      return new Promise((resolve) => answers.push(() => resolve(read(ns === 'ns-b' ? ['billing'] : ['auth', 'wallet']))))
    }
    render(<JenkinsPane jenkinsUrl={null} />)
    fireEvent.click(await screen.findByTestId('jenkins-trigger'))
    const cell = (name: string): HTMLElement => screen.getByTestId(`jenkins-param-${name}`)
    const place = (name: string) => ({ className: cell(name).className, at: [...screen.getByTestId('jenkins-params').children].indexOf(cell(name)) })
    // NAMESPACE waits as a select in its half of the row, never a full-width line.
    expect(within(cell('NAMESPACE')).getByTestId('jenkins-skeleton-NAMESPACE').dataset.shape).toBe('select')
    expect(within(cell('NAMESPACE')).getByTestId('jenkins-skeleton-NAMESPACE').textContent).toBe(EN['ops.jenkins.choices_loading'])
    const waiting = place('NAMESPACE')
    expect(waiting.className).not.toContain('col-span-full')
    await act(async () => { answers.shift()!() })
    await waitFor(() => expect(within(cell('NAMESPACE')).getByRole('button', { name: 'NAMESPACE' }).textContent).toBe('ns-a'))
    expect(place('NAMESPACE')).toEqual(waiting)
    const services = place('SERVICES')
    expect(services.className).toContain('col-span-full')
    // Another namespace: only the services list waits again, in its own shape and cell.
    fireEvent.click(within(cell('NAMESPACE')).getByRole('button', { name: 'NAMESPACE' }))
    fireEvent.click(await screen.findByRole('option', { name: 'ns-b' }))
    await waitFor(() => expect(screen.getByTestId('jenkins-skeleton-SERVICES').dataset.shape).toBe('checklist'))
    expect(screen.queryAllByTestId(/^jenkins-skeleton-/)).toHaveLength(1)
    expect(place('SERVICES')).toEqual(services)
    await act(async () => { answers.shift()!() })
    await waitFor(() => expect(within(screen.getByTestId('jenkins-checklist-SERVICES')).getByText('0 of 1 picked')).toBeInTheDocument())
    expect(place('SERVICES')).toEqual(services)
    const pick = async (ns: string): Promise<void> => {
      fireEvent.click(within(cell('NAMESPACE')).getByRole('button', { name: 'NAMESPACE' }))
      fireEvent.click(await screen.findByRole('option', { name: ns }))
    }
    await pick('ns-a')
    await waitFor(() => expect(answers).toHaveLength(1))
    await act(async () => { answers.shift()!() })
    await waitFor(() => expect(within(screen.getByTestId('jenkins-checklist-SERVICES')).getByText('0 of 2 picked')).toBeInTheDocument())
    // Back to a namespace read before: its list shows at once (no wait) while it is read again.
    await pick('ns-b')
    await waitFor(() => expect(within(screen.getByTestId('jenkins-checklist-SERVICES')).getByText('0 of 1 picked')).toBeInTheDocument())
    expect(screen.queryAllByTestId(/^jenkins-skeleton-/)).toHaveLength(0)
  })

  it('says why a choice list could not be read, and shows an empty list\'s own line', async () => {
    setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ recent: [JOB] }))
    tauri.answer = (cmd, args) => {
      const a = args.args as Record<string, unknown>
      if (cmd === 'jenkins_list_jobs') return jobs
      if (cmd === 'jenkins_builds') return !a.page_choices ? builds() : builds({ parameters: [
        param('SERVICES', 'CascadeChoiceParameter', { control: 'unknown', multiple: null, choicesWhy: '403', choicesNote: '选项未知：Jenkins 回答 403' }),
        param('SERVICES_FPMS', 'CascadeChoiceParameter', { control: 'checklist', multiple: true, default: '', emptyText: 'No services configured' }),
      ] })
      return undefined
    }
    render(<JenkinsPane jenkinsUrl={null} />)
    fireEvent.click(await screen.findByTestId('jenkins-trigger'))
    await waitFor(() => expect(screen.getByTestId('jenkins-param-SERVICES').textContent).toContain("Could not read this parameter's choices (Jenkins answered 403): type them, comma-separated."))
    expect(within(screen.getByTestId('jenkins-param-SERVICES')).getByRole('textbox')).toHaveValue('')
    expect(screen.getByTestId('jenkins-param-SERVICES_FPMS').textContent).toContain('No services configured')
    expect(within(screen.getByTestId('jenkins-param-SERVICES_FPMS')).queryAllByRole('checkbox')).toHaveLength(0)
  })
})

describe('the module', () => {
  const HELD = { set: true, username: null, kind: 'token', secret: 'kept-token' }
  const NOTHING = { set: false, username: null, kind: null, secret: null }
  const sentOf = (cmd: string): Array<Record<string, unknown>> => tauri.calls.filter((call) => call.cmd === cmd).map((call) => call.args)

  const ANSWER_ALL = (cmd: string): unknown => {
    if (cmd === 'sites_list') return SITES
    if (cmd === 'jenkins_url_get') return 'http://jenkins.example.invalid'
    if (cmd === 'ops_credential_status') return HELD
    if (cmd === 'vault_mounts' || cmd === 'vault_list' || cmd === 'argocd_list_apps' || cmd === 'jenkins_list_jobs') return []
    return undefined
  }
  /** The sites list's row for a site × environment. */
  const placeRow = (site: string, env: string): HTMLElement => within(screen.getByTestId('ops-place')).getAllByRole('option').find((one) => one.dataset.site === site && one.dataset.env === env)!

  it('switches Vault / Argo CD / Jenkins; the place is picked in the sites list, which stays on every tool', async () => {
    tauri.answer = ANSWER_ALL
    await listSites() // the shared list may hold an earlier test's answer
    render(<OpsModule active />)
    await waitFor(() => screen.getByTestId('ops-place'))
    // A list of every place (no dropdown in the header), the place shown chosen; the header says it.
    expect(screen.getByTestId('ops-place').getAttribute('role')).toBe('listbox')
    expect(within(screen.getByTestId('ops-top-bar')).queryByRole('listbox')).toBeNull()
    expect(await screen.findByTestId('vault-list')).toBeInTheDocument()
    expect(placeRow('CP', 'QAT').getAttribute('aria-selected')).toBe('true')
    expect(screen.getByTestId('page-crumb').textContent).toBe('CP/QAT')
    fireEvent.click(screen.getByTestId('ops-system-argocd'))
    await waitFor(() => screen.getByTestId('argo-list'))
    expect(screen.getByTestId('page-title').textContent).toBe('Argo CD')
    expect(screen.getByTestId('ops-place')).toBeInTheDocument()
    // One click on a row: that place, remembered.
    fireEvent.click(placeRow('CP', 'UAT'))
    await waitFor(() => expect(placeRow('CP', 'UAT').getAttribute('aria-selected')).toBe('true'))
    expect(readLocal().place).toEqual(CP_UAT)
    fireEvent.click(screen.getByTestId('ops-system-jenkins'))
    await waitFor(() => screen.getByTestId('jenkins-list'))
    // Jenkins is one for every site: the list stays (nothing jumps), quiet; the header names the tool, no place.
    expect(screen.getByTestId('ops-place')).toBeInTheDocument()
    expect(screen.queryAllByTestId('sites-env-state')).toEqual([])
    expect(screen.getByTestId('page-title').textContent).toBe('Jenkins')
    expect(screen.queryByTestId('page-crumb')).toBeNull()
    expect(screen.queryByTestId('ops-status-place')).toBeNull()
    expect(readLocal().system).toBe('jenkins')
    expect(pretty({ a: 1 })).toBe('{\n  "a": 1\n}')
  })

  it('a place without its system says 未设置 on its row, and one the network check finds down says 连不上 — from what is on hand, no read per place', async () => {
    const sites: Site[] = [{ key: 'CP', environments: [env('QAT', 'http://cp-vault-qat.example.invalid', null), env('UAT', null, null)] }]
    const down = { module: 'vault', site: 'CP', env: 'QAT', extra: null, target: 'cp-vault-qat.example.invalid:80', state: 'down', ok: false, latencyMs: null, reason: 'timeout', fails: 3, downSince: 1, checkedAt: 2, openedAnyway: false }
    tauri.answer = (cmd) => (cmd === 'sites_list' ? sites
      : cmd === 'sase_gate_status' ? { lastRoundAt: 2, roundEverySeconds: 5, failsToDown: 3, up: 0, total: 1, checks: [down], timeline: [] }
        : ANSWER_ALL(cmd))
    await listSites()
    setLanguage('zh', { remember: false })
    try {
      render(<OpsModule active />)
      await waitFor(() => expect(within(placeRow('CP', 'UAT')).getByTestId('sites-env-state').textContent).toBe(ZH['ops.top.place_unset']))
      expect(within(placeRow('CP', 'UAT')).getByTestId('sites-env-state').dataset.kind).toBe('off')
      await waitFor(() => expect(within(placeRow('CP', 'QAT')).getByTestId('sites-env-state').textContent).toBe(ZH['ops.top.place_down']))
      expect(within(placeRow('CP', 'QAT')).getByTestId('sites-env-state').dataset.kind).toBe('bad')
      // Never a Vault read for a place not shown.
      expect(tauri.calls.filter((call) => call.cmd.startsWith('vault_') && (call.args.args as { env?: string } | undefined)?.env === 'UAT')).toEqual([])
    } finally { setLanguage('en', { remember: false }) }
  })

  it('a Vault read that does not reach Vault says 连不上 on its row and turns the Vault light red; a refusal does neither', async () => {
    let code = 'TIMEOUT'
    tauri.answer = (cmd, args) => {
      const path = (args.args as Record<string, unknown> | undefined)?.path
      if (cmd === 'vault_mounts') return [{ path: 'kv', version: '2' }]
      if (cmd === 'vault_list') return path === '' ? ['api'] : []
      if (cmd === 'vault_read') throw opsError(code, 'No answer from Vault.')
      return ANSWER_ALL(cmd)
    }
    await listSites()
    render(<OpsModule active />)
    fireEvent.click(await screen.findByText('api'))
    const note = await screen.findByTestId('ops-problem')
    expect(note.dataset.code).toBe('TIMEOUT')
    // Centred where the secret would be, under its title.
    expect(screen.getByRole('heading', { name: EN['ops.vault.unreachable_title'] })).toBeInTheDocument()
    await waitFor(() => expect(within(placeRow('CP', 'QAT')).getByTestId('sites-env-state').textContent).toBe(EN['ops.top.place_down']))
    expect(screen.getByTestId('ops-system-vault-net').dataset.state).toBe('down')
    // Read again and refused: Vault was reached, so the place is not 连不上.
    code = 'FORBIDDEN'
    fireEvent.click(within(note).getByRole('button', { name: EN['ops.common.retry'] }))
    await waitFor(() => expect(screen.getByTestId('ops-problem').dataset.code).toBe('FORBIDDEN'))
    await waitFor(() => expect(within(placeRow('CP', 'QAT')).queryByTestId('sites-env-state')).toBeNull())
    expect(screen.getByRole('heading', { name: EN['ops.vault.read_failed_title'] })).toBeInTheDocument()
    expect(screen.getByTestId('ops-system-vault-net').dataset.state).not.toBe('down')
  })

  it('a row picked while 结构对比 is open closes it and opens that place\'s Vault (the click is never lost)', async () => {
    tauri.answer = ANSWER_ALL
    await listSites()
    render(<OpsModule active />)
    await screen.findByTestId('vault-list')
    fireEvent.click(screen.getByTestId('vault-structure-open'))
    await screen.findByTestId('vault-structure')
    // The list stays on 结构对比 (nothing jumps).
    fireEvent.click(placeRow('NP', 'UAT'))
    await waitFor(() => expect(screen.queryByTestId('vault-structure')).toBeNull())
    // CP/QAT's page stays kept (hidden) beside it: the one shown is NP/UAT's.
    const shown = await waitFor(() => {
      const one = screen.getAllByTestId('ops-pane').find((pane) => pane.dataset.pane === 'vault:NP/UAT' && pane.dataset.shown === 'true')
      expect(one).toBeDefined()
      return one!
    })
    expect(within(shown).getByTestId('vault-list')).toBeInTheDocument()
    expect(readLocal().place).toEqual(NP_UAT)
    expect(screen.getByTestId('page-crumb').textContent).toBe('NP/UAT')
  })

  it('a page looked at before shows at once on the way back, while its credential is read again', async () => {
    let slowCredential = false
    tauri.answer = (cmd) => {
      if (cmd === 'sites_list') return SITES
      if (cmd === 'jenkins_url_get') return 'http://jenkins.example.invalid'
      if (cmd === 'ops_credential_status') return slowCredential ? new Promise(() => undefined) : HELD
      if (cmd === 'vault_mounts' || cmd === 'vault_list' || cmd === 'argocd_list_apps' || cmd === 'jenkins_list_jobs') return []
      return undefined
    }
    await listSites()
    render(<OpsModule active />)
    await screen.findByTestId('vault-list')
    fireEvent.click(screen.getByTestId('ops-system-jenkins'))
    await screen.findByTestId('jenkins-list')
    slowCredential = true // from now on the credential check never answers
    fireEvent.click(screen.getByTestId('ops-system-vault'))
    expect(screen.getByTestId('vault-list')).toBeVisible()
    const vault = screen.getAllByTestId('ops-pane').find((one) => one.dataset.pane?.startsWith('vault:'))
    expect(vault?.dataset.shown).toBe('true')
    // A page never opened still waits for its check.
    fireEvent.click(screen.getByTestId('ops-system-argocd'))
    expect(screen.queryByTestId('argo-list')).toBeNull()
  })

  it('a system with no address is set up right there: said once, the form open and empty, then the pane', async () => {
    const sites: Site[] = [{ key: 'CP', environments: [env('QAT', null, null)] }]
    let held: typeof HELD | typeof NOTHING = NOTHING
    tauri.answer = (cmd, args) => {
      if (cmd === 'sites_list') return sites
      if (cmd === 'jenkins_url_get') return null
      if (cmd === 'ops_credential_status') return held
      if (cmd === 'site_env_upsert') { Object.assign(sites[0]!.environments[0]!, { vaultUrl: (args.input as { vaultUrl: string }).vaultUrl }); return sites }
      if (cmd === 'ops_credential_set') { held = { ...HELD, secret: String(args.secret) }; return held }
      if (cmd === 'vault_mounts' || cmd === 'vault_list') return []
      return undefined
    }
    await listSites()
    render(<OpsModule active />)
    const scene = await screen.findByTestId('ops-connect')
    expect(scene.dataset.reason).toBe('address')
    expect(screen.getByTestId('ops-connect-title').textContent).toBe('Vault has no address yet')
    // Once: no list beside it repeating the same sentence, and no call that could only fail.
    expect(screen.queryByTestId('vault-list')).toBeNull()
    expect(screen.queryByTestId('ops-problem')).toBeNull()
    expect(sentOf('vault_mounts')).toEqual([])
    // The form is open already, with nothing filled in or hinted.
    const form = await screen.findByTestId('ops-connect-panel-form')
    for (const field of within(form).getAllByRole('textbox') as HTMLInputElement[]) expect([field.value, field.placeholder]).toEqual(['', ''])
    fireEvent.change(within(form).getByLabelText('Address'), { target: { value: 'https://vault.cp-qat.example.invalid' } })
    fireEvent.change(within(form).getByLabelText('Token'), { target: { value: 'hvs.typed-here' } })
    await act(async () => { fireEvent.click(within(form).getByRole('button', { name: 'Save' })) })
    // The same two saves as in Settings: the address (confirmed for this system), then the credential for it.
    expect(sentOf('site_env_upsert')).toEqual([{ input: { site: 'CP', env: 'QAT', previousEnv: null, vaultUrl: 'https://vault.cp-qat.example.invalid', argoUrl: null }, confirmed: ['vault'] }])
    expect(sentOf('ops_credential_set')).toEqual([{ system: 'vault', site: 'CP', env: 'QAT', username: null, secret: 'hvs.typed-here', kind: 'token', expectedAddress: 'https://vault.cp-qat.example.invalid' }])
    // Usable now: the pane takes the scene's place by itself.
    expect(await screen.findByTestId('vault-list')).toBeInTheDocument()
    expect(screen.queryByTestId('ops-connect')).toBeNull()
  })

  it('an address without a credential asks for the credential only; Jenkins is set up the same way', async () => {
    tauri.answer = (cmd) => {
      if (cmd === 'sites_list') return SITES
      if (cmd === 'jenkins_url_get') return 'http://jenkins.example.invalid'
      if (cmd === 'ops_credential_status') return NOTHING
      return undefined
    }
    await listSites()
    render(<OpsModule active />)
    await waitFor(() => expect(screen.getByTestId('ops-connect').dataset.reason).toBe('credential'))
    expect(screen.getByTestId('ops-connect-title').textContent).toBe('Vault has no credential yet')
    expect(screen.getByTestId('ops-connect').textContent).toContain('For CP / QAT.')
    expect((within(await screen.findByTestId('ops-connect-panel-form')).getByLabelText('Address') as HTMLInputElement).value).toBe('http://cp-vault-qat.example.invalid')
    fireEvent.click(screen.getByTestId('ops-system-jenkins'))
    await waitFor(() => expect(screen.getByTestId('ops-connect-title').textContent).toBe('Jenkins has no credential yet'))
    // One Jenkins for every site: no site is named; the sites list stays beside it (nothing jumps), with no place state.
    expect(screen.getByTestId('ops-connect').textContent).not.toContain('For CP')
    expect(screen.getByTestId('ops-place')).toBeInTheDocument()
    expect(screen.queryAllByTestId('sites-env-state')).toEqual([])
    expect(screen.queryByTestId('jenkins-list')).toBeNull()
  })

  it('a pane the system refuses offers to change the connection right here, and the way back', async () => {
    tauri.answer = (cmd) => {
      if (cmd === 'sites_list') return SITES
      if (cmd === 'jenkins_url_get') return null
      if (cmd === 'ops_credential_status') return HELD
      if (cmd === 'vault_mounts' || cmd === 'vault_list') throw opsError('CREDENTIALS_REJECTED', 'Vault refused this token.')
      return undefined
    }
    await listSites()
    render(<OpsModule active />)
    const note = await screen.findByTestId('ops-problem')
    expect(note.textContent).toContain('Vault refused this token.')
    // Not a trip to Settings: the connection opens in place.
    expect(within(note).queryByRole('link')).toBeNull()
    fireEvent.click(within(note).getByRole('button', { name: 'Change it here' }))
    const scene = await screen.findByTestId('ops-connect')
    expect(scene.dataset.reason).toBe('rejected')
    expect(screen.getByTestId('ops-connect-title').textContent).toBe('Vault did not accept this credential')
    expect(screen.getByTestId('ops-connect-error').textContent).toBe('Vault refused this token.')
    // What is stored is there to be changed, shown as it is.
    expect((within(await screen.findByTestId('ops-connect-panel-form')).getByLabelText('Token') as HTMLInputElement).value).toBe('kept-token')
    fireEvent.click(screen.getByTestId('ops-connect-back'))
    expect(await screen.findByTestId('vault-list')).toBeInTheDocument()
  })

  it('a test made in place keeps its answer on screen: the read that follows does not rebuild the panel', async () => {
    tauri.answer = (cmd) => {
      if (cmd === 'sites_list') return SITES
      if (cmd === 'jenkins_url_get') return null
      if (cmd === 'ops_credential_status') return HELD
      if (cmd === 'ops_check') return { status: 'ok', error: null }
      if (cmd === 'vault_mounts' || cmd === 'vault_list') return []
      return undefined
    }
    await listSites()
    render(<OpsModule active />)
    await screen.findByTestId('vault-list')
    fireEvent.click(screen.getByTestId('ops-connection'))
    const state = await screen.findByTestId('ops-connect-panel-state')
    expect(state.textContent).toBe('Saved, not tested')
    const reads = sentOf('ops_credential_status').length
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Test connection' })) })
    await waitFor(() => expect(screen.getByTestId('ops-connect-panel-state').textContent).toBe('Connected'))
    // What is stored was read again after the test, and the answer is still there: same panel, not a new one.
    await waitFor(() => expect(sentOf('ops_credential_status').length).toBeGreaterThan(reads))
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    expect(screen.getByTestId('ops-connect-panel-state')).toBe(state)
    expect(state.textContent).toBe('Connected')
    expect(sentOf('ops_check')).toEqual([{ system: 'vault', site: 'CP', env: 'QAT' }])
  })

  it('连接 opens the connection of what is shown over a working pane; with no site it says where to add one', async () => {
    tauri.answer = (cmd) => {
      if (cmd === 'sites_list') return SITES
      if (cmd === 'jenkins_url_get') return null
      if (cmd === 'ops_credential_status') return HELD
      if (cmd === 'vault_mounts' || cmd === 'vault_list') return []
      return undefined
    }
    await listSites()
    const view = render(<OpsModule active />)
    await screen.findByTestId('vault-list')
    fireEvent.click(screen.getByTestId('ops-connection'))
    expect((await screen.findByTestId('ops-connect')).dataset.reason).toBe('change')
    // Shown, not forced open: the values as stored, with 修改 to change them.
    expect(screen.queryByTestId('ops-connect-panel-form')).toBeNull()
    expect(screen.getByTestId('ops-connect-panel-secret').textContent).toContain('kept-token')
    expect(screen.queryByTestId('ops-connection')).toBeNull()
    fireEvent.click(screen.getByTestId('ops-connect-back'))
    expect(await screen.findByTestId('vault-list')).toBeInTheDocument()
    view.unmount()
    tauri.answer = (cmd) => (cmd === 'sites_list' ? [] : cmd === 'jenkins_url_get' ? null : undefined)
    await listSites()
    render(<OpsModule active />)
    const empty = await screen.findByTestId('ops-pick-place')
    expect(empty.textContent).toContain('No sites yet')
    expect(within(empty).getByTestId('empty-steps').querySelectorAll('li')).toHaveLength(3)
    expect(within(empty).getByRole('link', { name: 'Add a site' }).getAttribute('href')).toBe('#settings/sites')
  })

  it('in 3 · Avren the tools are rows in the sidebar\'s slot and the header has no switch (its title says the tool); hidden, Ops draws nothing in the frame', async () => {
    tauri.answer = ANSWER_ALL
    await listSites()
    const targets = { sites: document.createElement('div'), tools: document.createElement('div'), statusStart: document.createElement('div'), statusEnd: document.createElement('div') }
    for (const el of Object.values(targets)) document.body.appendChild(el)
    try {
      const frame = (layout: 'tako' | 'avren', active: boolean): ReactElement => <ShellSlotsProvider value={{ ...targets, layout }}><OpsModule active={active} /></ShellSlotsProvider>
      const view = render(frame('avren', true))
      await screen.findByTestId('vault-list')
      const tools = within(targets.tools).getByRole('tablist')
      expect(tools.getAttribute('aria-orientation')).toBe('vertical')
      expect(within(screen.getByTestId('ops-top-bar')).queryByRole('tablist')).toBeNull()
      expect(within(targets.sites).getByTestId('ops-place')).toBeInTheDocument()
      expect(within(targets.statusStart).getByTestId('ops-status-place').textContent).toBe('CP · QAT')
      fireEvent.click(within(tools).getByTestId('ops-system-jenkins'))
      await screen.findByTestId('jenkins-list')
      expect(within(tools).getByTestId('ops-system-jenkins').getAttribute('aria-selected')).toBe('true')
      expect(screen.getByTestId('page-title').textContent).toBe('Jenkins')
      // 2 · Tako: the same tools as the header's switch; the sidebar's slot stays empty. Same state: nothing remounts.
      view.rerender(frame('tako', true))
      expect(targets.tools.childElementCount).toBe(0)
      expect(within(screen.getByTestId('ops-top-bar')).getByRole('tablist')).toBeInTheDocument()
      expect(screen.getByTestId('ops-system-jenkins').getAttribute('aria-selected')).toBe('true')
      // Hidden while another module shows: nothing of Ops in the frame (no sites column, no status facts).
      view.rerender(frame('tako', false))
      for (const el of Object.values(targets)) expect(el.childElementCount).toBe(0)
    } finally {
      for (const el of Object.values(targets)) el.remove()
    }
  })
})

describe('opened from a penguin://open/ link', () => {
  const HELD = { set: true, username: null, kind: 'token', secret: 'kept-token' }
  // Nothing an open link may cause: a send, trigger, write or delete anywhere.
  const changes = (): string[] => tauri.calls.map((c) => c.cmd).filter((cmd) => !cmd.startsWith('db_') && /_(set|write|trigger|abort|sync|restart|restart_pod|rollback|delete|destroy|undelete|send)(_|$)/.test(cmd))
  const JOB = 'FPMS_NT/player-service-deploy'
  const answer = (cmd: string, args: Record<string, unknown>): unknown => {
    const a = (args.args ?? {}) as Record<string, unknown>
    switch (cmd) {
      case 'sites_list': return SITES
      case 'jenkins_url_get': return 'http://jenkins.example.invalid'
      case 'ops_credential_status': return HELD
      case 'vault_mounts': return [{ path: 'kv-a', version: '2' }, { path: 'FPMS-NT-V2', version: '2' }]
      case 'vault_list': return a.path === '' ? ['auth/'] : ['uat']
      case 'vault_read': return secret(String(a.path), { DB_HOST: 'pg.internal' }, 3)
      case 'argocd_list_apps': return ['auth', 'fpms-nt'].map((name) => ({ name, project: 'default', namespace: 'fpms', health: 'Healthy', sync: 'Synced', operation: null, revision: 'abc', autoSync: false, verdict: { level: 'ok', zh: name, en: name } }))
      case 'argocd_app': return { name: a.app, project: 'default', namespace: 'fpms', health: 'Degraded', sync: 'Synced', operation: null, revision: 'abc', autoSync: false, verdict: { level: 'problem', zh: 'x', en: 'x' }, repo: '', path: '', targetRevision: 'main', operationMessage: null, operationFinishedAt: null, conditions: [], tree: [], history: [],
        resources: [{ group: 'apps', kind: 'Deployment', namespace: 'fpms', name: 'ccms', health: 'Degraded', message: 'm', sync: 'Synced' }, { group: '', kind: 'Service', namespace: 'fpms', name: 'ccms', health: 'Healthy', message: '', sync: 'Synced' }],
        pods: [{ name: 'ccms-a', namespace: 'fpms', health: 'Healthy' }, { name: 'ccms-b', namespace: 'fpms', health: 'Degraded' }] }
      case 'argocd_logs': return []
      case 'ai_permissions_list': return []
      case 'jenkins_list_jobs': return [{ name: 'FPMS_NT', fullName: 'FPMS_NT', kind: 'folder', status: 'unknown', depth: 0 }, { name: 'player-service-deploy', fullName: JOB, kind: 'job', status: 'failed', depth: 1 }]
      case 'jenkins_builds': return { fullName: JOB, buildable: true, lastParameters: {}, parameters: [], builds: [{ number: 241, result: 'FAILURE', building: false, timestamp: Date.now(), durationMs: 1, by: 'zehan', parameters: {} }, { number: 240, result: 'SUCCESS', building: false, timestamp: Date.now(), durationMs: 1, by: 'zehan', parameters: {} }] }
      case 'jenkins_console': return { text: 'Finished: FAILURE\n', next: 18, more: false }
      default: return undefined
    }
  }
  beforeEach(async () => {
    resetOpenTargets()
    window.HTMLElement.prototype.scrollIntoView = vi.fn()
    setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ system: 'sls' }))
    tauri.answer = answer
    await listSites()
  })

  it('vault: picks the place (any case), the mount and opens the secret, as a click would', async () => {
    render(<OpsModule active />)
    openLink('penguin://open/vault?site=cp&env=uat&mount=FPMS-NT-V2&path=auth%2Fuat', 'ai')
    await waitFor(() => expect(callsOf('vault_read').at(-1)).toEqual({ site: 'CP', env: 'UAT', mount: 'FPMS-NT-V2', path: 'auth/uat' }))
    expect(screen.getByTestId('ops-system-vault').getAttribute('aria-selected')).toBe('true')
    expect(readLocal().place).toEqual({ site: 'CP', env: 'UAT' })
    expect(callsOf('vault_list').every((one) => one.mount === 'FPMS-NT-V2')).toBe(true)
    expect(changes()).toEqual([])
  })

  it('argocd: opens the app on the pod named, and the resource named; never syncs or restarts', async () => {
    render(<OpsModule active />)
    openTarget({ module: 'argocd', site: 'CP', env: 'QAT', app: 'fpms-nt', pod: 'ccms-b' })
    await waitFor(() => expect(callsOf('argocd_app').at(-1)).toEqual({ site: 'CP', env: 'QAT', app: 'fpms-nt' }))
    await waitFor(() => screen.getByTestId('argo-logs'))
    expect(screen.getByTestId('argo-logs').textContent).toContain('ccms-b')
    expect(callsOf('argocd_logs').at(-1)?.container).toBeUndefined()
    openTarget({ module: 'argocd', site: 'CP', env: 'QAT', app: 'auth', kind: 'Service', name: 'ccms' })
    await waitFor(() => expect(callsOf('argocd_app').at(-1)).toMatchObject({ app: 'auth' }))
    const marked = await waitFor(() => { const row = document.querySelector('[data-testid="argo-resources"] [data-focused="true"]'); expect(row).not.toBeNull(); return row! })
    expect(marked.textContent).toContain('Service')
    expect(changes()).toEqual([])
  })

  // CP UAT 2026-11-29 (#41): a link's container is the one whose log is read.
  it('argocd: a link with a container reads that container\'s log', async () => {
    render(<OpsModule active />)
    openLink('penguin://open/argocd?site=CP&env=QAT&app=fpms-nt&pod=ccms-b&container=sidecar')
    await waitFor(() => expect(callsOf('argocd_logs').at(-1)).toMatchObject({ app: 'fpms-nt', pod: 'ccms-b', container: 'sidecar' }))
    expect(changes()).toEqual([])
  })

  it('jenkins: selects the job and opens the build\'s console; never triggers or aborts', async () => {
    render(<OpsModule active />)
    openLink(`penguin://open/jenkins?job=${encodeURIComponent(JOB)}&build=240`)
    await waitFor(() => screen.getByTestId('jenkins-console'))
    await waitFor(() => expect(callsOf('jenkins_console').at(-1)).toMatchObject({ job: JOB, build: 240 }))
    expect(screen.getByTestId('ops-system-jenkins').getAttribute('aria-selected')).toBe('true')
    expect(changes()).toEqual([])
  })
})
