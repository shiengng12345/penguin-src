import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'

import {
  PageSurfaceContext, DataTable, FilterSelect, fitColumns, GO_TO_PAGE_FROM, MultiSelect, TableFooter, RowActions, clampOffset, pageList, parsePage, shortTime, statusTone,
  type PageSurface, type DataTableProps, type TableFooterProps,
} from './DataTable'

// The fixed row menu stays inside the viewport on both sides.
describe('pageList (offset lists)', () => {
  it('lists every page up to 7', () => {
    expect(pageList(1, 1)).toEqual([1])
    expect(pageList(3, 7)).toEqual([1, 2, 3, 4, 5, 6, 7])
  })
  it('near the start: the first five, a gap, the last', () => {
    expect(pageList(1, 25)).toEqual([1, 2, 3, 4, 5, 'gap', 25])
    expect(pageList(4, 25)).toEqual([1, 2, 3, 4, 5, 'gap', 25])
  })
  it('in the middle: the neighbours between two gaps', () => {
    expect(pageList(12, 25)).toEqual([1, 'gap', 11, 12, 13, 'gap', 25])
  })
  it('near the end: the first, a gap, the last five', () => {
    expect(pageList(22, 25)).toEqual([1, 'gap', 21, 22, 23, 24, 25])
    expect(pageList(25, 25)).toEqual([1, 'gap', 21, 22, 23, 24, 25])
  })
})

describe('parsePage (Go to page)', () => {
  it('takes a whole page number inside 1..count', () => {
    expect(parsePage('1', 13)).toBe(1)
    expect(parsePage(' 13 ', 13)).toBe(13)
  })
  it('refuses 0, past the last page, decimals, negatives and text', () => {
    for (const text of ['', '0', '14', '2.5', '-1', 'abc', '1e1']) expect(parsePage(text, 13)).toBeNull()
  })
})

function footer(props: Partial<TableFooterProps>): string {
  return renderToStaticMarkup(createElement(TableFooter, {
    label: 'Roles', paging: 'offset', limit: 20, onLimit: () => undefined, page: 1, range: '1–20', total: 248,
    busy: false, hasMore: true, onBack: () => undefined, onNext: () => undefined, onPage: () => undefined, ...props,
  }))
}

describe('clampOffset (the list shrank under this page)', () => {
  it('keeps an offset still inside the list', () => {
    expect(clampOffset(0, 20, 0)).toBe(0)
    expect(clampOffset(40, 20, 41)).toBe(40)
  })
  it('moves past-the-end offsets to the last page', () => {
    expect(clampOffset(40, 20, 40)).toBe(20)
    expect(clampOffset(240, 20, 45)).toBe(40)
    expect(clampOffset(20, 20, 0)).toBe(0)
  })
})

describe('TableFooter', () => {
  it('offset: "x–y of N", numbered pages with the current one marked, a gap, the last page and Go to page past 10 pages', () => {
    const html = footer({})
    expect(html).toContain('1–20 of 248<')
    expect(html).toMatch(/aria-label="Page 1" aria-current="page"/)
    expect(html).toContain('aria-label="Page 5"')
    expect(html).toContain('aria-label="Page 13"')
    expect(html).not.toContain('aria-label="Page 6"')
    expect(html).toContain('…')
    expect(html).toContain('Go to page')
    expect(html).toMatch(/max="13"/)
    expect(html).toMatch(/aria-label="Previous page"[^>]*disabled=""/)
    expect(html).not.toMatch(/aria-label="Next page"[^>]*disabled=""/)
  })
  it('offset with 10 pages or fewer: numbers, no Go to page', () => {
    expect(GO_TO_PAGE_FROM).toBe(11)
    expect(footer({ paging: 'keyset', total: 45, hasMore: true })).toContain('1 / 3')
    const html = footer({ total: 200 })
    expect(html).toContain('aria-label="Page 10"')
    expect(html).not.toContain('Go to page')
    expect(footer({ total: 201 })).toContain('Go to page')
  })
  it('keyset: Previous / the current page number / Next only, never other numbers or Go to page', () => {
    const html = footer({ paging: 'keyset', page: 3, range: '41–60', total: null, hasMore: false })
    expect(html).toContain('aria-label="Page 3"')
    expect(html).toContain('>3</span>')
    expect(html).toContain('Previous')
    expect(html).not.toContain('aria-label="Page 1"')
    expect(html).not.toContain('Go to page')
    expect(html).toContain('>41–60</span>')
    expect(html).toMatch(/aria-label="Next page"[^>]*disabled=""/)
    expect(footer({ paging: 'keyset', page: 1, total: 45 })).toContain('1–20 of 45<')
  })
  it('rows per page is the shared Dropdown with the page sizes', () => {
    expect(footer({})).toMatch(/aria-label="Rows per page" aria-haspopup="listbox"/)
  })
})

