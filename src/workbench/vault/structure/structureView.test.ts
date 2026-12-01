import { beforeEach, describe, expect, it } from 'vitest'

import { setLanguage } from '../../lib/i18n'
import { fakeReport } from './fixtures/fakeReport'
import { findingCards, findingsOf, marked, otherSites, sameMark, siteView, sreText, structureMarkdown } from './structureView'

beforeEach(() => setLanguage('en', { remember: false }))

describe('结构对比 view', () => {
  it('lists a site\'s missing services biggest first, with the hero total and whole-service count', () => {
    const view = siteView(fakeReport({ base: 'CP' }), 'AP', [])
    expect(view.services.map((one) => [one.label, one.n, one.whole])).toEqual([['orders', 7, false], ['billing', 4, true], ['notices', 1, false]])
    expect(view.total).toBe(12)
    expect(view.whole).toBe(1)
    expect(view.services[0]!.keys.map((key) => key.dotted)).toEqual(['ALPHA_URL', 'BETA_TOKEN', 'RETRY.LIMIT', 'RETRY.DELAY_MS', 'RETRY.BACKOFF.FACTOR', 'RETRY.BACKOFF.MAX', 'HOSTS'])
    expect(view.services[0]!.keys.find((key) => key.dotted === 'HOSTS')!.kind).toBe('list')
    expect(view.services[1]!.keys.find((key) => key.dotted === 'EXTRA')!.kind).toBe('object')
    expect(view.services[0]!.keys.find((key) => key.dotted === 'RETRY.BACKOFF.MAX')!.group).toBe('RETRY')
    expect(otherSites(fakeReport({ base: 'CP' }))).toEqual(['AP', 'NP'])
  })

  it('merges namespaces, naming each service by its namespace only when there are several', () => {
    const view = siteView(fakeReport({ base: 'CP', namespaces: ['main', 'jobs'] }), 'NP', [])
    expect(view.services.map((one) => one.label)).toEqual(['main / orders', 'jobs / orders', 'main / notices', 'jobs / alerts'])
    expect(view.total).toBe(6)
    expect(new Set(view.services.map((one) => one.id)).size).toBe(4)
  })

  it('leaves out what is marked 不用补 (a key, a block, a whole service), on that site only', () => {
    const report = fakeReport({ base: 'CP' })
    const marks = [{ site: 'AP', service: 'orders', path: ['RETRY'] }, { site: 'AP', service: 'orders', path: ['HOSTS'] }, { site: 'AP', service: 'billing' }]
    const view = siteView(report, 'AP', marks)
    expect(view.services.map((one) => [one.service, one.n])).toEqual([['orders', 2], ['notices', 1]])
    expect(view.services[0]!.tree).toEqual({ ALPHA_URL: '', BETA_TOKEN: '' })
    expect(siteView(report, 'NP', marks).total).toBe(3)
    expect(marked(marks, 'AP', 'orders', ['RETRY', 'BACKOFF', 'MAX'])).toBe(true)
    expect(sameMark({ site: 'AP', service: 'billing' }, { site: 'AP', service: 'billing', path: [] })).toBe(false)
  })

  it('filters on the service name or the dotted key path, ignoring case, and prunes the tree to match', () => {
    const report = fakeReport({ base: 'CP' })
    expect(siteView(report, 'AP', [], 'BILL').services.map((one) => [one.service, one.n])).toEqual([['billing', 4]])
    const backoff = siteView(report, 'AP', [], 'backoff.f')
    expect(backoff.services.map((one) => [one.service, one.n])).toEqual([['orders', 1]])
    expect(backoff.services[0]!.tree).toEqual({ RETRY: { BACKOFF: { FACTOR: '' } } })
    expect(siteView(report, 'AP', [], 'nothing-like-it').services).toEqual([])
    // What 复制 sends stays the whole service less the marks, whatever the filter shows.
    expect(JSON.parse(siteView(report, 'AP', [{ site: 'AP', service: 'orders', path: ['HOSTS'] }], 'backoff.f').services[0]!.json)).toEqual({ ALPHA_URL: '', BETA_TOKEN: '', RETRY: { LIMIT: '', DELAY_MS: '', BACKOFF: { FACTOR: '', MAX: '' } } })
  })

  it('writes the Markdown export in the app\'s language, from the same view as the HTML', () => {
    const report = fakeReport({ base: 'CP' })
    const md = structureMarkdown(report, [{ site: 'AP', service: 'notices' }])
    for (const want of [
      '# Fill list (against CP)\n', 'Keys to add per site, base CP: AP 11 · NP 3', '> Folder N may be site NP?',
      '## AP must add 11 keys in 2 services', '### billing · 4 keys · Whole service missing', '```json\n{\n  "GAMMA_KEY": "",',
      '## NP must add 3 keys in 2 services', '## Other findings', '### AP · ', '- `orders · LEGACY_FLAG` · ', '- `API_KEY (CP) ↔ APIKEY (AP)` · orders',
    ]) expect(md).toContain(want)
    // Each service is its 补齐 object only: no list of key paths before it.
    expect(md).not.toContain('- `INVOICE.PREFIX`')
    // AP's notices is marked 不用补: gone from AP, still on NP.
    expect(md.slice(md.indexOf('## AP'), md.indexOf('## NP'))).not.toContain('notices')
    expect(md.slice(md.indexOf('## NP'))).toContain('### notices')
    setLanguage('zh', { remember: false })
    expect(structureMarkdown(report, [])).toMatch(/^# 补齐清单（以 CP 为准）\n/)
  })

  it('counts near duplicates in groups', () => {
    const cards = findingCards(findingsOf(fakeReport({ base: 'CP' }), 'AP'), 'AP', 'CP')
    expect(cards.map((card) => card.count)).toEqual(['2', '1 groups', '1', '1'])
  })

  it('copies for SRE: a summary, then each service\'s fill JSON with empty values only', () => {
    const text = sreText(siteView(fakeReport({ base: 'CP' }), 'NP', []))
    expect(text).toBe([
      'Fill list · base CP → NP · 3 keys in all', 'Only the keys NP lacks, values left empty.', '',
      '## orders (2 keys)', '{\n  "ALPHA_URL": "",\n  "BETA_TOKEN": ""\n}', '',
      '## notices (1 keys)', '{\n  "DELTA_ENABLED": ""\n}', '',
    ].join('\n'))
    const whole = sreText(siteView(fakeReport({ base: 'CP' }), 'AP', []))
    expect(whole).toContain('## billing (the whole service is missing · 4 keys)')
    expect(whole).toContain('"EXTRA": {}')
    expect(whole).toContain('"HOSTS": []')
  })

  it('gathers the other findings for one site', () => {
    const found = findingsOf(fakeReport({ base: 'CP' }), 'AP')
    expect(found.extraTotal).toBe(2)
    expect(found.extra.map((one) => one.path)).toEqual(['LEGACY_FLAG', 'OLD_HOST'])
    expect(found.near).toEqual([{ label: 'orders', keys: ['API_KEY (CP)', 'APIKEY (AP)'] }])
    expect(found.shapes).toEqual([{ label: 'billing', path: 'ZONES', kinds: [['CP', 'list'], ['NP', 'string']] }])
    expect(found.idKeyed.map((one) => one.path.join('.'))).toEqual(['PARTNER.1001.NAME'])
  })
})
