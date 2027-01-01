import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

// Owner 2026-12-06 「scroll 下去的时候，search bar 就不见了，我不要」: a search or filter bar inside a scrolling page stays
// pinned at its top while the page scrolls, on an opaque fill so what scrolls under it is hidden. This is the list of
// them, held to what jsdom cannot draw: the sticky class, the opaque fill, and usePinned on the bar (the page is told
// what the bar covers). Whether a bar is pinned in its page is asked of each rendered page (expectPinnedIn in its own
// tests) and of a real browser (e2e/sticky-screenshots.mjs, which fails when a bar scrolls away).

const WORKBENCH = join(__dirname, '..', '..')
const read = (path: string): string => readFileSync(join(WORKBENCH, path), 'utf8')

/** The opening tag of the element carrying a test id. */
function tagOf(text: string, testId: string): string {
  const at = text.indexOf(`data-testid="${testId}"`)
  expect(at, testId).toBeGreaterThan(-1)
  const start = text.lastIndexOf('<', at)
  return text.slice(start, text.indexOf('>', at) + 1)
}

/** usePinned is on the bar: its tag takes a ref the file got from the hook. */
function expectTold(text: string, tag: string): void {
  const ref = /\bref=\{(\w+)\}/.exec(tag)?.[1]
  expect(ref, tag).toBeDefined()
  expect(text).toMatch(new RegExp(`const ${ref} = usePinned<`))
}

/** One rule's declarations in a stylesheet. */
function ruleOf(css: string, selector: string): string {
  const at = css.indexOf(`${selector} {`)
  expect(at, selector).toBeGreaterThan(-1)
  return css.slice(at, css.indexOf('}', at))
}

