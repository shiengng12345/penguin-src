import { readFileSync } from 'node:fs'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useRef } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const tauri = vi.hoisted(() => ({
  calls: [] as Array<{ cmd: string; args: Record<string, unknown> }>,
  answer: (_cmd: string, _args: Record<string, unknown>): unknown => undefined,
}))
const storageAtStart = vi.hoisted(() => (cmd: string): unknown => (cmd === 'db_list_app_values' ? {} : cmd.startsWith('db_list_') ? [] : cmd.startsWith('db_count_') ? 0 : undefined))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => { tauri.calls.push({ cmd, args }); return (await tauri.answer(cmd, args)) ?? (cmd === 'ops_capabilities' ? PLACES.direct : storageAtStart(cmd)) }),
}))

// What Rust answers for a place reached directly (every operation direct), unless a test says otherwise.
import { PLACES } from '@/test/capability-fixtures'
import type { OpsError, PatchApplied, PatchPreview, VaultSecret } from './opsApi'
import { copiedVersion, excerpt, fieldPath, fieldWords, lineDiff, patchArgs, steps, typedValue, valueAt } from './patchForm'
import { VaultPatch } from './VaultPatch'
import { VaultPane } from './VaultPane'

const CP_UAT = { site: 'CP', env: 'UAT' }
const MOUNT = 'secret'
const OLD = '0'.repeat(64)
const NEW = 'a'.repeat(64)
const SIGNING = JSON.stringify({ verify: { requesters: { ccms: { keys: [OLD] }, fpms: { keys: ['f'.repeat(64)] } } } }, null, 2)
const SECRET: VaultSecret = { path: 'auth/example', data: { APP_NAME: 'auth', PORT: 8080, REQUEST_SIGNING: SIGNING }, version: 12, createdTime: '2026-12-01T00:00:00Z', deleted: false, destroyed: false }
const FIELD = 'REQUEST_SIGNING.verify.requesters.ccms.keys'

const pretty = (keys: string[]): string => JSON.stringify({ verify: { requesters: { ccms: { keys }, fpms: { keys: ['f'.repeat(64)] } } } }, null, 2)
const target = (path: string, base: number, keys: string[] = [OLD, NEW]) => ({
  mount: MOUNT, path, baseVersion: base, writes: true, rest: 2,
  changes: [{ op: 'append', path: `${FIELD}[1]`, from: 'generated:value', skipped: false }],
  blocks: [{ field: 'REQUEST_SIGNING', asText: true, before: pretty([OLD]), after: pretty(keys) }],
})
const plan = (id: string, targets: ReturnType<typeof target>[], source = { id: 'value', value: NEW, generated: true, origin: 'generated:value' }): PatchPreview => ({
  planId: id, unchanged: false, diff: { before: '', after: '' }, sources: [source], targets,
  readable: { warnings: [{ level: 'info', text: { zh: '只增改', en: 'Only adds' } }, ...(targets.length > 1 ? [{ level: 'warn' as const, text: { zh: '两处不能同时生效', en: 'The two writes are not atomic' } }] : [])] },
})
const opsError = (code: string, details?: unknown): OpsError & { details?: unknown } => ({ code, message_zh: code, message_en: `failed: ${code}`, retryable: false, details })
const callsOf = (cmd: string) => tauri.calls.filter((call) => call.cmd === cmd).map((call) => call.args.args as Record<string, unknown>)

beforeEach(() => {
  tauri.calls = []
  tauri.answer = () => undefined
})

/** What Escape and a click outside do on the popup rendered last. */
let lastDismiss: { current: () => void } = { current: () => undefined }

function Popup(props: { field?: string; onSaved?(applied: PatchApplied): void; onWritten?(): void; onClose?(): void }) {
  const dismiss = useRef<() => void>(() => undefined)
  lastDismiss = dismiss
  return <VaultPatch place={CP_UAT} mount={MOUNT} secret={SECRET} field={props.field ?? FIELD} dismiss={dismiss}
    onClose={props.onClose ?? (() => undefined)} onSaved={props.onSaved ?? (() => undefined)} onWritten={props.onWritten ?? (() => undefined)} />
}

/** The arguments of the last preview asked for. */
const lastPreview = async (): Promise<Record<string, unknown>> => {
  await waitFor(() => expect(callsOf('vault_patch_preview').length).toBeGreaterThan(0), { timeout: 2000 })
  return callsOf('vault_patch_preview').at(-1)!
}

