import { fileURLToPath } from 'node:url'

import identical from './identical/vite.config.mjs'

// The screenshot server for e2e/vault-review-shots.mjs: the pixel check's config (no watch, no hot reload). With
// VAULT_REVIEW_BEFORE=<another copy of this tree> it serves that copy's review files instead of this tree's (everything
// they import still comes from this tree), for a picture of the review as it was before a change.
const TREE = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '')
const BEFORE = process.env.VAULT_REVIEW_BEFORE
const SWAP = new Set(['src/workbench/vault/vaultJson.ts', 'src/workbench/vault/VaultReview.tsx', 'src/workbench/vault/JsonView.tsx'])

export default async (env) => {
  const config = await identical(env)
  if (!BEFORE) return config
  const swap = {
    name: 'vault-review-before',
    enforce: 'pre',
    async resolveId(source, importer, options) {
      if (!importer) return null
      const from = importer.startsWith(`${BEFORE}/`) ? TREE + importer.slice(BEFORE.length) : importer
      const found = await this.resolve(source, from, { ...options, skipSelf: true })
      if (!found || !found.id.startsWith(`${TREE}/`)) return found
      const rel = found.id.slice(TREE.length + 1)
      return SWAP.has(rel) ? `${BEFORE}/${rel}` : found
    },
  }
  config.plugins = [swap, ...(config.plugins ?? [])]
  config.server.fs = { ...(config.server.fs ?? {}), allow: [...(config.server.fs?.allow ?? [TREE]), BEFORE] }
  return config
}