describe('search and filter bars stay pinned while their page scrolls', () => {
  it.each([
    ['vault/grafana/GrafanaPane.tsx', 'grafana-picker', 'sticky'],
    ['settings/sections/GeneralSections.tsx', 'shortcut-search-bar', 'sticky'],
    ['settings/sections/ImportCompare.tsx', 'settings-import-compare-tools', 'sticky'],
    ['ai/AiPermissionsPanel.tsx', 'ai-perm-tools', 'sticky'],
    ['ai/AiAuditPanel.tsx', 'ai-audit-tools', 'sticky'],
    ['client/ClientDocDialogs.tsx', 'client-proto-search', 'sticky'],
    ['../components/rest/RestFindDialog.tsx', 'rest-find-bar', 'sticky'],
    // Narrow only: there the list scrolls with the page; wide, it scrolls in its own box under the find.
    ['vault/parts.tsx', 'list-find', 'max-md:sticky'],
    ['settings/sections/SitesSection.tsx', 'env-search-bar', 'max-md:sticky'],
    // At every width: its box scrolls whenever the window is short (the smallest is 900 x 600), not only when narrow.
    ['client/ClientPackageInstaller.tsx', 'client-installer-filters', 'sticky'],
  ])('%s: %s', (file, testId, sticky) => {
    const text = read(file)
    const tag = tagOf(text, testId)
    expect(tag.split(/[\s'"]+/)).toContain(sticky)
    expect(tag).toMatch(/\bbg-(?:\[var\(--pg-ly-(?:canvas|tree|sheet|well)\)\]|popover|card|background)(?=[\s"])/)
    expectTold(text, tag)
  })

  it.each([
    ['broker/BrokerPulsars.tsx', 'testId="broker-pulsar-list"'],
    ['agentTasks/RunPage.tsx', 'testId="agents-report"'],
  ])('%s: a card whose head holds the filter sticks that head (the card clips, it does not scroll)', (file, card) => {
    const text = read(file)
    const at = text.indexOf(card)
    expect(at).toBeGreaterThan(-1)
    const sheet = text.slice(text.lastIndexOf('<Sheet', at), text.indexOf('>', at) + 1)
    expect(sheet).toContain('overflow-clip')
    const head = text.slice(text.indexOf('<SheetHead', at), text.indexOf('icon=', text.indexOf('<SheetHead', at)))
    expect(head).toMatch(/className="sticky top-0 z-10 [^"]*bg-\[var\(--pg-ly-sheet\)\]/)
    expectTold(text, head)
  })

  it.each([
    ['vault/argo.css', '.pg-argo-tools'],
    ['vault/structure/structure.css', '.st-toolband'],
  ])('%s: %s', (file, selector) => {
    const rule = ruleOf(read(file), selector)
    expect(rule).toContain('position: sticky')
    expect(rule).toMatch(/background: var\(--(?:pg-ly-canvas|well)\)/)
  })

  it.each([
    ['vault/ArgoPane.tsx', 'argo-app-bar'],
    ['vault/ArgoMap.tsx', 'argo-map-tools'],
    ['vault/ArgoPodLogs.tsx', 'argo-logs-tools'],
    ['vault/structure/StructurePage.tsx', 'st-toolband'],
  ])('%s: the bar a stylesheet pins (%s) tells its page what it covers', (file, mark) => {
    const text = read(file)
    const at = text.search(new RegExp(`(?:data-testid|className)="${mark}"`))
    expect(at, mark).toBeGreaterThan(-1)
    expectTold(text, text.slice(text.lastIndexOf('<', at), text.indexOf('>', at) + 1))
  })

  it('the Broker search page is one scroll box: its form, 436 tall, is not pinned over the results', () => {
    // Pinned (2026-12-06, first try) it left the results 180 of a 600-tall window. A one-line summary that pins once a
    // search has run is the owner's to choose.
    const text = read('broker/BrokerSearch.tsx')
    expect(tagOf(text, 'broker-search')).toContain('overflow-y-auto')
    expect(text).not.toMatch(/\bsticky\b/)
  })

  it.each([
    ['../components/rest/RestPopup.tsx'],
    ['agentTasks/parts.tsx'],
    ['vault/structure/structureParts.tsx'],
  ])('%s: the popup is one row as tall as the window, so a long body scrolls inside it (under what is pinned there)', (file) => {
    // Without it the panel's `max-h-[min(…,100%)]` has no height to be a share of: a long list grew the panel past the
    // window, and nothing scrolled.
    const text = read(file)
    const at = text.indexOf('fixed inset-0 z-50 grid ')
    expect(at).toBeGreaterThan(-1)
    expect(text.slice(at, text.indexOf('"', at)).split(' ')).toContain('grid-rows-[minmax(0,1fr)]')
  })

  it('the Argo map tools stick right below the bar, by its measured height; the tabs scroll with the page', () => {
    // 12-07: the owner asked for search and filter bars, not the tab row.
    const css = read('vault/argo.css')
    expect(ruleOf(css, '.pg-argo-tools')).toContain('top: calc(var(--pg-argo-bar-h, 0px) - 24px)')
    expect(css).not.toMatch(/pg-argo-tabs/)
    const pane = read('vault/ArgoPane.tsx')
    expect(tagOf(pane, 'argo-tabs')).not.toMatch(/\bsticky\b|\bref=\{tabsPin\}/)
    expect(pane).not.toMatch(/usePinned<\w+>\(tab\)/)
  })

  it('no scroller is padded at its top (12-07): a browser scrolled the page to bring a pinned bar\'s own box out from under the bar as it was typed in', () => {
    // Top only: a bottom padding (PageFrame's scroll-pb-24) never covers a bar at the top. Tests and their helpers
    // name the properties they refuse.
    const SRC = join(WORKBENCH, '..')
    const files = (readdirSync(SRC, { recursive: true }) as string[]).filter((file) => /\.(tsx?|css)$/.test(file) && !/\.test\.tsx?$/.test(file) && !file.startsWith('test/'))
    expect(files.length).toBeGreaterThan(100)
    const padded = files.filter((file) => /scroll-padding(?:-top|-block|-block-start)?\s*:|['"`]scroll-padding(?:-top|-block|-block-start)?['"`]|\bscrollPadding(?:Top|Block|BlockStart)?\b|(?<![\w-])scroll-p[ty]?-[\w[]/.test(readFileSync(join(SRC, file), 'utf8')))
    expect(padded).toEqual([])
  })

  it.each([
    ['vault/ArgoMap.tsx', 2],
    ['vault/JenkinsPane.tsx', 1],
    ['vault/grafana/GrafanaPanel.tsx', 1],
    // The place a link names, and the 平台 card the scene's node brings into view.
    ['vault/OpsCredentials.tsx', 2],
    ['settings/sections/SiteGrafanaCard.tsx', 1],
  ])('%s: what the page jumps or finds to stops below the pinned bars (BELOW_PINS on it, %i)', (file, count) => {
    expect(read(file).match(/\bBELOW_PINS\b/g)?.length).toBe(count + 1)
  })

  it('the 结构对比 report\'s sections are jumped to below its pinned band', () => {
    const css = read('vault/structure/structure.css')
    expect(ruleOf(css, '.lay-volume .vol-sec')).toContain('scroll-margin-top: calc(var(--pg-reach, 0px) + 12px)')
    expect(ruleOf(css, '.lay-doc .dc-sec')).toContain('scroll-margin-top: calc(var(--pg-reach, 0px) + 16px)')
  })
})