describe('field paths and arguments', () => {
  it('writes and reads vault_patch paths, quoting keys with dots', () => {
    expect(fieldPath(['A', 'b', 0, 'c.d'])).toBe('A.b[0]["c.d"]')
    expect(steps('A.b[0]["c.d"]')).toEqual(['A', 'b', 0, 'c.d'])
    for (const bad of ['', '[0]', 'a..b', 'a[01]', 'a[']) expect(steps(bad), bad).toBeNull()
  })

  it('looks inside JSON held as text, once', () => {
    expect(valueAt(SECRET.data, steps(FIELD)!)).toEqual({ found: true, value: [OLD] })
    expect(valueAt(SECRET.data, steps('REQUEST_SIGNING.verify.nope')!)).toEqual({ found: false })
  })

  it('makes each action from each value source, here first and then the other place', () => {
    const here = { mount: MOUNT, path: 'auth/example', field: FIELD }
    const base = { op: 'append' as const, typed: '', copy: null, second: null }
    expect(patchArgs(CP_UAT, here, { ...base, from: 'generate' }, [OLD])).toEqual({ site: 'CP', env: 'UAT', mount: MOUNT,
      sources: [{ id: 'value', generate: { bytes: 32, encoding: 'hex' } }], targets: [{ mount: MOUNT, path: 'auth/example', ops: [{ op: 'append', path: FIELD, source: 'value', createParents: true }] }] })
    // A number stays a number when the field holds one; set never creates parents.
    expect(patchArgs(CP_UAT, { ...here, field: 'PORT' }, { ...base, op: 'set', from: 'type', typed: '9090' }, 8080)!.targets).toEqual([{ mount: MOUNT, path: 'auth/example', ops: [{ op: 'set', path: 'PORT', value: 9090 }] }])
    expect(patchArgs(CP_UAT, { ...here, field: 'NEW_ONE' }, { ...base, op: 'add', from: 'type', typed: 'x' }, undefined)!.targets).toEqual([{ mount: MOUNT, path: 'auth/example', ops: [{ op: 'add', path: 'NEW_ONE', value: 'x', createParents: true }] }])
    const copied = patchArgs(CP_UAT, here, { ...base, from: 'copy', copy: { mount: 'other', path: 'fpms/example', field: 'K[0]' }, second: { mount: MOUNT, path: 'ccms/example', field: 'S.keys' } }, [OLD])!
    expect(copied.sources).toEqual([{ id: 'value', copyFrom: { mount: 'other', path: 'fpms/example', field: 'K[0]' } }])
    expect((copied.targets as Array<{ path: string }>).map((one) => one.path)).toEqual(['auth/example', 'ccms/example'])
    // Something missing: nothing to ask yet.
    expect(patchArgs(CP_UAT, here, { ...base, from: 'type' }, [OLD])).toBeNull()
    expect(patchArgs(CP_UAT, here, { ...base, from: 'copy' }, [OLD])).toBeNull()
    expect(patchArgs(CP_UAT, here, { ...base, from: 'generate', second: { mount: MOUNT, path: '', field: FIELD } }, [OLD])).toBeNull()
  })

  it('keeps a typed number exactly as typed, and words a field as a person reads it', () => {
    expect(typedValue('9090', 8080)).toBe(9090)
    expect(typedValue('true', false)).toBe(true)
    // Rounded or respelled as a number: kept as the text typed.
    expect(typedValue('12345678901234567890', 1)).toBe('12345678901234567890')
    expect(typedValue('1.50', 1)).toBe('1.50')
    expect(typedValue('9090', 'text')).toBe('9090')
    expect(fieldWords(FIELD, (parent, name) => `${parent} 的 ${name}`)).toBe('ccms 的 keys')
    expect(fieldWords('PORT', () => 'x')).toBe('PORT')
    expect(copiedVersion('copied:value@v5')).toBe(5)
    expect(copiedVersion('generated:value')).toBeNull()
  })

  it('marks the added line, not the comma the item before it gained, and folds far lines', () => {
    const diff = lineDiff(pretty([OLD]), pretty([OLD, NEW]))
    expect(diff.after.filter((line) => line.mark === 'add').map((line) => line.text.trim())).toEqual([`"${NEW}"`])
    expect(diff.before.every((line) => line.mark === 'same')).toBe(true)
    const shown = excerpt(diff.after, diff.near.after, 1)
    expect(shown.some((line) => 'gap' in line)).toBe(true)
    expect(lineDiff('"info"', '"debug"')).toMatchObject({ before: [{ text: '"info"', mark: 'old' }], after: [{ text: '"debug"', mark: 'add' }] })
  })
})

