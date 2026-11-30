// The ported workbench is Penguin's own: the name of the product it came from appears nowhere in Penguin's source,
// and none of its class, variable or data-attribute prefixes survive.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

// Built from parts, so this file does not name it either.
const FORBIDDEN = new RegExp(['zoo', 'topia'].join(''), 'i')
// The class, custom-property and data-attribute prefix, and the camel-case dataset key a data attribute becomes.
const OLD_PREFIX = new RegExp(String.raw`(?<![\w-])(?:\.|--|data-)?${['z', 't'].join('')}-[a-z]|\b${['z', 't'].join('')}[A-Z]`)

const TEXT = /\.(ts|tsx|js|jsx|mjs|cjs|css|html|json|md|rs|toml|svg)$/

// Everything Penguin ships or runs: the app, the native side, the harnesses, the static files, the tests and scripts.
const ROOTS = ['src', 'src-tauri/src', 'e2e', 'public', 'tests', 'scripts', 'index.html']

function files(dir: string): string[] {
  if (!statSync(dir).isDirectory()) return [dir]
  return readdirSync(dir).flatMap((name) => {
    if (name === 'node_modules' || name === 'target' || name === 'dist') return []
    const path = join(dir, name)
    return statSync(path).isDirectory() ? files(path) : TEXT.test(name) ? [path] : []
  })
}

describe('the product name', () => {
  for (const root of ROOTS) {
    it(`appears nowhere in ${root}`, () => {
      const hits = files(root).flatMap((path) => readFileSync(path, 'utf8').split('\n').flatMap((line, at) => (FORBIDDEN.test(line) ? [`${path}:${at + 1}`] : [])))
      expect(hits).toEqual([])
    })
  }

  it('no ported class, variable or data-attribute keeps the old prefix', () => {
    const hits = ROOTS.flatMap(files).flatMap((path) => readFileSync(path, 'utf8').split('\n').flatMap((line, at) => (OLD_PREFIX.test(line) ? [`${path}:${at + 1}: ${line.trim()}`] : [])))
    expect(hits).toEqual([])
  })

  it('the check itself finds what it looks for', () => {
    expect(FORBIDDEN.test(`the ${['Zoo', 'topia'].join('')} mark`)).toBe(true)
    expect(OLD_PREFIX.test(`class="${['z', 't'].join('')}-card"`)).toBe(true)
    expect(OLD_PREFIX.test('class="pg-card"')).toBe(false)
    const zt = ['z', 't'].join('')
    expect(OLD_PREFIX.test(`el.dataset['${zt}Fit'] = '1'`)).toBe(true)
    expect(OLD_PREFIX.test(`const ${zt}Cut = 3`)).toBe(true)
    expect(OLD_PREFIX.test("el.dataset['pgFit'] = '1'")).toBe(false)
    // Words that merely contain the letters are not the prefix.
    expect(OLD_PREFIX.test('const quartzTone = 1; const ztime = 2')).toBe(false)
  })
})