describe('RowActions', () => {
  it('icon buttons named by label and tooltip; danger in red; a disabled one says why', () => {
    const html = renderToStaticMarkup(createElement(RowActions<{ id: string }>, { row: { id: 'a' }, actions: [
      { label: 'Edit', icon: null, onSelect: () => undefined },
      { label: 'Sign out', icon: null, danger: true, onSelect: () => undefined },
      { label: 'Disable', icon: null, disabledReason: () => 'It is you', onSelect: () => undefined },
    ] }))
    expect(html).toContain('aria-label="Edit" data-tip="Edit"')
    expect(html).toMatch(/aria-label="Sign out" data-tip="Sign out" class="[^"]*text-destructive/)
    expect(html).toContain('aria-label="Disable" aria-disabled="true" data-tip="Disable: It is you"')
  })
})

interface Row { id: string; name: string }
function table(props: Partial<DataTableProps<Row>>): string {
  const surface: PageSurface = { kind: 'page', count: null, setCount: () => undefined, actions: null }
  return renderToStaticMarkup(createElement(PageSurfaceContext.Provider, { value: surface }, createElement(DataTable<Row>, {
    label: 'Things', itemName: ['thing', 'things'], rowKey: (row) => row.id, paging: 'keyset', load: () => new Promise<never>(() => undefined),
    columns: [
      { key: 'name', header: 'Name', sort: 'name', subSort: { sort: 'email', header: 'Email' }, cell: (row) => row.name },
      { key: 'created', header: 'Created', sort: 'created', cell: () => '' },
      { key: 'plain', header: 'Plain', cell: () => '' },
    ],
    defaultSort: { sort: 'name', dir: 'asc' }, ...props,
  })))
}

describe('DataTable header and toolbar', () => {
  it('marks the active sort (aria-sort, a highlighted arrow) and shows up/down on the other sortable columns only', () => {
    const html = table({})
    expect(html).toMatch(/aria-sort="ascending"[^>]*>.*?pg-sort--asc/)
    expect(html.match(/pg-sort--none/g)).toHaveLength(2) // Email (the sub-sort) and Created
    expect(table({ defaultSort: { sort: 'created', dir: 'desc' } })).toContain('pg-sort--desc')
    expect(html).not.toMatch(/Plain<[^]*pg-sort/)
  })
  it('shows Reset only while a filter differs from its default', () => {
    expect(table({ filtersActive: true, onClearFilters: () => undefined })).toMatch(/>Reset<\/button>/)
    expect(table({ filtersActive: false, onClearFilters: () => undefined })).not.toMatch(/>Reset<\/button>/)
  })
  it('one card: toolbar, table and footer inside it; no native select', () => {
    const html = table({})
    expect(html).not.toContain('<select')
    expect(html.indexOf('Reload Things')).toBeLessThan(html.indexOf('<table'))
    expect(html.indexOf('</table>')).toBeLessThan(html.indexOf('Things pages'))
  })
})

describe('cells', () => {
  it('short timestamps: "Nov 1, 09:41" this year, "Jan 5, 2025" another year', () => {
    const now = new Date(2026, 10, 1, 12, 0)
    expect(shortTime(new Date(2026, 10, 1, 9, 41).getTime() / 1000, now)).toBe('Nov 1, 09:41')
    expect(shortTime(new Date(2025, 0, 5, 7, 3).getTime() / 1000, now)).toBe('Jan 5, 2025')
    expect(shortTime(null, now)).toBe('—')
  })
  it('status tones: green active, amber pending, red refused, muted disabled / expired', () => {
    expect(statusTone('ACTIVE')).toBe('success')
    // A token's status reads in words.
    expect(statusTone('Active')).toBe('success')
    expect(statusTone('Revoked')).toBe('danger')
    expect(statusTone('PENDING_ACTIVATION')).toBe('warning')
    expect(statusTone('APPROVED_PENDING_SESSION')).toBe('warning')
    expect(statusTone('REJECTED_FINAL')).toBe('danger')
    expect(statusTone('REVOKED')).toBe('danger')
    expect(statusTone('DISABLED')).toBe('neutral')
    expect(statusTone('EXPIRED')).toBe('neutral')
    expect(statusTone('TIMED_OUT')).toBe('neutral')
  })
})