describe('按字段修改', () => {
  it('starts on the row clicked: the field as a breadcrumb, a list suggests appending, and nothing asked before a value', async () => {
    render(<Popup />)
    expect(within(screen.getByTestId('vault-patch-crumbs')).getByText('keys')).toBeInTheDocument()
    expect(screen.getByTestId('vault-patch-now').textContent).toBe('From the row you clicked. Now a list with 1 item.')
    expect(screen.getByTestId('vault-patch-op-append')).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByTestId('vault-patch-say').textContent).toBe('Append the value you typed to the ccms › keys list in auth/example.')
    // 自己输入 with nothing typed: no preview, 预览 off.
    await new Promise((resolve) => setTimeout(resolve, 500))
    expect(callsOf('vault_patch_preview')).toHaveLength(0)
    expect(screen.getByTestId('vault-patch-preview')).toBeDisabled()
    // 改 turns the breadcrumb into the path to edit (no hint text in it).
    fireEvent.click(screen.getByTestId('vault-patch-field-edit'))
    expect(screen.getByTestId('vault-patch-field')).toHaveValue(FIELD)
    expect(screen.getByTestId('vault-patch-field')).not.toHaveAttribute('placeholder')
    // Until the owner picks how, it follows the field; after that it stays.
    fireEvent.change(screen.getByTestId('vault-patch-field'), { target: { value: 'APP_NAME' } })
    expect(screen.getByTestId('vault-patch-op-set')).toHaveAttribute('aria-checked', 'true')
    fireEvent.change(screen.getByTestId('vault-patch-field'), { target: { value: 'NEW_ONE' } })
    expect(screen.getByTestId('vault-patch-op-add')).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(screen.getByTestId('vault-patch-op-set'))
    fireEvent.change(screen.getByTestId('vault-patch-field'), { target: { value: FIELD } })
    expect(screen.getByTestId('vault-patch-op-set')).toHaveAttribute('aria-checked', 'true')
  })

  it('each action and value source reaches Rust as vault_patch arguments, and the right side shows the plan', async () => {
    tauri.answer = (cmd) => (cmd === 'vault_patch_preview' ? plan('p1', [target('auth/example', 12)]) : undefined)
    render(<Popup />)
    fireEvent.click(screen.getByTestId('vault-patch-from-generate'))
    expect((await lastPreview()).sources).toEqual([{ id: 'value', generate: { bytes: 32, encoding: 'hex' } }])
    await waitFor(() => expect(screen.getByTestId('vault-patch-live-view').querySelector('[data-mark="add"]')!.textContent).toContain(NEW))
    expect(screen.getByTestId('vault-patch-live-view').textContent).toContain('REQUEST_SIGNING (JSON held as text)')

    fireEvent.click(screen.getByTestId('vault-patch-op-set'))
    fireEvent.click(screen.getByTestId('vault-patch-from-type'))
    fireEvent.change(screen.getByTestId('vault-patch-typed'), { target: { value: 'typed-by-owner' } })
    await waitFor(() => expect((callsOf('vault_patch_preview').at(-1)!.targets as Array<{ ops: unknown[] }>)[0]!.ops).toEqual([{ op: 'set', path: FIELD, value: 'typed-by-owner' }]))

    fireEvent.click(screen.getByTestId('vault-patch-op-add'))
    await waitFor(() => expect((callsOf('vault_patch_preview').at(-1)!.targets as Array<{ ops: Array<{ op: string }> }>)[0]!.ops[0]!.op).toBe('add'))

    fireEvent.click(screen.getByTestId('vault-patch-from-copy'))
    expect(screen.getByText('Not picked yet')).toBeInTheDocument()
    fireEvent.change(screen.getByTestId('vault-patch-copy-field'), { target: { value: 'K[0]' } })
    // The place to copy from is picked with the Vault picker (this site and environment only).
    tauri.answer = (cmd, args) => {
      const a = args.args as Record<string, unknown> | undefined
      if (cmd === 'vault_mounts') return [{ path: MOUNT, version: '2' }]
      if (cmd === 'vault_list') return a?.path === '' ? ['fpms/'] : ['example']
      if (cmd === 'vault_patch_preview') return plan('p2', [target('auth/example', 12)], { id: 'value', value: NEW, generated: false, origin: 'copied:value@v5' })
      return undefined
    }
    fireEvent.click(screen.getByTestId('vault-patch-copy-pick'))
    expect(await screen.findByRole('dialog', { name: 'Pick the secret to copy from' })).toBeInTheDocument()
    fireEvent.click(await screen.findByTestId('pick-lane'))
    fireEvent.click(await screen.findByTestId('pick-secret-fpms'))
    fireEvent.click(screen.getByRole('button', { name: 'Use this place' }))
    await waitFor(() => expect(callsOf('vault_patch_preview').at(-1)!.sources).toEqual([{ id: 'value', copyFrom: { mount: MOUNT, path: 'fpms/example', field: 'K[0]' } }]))
    expect(screen.getByTestId('vault-patch-say').textContent).toContain('the value copied from fpms/example')
  })

  it('a second place gets the same value and its own tab; the check shows each place now and after, the key in full', async () => {
    tauri.answer = (cmd) => (cmd === 'vault_patch_preview' ? plan('pair', [target('auth/example', 12), target('ccms/example', 7)]) : undefined)
    render(<Popup />)
    fireEvent.click(screen.getByTestId('vault-patch-from-generate'))
    fireEvent.click(screen.getByTestId('vault-patch-second'))
    fireEvent.change(screen.getByTestId('vault-patch-second-path'), { target: { value: 'ccms/example' } })
    fireEvent.change(screen.getByTestId('vault-patch-second-field'), { target: { value: 'REQUEST_SIGNING.sign.receivers.auth.keys' } })
    await waitFor(() => expect((callsOf('vault_patch_preview').at(-1)!.targets as Array<{ path: string }>).map((one) => one.path)).toEqual(['auth/example', 'ccms/example']))
    const sources = callsOf('vault_patch_preview').at(-1)!.sources as unknown[]
    expect(sources).toHaveLength(1)
    await waitFor(() => expect(screen.getAllByTestId('vault-patch-tab')).toHaveLength(2))
    expect(screen.getAllByTestId('vault-patch-tab').map((one) => one.textContent)).toEqual(['① auth/example', '② ccms/example'])
    fireEvent.click(screen.getAllByTestId('vault-patch-tab')[1]!)
    expect(screen.getAllByTestId('vault-patch-tab')[1]).toHaveAttribute('aria-pressed', 'true')

    fireEvent.click(screen.getByTestId('vault-patch-preview'))
    const check = screen.getByTestId('vault-patch-check')
    expect(screen.getByTestId('vault-patch-source-value').textContent).toBe(NEW)
    const places = within(check).getAllByTestId('vault-patch-place')
    expect(places.map((one) => within(one).getByTestId('vault-patch-version').textContent)).toEqual(['version 12version 13', 'version 7version 8'])
    expect(places[0]!.textContent).toContain('First: secret/auth/example')
    expect(places[1]!.textContent).toContain('Then: secret/ccms/example')
    // Nothing replaced: the count of changed values is left out, not shown as 0.
    expect(within(check).getByTestId('vault-patch-head').textContent).toContain('2 place(s), 2 added, 0 removed')
    // Now: no new line; after: the new key, marked.
    expect(within(places[0]!).getByTestId('vault-patch-before').textContent).not.toContain(NEW)
    expect(within(places[0]!).getByTestId('vault-patch-after').querySelector('[data-mark="add"]')!.textContent).toContain(NEW)
    // The page words the two-place note itself (the AI dialog's wording is not shown).
    expect(screen.getAllByTestId('vault-patch-warning').map((one) => one.textContent)).toEqual([expect.stringContaining('Saved one after the other')])
    expect(screen.getByTestId('vault-patch-save').textContent).toBe('Save both')
    // 返回修改 goes back to the form as it was.
    fireEvent.click(screen.getByTestId('vault-patch-back'))
    expect(screen.getByTestId('vault-patch-second-path')).toHaveValue('ccms/example')
  })

  it('a replaced value is counted in the check summary', async () => {
    const replaced = { ...target('auth/example', 12), changes: [{ op: 'set', path: FIELD, from: 'literal', skipped: false }] }
    tauri.answer = (cmd) => (cmd === 'vault_patch_preview' ? plan('s1', [replaced]) : undefined)
    render(<Popup />)
    fireEvent.click(screen.getByTestId('vault-patch-op-set'))
    fireEvent.click(screen.getByTestId('vault-patch-from-type'))
    fireEvent.change(screen.getByTestId('vault-patch-typed'), { target: { value: 'typed-by-owner' } })
    await waitFor(() => expect(screen.getByTestId('vault-patch-preview')).toBeEnabled(), { timeout: 2000 })
    fireEvent.click(screen.getByTestId('vault-patch-preview'))
    expect(within(screen.getByTestId('vault-patch-check')).getByTestId('vault-patch-head').textContent).toContain('1 place(s), 0 added, 1 changed, 0 removed')
  })

  it('saving writes the previewed plan once', async () => {
    let applied = 0
    tauri.answer = (cmd) => {
      if (cmd === 'vault_patch_preview') return plan('p1', [target('auth/example', 12)])
      if (cmd === 'vault_patch_apply') { applied += 1; return { status: 'applied', targets: [{ mount: MOUNT, path: 'auth/example', baseVersion: 12, version: 13 }] } }
      return undefined
    }
    const onSaved = vi.fn()
    render(<Popup onSaved={onSaved} />)
    fireEvent.click(screen.getByTestId('vault-patch-from-generate'))
    await waitFor(() => expect(screen.getByTestId('vault-patch-preview')).toBeEnabled(), { timeout: 2000 })
    fireEvent.click(screen.getByTestId('vault-patch-preview'))
    fireEvent.click(screen.getByTestId('vault-patch-save'))
    fireEvent.click(screen.getByTestId('vault-patch-save'))
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1))
    expect(callsOf('vault_patch_apply')).toEqual([{ planId: 'p1' }])
    expect(applied).toBe(1)
  })

  it('a failed save is never retried by itself, a network problem included', async () => {
    tauri.answer = (cmd) => {
      if (cmd === 'vault_patch_preview') return plan('p1', [target('auth/example', 12)])
      if (cmd === 'vault_patch_apply') throw opsError('UNREACHABLE')
      return undefined
    }
    render(<Popup />)
    fireEvent.click(screen.getByTestId('vault-patch-from-generate'))
    await waitFor(() => expect(screen.getByTestId('vault-patch-preview')).toBeEnabled(), { timeout: 2000 })
    fireEvent.click(screen.getByTestId('vault-patch-preview'))
    vi.useFakeTimers()
    try {
      fireEvent.click(screen.getByTestId('vault-patch-save'))
      await act(async () => { await Promise.resolve(); await Promise.resolve() })
      expect(screen.getByTestId('vault-patch-problem')).toBeInTheDocument()
      act(() => { window.dispatchEvent(new Event('online')); window.dispatchEvent(new Event('focus')) })
      await act(async () => { await vi.advanceTimersByTimeAsync(120_000) })
    } finally {
      vi.useRealTimers()
    }
    expect(callsOf('vault_patch_apply')).toHaveLength(1)
    // No 重试 on it, and Save stays off (the plan was used): 返回修改 works it out again.
    expect(within(screen.getByTestId('vault-patch-problem')).queryByRole('button')).toBeNull()
    expect(screen.getByTestId('vault-patch-save')).toBeDisabled()
  })

  it('a second place that failed shows what was written and finishes with 补写第二处 from a fresh preview', async () => {
    const retry = { site: 'CP', env: 'UAT', mount: MOUNT, sources: [{ id: 'value', copyFrom: { mount: MOUNT, path: 'auth/example', field: `${FIELD}[1]`, version: 13 } }], targets: [{ mount: MOUNT, path: 'ccms/example', ops: [] }] }
    const details = { written: [{ mount: MOUNT, path: 'auth/example', baseVersion: 12, version: 13 }], failed: { mount: MOUNT, path: 'ccms/example', baseVersion: 7, code: 'CONFLICT' }, retry }
    tauri.answer = (cmd, args) => {
      const a = args.args as Record<string, unknown>
      if (cmd === 'vault_patch_preview') return JSON.stringify(a) === JSON.stringify(retry) ? plan('repair', [target('ccms/example', 8)]) : plan('pair', [target('auth/example', 12), target('ccms/example', 7)])
      if (cmd === 'vault_patch_apply') {
        if (a.planId === 'pair') throw opsError('PARTIAL_APPLY', details)
        return { status: 'applied', targets: [{ mount: MOUNT, path: 'ccms/example', baseVersion: 8, version: 9 }] }
      }
      return undefined
    }
    const onWritten = vi.fn()
    const onSaved = vi.fn()
    render(<Popup onWritten={onWritten} onSaved={onSaved} />)
    fireEvent.click(screen.getByTestId('vault-patch-from-generate'))
    fireEvent.click(screen.getByTestId('vault-patch-second'))
    fireEvent.change(screen.getByTestId('vault-patch-second-path'), { target: { value: 'ccms/example' } })
    await waitFor(() => expect(screen.getByTestId('vault-patch-preview')).toBeEnabled(), { timeout: 2000 })
    await waitFor(() => expect(screen.getAllByTestId('vault-patch-tab')).toHaveLength(2))
    fireEvent.click(screen.getByTestId('vault-patch-preview'))
    fireEvent.click(screen.getByTestId('vault-patch-save'))

    const partial = await screen.findByTestId('vault-patch-partial')
    expect(onWritten).toHaveBeenCalledTimes(1)
    expect(within(partial).getByTestId('vault-patch-track').textContent).toContain('① auth/example saved')
    expect(within(partial).getByTestId('vault-patch-track').textContent).toContain('version 13, the new value is in it')
    expect(within(partial).getByTestId('vault-patch-track').textContent).toContain('② ccms/example not saved')
    expect(within(partial).getByTestId('vault-patch-track').textContent).toContain('Someone changed it')
    // The repair is previewed at once (a read): the ready call, unchanged.
    await waitFor(() => expect(callsOf('vault_patch_preview').at(-1)).toEqual(retry))
    const place = await within(partial).findByTestId('vault-patch-place')
    expect(place.textContent).toContain('Value copied from ① version 13')
    expect(place.textContent).toContain('Repair: secret/ccms/example')
    expect(within(place).getByTestId('vault-patch-version').textContent).toBe('version 8version 9')
    expect(within(place).getByTestId('vault-patch-after').textContent).toContain(NEW)
    expect(callsOf('vault_patch_apply')).toHaveLength(1)

    fireEvent.click(screen.getByTestId('vault-patch-repair'))
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1))
    expect(callsOf('vault_patch_apply')).toEqual([{ planId: 'pair' }, { planId: 'repair' }])
  })
})

