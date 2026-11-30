#!/usr/bin/env node
// The WebDriver plugin must never ship. Checks a release bundle (default: the product build's Penguin.app) for:
//   1. the dependency graph of the product features: tauri-plugin-wdio-webdriver is not in it (`cargo tree -i`);
//   2. the bundle's binaries: none of the plugin's or the test feature's markers (its crate name, its port variable,
//      its HTTP routes, its capability, the run's keychain file name, the background mode's App Nap reason and WebKit
//      occlusion selector);
//   3. a positive control: the same scan finds the markers in the packaged-e2e debug bundle, so a clean result
//      means the markers are absent, not that the scan is blind.
//   node e2e/packaged/check-release-bundle.mjs [path/to/Penguin.app]
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const RELEASE = process.argv[2] ?? join(REPO, 'src-tauri', 'target', 'release', 'bundle', 'macos', 'Penguin.app')
const CONTROL = join(REPO, 'src-tauri', 'target', 'packaged-e2e', 'debug', 'bundle', 'macos', 'Penguin E2E.app')
// background mode (src-tauri/src/packaged_e2e_background.rs): the App Nap reason and WebKit's occlusion switch
const BACKGROUND_MARKERS = ['packaged-e2e background run', '_setWindowOcclusionDetectionEnabled:']
const MARKERS = ['tauri_plugin_wdio_webdriver', 'tauri-plugin-wdio-webdriver', 'TAURI_WEBDRIVER_PORT', 'wdio-webdriver:default',
  'tauri-plugin-webdriver is ready', '/wdio/eval', 'packaged-e2e.keychain-db', ...BACKGROUND_MARKERS]

// Unit-test-only code of the AI bridge and the Vault module (cfg(test)): its names must not reach a release either.
const UNIT_TEST_MARKERS = ['test_site_echo', 'UPDATE_BRIDGE_MANIFEST', 'PENGUIN_REAL_VAULT_ADDR', 'a_real_dev_vault_agrees_with_the_fake']

function filesOf(dir) {
  return readdirSync(dir).flatMap((name) => { const path = join(dir, name); return statSync(path).isDirectory() ? filesOf(path) : [path] })
}
/** Every marker found in any file of the bundle (byte search; Mach-O strings are stored plainly). */
function scan(app, markers = MARKERS) {
  const found = {}
  for (const file of filesOf(app)) {
    const bytes = readFileSync(file)
    for (const marker of markers) if (bytes.includes(marker)) (found[marker] ??= []).push(file.slice(app.length + 1))
  }
  return found
}

let failed = false
const tree = spawnSync('cargo', ['tree', '--manifest-path', join(REPO, 'src-tauri', 'Cargo.toml'), '-e', 'normal,build', '-i', 'tauri-plugin-wdio-webdriver'], { encoding: 'utf8' })
// Only cargo's own "no such package in the graph" answer counts as absent: an offline or resolution failure also
// exits non-zero, and must not pass as a clean graph.
const absent = tree.status !== 0 && /did not match any packages/.test(tree.stderr)
console.log(`1. cargo tree -i tauri-plugin-wdio-webdriver (product features): exit ${tree.status}; ${absent ? 'not in the graph' : tree.status === 0 ? 'IN THE GRAPH' : 'UNDECIDED (cargo failed for another reason)'}`)
console.log(`   ${(tree.stderr || tree.stdout).trim().split('\n')[0]}`)
if (!absent) failed = true
const withFeature = spawnSync('cargo', ['tree', '--manifest-path', join(REPO, 'src-tauri', 'Cargo.toml'), '--features', 'packaged-e2e', '-e', 'normal', '-i', 'tauri-plugin-wdio-webdriver', '--depth', '1'], { encoding: 'utf8' })
console.log(`   control, --features packaged-e2e: exit ${withFeature.status}; ${withFeature.status === 0 ? 'in the graph (expected)' : 'NOT FOUND (the check is blind)'}`)
if (withFeature.status !== 0) failed = true

if (!existsSync(RELEASE)) {
  console.log(`2. release bundle: MISSING at ${RELEASE} (build it with: pnpm tauri build --bundles app --no-sign)`)
  failed = true
} else {
  const found = scan(RELEASE)
  console.log(`2. release bundle ${RELEASE}: ${Object.keys(found).length === 0 ? 'no marker found' : `MARKERS FOUND ${JSON.stringify(found)}`}`)
  if (Object.keys(found).length > 0) failed = true
  const unitTest = scan(RELEASE, UNIT_TEST_MARKERS)
  console.log(`   unit-test-only code: ${Object.keys(unitTest).length === 0 ? 'none found' : `FOUND ${JSON.stringify(unitTest)}`}`)
  if (Object.keys(unitTest).length > 0) failed = true
  const exe = join(RELEASE, 'Contents', 'MacOS', 'penguin')
  console.log(`   binary: ${execFileSync('file', [exe], { encoding: 'utf8' }).trim().split(': ')[1]}`)
}
if (existsSync(CONTROL)) {
  const found = scan(CONTROL)
  console.log(`3. control (packaged-e2e debug bundle): ${Object.keys(found).length} of ${MARKERS.length} markers found: ${Object.keys(found).join(', ')}`)
  if (Object.keys(found).length === 0) failed = true
  // The background markers must be visible to the scan, or their absence from the release bundle proves nothing.
  const missing = BACKGROUND_MARKERS.filter((marker) => !found[marker])
  console.log(`   background-mode markers in the control: ${missing.length === 0 ? 'all found' : `MISSING ${missing.join(', ')}`}`)
  if (missing.length > 0) failed = true
} else {
  console.log('3. control bundle missing (build it with e2e/packaged/build.mjs)')
  failed = true
}
console.log(failed ? 'RESULT: FAIL' : 'RESULT: PASS — no WebDriver plugin, port, test keychain or background mode in the release bundle')
process.exit(failed ? 1 : 0)
