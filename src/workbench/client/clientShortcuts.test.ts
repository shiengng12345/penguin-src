import { readFileSync } from 'node:fs'

import { describe, expect, it } from 'vitest'

import { applyCurl, buildDocText, buildFullProto, environmentFromCurl, parseCurl, requestDocModel } from './clientImportDoc'
import { isMacPlatform, resolveShortcut, shortcutSections, type ShortcutAction, type ShortcutKeyEvent, allowedInSettings } from './clientShortcuts'

function press(code: string, options: Partial<ShortcutKeyEvent> = {}): ShortcutKeyEvent {
  const key = options.key ?? (code.startsWith('Key') ? code.slice(3).toLowerCase() : code === 'Slash' ? '/' : code)
  return { key, code, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...options }
}

const mod = (code: string, mac: boolean, extra: Partial<ShortcutKeyEvent> = {}) => press(code, mac ? { metaKey: true, ...extra } : { ctrlKey: true, ...extra })

// One case per shortcut of the cheat sheet (without ⌘H / ⌘O / ⌘⇧S).
const SHORTCUTS: Array<[string, string, Partial<ShortcutKeyEvent>, ShortcutAction]> = [
  ['⌘/', 'Slash', {}, 'cheatSheet'],
  ['⌘I', 'KeyI', {}, 'networkCheck'],
  ['⌘⇧I', 'KeyI', { shiftKey: true }, 'curlImport'],
  ['⌘↵', 'Enter', { key: 'Enter' }, 'send'],
  ['⌘D', 'KeyD', {}, 'requestDoc'],
  ['⌘P', 'KeyP', {}, 'proto'],
  ['⌘E', 'KeyE', {}, 'cycleProtocol'],
  ['⌘F', 'KeyF', {}, 'search'],
  ['⌘N', 'KeyN', {}, 'newTab'],
  ['⌘W', 'KeyW', {}, 'closeTab'],
  ['⌘R', 'KeyR', {}, 'resetTab'],
  ['⌘S', 'KeyS', {}, 'packageInstaller'],
]

describe('keyboard shortcuts', () => {
  for (const [label, code, extra, action] of SHORTCUTS) {
    it(`${label} → ${action} (⌘ on macOS, Ctrl elsewhere)`, () => {
      expect(resolveShortcut(mod(code, true, extra), true)).toBe(action)
      expect(resolveShortcut(mod(code, false, extra), false)).toBe(action)
      // The other platform's modifier does nothing.
      expect(resolveShortcut(mod(code, false, extra), true)).toBeNull()
      expect(resolveShortcut(mod(code, true, extra), false)).toBeNull()
      // No modifier: plain typing, never a shortcut.
      expect(resolveShortcut(press(code, extra), true)).toBeNull()
    })
  }

  it('drops the shortcuts of removed features: ⌘H, ⌘O, ⌘⇧S', () => {
    expect(resolveShortcut(mod('KeyH', true), true)).toBeNull()
    expect(resolveShortcut(mod('KeyO', true), true)).toBeNull()
    expect(resolveShortcut(mod('KeyS', true, { shiftKey: true }), true)).toBeNull()
  })

  it('offers ⌥ / Alt alternatives for the keys browsers keep, by physical key', () => {
    // ⌥N on macOS types "˜": the physical key decides.
    expect(resolveShortcut(press('KeyN', { altKey: true, key: '˜' }), true)).toBe('newTab')
    expect(resolveShortcut(press('KeyW', { altKey: true, key: '∑' }), true)).toBe('closeTab')
    expect(resolveShortcut(press('KeyI', { altKey: true, shiftKey: true }), false)).toBe('curlImport')
    expect(resolveShortcut(press('KeyR', { altKey: true }), true)).toBeNull()
    expect(resolveShortcut(mod('KeyN', true, { altKey: true }), true)).toBeNull()
  })

  it('lists every shortcut and alternative in the cheat sheet, per platform', () => {
    const mac = shortcutSections(true)
    expect(mac.map((section) => section.category)).toEqual(['Universal', 'Request', 'Navigation', 'Tabs', 'Packages'])
    const items = mac.flatMap((section) => section.items)
    for (const [, , , action] of SHORTCUTS) expect(items.some((item) => item.action === action)).toBe(true)
    expect(items.find((item) => item.action === 'cancel')?.keys).toBe('Esc')
    expect(items.find((item) => item.action === 'newTab')).toMatchObject({ keys: '⌘ + N', alternative: '⌥ + N' })
    expect(items.find((item) => item.action === 'closeTab')).toMatchObject({ keys: '⌘ + W', alternative: '⌥ + W' })
    const other = shortcutSections(false).flatMap((section) => section.items)
    expect(other.find((item) => item.action === 'send')?.keys).toBe('Ctrl + Enter')
    expect(other.find((item) => item.action === 'curlImport')?.alternative).toBe('Alt + Shift + I')
    expect(JSON.stringify(mac)).not.toMatch(/history|saved/i)
    expect(isMacPlatform('MacIntel')).toBe(true)
    expect(isMacPlatform('Linux x86_64')).toBe(false)
  })
})

