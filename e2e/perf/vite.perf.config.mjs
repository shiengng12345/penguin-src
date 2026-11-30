import { mergeConfig } from 'vite'
import base from '../../vite.config'

// Production build of e2e/perf/perf-harness.html (and the app's own index.html, for the startup check) into
// PERF_OUT_DIR, so the numbers come from minified React in production mode, not the dev server.
export default async (env) => {
  const resolved = typeof base === 'function' ? await base(env) : await base
  return mergeConfig(resolved, {
    build: {
      outDir: process.env.PERF_OUT_DIR ?? 'node_modules/.cache/penguin-perf',
      emptyOutDir: true,
      rollupOptions: { input: { perf: 'e2e/perf/perf-harness.html', app: 'index.html' } },
    },
  })
}
