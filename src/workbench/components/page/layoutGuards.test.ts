import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'

import { InnerTabs } from './InnerTabs'

// One look for every workbench page: a second level is a second vertical column (InnerTabs inside InnerTabs),
// never a row of horizontal tabs on a desktop. A phone stacks them, the same for all.

/** Every source file under a folder, tests left out. */
function sources(path: string, kind = /\.tsx?$/): string[] {
  return readdirSync(path).flatMap((name) => {
    const at = join(path, name)
    if (statSync(at).isDirectory()) return sources(at, kind)
    return kind.test(name) && !/\.test\.tsx?$/.test(name) ? [at] : []
  })
}

// Every workbench table is centred with a line between columns: one rule in the kit (page.css, components layer). A cell, a DataTable column or a stylesheet that sets its own alignment or
// takes the side lines away opts out of it.
const OPT_OUT = /(?<![-\w])(?:[a-z0-9-]+:)*(?:text-(?:left|right|start|end)|border-(?:r|x|l)-0|border-0|border-none)(?![-\w])/
// An opening <th>/<td> tag, attribute values in braces included (an arrow's `>` does not end it).
const CELL_TAG = /<(?:th|td)\b(?:[^>{]|\{(?:[^{}]|\{[^{}]*\})*\})*>/g
const CLASS_ATTR = /className=(?:"([^"]*)"|\{([^}]*)\})/
// An inline style that sets alignment or any border on a cell.
const STYLE_OPT_OUT = /style=\{\{[^}]*\b(?:textAlign|border(?:Right|Left|Inline)?(?:Width|Style)?)\s*:/
const COLUMN = /\b(?:className|headerClassName)\s*:\s*['"`]([^'"`]*)['"`]/g

/** Cell or column classes in one file that opt out of the table look. */
function tableOptOuts(text: string): string[] {
  // A className held in a constant counts as its value.
  const constant = (name: string): string => text.match(new RegExp(`const ${name}\\s*=\\s*['"\`]([^'"\`]*)['"\`]`))?.[1] ?? ''
  const cells = [...text.matchAll(CELL_TAG)].flatMap(([tag]) => {
    if (STYLE_OPT_OUT.test(tag)) return [tag]
    const found = tag.match(CLASS_ATTR)
    if (!found) return []
    const classes = found[1] ?? found[2]!
    return [/^\s*[A-Z_][A-Z0-9_]*\s*$/.test(classes) ? constant(classes.trim()) : classes]
  })
  // Column objects only: a line that defines a column (its cell or header), not any className in the file.
  const columns = /<DataTable\b|\bColumn</.test(text)
    ? text.split('\n').filter((line) => /\b(?:cell|header)\s*:/.test(line)).flatMap((line) => [...line.matchAll(COLUMN)].map((match) => match[1]!))
    : []
  return [...cells, ...columns].filter((classes) => OPT_OUT.test(classes) || STYLE_OPT_OUT.test(classes))
}

