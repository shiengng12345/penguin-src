import { mergeConfig } from 'vite'

import base from '../../vite.config'

// The app's dev config with no file watch and no hot reload: vite reloads every open page when a watched file changes,
// and that reset other workers' pages mid-state (blank, half-reached or wrong-theme shots). Each shot writes
// numbers-*.json under docs/, and other work on the tree (a concurrent edit anywhere under src/) did the same. The
// pixel check serves the tree as it was when its server started; restart the server to pick up edits.
export default async (env) => {
  const resolved = typeof base === 'function' ? await base(env) : await base
  const config = mergeConfig(resolved, { server: { hmr: false } })
  // Set after the merge: mergeConfig skips null values.
  config.server.watch = null
  return config
}
