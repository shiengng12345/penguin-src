import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it } from 'vitest'

import { LeaveSiteGuard, leaveTarget } from './leaveSite'

const BASE = 'https://penguin.example/#broker'

describe('leaving Penguin', () => {
  it('only http(s) on another origin leaves; the rest of the site stays; other schemes are refused', () => {
    expect(leaveTarget('https://docs.example/a', BASE)).toEqual({ kind: 'outside', href: 'https://docs.example/a', host: 'docs.example' })
    // Credentials in an address are refused; the host shown is ASCII with its port.
    expect(leaveTarget('https://good.example@evil.example/', BASE)).toEqual({ kind: 'refused' })
    expect(leaveTarget('https://user:pw@evil.example/', BASE)).toEqual({ kind: 'refused' })
    expect(leaveTarget('https://\u0440\u0430ypal.example:8443/x', BASE)).toEqual({ kind: 'outside', href: 'https://xn--ypal-43d9g.example:8443/x', host: 'xn--ypal-43d9g.example:8443' })
    // Mail and phone addresses go to their own dialog.
    expect(leaveTarget('mailto:ops@example.com', BASE)).toEqual({ kind: 'app', href: 'mailto:ops@example.com' })
    expect(leaveTarget('tel:+60123456789', BASE)).toEqual({ kind: 'app', href: 'tel:+60123456789' })
    expect(leaveTarget('http://penguin.example/', BASE)).toMatchObject({ kind: 'outside' })
    expect(leaveTarget('#broker/topics', BASE)).toEqual({ kind: 'inside' })
    expect(leaveTarget('/api/v1/x', BASE)).toEqual({ kind: 'inside' })
    expect(leaveTarget('https://penguin.example/settings', BASE)).toEqual({ kind: 'inside' })
    for (const href of ['javascript:alert(1)', ' JavaScript:alert(1)', 'data:text/html,x', 'vbscript:x', 'file:///etc/passwd', 'blob:https://evil.example/x', 'filesystem:https://evil.example/x', 'ftp://evil.example/']) {
      expect(leaveTarget(href, BASE), href).toEqual({ kind: 'refused' })
    }
  })

  it('the packaged app (tauri://localhost) keeps its own hash and relative links inside', () => {
    const APP = 'tauri://localhost/#penguin'
    for (const href of ['#rest', '#broker/connections/new', '/index.html#client', 'tauri://localhost/#broker', 'TAURI://LOCALHOST/#wiki']) {
      expect(leaveTarget(href, APP), href).toEqual({ kind: 'inside' })
    }
    expect(leaveTarget('https://docs.example/a', APP)).toEqual({ kind: 'outside', href: 'https://docs.example/a', host: 'docs.example' })
    expect(leaveTarget('mailto:ops@example.com', APP)).toEqual({ kind: 'app', href: 'mailto:ops@example.com' })
    for (const href of ['tauri://elsewhere/#x', 'tauri://user@localhost/#x', 'javascript:alert(1)', 'data:text/html,x', 'file:///etc/passwd', 'blob:tauri://localhost/x', 'ipc://localhost/x', 'asset://localhost/x']) {
      expect(leaveTarget(href, APP), href).toEqual({ kind: 'refused' })
    }
    // A base with no host (file:) never makes another file: address "inside".
    expect(leaveTarget('file:///etc/passwd', 'file:///app/index.html')).toEqual({ kind: 'refused' })
  })

  // Protocol steps, not links: none in the workbench yet.
  const NAVIGATION_ALLOWED = new Set<string>()

  it('no window.open, raw external href or navigation goes round the shared dialog', () => {
    const root = join(__dirname, '../..')
    const walk = (dir: string): string[] => readdirSync(dir).flatMap((name) => { const path = join(dir, name); return statSync(path).isDirectory() ? walk(path) : [path] })
    const wrong: string[] = []
    for (const path of walk(root).filter((file) => /\.(ts|tsx)$/.test(file) && !/\.test\.tsx?$/.test(file))) {
      const file = relative(root, path)
      const source = readFileSync(path, 'utf8')
      if (file !== 'components/page/leaveSite.tsx' && /window\.open\s*\(/.test(source)) wrong.push(`${file}: window.open`)
      if (/href=(?:"|\{\s*['"`])https?:/i.test(source)) wrong.push(`${file}: a raw external href`)
      if (!NAVIGATION_ALLOWED.has(file) && file !== 'components/page/leaveSite.tsx' && /location\.(?:assign|replace)\s*\(\s*(?:url|result|props|['"`]https?:)/.test(source)) wrong.push(`${file}: a navigation`)
    }
    expect(wrong).toEqual([])
  })
})

describe('the guard', () => {
  it('owns external clicks inside the workbench and leaves legacy modules alone', async () => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    document.body.innerHTML = '<div class="pg-workbench"><a id="kit" href="https://elsewhere.example/">x</a><div class="penguin-legacy"><a id="legacy" href="https://elsewhere.example/">y</a></div></div><div id="host"></div>'
    const root = createRoot(document.getElementById('host')!)
    await act(async () => { root.render(createElement(LeaveSiteGuard)) })
    const click = (id: string): MouseEvent => {
      const event = new MouseEvent('click', { bubbles: true, cancelable: true })
      document.getElementById(id)!.dispatchEvent(event)
      return event
    }
    // A legacy link: the guard does not touch it (jsdom would navigate, so the test stops it after the guard ran).
    let legacyPrevented: boolean | null = null
    document.getElementById('legacy')!.addEventListener('click', (event) => { legacyPrevented = event.defaultPrevented; event.preventDefault() })
    await act(async () => { click('legacy') })
    expect(legacyPrevented).toBe(false)
    expect(document.querySelector('[data-testid="leave-site-dialog"]')).toBeNull()
    // A workbench link: held, and the dialog asks.
    let kit!: MouseEvent
    await act(async () => { kit = click('kit') })
    expect(kit.defaultPrevented).toBe(true)
    expect(document.querySelector('[data-testid="leave-site-host"]')?.textContent).toBe('elsewhere.example')
    await act(async () => { root.unmount() })
    document.body.innerHTML = ''
  })
})
