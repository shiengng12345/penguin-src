import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => { throw new Error('sites_list failed') }) }))

import { listSites, publishSites, resetSitesForTests } from '../sites/sitesApi'
import type { SiteLists } from './siteLists'
import { ClientEnvironmentPicker } from './ClientEnvironmentPicker'

const lists: SiteLists = {
  environments: [{ code: 'QAT', name: 'QAT' }, { code: 'UAT', name: 'UAT' }] as SiteLists['environments'],
  sites: [{ code: 'CP', name: 'CP', active: true }, { code: 'NP', name: 'NP', active: true }] as SiteLists['sites'],
  pairs: [
    { site: 'CP', environment: 'QAT', environment_name: 'QAT', active: true },
    { site: 'NP', environment: 'UAT', environment_name: 'UAT', active: true },
  ] as SiteLists['pairs'],
}

const render = (value: string): string => renderToStaticMarkup(createElement(ClientEnvironmentPicker, { lists, value, onChange: () => undefined }))
const shown = (markup: string): string => /aria-label="([^"]*)"/.exec(markup)?.[1] ?? ''

describe('ClientEnvironmentPicker', () => {
  it('is the kit picker: one button with the site and the environment', () => {
    const markup = render('CP/QAT')
    expect(markup).toContain('data-testid="client-place"')
    expect(shown(markup)).toContain('CP / QAT')
  })

  it('a pair that was removed is not kept: the picker waits for a new choice', () => {
    publishSites([{ key: 'CP', environments: [{ env: 'QAT', vaultUrl: null, argoUrl: null, pulsars: [], vaultStatus: null, argoStatus: null }] }])
    try {
      expect(shown(render('LOCAL/QAT'))).not.toContain('LOCAL')
      // A pair still listed shows as before.
      expect(shown(render('CP/QAT'))).toContain('CP / QAT')
    } finally {
      resetSitesForTests()
    }
  })

  it('a pair missing from sites that have not loaded, or failed to load, is kept as it is', async () => {
    resetSitesForTests()
    expect(shown(render('LOCAL/QAT'))).toContain('LOCAL / QAT')
    await listSites().catch(() => undefined)
    try {
      expect(shown(render('LOCAL/QAT'))).toContain('LOCAL / QAT')
    } finally {
      resetSitesForTests()
    }
  })
})