describe('saves that fail, half-finish or have no clear answer', () => {
  const retry = { site: 'CP', env: 'UAT', mount: MOUNT, sources: [{ id: 'value', copyFrom: { mount: MOUNT, path: 'auth/example', field: `${FIELD}[1]`, version: 13 } }], targets: [{ mount: MOUNT, path: 'ccms/example', ops: [] }] }
  const written = [{ mount: MOUNT, path: 'auth/example', baseVersion: 12, version: 13 }]
  const pairUp = async (): Promise<void> => {
    fireEvent.click(screen.getByTestId('vault-patch-from-generate'))
    fireEvent.click(screen.getByTestId('vault-patch-second'))
    fireEvent.change(screen.getByTestId('vault-patch-second-path'), { target: { value: 'ccms/example' } })
    await waitFor(() => expect(screen.getAllByTestId('vault-patch-tab')).toHaveLength(2), { timeout: 2000 })
    await waitFor(() => expect(screen.getByTestId('vault-patch-preview')).toBeEnabled())
  }
  const isRepair = (a: Record<string, unknown>): boolean => JSON.stringify(a) === JSON.stringify(retry)

  it('a failed 补写 offers a fresh repair preview (a read), and the new plan saves', async () => {
    let repairs = 0
    tauri.answer = (cmd, args) => {
      const a = args.args as Record<string, unknown>
      if (cmd === 'vault_patch_preview') { if (!isRepair(a)) return plan('pair', [target('auth/example', 12), target('ccms/example', 7)]); repairs += 1; return plan(`repair-${repairs}`, [target('ccms/example', 7 + repairs)]) }
      if (cmd === 'vault_patch_apply') {
        if (a.planId === 'pair') throw opsError('PARTIAL_APPLY', { written, failed: { mount: MOUNT, path: 'ccms/example', baseVersion: 7, code: 'CONFLICT' }, retry })
        if (a.planId === 'repair-1') throw opsError('PLAN_EXPIRED')
        return { status: 'applied', targets: [{ mount: MOUNT, path: 'ccms/example', baseVersion: 9, version: 10 }] }
      }
      return undefined
    }
    const onSaved = vi.fn()
    render(<Popup onSaved={onSaved} />)
    await pairUp()
    fireEvent.click(screen.getByTestId('vault-patch-preview'))
    fireEvent.click(screen.getByTestId('vault-patch-save'))
    await within(await screen.findByTestId('vault-patch-partial')).findByTestId('vault-patch-place')
    expect(screen.getByTestId('vault-patch-track').textContent).toContain('Someone changed it to version 8 first')
    expect(screen.getByTestId('vault-patch-partial-footer').textContent).toContain('copy the value from ① version 13')
    fireEvent.click(screen.getByTestId('vault-patch-repair'))
    expect(await screen.findByTestId('vault-patch-problem')).toBeInTheDocument()
    expect(callsOf('vault_patch_apply')).toEqual([{ planId: 'pair' }, { planId: 'repair-1' }])
    // Not a dead end: the owner asks for a fresh repair preview, then saves that one.
    fireEvent.click(screen.getByTestId('vault-patch-repair-again'))
    await waitFor(() => expect(screen.getByTestId('vault-patch-repair')).toBeEnabled())
    expect(within(screen.getByTestId('vault-patch-place')).getByTestId('vault-patch-version').textContent).toBe('version 9version 10')
    fireEvent.click(screen.getByTestId('vault-patch-repair'))
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1))
    expect(callsOf('vault_patch_apply')).toEqual([{ planId: 'pair' }, { planId: 'repair-1' }, { planId: 'repair-2' }])
  })

  it('no clear answer after the first place was written is the half-written screen, never a plain error', async () => {
    tauri.answer = (cmd, args) => {
      const a = args.args as Record<string, unknown>
      if (cmd === 'vault_patch_preview') return isRepair(a) ? plan('repair', [target('ccms/example', 8)]) : plan('pair', [target('auth/example', 12), target('ccms/example', 7)])
      if (cmd === 'vault_patch_apply') throw opsError('OUTCOME_UNKNOWN', { target: { mount: MOUNT, path: 'ccms/example', baseVersion: 7, expectedVersion: 8 }, written, retry })
      return undefined
    }
    const onWritten = vi.fn()
    render(<Popup onWritten={onWritten} />)
    await pairUp()
    fireEvent.click(screen.getByTestId('vault-patch-preview'))
    fireEvent.click(screen.getByTestId('vault-patch-save'))
    const partial = await screen.findByTestId('vault-patch-partial')
    expect(onWritten).toHaveBeenCalledTimes(1)
    expect(within(partial).getByTestId('vault-patch-track').textContent).toContain('① auth/example saved')
    expect(within(partial).getByTestId('vault-patch-track').textContent).toContain('② ccms/example may or may not be saved')
    expect(within(partial).getByTestId('vault-patch-track').textContent).toContain('no clear answer')
    await waitFor(() => expect(callsOf('vault_patch_preview').at(-1)).toEqual(retry))
    expect((await within(partial).findByTestId('vault-patch-place')).textContent).toContain('if it already has the new value, there is nothing to write')
  })

  it('no clear answer with nothing surely written: the error stays and the page reads the secret again', async () => {
    tauri.answer = (cmd) => {
      if (cmd === 'vault_patch_preview') return plan('p1', [target('auth/example', 12)])
      if (cmd === 'vault_patch_apply') throw opsError('OUTCOME_UNKNOWN', { target: { mount: MOUNT, path: 'auth/example', baseVersion: 12, expectedVersion: 13 }, written: [] })
      return undefined
    }
    const onWritten = vi.fn()
    render(<Popup onWritten={onWritten} />)
    fireEvent.click(screen.getByTestId('vault-patch-from-generate'))
    await waitFor(() => expect(screen.getByTestId('vault-patch-preview')).toBeEnabled(), { timeout: 2000 })
    fireEvent.click(screen.getByTestId('vault-patch-preview'))
    fireEvent.click(screen.getByTestId('vault-patch-save'))
    expect(await screen.findByTestId('vault-patch-problem')).toHaveAttribute('data-code', 'OUTCOME_UNKNOWN')
    expect(onWritten).toHaveBeenCalledTimes(1)
  })

  it('while a save runs, X, Escape and a click outside do nothing; its answer is shown', async () => {
    let fail: (error: unknown) => void = () => undefined
    tauri.answer = (cmd) => {
      if (cmd === 'vault_patch_preview') return plan('pair', [target('auth/example', 12), target('ccms/example', 7)])
      if (cmd === 'vault_patch_apply') return new Promise((_, reject) => { fail = reject })
      return cmd === 'vault_patch_preview' ? undefined : undefined
    }
    const onClose = vi.fn()
    render(<Popup onClose={onClose} />)
    await pairUp()
    fireEvent.click(screen.getByTestId('vault-patch-preview'))
    fireEvent.click(screen.getByTestId('vault-patch-save'))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Close' })).toBeDisabled())
    act(() => lastDismiss.current())
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByTestId('vault-patch-check')).toBeInTheDocument()
    await act(async () => { fail(opsError('PARTIAL_APPLY', { written, failed: { mount: MOUNT, path: 'ccms/example', baseVersion: 7, code: 'UNREACHABLE' }, retry })) })
    expect(await screen.findByTestId('vault-patch-partial')).toBeInTheDocument()
    expect(screen.getByTestId('vault-patch-track').textContent).toContain('Vault did not accept it')
    expect(screen.getByTestId('vault-patch-track').textContent).not.toContain('UNREACHABLE')
  })

  it('back from the check, 预览 waits for a fresh plan (the one shown was used)', async () => {
    let n = 0
    tauri.answer = (cmd) => (cmd === 'vault_patch_preview' ? plan(`p${++n}`, [target('auth/example', 12)]) : undefined)
    render(<Popup />)
    fireEvent.click(screen.getByTestId('vault-patch-from-generate'))
    await waitFor(() => expect(screen.getByTestId('vault-patch-preview')).toBeEnabled(), { timeout: 2000 })
    fireEvent.click(screen.getByTestId('vault-patch-preview'))
    act(() => lastDismiss.current())
    expect(screen.getByTestId('vault-patch-preview')).toBeDisabled()
    await waitFor(() => expect(screen.getByTestId('vault-patch-preview')).toBeEnabled(), { timeout: 2000 })
    fireEvent.click(screen.getByTestId('vault-patch-preview'))
    tauri.answer = (cmd) => (cmd === 'vault_patch_apply' ? { status: 'applied', targets: [] } : undefined)
    fireEvent.click(screen.getByTestId('vault-patch-save'))
    await waitFor(() => expect(callsOf('vault_patch_apply')).toEqual([{ planId: 'p2' }]))
  })
})