describe('CurlImport', () => {
  const curl = `curl -X POST 'https://api.staging.example.com/auth/auth.v2.S/Login' \\
  -H 'Authorization: Bearer tok-1' -H "x-env-tag: uat" --compressed \\
  --data-raw '{"phone":"1"}'`
  it('parses method, URL, headers, body and suggests the environment', () => {
    const parsed = parseCurl(curl)!
    expect(parsed).toMatchObject({ method: 'POST', url: 'https://api.staging.example.com/auth/auth.v2.S/Login', suggestedEnvName: 'STAGING' })
    expect(parsed.headers).toEqual({ Authorization: 'Bearer tok-1', 'x-env-tag': 'uat' })
    expect(parsed.body).toBe('{\n  "phone": "1"\n}')
    expect(parseCurl('wget x')).toBeNull()
    expect(parseCurl("curl 'http://localhost:8080'")).toMatchObject({ method: 'GET', suggestedEnvName: 'LOCAL' })
  })

  it('imports into a clean request: nothing of the previous one is kept', () => {
    const previous = {
      protocol: 'grpc-web' as const, package: { name: '@snsoft/auth-grpc-web', version: '1' }, connection_id: 'conn-1', url: 'https://old',
      service_path: '/old/Old', method_full_name: 'old.S.Old', body: '{"secret":"old"}',
      metadata: [{ key: 'Authorization', value: 'Bearer old', enabled: true }], variables: [{ key: 'X', value: 'old' }],
    }
    const applied = applyCurl(previous, parseCurl("curl 'https://new.example/a.S/M'")!)
    expect(applied).toEqual({ protocol: 'grpc-web', package: { name: '', version: '' }, url: 'https://new.example', service_path: '/a.S/M', metadata: [], variables: [], body: '{\n  \n}', timeout_ms: undefined })
  })

  it('applies to the tab and builds the environment (URL + TOKEN)', () => {
    const parsed = parseCurl(curl)!
    const applied = applyCurl({ protocol: 'grpc-web', package: { name: 'p', version: '1' }, url: '{{URL}}', body: '{}', metadata: [] }, parsed)
    expect(applied).toMatchObject({ url: 'https://api.staging.example.com', service_path: '/auth/auth.v2.S/Login', body: parsed.body })
    expect(applied.metadata).toEqual([{ key: 'Authorization', value: 'Bearer tok-1', enabled: true }, { key: 'x-env-tag', value: 'uat', enabled: true }])
    expect(environmentFromCurl(parsed)).toEqual([{ key: 'URL', value: 'https://api.staging.example.com' }, { key: 'TOKEN', value: 'tok-1' }])
  })
})

describe('RequestDocDialog', () => {
  const method = {
    name: 'Login', fullName: 'auth.v2.S.Login', requestType: 'LoginReq', responseType: 'LoginRes',
    requestFields: [
      { name: 'phone', type: 'string', repeated: false, optional: false },
      { name: 'kind', type: 'Kind', repeated: false, optional: true, enumValues: ['A', 'B'] },
      { name: 'page', type: 'Page', repeated: true, optional: false, fields: [{ name: 'size', type: 'int32', repeated: false, optional: false }] },
    ],
    responseFields: [],
  }
  it('renders messages, enums and nested messages as proto text', () => {
    expect(buildFullProto('LoginReq', method.requestFields)).toBe([
      'message LoginReq {', '  string phone = 1;', '  optional Kind kind = 2;', '  repeated Page page = 3;', '}', '',
      'enum Kind {', '  A = 0;', '  B = 1;', '}', '', 'message Page {', '  int32 size = 1;', '}',
    ].join('\n'))
  })

  it('documents the request and the last response', () => {
    const doc = buildDocText(requestDocModel(
      { protocol: 'grpc-web', package: { name: '@snsoft/auth-grpc-web', version: '3.4.1' }, url: '{{URL}}', service_path: '/auth/auth.v2.S/Login', body: '{"phone":"1"}', metadata: [{ key: 'x-env-tag', value: '{{TAG}}', enabled: true }, { key: 'Authorization', value: 'Bearer typed', enabled: true }] },
      method,
      [{ key: 'URL', value: 'https://h' }, { key: 'TAG', value: 'uat' }],
      { call_id: 'c', protocol: 'GRPC_WEB', package_name: 'p', package_version: '1', target_url: 'https://h', operation: 'o', request: {}, outcome: 'COMPLETED', status: 'OK', status_code: 200, error: null, body: '{"ok":true}', body_truncated: false, headers: { a: 'b' }, duration_ms: 12, created_at_ms: 0 },
    ))
    for (const line of ['Protocol:  GRPC-WEB', 'Package:   @snsoft/auth-grpc-web@3.4.1', 'Service:   auth.v2.S', 'Method:    auth.v2.S.Login', 'Resolved:  https://h', 'Full URL:  https://h/auth/auth.v2.S/Login', 'x-env-tag: uat', 'Authorization: Bearer typed', 'RESPONSE — OK 200 (12ms)', '"ok": true']) {
      expect(doc).toContain(line)
    }
    expect(doc).not.toContain('message LoginReq')
  })
})

describe('allowedInSettings', () => {
  it('only what cannot touch the hidden request', () => {
    for (const action of ['cheatSheet', 'packageInstaller'] as const) expect(allowedInSettings(action)).toBe(true)
    for (const action of ['send', 'resetTab', 'closeTab', 'newTab', 'cycleProtocol', 'search', 'curlImport', 'networkCheck', 'requestDoc', 'proto'] as const) expect(allowedInSettings(action)).toBe(false)
  })
})

describe('a form bound to one tab', () => {
  it('holds every shortcut while it is open, so its save cannot land on another tab', () => {
    const page = readFileSync('src/workbench/client/ClientPage.tsx', 'utf8')
    const handler = page.slice(page.indexOf('shortcutRef.current = (event) => {'), page.indexOf('const setMetadata ='))
    const escape = handler.indexOf("event.key === 'Escape'")
    const held = handler.indexOf('if (signingFormOpen) return')
    expect(held).toBeGreaterThan(-1)
    expect(held).toBeLessThan(escape)
  })
})
