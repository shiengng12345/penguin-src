import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const tauri = vi.hoisted(() => ({
  calls: [] as Array<{ cmd: string; args: Record<string, unknown> }>,
  answer: (_cmd: string, _args: Record<string, unknown>): unknown => undefined,
}))
const storageAtStart = vi.hoisted(() => (cmd: string): unknown => (cmd === 'db_list_app_values' ? {} : cmd.startsWith('db_list_') ? [] : cmd.startsWith('db_count_') ? 0 : undefined))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => { tauri.calls.push({ cmd, args }); return (await tauri.answer(cmd, args)) ?? storageAtStart(cmd) }),
}))

import { deletePersistedValue } from '@/lib/app-persistence'
import { expectPinnedIn, pinLook } from '@/test/pinned'
import { en as EN } from '../../lib/i18n/en'
import { setLanguage } from '../../lib/i18n'
import { resetOpsCache } from '../opsCache'
import { OPS_LOCAL_KEY, readLocal, structureSettings, writeStructureLocal } from '../opsLocal'
import { OpsModule } from '../OpsModule'
import { fakeReport } from './fixtures/fakeReport'
import { resetStructurePageForTests, StructurePage } from './StructurePage'

const PATH = '/tmp/fake-export'
const callsOf = (cmd: string) => tauri.calls.filter((call) => call.cmd === cmd).map((call) => call.args)
const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
/** The engine as a stand-in: the base given, or none (the first site alphabetically, not chosen). */
const engine = (cmd: string, args: Record<string, unknown>): unknown => {
  if (cmd === 'config_structure_pick') return PATH
  if (cmd === 'config_structure_report') return fakeReport(typeof args.base === 'string' ? { base: args.base } : {})
  return undefined
}

async function loaded(base = 'CP'): Promise<void> {
  writeStructureLocal((now) => ({ ...now, base }))
  render(<StructurePage />)
  fireEvent.click(screen.getByTestId('structure-pick-folder'))
  await waitFor(() => screen.getByTestId('structure-report'))
  await flush()
}

beforeEach(() => {
  setLanguage('en', { remember: false })
  resetOpsCache()
  resetStructurePageForTests()
  tauri.calls = []
  tauri.answer = engine
  deletePersistedValue(OPS_LOCAL_KEY)
  Object.assign(navigator, { clipboard: { writeText: vi.fn(async () => undefined) } })
})

