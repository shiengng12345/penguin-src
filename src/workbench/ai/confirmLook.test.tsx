// The AI confirm popup on the new look's tokens (ui-premium/RULES.md, PLAN S8): structure as before (look A first screen,
// look B cards in 详情), only the look changes — no mascot, a flat header, the popup radius, shadow and scrim, cards as
// 1 px line groups without a primary bar, the env dot from the shell's own helper, and the one 180 ms 0.97→1 entrance.
import { readFileSync } from 'node:fs'

import { cleanup, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async (cmd: string) => (cmd === 'db_list_app_values' ? {} : cmd.startsWith('db_list_') ? [] : undefined)) }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }))

import { setLanguage } from '../lib/i18n'
import { envDotColour } from '../sites/envColour'
import { AiConfirmDialog } from './AiConfirmHost'
import type { ConfirmRequest, ConfirmSummary } from './aiApi'

const fixtures = import.meta.glob<ConfirmSummary>('./__fixtures__/*.json', { eager: true, import: 'default' })
const fixture = (name: string): ConfirmSummary => fixtures[`./__fixtures__/${name}.json`]!

function open(summary: ConfirmSummary): HTMLElement {
  const request: ConfirmRequest = { id: 'look', client: 'claude-code 2.1.0', tool: 't', capability: 'c', site: 'CP', env: 'UAT', summary, timeoutSeconds: 300, canRemember: true }
  render(<AiConfirmDialog waiting={{ request, until: Date.now() + 300_000 }} more={0} now={Date.now()} onAnswer={() => {}} />)
  return screen.getByTestId('ai-confirm')
}

const classesOf = (root: Element): string[] => [root, ...root.querySelectorAll('*')].map((el) => el.getAttribute('class') ?? '')

beforeEach(() => setLanguage('zh'))
afterEach(() => cleanup())

describe('the AI confirm popup, new look', () => {
  it('has no mascot picture anywhere in the popup', () => {
    for (const name of ['argocd-rollback', 'pulsar-send', 'vault-patch-two']) {
      const panel = open(fixture(name))
      expect(panel.querySelectorAll('img, image'), name).toHaveLength(0)
      cleanup()
    }
  })

  it('panel carries the popup radius and shadow, the scrim its token; widths as before', () => {
    const panel = open(fixture('argocd-rollback'))
    expect(panel.className).toContain('rounded-popup')
    expect(panel.className).toContain('shadow-[var(--pg-shadow-popup)]')
    expect(panel.className).not.toMatch(/\bshadow-xl\b|\brounded-card\b/)
    expect(panel.className).toContain('text-[13.5px]')
    expect(panel.previousElementSibling?.className).toContain('bg-[var(--pg-scrim)]')
    expect(panel.previousElementSibling?.className).toContain('pg-scrim-in')
    expect(panel.className).toContain('pg-dialog-in')
  })

  it('header is flat: no tint, no level bar, title 19/650 kept to 3 lines', () => {
    open(fixture('pulsar-send'))
    const head = screen.getByTestId('ai-confirm-head')
    expect(head.className).not.toMatch(/\bbg-/)
    expect(head.querySelector('[aria-hidden="true"].absolute')).toBeNull()
    const title = screen.getByTestId('ai-confirm-title')
    expect(title.className).toContain('text-[19px]')
    expect(title.className).toContain('font-[650]')
    expect(title.className).toContain('line-clamp-3')
  })

  it('no primary tint in the header, the notices or the cards (colour only where it means something)', () => {
    const panel = open(fixture('pulsar-send'))
    const allow = screen.getByTestId('ai-confirm-allow')
    for (const el of [panel, ...panel.querySelectorAll('*')]) {
      if (el === allow) continue
      expect(el.getAttribute('class') ?? '', el.outerHTML.slice(0, 120)).not.toMatch(/\b(bg|border)-primary\b|bg-primary\/|border-dashed/)
    }
    // Notices: no fill, the level in the line and the tag.
    const notices = screen.getAllByTestId('ai-confirm-warning')
    expect(notices.length).toBeGreaterThan(0)
    for (const notice of notices) expect(notice.className).not.toMatch(/\bbg-/)
    expect(notices.some((n) => n.dataset.level === 'danger' && n.className.includes('border-destructive/60'))).toBe(true)
    // Look B's cards stay: a 1 px line group, radius 8, no colour bar.
    const cards = screen.getAllByTestId('ai-confirm-section')
    expect(cards.length).toBeGreaterThan(0)
    for (const card of cards) {
      expect(card.className).toContain('rounded-control')
      expect(card.className).toContain('border-border')
      expect(card.querySelector('h3 span[aria-hidden="true"]')).toBeNull()
    }
  })

  it('the env chip carries the sites column\u2019s dot colour', () => {
    open(fixture('argocd-rollback'))
    const place = screen.getByTestId('ai-confirm-place')
    expect(within(place).getByText('UAT')).toBeTruthy()
    const dot = within(place).getByTestId('ai-confirm-env-dot')
    expect(dot.style.backgroundColor).toBe(envDotColour('UAT'))
    // One dot: the site has none.
    expect(within(place).getAllByTestId('ai-confirm-env-dot')).toHaveLength(1)
  })

  it('the vault_patch layout keeps its width and draws its JSON in mono 13 on 23 px lines', () => {
    const panel = open(fixture('vault-patch-two'))
    expect(panel.className).toContain('max-w-[1120px]')
    const json = screen.getAllByTestId('patch-json')[0]!
    expect(classesOf(json).some((c) => c.includes('text-[13px] leading-[23px]'))).toBe(true)
    expect(classesOf(panel).some((c) => /\brounded-card\b/.test(c))).toBe(false)
  })

  it('every centred popup enters alike: 0.97→1 in 180 ms on the plain curve, only in the no-preference block', () => {
    const css = readFileSync('src/workbench/components/page/motion.css', 'utf8')
    expect(css).toMatch(/--pg-motion-dialog:\s*180ms/)
    expect(css).toMatch(/--pg-motion-ease:\s*cubic-bezier\(0\.2, 0, 0, 1\)/)
    expect(css).toMatch(/@keyframes pg-rise \{ from \{ opacity: 0; transform: scale\(0\.97\); \} \}/)
    const block = css.slice(css.indexOf('@media (prefers-reduced-motion: no-preference)'))
    expect(block).toMatch(/\.pg-dialog-in \{ animation: pg-rise var\(--pg-motion-dialog\) var\(--pg-motion-ease\); \}/)
    expect(block).toMatch(/\.pg-sheet-in \{ animation: pg-rise var\(--pg-motion-dialog\) var\(--pg-motion-ease\); \}/)
    expect(block).toMatch(/\.pg-scrim-in \{ animation: pg-fade var\(--pg-motion-dialog\)/)
  })
})
