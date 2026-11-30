// The builder's model and Rust's (src-tauri/src/bots/blocks.rs) take one shape: every block the palette makes has the
// keys of the same block in the fixture Rust's test parses (blocks_tests.rs `the_builders_doc_shape_is_what_rust_takes`).
import { describe, expect, it } from 'vitest'

import fixture from '../../../../src-tauri/src/bots/fixtures/builder_doc.json'
import type { Block, BlockType, CardDoc } from './cardApi'
import { allBlocks, emptyDoc, makeBlock } from './cardModel'

const keys = (value: object): string[] => Object.keys(value).sort()

describe('card contract with Rust', () => {
  it('a fresh doc and every palette block have the fixture keys', () => {
    const doc = fixture as unknown as CardDoc
    expect(keys(emptyDoc())).toEqual(keys(doc))
    expect(keys(emptyDoc().header)).toEqual(keys(doc.header))
    const types: BlockType[] = ['markdown', 'columns', 'fields', 'buttons', 'divider', 'note']
    for (const type of types) {
      const made = makeBlock(type, new Set())
      const sample = allBlocks(doc.blocks).find((one: Block) => one.type === type)!
      expect(keys(made), type).toEqual(keys(sample))
      expect(made.id).toMatch(/^[A-Za-z0-9_-]{1,32}$/)
    }
  })
})