describe('结构对比', () => {
  it('opens from the Vault top bar with no place or connection', async () => {
    render(<OpsModule active />)
    fireEvent.click(await screen.findByTestId('vault-structure-open'))
    await waitFor(() => screen.getByTestId('structure-page'))
    expect(screen.getByTestId('structure-empty')).toBeInTheDocument()
    expect(screen.queryByTestId('ops-connection')).toBeNull()
    fireEvent.click(screen.getByTestId('vault-structure-back'))
    await waitFor(() => expect(screen.queryByTestId('structure-page')).toBeNull())
    expect(screen.getByTestId('vault-structure-open')).toBeInTheDocument()
  })

  it('empty state offers folder and zip pickers and loads the report', async () => {
    writeStructureLocal((now) => ({ ...now, base: 'CP' }))
    render(<StructurePage />)
    expect(screen.getByTestId('structure-empty').textContent).toContain(EN['ops.structure.step_1'])
    fireEvent.click(screen.getByTestId('structure-pick-zip'))
    await waitFor(() => screen.getByTestId('structure-report'))
    expect(callsOf('config_structure_pick')).toEqual([{ zip: true }])
    expect(callsOf('config_structure_report')).toEqual([{ path: PATH, base: 'CP', aliases: {}, ignored: [] }])
    await waitFor(() => expect(screen.getByTestId('structure-total').textContent).toBe('12'))
    // Nothing about the export is stored: only the base the owner picked.
    expect(readLocal().structure).toEqual({ base: 'CP' })
  })

  it('no base is preset: the owner picks one and it is remembered', async () => {
    render(<StructurePage />)
    fireEvent.click(screen.getByTestId('structure-pick-folder'))
    await waitFor(() => screen.getByTestId('structure-base-prompt'))
    expect(callsOf('config_structure_report')[0]!.base).toBeUndefined()
    expect(screen.getByTestId('structure-base').textContent).toContain(EN['ops.structure.base_unchosen'])
    expect(screen.queryByTestId('structure-total')).toBeNull()
    fireEvent.click(screen.getAllByTestId('structure-base-choice').find((b) => b.textContent === 'CP')!)
    await waitFor(() => screen.getByTestId('structure-total'))
    expect(structureSettings().base).toBe('CP')
    expect(callsOf('config_structure_report').at(-1)!.base).toBe('CP')
  })

  it('UNKNOWN_BASE falls back to asking', async () => {
    tauri.answer = (cmd, args) => {
      if (cmd === 'config_structure_report' && args.base === 'GONE') throw 'UNKNOWN_BASE: site GONE is not in this export (sites: AP, CP, NP)'
      return engine(cmd, args)
    }
    await loaded('GONE').catch(() => undefined)
    await waitFor(() => screen.getByTestId('structure-base-prompt'))
    expect(callsOf('config_structure_report').map((call) => call.base)).toEqual(['GONE', undefined])
  })

  it('site tabs switch counts', async () => {
    await loaded()
    const tabs = within(screen.getByTestId('structure-sites')).getAllByRole('radio')
    expect(tabs.map((tab) => tab.textContent)).toEqual(['AP12', 'NP3'])
    fireEvent.click(tabs[1]!)
    await waitFor(() => expect(screen.getByTestId('structure-total').textContent).toBe('3'))
    expect(screen.getAllByTestId('structure-service').map((one) => one.dataset.service)).toEqual(['orders', 'notices'])
  })

  it('不用补 on key/group/service reruns with the mark, undo restores, the list modal restores', async () => {
    await loaded()
    const key = screen.getAllByTestId('structure-key').find((one) => one.dataset.path === 'ALPHA_URL')!
    fireEvent.click(within(key).getByTestId('structure-skip-key'))
    await waitFor(() => expect(screen.getByTestId('structure-total').textContent).toBe('11'))
    expect(callsOf('config_structure_report').at(-1)!.ignored).toEqual([{ site: 'AP', service: 'orders', path: ['ALPHA_URL'] }])
    expect(screen.getByTestId('structure-ignored-count').textContent).toBe('1')
    expect(screen.getByTestId('structure-toast').textContent).toContain('orders · ALPHA_URL')
    fireEvent.click(screen.getByTestId('structure-undo'))
    await waitFor(() => expect(screen.getByTestId('structure-total').textContent).toBe('12'))
    expect(callsOf('config_structure_report').at(-1)!.ignored).toEqual([])

    const retry = screen.getAllByTestId('structure-group').find((one) => one.textContent?.startsWith('RETRY'))!
    fireEvent.click(within(retry).getByTestId('structure-skip-group'))
    await waitFor(() => expect(screen.getByTestId('structure-total').textContent).toBe('8'))
    const billing = screen.getAllByTestId('structure-service').find((one) => one.dataset.service === 'billing')!
    fireEvent.click(within(billing).getByTestId('structure-skip-service'))
    await waitFor(() => expect(screen.getByTestId('structure-total').textContent).toBe('4'))
    expect(structureSettings().ignored).toEqual([{ site: 'AP', service: 'orders', path: ['RETRY'] }, { site: 'AP', service: 'billing' }])

    fireEvent.click(screen.getByTestId('structure-ignored'))
    const modal = screen.getByTestId('structure-ignored-modal')
    expect(within(modal).getAllByTestId('structure-ignored-row')).toHaveLength(2)
    fireEvent.click(within(within(modal).getAllByTestId('structure-ignored-row')[1]!).getByRole('button', { name: EN['ops.structure.restore'] }))
    await waitFor(() => expect(screen.getByTestId('structure-total').textContent).toBe('8'))
    expect(structureSettings().ignored).toEqual([{ site: 'AP', service: 'orders', path: ['RETRY'] }])
  })

  it('aliases modal adds and removes; a rename hint offers 设为别名', async () => {
    await loaded()
    expect(screen.getByTestId('structure-rename-hint').textContent).toContain('N')
    fireEvent.click(within(screen.getByTestId('structure-rename-hint')).getByRole('button', { name: EN['ops.structure.hint_set_alias'] }))
    await waitFor(() => expect(callsOf('config_structure_report').at(-1)!.aliases).toEqual({ N: 'NP' }))
    expect(screen.queryByTestId('structure-rename-hint')).toBeNull()

    fireEvent.click(screen.getByTestId('structure-alias'))
    const modal = screen.getByTestId('structure-alias-modal')
    expect(within(modal).getAllByTestId('structure-alias-row')).toHaveLength(1)
    expect(within(modal).getByTestId<HTMLButtonElement>('structure-alias-add').disabled).toBe(true)
    fireEvent.change(within(modal).getByTestId('structure-alias-folder'), { target: { value: '../A' } })
    fireEvent.change(within(modal).getByTestId('structure-alias-site'), { target: { value: 'AP' } })
    expect(within(modal).getByTestId<HTMLButtonElement>('structure-alias-add').disabled).toBe(true)
    fireEvent.change(within(modal).getByTestId('structure-alias-folder'), { target: { value: 'A' } })
    fireEvent.click(within(modal).getByTestId('structure-alias-add'))
    await waitFor(() => expect(callsOf('config_structure_report').at(-1)!.aliases).toEqual({ N: 'NP', A: 'AP' }))
    fireEvent.click(within(within(modal).getAllByTestId('structure-alias-row')[0]!).getByRole('button', { name: EN['ops.structure.alias_remove'] }))
    await waitFor(() => expect(structureSettings().aliases).toEqual({ A: 'AP' }))
  })

  it('样子 switch renders all four layouts and is remembered in opsLocal', async () => {
    await loaded()
    expect(screen.getByTestId('structure-volume')).toBeInTheDocument()
    for (const [look, id] of [['handoff', 'structure-handoff'], ['ledger', 'structure-ledger'], ['doc', 'structure-doc'], ['volume', 'structure-volume']] as const) {
      fireEvent.click(within(screen.getByTestId('structure-look')).getByRole('radio', { name: EN[`ops.structure.look_${look}`] }))
      await waitFor(() => screen.getByTestId(id))
      expect(readLocal().structure?.layout).toBe(look)
      expect(screen.getAllByTestId('structure-service').length).toBe(3)
    }
    fireEvent.click(within(screen.getByTestId('structure-look')).getByRole('radio', { name: EN['ops.structure.look_doc'] }))
    expect(screen.getByTestId('structure-doc').textContent).toContain('"BETA_TOKEN"')
  })

  it('filters every layout on service or key path', async () => {
    pinLook({ css: ['workbench/vault/structure/structure.css'] })
    await loaded()
    // The filter and the look switch stay at the page's top while the report scrolls under them (owner 2026-12-06).
    expectPinnedIn(screen.getByTestId('structure-filter').closest<HTMLElement>('.st-toolband')!, screen.getByTestId('structure-page').parentElement)
    fireEvent.change(screen.getByTestId('structure-filter'), { target: { value: 'backoff' } })
    expect(screen.getAllByTestId('structure-service').map((one) => one.dataset.service)).toEqual(['orders'])
    expect(screen.getAllByTestId('structure-key').map((one) => one.dataset.path)).toEqual(['RETRY.BACKOFF.FACTOR', 'RETRY.BACKOFF.MAX'])
    // A block's mark would also take what the filter hides: not offered while filtering.
    expect(screen.queryByTestId('structure-skip-group')).toBeNull()
    fireEvent.change(screen.getByTestId('structure-filter'), { target: { value: 'zzz' } })
    expect(screen.getByTestId('structure-stage-empty').textContent).toContain(EN['ops.structure.no_match'])
    await waitFor(() => expect(screen.getByTestId('structure-total').textContent).toBe('12'))
  })

  it('every export asks first and calls the right command; cancel writes nothing', async () => {
    tauri.answer = (cmd, args) => {
      if (cmd === 'config_structure_save_text') return `/Users/someone/Desktop/${String(args.defaultName)}`
      if (cmd === 'config_structure_save_fill') return { dir: '/Users/someone/Desktop/fill', files: 3 }
      return engine(cmd, args)
    }
    await loaded()
    const open = (kind: string): void => {
      fireEvent.click(screen.getByTestId('structure-export'))
      fireEvent.click(screen.getByTestId(`structure-export-${kind}`))
    }
    open('md')
    expect(screen.getByTestId('structure-save-modal').textContent).toContain(EN['ops.structure.save_where'])
    expect(callsOf('config_structure_save_text')).toEqual([])
    fireEvent.click(within(screen.getByTestId('structure-save-modal')).getByRole('button', { name: EN['ops.structure.cancel'] }))
    await waitFor(() => expect(screen.queryByTestId('structure-save-modal')).toBeNull())
    expect(tauri.calls.filter((call) => call.cmd.startsWith('config_structure_save') || call.cmd === 'config_structure_print')).toEqual([])

    open('md')
    fireEvent.click(screen.getByTestId('structure-save'))
    await waitFor(() => expect(callsOf('config_structure_save_text')).toHaveLength(1))
    const md = callsOf('config_structure_save_text')[0]!
    expect([md.defaultName, md.kind]).toEqual(['fill-list-against-CP.md', 'md'])
    // In the app's language, as the HTML is.
    expect(String(md.text)).toMatch(/^# Fill list \(against CP\)\n/)
    expect(String(md.text)).toContain('### billing · 4 keys · Whole service missing')

    open('html')
    fireEvent.click(screen.getByTestId('structure-save'))
    await waitFor(() => expect(callsOf('config_structure_save_text')).toHaveLength(2))
    const html = callsOf('config_structure_save_text')[1]!
    expect(html.kind).toBe('html')
    expect(html.defaultName).toBe('fill-list-against-CP.html')
    expect(String(html.text)).toMatch(/^<!doctype html><html lang="en">/)
    expect(String(html.text)).toContain('<style>')
    expect(String(html.text)).toContain('ALPHA_URL')
    expect(String(html.text)).not.toMatch(/<script|src="http|href="http/)

    open('pdf')
    expect(screen.getByTestId('structure-save-modal').textContent).toContain(EN['ops.structure.save_where_pdf'])
    fireEvent.click(screen.getByTestId('structure-save'))
    await waitFor(() => expect(callsOf('config_structure_print')).toHaveLength(1))

    open('fill')
    expect(screen.getByTestId('structure-save-modal').textContent).toContain('orders.json')
    fireEvent.click(screen.getByTestId('structure-save'))
    await waitFor(() => expect(callsOf('config_structure_save_fill')).toEqual([{ path: PATH, base: 'CP', aliases: {}, ignored: [], site: 'AP', defaultName: 'fill-files-CP-to-AP' }]))
    // The document PDF prints is on the page, ready for paper.
    expect(document.querySelector('.pg-structure-print')?.textContent).toContain('ALPHA_URL')
  })

  it('复制给 SRE copies summary + fill JSON', async () => {
    await loaded()
    fireEvent.click(screen.getByTestId('structure-copy-sre'))
    await flush()
    const text = vi.mocked(navigator.clipboard.writeText).mock.calls[0]![0]
    expect(text.split('\n').slice(0, 2)).toEqual(['Fill list · base CP → AP · 12 keys in all', 'Only the keys AP lacks, values left empty.'])
    expect(text).toContain('"RETRY": {\n    "LIMIT": "",')
    expect(text).toContain('## billing (the whole service is missing · 4 keys)')
  })

  it('其他发现 is collapsed and lists extra / near duplicates / shapes / id keys', async () => {
    await loaded()
    const card = screen.getByTestId('structure-findings')
    const toggle = within(card).getByRole('button', { name: new RegExp(EN['ops.structure.findings']) })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    const panels = within(card).getAllByTestId('structure-finding')
    expect(panels).toHaveLength(4)
    expect(panels[0]!.textContent).toContain('orders · LEGACY_FLAG')
    expect(panels[1]!.textContent).toContain('API_KEY (CP) ↔ APIKEY (AP)')
    expect(panels[2]!.textContent).toContain('CP list · NP string')
    expect(panels[3]!.textContent).toContain('orders · PARTNER.1001.NAME')
  })

  it('对账单 opens every matching service while filtering, as 卷册 and 交接单 do', async () => {
    await loaded()
    fireEvent.click(within(screen.getByTestId('structure-look')).getByRole('radio', { name: EN['ops.structure.look_ledger'] }))
    await waitFor(() => screen.getByTestId('structure-ledger'))
    fireEvent.change(screen.getByTestId('structure-filter'), { target: { value: 'a' } })
    const cards = screen.getAllByTestId('structure-service')
    expect(cards.length).toBeGreaterThan(1)
    expect(cards.map((one) => one.classList.contains('ld-open'))).toEqual(cards.map(() => true))
  })

  it('a service\'s 复制 copies its whole 补齐 JSON while a filter shows only part of it', async () => {
    await loaded()
    fireEvent.change(screen.getByTestId('structure-filter'), { target: { value: 'backoff' } })
    fireEvent.click(within(screen.getAllByTestId('structure-service')[0]!).getByRole('button', { name: EN['ops.structure.copy'] }))
    await flush()
    const text = vi.mocked(navigator.clipboard.writeText).mock.calls[0]![0]
    expect(text).toContain('ALPHA_URL')
    expect(text).toContain('FACTOR')
  })

  it('the save popup counts only the 不用补 marks that save leaves out', async () => {
    writeStructureLocal((now) => ({ ...now, ignored: [{ site: 'ZZ', service: 'other' }, { site: 'NP', service: 'orders' }] }))
    await loaded()
    const ask = (kind: string): string => {
      fireEvent.click(screen.getByTestId('structure-export'))
      fireEvent.click(screen.getByTestId(`structure-export-${kind}`))
      const text = screen.getByTestId('structure-save-modal').textContent ?? ''
      fireEvent.click(within(screen.getByTestId('structure-save-modal')).getByRole('button', { name: EN['ops.structure.cancel'] }))
      return text
    }
    expect(ask('fill')).not.toContain('not-needed')
    await waitFor(() => expect(screen.queryByTestId('structure-save-modal')).toBeNull())
    expect(ask('md')).toContain('(1 not-needed marks left out)')
  })

  describe('with motion on', () => {
    const before = window.matchMedia
    beforeEach(() => {
      window.matchMedia = ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false })) as never
    })
    afterEach(() => { window.matchMedia = before })

    it('a 不用补 still folding when the site tab changes is still made', async () => {
      await loaded()
      const key = screen.getAllByTestId('structure-key').find((one) => one.dataset.path === 'ALPHA_URL')!
      fireEvent.click(within(key).getByTestId('structure-skip-key'))
      fireEvent.click(within(screen.getByTestId('structure-sites')).getAllByRole('radio')[1]!)
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 400)) })
      expect(structureSettings().ignored).toEqual([{ site: 'AP', service: 'orders', path: ['ALPHA_URL'] }])
    })

    it('after 不用补, keyboard focus moves to the next key of that service', async () => {
      await loaded()
      const keys = screen.getAllByTestId('structure-key')
      const first = within(keys.find((one) => one.dataset.path === 'ALPHA_URL')!).getByTestId('structure-skip-key')
      first.focus()
      fireEvent.click(first)
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 400)) })

      expect(document.activeElement?.closest<HTMLElement>('[data-testid="structure-key"]')?.dataset.path).toBe('BETA_TOKEN')
    })
  })

  it('an engine error shows its translated sentence', async () => {
    tauri.answer = (cmd, args) => (cmd === 'config_structure_report' ? Promise.reject('NOT_OBJECT: orders.json is not a JSON object of keys') : engine(cmd, args))
    render(<StructurePage />)
    fireEvent.click(screen.getByTestId('structure-pick-folder'))
    const error = await screen.findByTestId('structure-error')
    expect(error.textContent).toContain(EN['ops.structure.err_not_object'])
    expect(error.textContent).not.toContain('orders.json')
    expect(screen.queryByTestId('structure-report')).toBeNull()
  })

  it('a drop never navigates and points to the pickers', () => {
    render(<StructurePage />)
    const page = screen.getByTestId('structure-page')
    const over = new Event('dragover', { bubbles: true, cancelable: true })
    page.dispatchEvent(over)
    expect(over.defaultPrevented).toBe(true)
    const drop = new Event('drop', { bubbles: true, cancelable: true })
    act(() => { page.dispatchEvent(drop) })
    expect(drop.defaultPrevented).toBe(true)
    expect(screen.getByTestId('structure-drop-note').textContent).toBe(EN['ops.structure.drop_use_picker'])
    expect(tauri.calls.filter((call) => call.cmd.startsWith('config_structure'))).toEqual([])
  })

  it('no input holds hint text and nothing is preset', async () => {
    await loaded()
    fireEvent.click(screen.getByTestId('structure-alias'))
    for (const input of document.querySelectorAll('input')) {
      expect(input.getAttribute('placeholder')).toBeNull()
      expect(input.value).toBe('')
    }
  })
})
