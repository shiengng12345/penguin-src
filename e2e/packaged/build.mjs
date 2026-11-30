#!/usr/bin/env node
// Builds the app under test: a debug "Penguin E2E.app" with the test-only `packaged-e2e` Cargo feature (embedded
// WebDriver server, owned fixture home/DB, the run's own keychain file), its own bundle identifier so WebView storage
// never meets the installed product's, and no updater artifacts or signing. The frontend is the normal `pnpm build`.
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const run = (command, args, env = {}) => {
  const result = spawnSync(command, args, { cwd: REPO, stdio: 'inherit', env: { ...process.env, ...env } })
  if (result.status !== 0) process.exit(result.status ?? 1)
}
// The test app runs in the background (src-tauri/src/packaged_e2e_background.rs): its window starts hidden and
// unfocused, and the app orders it behind every other window itself. A --config array replaces the whole array.
const windows = JSON.parse(readFileSync(join(REPO, 'src-tauri', 'tauri.conf.json'), 'utf8')).app.windows
  .map((window) => ({ ...window, visible: false, focus: false }))
run('pnpm', ['build'])
run('pnpm', ['exec', 'tauri', 'build', '--debug', '--no-sign', '--bundles', 'app', '--features', 'packaged-e2e', '--config',
  JSON.stringify({ productName: 'Penguin E2E', identifier: 'com.pengvi.packaged-e2e', app: { windows }, build: { beforeBuildCommand: '' }, bundle: { createUpdaterArtifacts: false } })],
{ CARGO_TARGET_DIR: join(REPO, 'src-tauri', 'target', 'packaged-e2e') })