describe('on the Vault page', () => {
  it('a live secret has 按字段修改, which opens centred on the row clicked', async () => {
    tauri.answer = (cmd, args) => {
      const a = args.args as Record<string, unknown> | undefined
      if (cmd === 'vault_mounts') return [{ path: MOUNT, version: '2' }]
      if (cmd === 'vault_list') return a?.path === '' ? ['auth/'] : ['example']
      if (cmd === 'vault_read') return SECRET
      if (cmd.includes('permission')) return []
      return undefined
    }
    render(<VaultPane place={CP_UAT} vaultUrl={null} onCompare={() => undefined} />)
    fireEvent.click((await screen.findAllByTestId('vault-lane-row'))[0]!)
    fireEvent.click(screen.getAllByTestId('vault-secret-row')[0]!)
    const port = await waitFor(() => { const row = screen.getAllByTestId('json-row').find((one) => one.getAttribute('data-path') === 'PORT'); expect(row).toBeDefined(); return row! })
    fireEvent.click(port)
    fireEvent.click(screen.getByTestId('vault-patch-open'))
    const sheet = await screen.findByTestId('vault-sheet')
    expect(sheet.className).toContain('place-items-center')
    expect(within(sheet).getByRole('dialog', { name: 'Change by field' })).toBeInTheDocument()
    expect(within(screen.getByTestId('vault-patch-crumbs')).getByText('PORT')).toBeInTheDocument()
    expect(screen.getByTestId('vault-patch-op-set')).toHaveAttribute('aria-checked', 'true')
  })

  it('keeps a row clicked the moment the secret is drawn, before the page has settled', async () => {
    tauri.answer = (cmd, args) => {
      const a = args.args as Record<string, unknown> | undefined
      if (cmd === 'vault_mounts') return [{ path: MOUNT, version: '2' }]
      if (cmd === 'vault_list') return a?.path === '' ? ['auth/'] : ['example']
      if (cmd === 'vault_read') return SECRET
      if (cmd.includes('permission')) return []
      return undefined
    }
    render(<VaultPane place={CP_UAT} vaultUrl={null} onCompare={() => undefined} />)
    fireEvent.click((await screen.findAllByTestId('vault-lane-row'))[0]!)
    // Clicked as soon as the row is in the page: the effects of the render that drew the secret have not run yet.
    const clicked = new Promise<void>((done) => {
      const watch = new MutationObserver(() => {
        const port = screen.queryAllByTestId('json-row').find((one) => one.getAttribute('data-path') === 'PORT')
        if (!port) return
        watch.disconnect()
        fireEvent.click(port)
        done()
      })
      watch.observe(document.body, { childList: true, subtree: true })
    })
    fireEvent.click(screen.getAllByTestId('vault-secret-row')[0]!)
    await clicked
    fireEvent.click(screen.getByTestId('vault-patch-open'))
    expect(within(await screen.findByTestId('vault-patch-crumbs')).getByText('PORT')).toBeInTheDocument()
  })
})

