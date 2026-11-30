import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'

import { ClientPage, parseSdkPath, sdkPathText } from './ClientPage'
import { clientModuleRoute, pairSettingsHash, settingsHash } from './clientSettingsRoute'

describe('ClientPage', () => {
  const markup = () => renderToStaticMarkup(createElement(ClientPage, {}))

  it('renders the layout region by region without calling anything', () => {
    const page = markup()
    // No top bar. The Client row: protocol badge and environment (no refresh).
    for (const text of ['data-testid="client-module-controls"', 'data-testid="client-protocol-badge"', 'data-testid="client-place"']) expect(page).toContain(text)
    expect(page).not.toContain('aria-label="Theme"')
    expect(page).not.toContain('aria-label="Load Penguin"')
    expect(page).not.toContain('aria-label="Penguin header"')
    // Tab bar; sidebar with the Packages tab only; request; response; status bar.
    for (const text of ['data-testid="client-tab-bar"', 'gRPC-Web Packages', 'aria-label="Add package"', 'data-testid="client-package-count"', 'aria-label="Services and methods"', '0 packages · 0 services']) expect(page).toContain(text)
    for (const text of ['data-testid="client-transport-flip"', 'aria-label="URL"', '>Send<', 'aria-label="Service path"', 'aria-label="Add metadata"', 'data-testid="client-body-editor"', 'aria-label="Format JSON"', 'aria-label="Reset body"', 'aria-label="Copy body"', 'aria-label="Copy as cURL"', 'aria-label="View proto"', 'aria-label="Request as Doc"', 'aria-label="Response"', 'aria-label="Penguin status bar"', 'Online', 'Shortcuts', 'data-testid="client-version"']) expect(page).toContain(text)
  })

  it('keeps no history, saved requests, collections or drafts', () => {
    const page = markup()
    for (const gone of ['Collections', 'Collection', 'Saved requests', 'Call history', 'Draft', 'Pinned only', 'Compare selected', 'redacted', '[REDACTED]', 'Save request', 'Bookmark']) {
      expect(page).not.toContain(gone)
    }
  })

  it('shows the tab bar: protocol badge and method name, + and the protocol cycle', () => {
    const page = markup()
    expect(page).toContain('gRPC-Web')
    expect(page).toContain('New Tab')
    expect(page).toContain('aria-label="New tab"')
    expect(page).toContain('aria-label="Cycle protocol"')
  })

  it('never offers a plaintext secret value field outside the write-only store', () => {
    const page = markup()
    expect(page).not.toMatch(/aria-label="[^"]*secret value/i)
  })

  it('draws no settings window of its own: the environments are edited in Settings', () => {
    const page = renderToStaticMarkup(createElement(ClientPage, { settings: { section: 'environments', page: null } }))
    expect(page).not.toContain('aria-label="Penguin settings"')
    expect(page).toContain('data-testid="client-tab-bar"')
  })
})

describe('the Client\'s address', () => {
  it('opens a method or the settings from the hash, else the workbench alone', () => {
    expect(clientModuleRoute('#penguin')).toEqual({})
    expect(clientModuleRoute('')).toEqual({})
    expect(clientModuleRoute('#client')).toEqual({})
    expect(clientModuleRoute('#penguin/settings')).toEqual({ settings: { section: 'environments', page: null } })
    expect(clientModuleRoute('#penguin/open/grpc/%40snsoft%2Fa-grpc/1.0.0/a.S/M')).toEqual({ openMethod: { protocol: 'grpc', package: '@snsoft/a-grpc', version: '1.0.0', service: 'a.S', method: 'M' } })
    // Nothing else is a Client page: there are no share links.
    expect(clientModuleRoute('#penguin/share/tok')).toEqual({})
  })

  it('sends its settings links to Settings › 站点与环境', () => {
    expect(settingsHash('environments')).toBe('#settings/sites')
    expect(settingsHash('environments', 'new')).toBe('#settings/sites')
    expect(settingsHash('environments', 'edit/CP/QAT')).toBe('#settings/sites/CP/QAT')
    // 设置地址 opens the tab's own site × environment, even one with no Client values yet (never the first site).
    expect(pairSettingsHash({ site: 'SITE-B', environment: 'dev' })).toBe('#settings/sites/SITE-B/dev')
  })
})

describe('SDK path line (the one editable line under the URL)', () => {
  it('shows Service.method and splits it back at the last dot, keeping a typed trailing dot', () => {
    for (const text of ['Player.getPlayerProfile', 'a.b.c', 'Player.', 'Player', '']) {
      expect(sdkPathText(parseSdkPath(text))).toBe(text)
    }
    expect(parseSdkPath('a.b.c')).toEqual({ service_name: 'a.b', method_name: 'c' })
    expect(parseSdkPath('Player')).toEqual({ service_name: 'Player', method_name: undefined })
    expect(sdkPathText({ service_name: 'Player', method_name: 'getPlayerProfile' })).toBe('Player.getPlayerProfile')
  })
})