/** Stylesheet rules on a th or td that set another alignment or take a side line away. */
function cssTableOptOuts(text: string): string[] {
  return [...text.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter(([, selector, body]) => /(^|[\s,>(:])(th|td)\b/.test(selector!)
      && (/text-align:\s*(?![\s]|center\b)/.test(body!)
        || /border(?:-(?:right|left|inline))?(?:-width|-style)?:\s*(?:0|none)\b/.test(body!)))
    .map(([, selector]) => selector!.trim())
}

// A chart card's few numbers, names left and numbers right as the owner approved (2027-01-02). Not a page's table. Shrink only.
const OWN_TABLE_LOOK = ['src/workbench/vault/grafana/GrafanaPanel.tsx']

// Pages that still draw the kit's horizontal Tabs, each to be moved to InnerTabs by its line. Shrink only.
const NOT_YET_MOVED: string[] = []

describe('second levels are columns', () => {
  it('no feature page draws horizontal tabs itself', () => {
    const drawing = sources('src/workbench/features').filter((file) => /<Tabs\b/.test(readFileSync(file, 'utf8')))
    expect(drawing.filter((file) => !NOT_YET_MOVED.includes(file)), 'use InnerTabs').toEqual([])
    expect(NOT_YET_MOVED.filter((file) => !drawing.includes(file)), 'moved: take it off the list').toEqual([])
  })

  it('nests as two columns side by side, each with its own stacked fallback on a phone', () => {
    const inner = createElement(InnerTabs, { label: 'Kinds', items: [{ id: 'sre', label: 'SRE' }], selected: 'sre', onSelect: () => undefined, children: 'table' })
    const markup = renderToStaticMarkup(createElement(InnerTabs, { label: 'Sites', items: [{ id: 'BP', label: 'BP' }], selected: 'BP', onSelect: () => undefined, children: inner }))
    expect(markup.match(/<nav aria-label="(Sites|Kinds)" class="[^"]*w-\[128px\]/g), 'the same fixed width').toHaveLength(2)
    expect(markup, 'a phone gets choice boxes, never tab rows').not.toContain('role="tablist"')
    expect(markup.match(/class="flex min-h-0 min-w-0 flex-1 max-md:flex-col"/g), 'side by side above a phone; the browser spec measures it').toHaveLength(2)
    expect(markup.match(/class="px-4 pt-2 md:hidden"/g), 'one choice box per level, for a phone only').toHaveLength(2)
    expect(markup.indexOf('aria-label="Sites"')).toBeLessThan(markup.indexOf('aria-label="Kinds"'))
  })

  it('every table is centred with lines between columns: the kit says so once, and nothing opts out', () => {
    const page = readFileSync('src/workbench/components/page/page.css', 'utf8')
    // `properties` first: Tailwind's --tw-* fallback must rank under the utilities (WebKit applies it).
    const order = '@layer properties, legacy, theme, base, components, utilities;'
    const entry = readFileSync('src/index.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').trim()
    expect(entry.startsWith(order), 'the app\'s entry stylesheet names the layer order before anything else').toBe(true)
    expect(page.indexOf(order), 'page.css names the same order before it uses a layer, whichever file loads first').toBeGreaterThan(-1)
    expect(page.indexOf(order)).toBeLessThan(page.indexOf('@layer components {'))
    expect(page, 'the one rule, in the components layer, for workbench tables only').toMatch(/@layer components \{[\s\S]*\.pg-workbench table :is\(th, td\):not\(:last-child\):not\(\.penguin-legacy \*\) \{\s*border-right: 1px solid[\s\S]*\.pg-workbench table :is\(th, td\):not\(\.penguin-legacy \*\) \{\s*text-align: center;/)
    const opting = sources('src/workbench').filter((file) => tableOptOuts(readFileSync(file, 'utf8')).length > 0)
    expect(opting, 'a table cell or column sets its own alignment or drops its lines').toEqual(OWN_TABLE_LOOK)
    // The kit's own "rows start level inside a centred column" rule is part of the look, not an opt-out.
    const styles = sources('src/workbench', /\.css$/).flatMap((file) => cssTableOptOuts(readFileSync(file, 'utf8')).filter((selector) => !/\[data-pg-fit\]/.test(selector)).map((selector) => `${file}: ${selector}`))
    expect(styles, 'a stylesheet re-aligns table cells or removes their lines').toEqual([])
  })

  it('the table guard catches cells, columns and stylesheets that opt out, and leaves the rest', () => {
    expect(tableOptOuts('<th className="h-9 px-2 text-left">Name</th>')).toHaveLength(1)
    expect(tableOptOuts('<td className={cn("px-2", "md:text-right")}>1</td>')).toHaveLength(1)
    expect(tableOptOuts("<DataTable columns={[{ key: 'n', header: 'N', className: 'pr-5 text-right', cell }]} />")).toHaveLength(1)
    expect(tableOptOuts('<td className="px-3 border-r-0">x</td>')).toHaveLength(1)
    expect(tableOptOuts('<td className="h-10 px-2 tabular-nums">1</td>')).toEqual([])
    expect(tableOptOuts('<span className="text-left">not a cell</span>')).toEqual([])
    expect(cssTableOptOuts('.list td { text-align: left; }')).toEqual(['.list td'])
    expect(cssTableOptOuts('table th { border-right: none; }')).toEqual(['table th'])
    expect(cssTableOptOuts('table th, table td { text-align: center; }')).toEqual([])
    // Inline styles, a class held in a constant, and the border shorthand opt out too.
    expect(tableOptOuts("<td style={{ textAlign: 'left' }}>x</td>")).toHaveLength(1)
    expect(tableOptOuts("const CELL_CLASS = 'px-2 text-left'\n<td className={CELL_CLASS} onClick={() => go()}>x</td>")).toHaveLength(1)
    expect(cssTableOptOuts('.list td { border: 0; }')).toEqual(['.list td'])
    // A className elsewhere in a file with a DataTable is not a column.
    expect(tableOptOuts("<DataTable columns={columns} />\nconst chip = { className: 'text-left' }")).toEqual([])
  })
})

// Penguin is a product: nothing is written inside an empty box (the owner, 2026-11-24: "不需要preset任何浅浅的字").
// A hint inside an input reads as a preset value, and the ones there were named the company's own things. A box is
// named beside or above it, or by an icon and an accessible name.
describe('no input holds hint text', () => {
  /** The files that put a hint inside a box: a `placeholder` attribute, or CodeMirror's `placeholder(...)` extension. */
  const hinted = (text: string): boolean => /\bplaceholder\s*=/.test(text) || /\b(?:cmPlaceholder|placeholder)\(\s*['"`]/.test(text)

  it('nowhere in the app: no placeholder attribute and no editor placeholder', () => {
    expect(sources('src').filter((file) => hinted(readFileSync(file, 'utf8')))).toEqual([])
  })

  it('the guard catches an attribute and an editor extension, and leaves a style variant or a word in a comment', () => {
    expect(hinted('<input placeholder="https://example.invalid" />')).toBe(true)
    expect(hinted('<Input\n  placeholder={t("x")}\n/>')).toBe(true)
    expect(hinted("extensions: [placeholder('{}')]")).toBe(true)
    expect(hinted('className="placeholder:text-muted-foreground"')).toBe(false)
    expect(hinted('// a signing placeholder is `{{ NAME }}`\nconst name = placeholderName(text)')).toBe(false)
  })
})