describe('on the Vault page, half-written', () => {
  it('the partial screen stays when the page cannot read the secret again, and the page reads once it closes', async () => {
    const retry = { site: 'CP', env: 'UAT', mount: MOUNT, sources: [], targets: [{ mount: MOUNT, path: 'ccms/example', ops: [] }] }
    let reads = 0
    tauri.answer = (cmd, args) => {
      const a = args.args as Record<string, unknown> | undefined
      if (cmd === 'vault_mounts') return [{ path: MOUNT, version: '2' }]
      if (cmd === 'vault_list') return a?.path === '' ? ['auth/'] : ['example']
      if (cmd === 'vault_read') { reads += 1; if (reads === 2) throw opsError('UNREACHABLE'); return SECRET }
      if (cmd === 'vault_patch_preview') return JSON.stringify(a) === JSON.stringify(retry) ? plan('repair', [target('ccms/example', 8)]) : plan('pair', [target('auth/example', 12), target('ccms/example', 7)])
      if (cmd === 'vault_patch_apply') throw opsError('PARTIAL_APPLY', { written: [{ mount: MOUNT, path: 'auth/example', baseVersion: 12, version: 13 }], failed: { mount: MOUNT, path: 'ccms/example', baseVersion: 7, code: 'UNREACHABLE' }, retry })
      if (cmd.includes('permission')) return []
      return undefined
    }
    render(<VaultPane place={CP_UAT} vaultUrl={null} onCompare={() => undefined} />)
    fireEvent.click((await screen.findAllByTestId('vault-lane-row'))[0]!)
    fireEvent.click(screen.getAllByTestId('vault-secret-row')[0]!)
    fireEvent.click(await screen.findByTestId('vault-patch-open'))
    fireEvent.change(screen.getByTestId('vault-patch-field'), { target: { value: FIELD } })
    fireEvent.click(screen.getByTestId('vault-patch-from-generate'))
    fireEvent.click(screen.getByTestId('vault-patch-second'))
    fireEvent.change(screen.getByTestId('vault-patch-second-path'), { target: { value: 'ccms/example' } })
    await waitFor(() => expect(screen.getByTestId('vault-patch-preview')).toBeEnabled(), { timeout: 2000 })
    await waitFor(() => expect(screen.getAllByTestId('vault-patch-tab')).toHaveLength(2))
    fireEvent.click(screen.getByTestId('vault-patch-preview'))
    fireEvent.click(screen.getByTestId('vault-patch-save'))
    expect(await screen.findByTestId('vault-patch-partial')).toBeInTheDocument()
    await waitFor(() => expect(reads).toBe(2))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(screen.getByTestId('vault-patch-partial')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Close for now' }))
    await waitFor(() => expect(reads).toBe(3))
  })
})

describe('fits 728 px', () => {
  it('stacks into one column under 768 px, wraps long values, and never scrolls sideways', () => {
    render(<Popup />)
    expect(screen.getByTestId('vault-patch-cols').className).toMatch(/grid-cols-2 .*max-md:grid-cols-1/)
    const source = readFileSync('src/workbench/vault/VaultPatch.tsx', 'utf8')
    // Code lines wrap (a 64-character key on a 728 px window), and the place cards and value cards stack too.
    expect(source).toMatch(/whitespace-pre-wrap break-all/)
    expect(source).toMatch(/grid-cols-3 gap-1\.5 max-md:grid-cols-1/)
    expect(source).toMatch(/grid-cols-2 gap-2\.5 max-md:grid-cols-1/)
    expect(source).not.toMatch(/overflow-x-(auto|scroll)/)
    expect(source).not.toMatch(/placeholder=/)
  })
})
