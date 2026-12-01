import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { resetOpsCache } from './opsCache'

const tauri = vi.hoisted(() => ({
  calls: [] as Array<{ cmd: string; args: Record<string, unknown> }>,
  answer: (_cmd: string, _args: Record<string, unknown>): unknown => undefined,
}))
// Penguin's app storage and store read their values, saved requests and history at start: none here.
const storageAtStart = vi.hoisted(() => (cmd: string): unknown => (cmd === 'db_list_app_values' ? {} : cmd.startsWith('db_list_') ? [] : cmd.startsWith('db_count_') ? 0 : undefined))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => { tauri.calls.push({ cmd, args }); return (await tauri.answer(cmd, args)) ?? storageAtStart(cmd) }),
}))

import type { CapabilityRow } from '../ai/aiApi'
import { listSites, type Site } from '../sites/sitesApi'
import { ArgoPane } from './ArgoPane'
import { JenkinsPane } from './JenkinsPane'
import { startingParams } from './JenkinsTrigger'
import { OpsModule, startPlace } from './OpsModule'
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
import { compareRows, diffMarks, fieldDiff, missingObject, parseSecret, pretty, withCopies } from './vaultJson'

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
    const rows = [row('read_value', 'deny', [{ site: 'CP', env: null, perm: 'ask' }, { site: 'cp', env: 'uat', perm: 'allow' }]), row('write_value', 'deny')]
    expect(aiReach(rows, CP_UAT)).toEqual({ read: 'allow', write: 'deny' })
    expect(aiReach(rows, { site: 'CP', env: 'QAT' })).toEqual({ read: 'ask', write: 'deny' })
    expect(aiReach(rows, NP_UAT)).toEqual({ read: 'deny', write: 'deny' })
    expect(aiReach([], NP_UAT)).toEqual({ read: 'deny', write: 'deny' })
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
    if (cmd === 'ai_permissions_list') return [{ module: 'vault', op: 'read_value', default: 'deny', needsSite: true, perm: 'deny', invalid: false, overrides: [], tools: [] }]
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
    render(<VaultReview place={CP_UAT} mount="FPMS-NT-V2" path="auth/uat" before={{ A: '1', B: '2' }} after={{ A: '1', B: '3' }} baseVersion={12} onSaved={saved} onBack={() => undefined} onDiscard={() => undefined} />)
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

  it('says in one sentence what to do when SASE is off or the address is missing', async () => {
    tauri.answer = (cmd) => {
      if (cmd === 'vault_list') throw opsError('SASE_REQUIRED', 'Turn on SASE first.')
      if (cmd === 'vault_mounts') throw opsError('SASE_REQUIRED', 'Turn on SASE first.')
      return undefined
    }
    render(<VaultPane place={CP_UAT} vaultUrl={null} onCompare={() => undefined} />)
    const note = await screen.findByTestId('ops-problem')
    expect(note.dataset.code).toBe('SASE_REQUIRED')
    expect(within(note).getByRole('button', { name: 'Open SASE' })).toBeInTheDocument()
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

  it('puts problem apps first with a one-sentence verdict, and syncs only after asking', async () => {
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
    await waitFor(() => expect(screen.getByTestId('argo-verdict').textContent).toContain('fpms-nt sentence'))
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
    render(<ArgoPane place={{ site: 'CP', env: 'QAT' }} argoUrl={null} />)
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
    expect(within(drawer).getByTestId('argo-logs-count').textContent).toBe('1 lines')
    // The manifest is on 概要, under the summary rows.
    fireEvent.click(within(drawer).getByTestId('argo-node-tab-summary'))
    expect((await within(drawer).findByTestId('argo-node-manifest')).textContent).toContain('kind: Pod')
    fireEvent.change(within(drawer).getByTestId('argo-manifest-find'), { target: { value: 'node' } })
    expect(within(drawer).getByTestId('argo-manifest-count').textContent).toBe('1/2')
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
      expect(rows.map((r) => [r.dataset.tone, r.textContent])).toEqual([['bad', expect.stringMatching(/^#241swim-pr #27066 触发|^#241Started by swim-pr #27066/)], ['ok', expect.stringMatching(/^#240zehan/)]])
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

  it('switches Vault / Argo CD / Jenkins, with the site picker only where sites matter', async () => {
    tauri.answer = (cmd) => {
      if (cmd === 'sites_list') return SITES
      if (cmd === 'jenkins_url_get') return 'http://jenkins.example.invalid'
      if (cmd === 'ops_credential_status') return HELD
      if (cmd === 'vault_mounts' || cmd === 'vault_list' || cmd === 'argocd_list_apps' || cmd === 'jenkins_list_jobs') return []
      return undefined
    }
    await listSites() // the shared list may hold an earlier test's answer
    render(<OpsModule active />)
    await waitFor(() => screen.getByTestId('ops-place'))
    expect(await screen.findByTestId('vault-list')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('ops-system-argocd'))
    await waitFor(() => screen.getByTestId('argo-list'))
    expect(screen.getByTestId('ops-place')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('ops-system-jenkins'))
    await waitFor(() => screen.getByTestId('jenkins-list'))
    expect(screen.queryByTestId('ops-place')).toBeNull()
    expect(readLocal().system).toBe('jenkins')
    expect(pretty({ a: 1 })).toBe('{\n  "a": 1\n}')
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
    // One Jenkins for every site: no site is named, and no site picker is shown.
    expect(screen.getByTestId('ops-connect').textContent).not.toContain('For CP')
    expect(screen.queryByTestId('ops-place')).toBeNull()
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
