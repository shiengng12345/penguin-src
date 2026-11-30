// Spec §0.1 R1 on the page's side: what safe sending adds to the page names no company's data, only generic shapes.
// The tokens are the Rust guard's (send_check_tests.rs `COMPANY_TOKENS`); each later task adds its keys and files.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

const COMPANY_TOKENS = [
  'event_id', 'event_name', 'event_version', 'businessid', 'occurred_at', '.dlq', 'qat.', 'lark', 'notification',
  'catalog.json', 'schemas/', '[a-za-z0-9_-]{1,200}',
]
const here = dirname(fileURLToPath(import.meta.url))
const source = (path: string): string => readFileSync(join(here, path), 'utf8')

/** The block every safe-sending key is appended to, in both catalogs: from its marker to the catalog's end. */
const BLOCK = '// --- safe sending ---'
const CATALOGS = ['../lib/i18n/zh.ts', '../lib/i18n/en.ts']
/** Page sources that only safe sending has written. */
const NEW_FILES = ['sendCheck.ts', 'BrokerJourney.tsx']

const named = (text: string): string[] => COMPANY_TOKENS.filter((token) => text.toLowerCase().includes(token))

describe('safe sending names no company data', () => {
  it('the new keys, in both catalogs', () => {
    for (const catalog of CATALOGS) {
      const text = source(catalog)
      const block = text.slice(text.indexOf(BLOCK))
      expect(text.indexOf(BLOCK), catalog).toBeGreaterThan(0)
      // The block is where the keys are: the go-on, every rule's words and the two refusals.
      for (const key of ['broker.check.asIs', 'broker.check.goOn', 'broker.check.rule.placeholder.wholeAngle', 'broker.refusal.SEND_CHECK_WARNINGS']) {
        expect(block, catalog).toContain(`"${key}"`)
      }
      expect(named(block), catalog).toEqual([])
    }
  })

  it('the new page sources', () => {
    for (const file of NEW_FILES) expect(named(source(file)), file).toEqual([])
  })
})
