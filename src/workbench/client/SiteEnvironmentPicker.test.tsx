// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { invoke } from '@tauri-apps/api/core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => []) }))

import { resetSitesForTests, setSitesForTests, type Site } from '../sites/sitesApi'
import { NO_ENVIRONMENT_LISTS, siteListsOf } from './siteLists'
import { SiteEnvironmentPicker, type Place } from './SiteEnvironmentPicker'

const env = (name: string, argo: 'ok' | 'credentials_rejected' | null = null) => ({ env: name, vaultUrl: null, argoUrl: null, pulsars: [], vaultStatus: null, argoStatus: argo === null ? null : { status: argo, checkedAt: 1 } })
const SITES = [
  { key: 'NP', environments: [env('QAT'), env('LIVE')] },
  { key: 'BP', environments: [] },
  { key: 'CP', environments: [env('QAT', 'credentials_rejected'), env('UAT')] },
]
const onChange = vi.fn<(next: Place) => void>()
const open = (value: Place, sites: readonly Site[] = SITES as unknown as Site[], none?: string): HTMLElement => {
  setSitesForTests(sites)
  render(<SiteEnvironmentPicker lists={siteListsOf(NO_ENVIRONMENT_LISTS, sites)} value={value} onChange={onChange} none={none} testId="p" />)
  fireEvent.click(screen.getByRole('button'))
  return screen.getByTestId('p-panel')
}
const site = (code: string) => screen.getByRole('listbox', { name: 'Site' }).querySelector(`[data-value="${code}"]`)!
const environments = () => [...screen.getByRole('listbox', { name: 'Environment' }).querySelectorAll('[role=option]')].map((row) => row.getAttribute('data-value'))
const key = (name: string) => fireEvent.keyDown(document.activeElement!, { key: name })

beforeEach(() => onChange.mockClear())
afterEach(() => { cleanup(); resetSitesForTests(); vi.mocked(invoke).mockImplementation(async () => []) })

describe('the site and environment picker', () => {
  it('looking at another site chooses nothing; its environment does, with both', () => {
    open({ site: 'CP', environment: 'UAT' })
    expect(environments()).toEqual(['QAT', 'UAT'])
    fireEvent.click(site('NP'))
    expect(environments()).toEqual(['QAT', 'LIVE'])
    expect(onChange).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('option', { name: 'LIVE' }))
    expect(onChange.mock.calls).toEqual([[{ site: 'NP', environment: 'LIVE' }]])
    expect(screen.queryByTestId('p-panel')).toBeNull()
  })

  it('keeps the owner\'s order, says what needs fixing, and says a site has no environment', () => {
    open({ site: '', environment: '' })
    expect([...screen.getByRole('listbox', { name: 'Site' }).querySelectorAll('[role=option]')].map((row) => row.getAttribute('data-value'))).toEqual(['NP', 'BP', 'CP'])
    expect(site('CP').textContent).toContain('1 to fix')
    expect(site('NP').textContent).not.toContain('to fix')
    fireEvent.click(site('BP'))
    expect(screen.getByText('This site has no environment yet.')).toBeInTheDocument()
  })

  it('works from the keyboard: up and down, across, a letter, Enter, Escape', () => {
    open({ site: 'CP', environment: 'UAT' })
    key('ArrowLeft'); key('Home')
    expect(environments()).toEqual(['QAT', 'LIVE'])
    key('Enter'); key('l'); key('Enter')
    expect(onChange.mock.calls).toEqual([[{ site: 'NP', environment: 'LIVE' }]])
    fireEvent.click(screen.getByRole('button'))
    key('Escape')
    expect(screen.queryByTestId('p-panel')).toBeNull()
    expect(screen.getByRole('button')).toHaveFocus()
    expect(onChange).toHaveBeenCalledTimes(1)
  })

  it('the same place again changes nothing; no place is offered only where it is allowed', () => {
    open({ site: 'CP', environment: 'UAT' }, SITES, 'No place')
    fireEvent.click(screen.getByRole('option', { name: 'UAT' }))
    expect(onChange).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button'))
    fireEvent.click(screen.getByRole('button', { name: 'No place' }))
    expect(onChange.mock.calls).toEqual([[{ site: '', environment: '' }]])
    cleanup()
    open({ site: 'CP', environment: 'UAT' })
    expect(screen.queryByRole('button', { name: 'No place' })).toBeNull()
  })

  it('with no site at all it offers to add one right there', () => {
    open({ site: '', environment: '' }, [])
    fireEvent.click(within(screen.getByTestId('places-no-sites')).getByTestId('places-add-site'))
    expect(screen.getByTestId('places-add-site-form')).toBeInTheDocument()
  })

  it('adds a site, then its first environment, in place, and picks it; a taken or bad name is refused', async () => {
    let sites: unknown[] = SITES
    vi.mocked(invoke).mockImplementation(async (cmd: string, raw?: unknown) => {
      const args = raw as Record<string, unknown>
      if (cmd === 'sites_upsert') sites = [...(sites as typeof SITES), { key: args.key as string, environments: [] }]
      if (cmd === 'site_env_upsert') {
        const input = args.input as { site: string; env: string }
        sites = (sites as typeof SITES).map((one) => one.key === input.site ? { ...one, environments: [...one.environments, env(input.env)] } : one)
      }
      return sites
    })
    open({ site: 'CP', environment: 'UAT' })
    fireEvent.click(screen.getByTestId('places-add-site'))
    const form = screen.getByTestId('places-add-site-form')
    const field = within(form).getByRole('textbox')
    fireEvent.change(field, { target: { value: 'np' } })
    expect(form.textContent).toContain('already')
    expect(within(form).getByRole('button', { name: 'Add' })).toBeDisabled()
    fireEvent.change(field, { target: { value: 'SG' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Add' }))
    // The new site is looked at and its first environment asked for.
    const envForm = await screen.findByTestId('places-add-env-form')
    expect(vi.mocked(invoke).mock.calls.some(([cmd, a]) => cmd === 'sites_upsert' && (a as { key: string }).key === 'SG')).toBe(true)
    fireEvent.change(within(envForm).getByRole('textbox'), { target: { value: 'UAT' } })
    fireEvent.click(within(envForm).getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(onChange.mock.calls).toEqual([[{ site: 'SG', environment: 'UAT' }]]))
    expect(vi.mocked(invoke).mock.calls.find(([cmd]) => cmd === 'site_env_upsert')![1]).toMatchObject({ input: { site: 'SG', env: 'UAT', vaultUrl: null, argoUrl: null } })
  })

  it('renames an environment in place, keeping its addresses, and follows the pick', async () => {
    const withAddress = [{ key: 'CP', environments: [{ ...env('UAT'), argoUrl: 'https://argo.example.invalid' }] }]
    vi.mocked(invoke).mockImplementation(async () => [{ key: 'CP', environments: [{ ...env('STAGE'), argoUrl: 'https://argo.example.invalid' }] }])
    open({ site: 'CP', environment: 'UAT' }, withAddress)
    fireEvent.click(screen.getByTestId('places-rename-env'))
    const form = screen.getByTestId('places-rename-env-form')
    fireEvent.change(within(form).getByRole('textbox'), { target: { value: 'STAGE' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(onChange.mock.calls).toEqual([[{ site: 'CP', environment: 'STAGE' }]]))
    expect(vi.mocked(invoke).mock.calls.find(([cmd]) => cmd === 'site_env_upsert')![1]).toMatchObject({ input: { site: 'CP', env: 'STAGE', previousEnv: 'UAT', argoUrl: 'https://argo.example.invalid' } })
  })
})