describe('the kit stays one', () => {
  async function sources(): Promise<Array<[string, string]>> {
    const { readdirSync, readFileSync, statSync } = await import('node:fs')
    const { join } = await import('node:path')
    const root = `${join(__dirname, '../..')}/`
    const walk = (dir: string): string[] => readdirSync(dir).flatMap((name) => { const path = join(dir, name); return statSync(path).isDirectory() ? walk(path) : [path] })
    return walk(root).filter((path) => path.endsWith('.tsx')).map((path) => [path.slice(root.length), readFileSync(path, 'utf8')])
  }
  it('a list is a DataTable: no raw <table> outside the kit, but for these real grids', async () => {
    const allowed: Record<string, string> = {
      'components/page/DataTable.tsx': 'the table itself',
      'client/EnvironmentsPage.tsx': 'the Client variables, one table per site with the columns shared down the page, and the form\'s name/value grid',
      'client/ClientPage.tsx': 'the keyboard shortcuts reference in a dialog: key and description pairs, not a data list',
      'vault/grafana/GrafanaPanel.tsx': 'a Grafana stat or table panel\'s first rows inside its equal-size chart card: a fixed preview, no paging, sorting or search',
      'ai/NetworkPopup.tsx': 'the network popup\'s few checked services (the approved mock\'s table): a fixed status grid, no paging, sorting or search',
    }
    const raw = (await sources()).filter(([path, source]) => source.includes('<table') && allowed[path] === undefined).map(([path]) => path)
    expect(raw).toEqual([])
  })
  it('no row menu: a row action is an icon button with a tooltip', async () => {
    for (const [path, source] of await sources()) expect(source, path).not.toMatch(/RowMenu|Row actions|MoreHorizontal.*row/)
  })
  it('every radius comes from the one token set: named classes only, no literal values', async () => {
    const { readFileSync, readdirSync, statSync } = await import('node:fs')
    const { join } = await import('node:path')
    const root = join(__dirname, '../..')
    const walk = (dir: string): string[] => readdirSync(dir).flatMap((name) => { const path = join(dir, name); return statSync(path).isDirectory() ? walk(path) : [path] })
    const files = walk(root).filter((path) => /\.(tsx|css)$/.test(path) && !path.endsWith('tokens.css'))
    const allowed = /(?<![\w-])rounded-(?:tiny|tip|control|card|round|popup|rail|icon)\b/g
    for (const path of files) for (const line of readFileSync(path, 'utf8').split('\n')) {
      if (/^\s*(\/\/|\*|\/\*)/.test(line)) continue
      // `revert`: the engine's own radius, where the app-wide preflight's 0 never applied to the workbench.
      expect(`${path}: ${line}`).not.toMatch(/border-radius:(?!\s*(?:var\(--radius-(?:tiny|tip|control|card|round|popup|rail|icon)\)|0\b|inherit|revert\b))/)
      if (path.endsWith('.tsx')) expect(`${path}: ${line}`).not.toMatch(/(?<![\w-])rounded(?:-[\w[\].%-]+)?(?=[\s'"`])/.test(line.replace(allowed, '')) ? /./ : /^\b$/)
    }
    const tokens = readFileSync(`${__dirname}/tokens.css`, 'utf8')
    for (const name of ['tiny', 'tip', 'control', 'card', 'round', 'popup', 'rail', 'icon']) expect(tokens).toContain(`--radius-${name}:`)
  })
  it('no explanation cards, anywhere', async () => {
    for (const [path, source] of await sources()) expect(source, path).not.toMatch(/HelpCard|title="(What is|How to use|Security (tips|notes)|About)\b/)
  })
  it('no right-side drawers: every create, edit and detail is its own page', async () => {
    for (const [path, source] of await sources()) expect(source, path).not.toMatch(/<Drawer\b|function Drawer\b/)
  })
  it('no native <select> in the kit: the shared Dropdown', async () => {
    const offenders = (await sources()).filter(([path, source]) => path.startsWith('components/page/') && source.includes('<select')).map(([path]) => path)
    expect(offenders).toEqual([])
  })
})

// Review round 2 (P2): a choice box is named by its field and what is chosen, not the field alone.
describe('choice box names', () => {
  const options = [{ value: 'CP', label: 'Cyber Park' }, { value: 'BP', label: 'Brazil' }]
  const multi = (values: string[]) => renderToStaticMarkup(createElement(MultiSelect, { label: 'Sites', values, options, placeholder: 'Choose sites', onToggle: () => undefined }))
  it('says the chosen entries, or the placeholder when none', () => {
    expect(multi(['CP', 'BP'])).toContain('aria-label="Sites: Cyber Park, Brazil"')
    expect(multi([])).toContain('aria-label="Sites: Choose sites"')
  })
  it('keeps a filter named by its field unless it stands for a place', () => {
    const filter = (namedWithChoice: boolean) => renderToStaticMarkup(createElement(FilterSelect, { label: 'Sites', value: 'BP', options, onChange: () => undefined, namedWithChoice }))
    expect(filter(false)).toContain('aria-label="Sites"')
    expect(filter(true)).toContain('aria-label="Sites: Brazil"')
  })
})

describe('fitColumns (centred columns whose rows start level)', () => {
  it('sizes each column to its own widest cell, never to the widest of the table', () => {
    const table = document.createElement('table')
    const widths = [[90, 40, 300], [120, 35, 280]]
    table.innerHTML = widths.map((row) => `<tr>${row.map((_, column) => `<td><span data-pg-fit="${column}"></span></td>`).join('')}</tr>`).join('')
    const cells = [...table.querySelectorAll<HTMLElement>('[data-pg-fit]')]
    cells.forEach((cell, index) => Object.defineProperty(cell, 'offsetWidth', { value: widths[Math.floor(index / 3)]![index % 3] }))
    fitColumns(table)
    expect(cells.map((cell) => cell.style.minWidth)).toEqual(['120px', '40px', '300px', '120px', '40px', '300px'])
  })
})
