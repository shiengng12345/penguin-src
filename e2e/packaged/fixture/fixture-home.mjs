// The packaged app's private world for one run: an owned fixture root directly under OS temp (the shape
// app_paths.rs / db.rs accept for an `owned-fixture-db` build), holding the app's database, a private home and,
// once the app writes a key, the run's own keychain file. Nothing here touches the user's ~/.penguin, database or
// keychain. The packages are the identical harness's fixture packages, as real package folders: @snsoft/demo-grpc
// (native gRPC, auth.proto), @snsoft/demo-grpc-web (auth.proto + player.proto, and a real generated bundle) and
// the JS-SDK package. The environments and first-run values are the harness's too (e2e/identical/fixture.ts).
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { ADDRESS, environmentValues } from '../../identical/fixture.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = join(HERE, '..', '..', '..')
const IDENTICAL_FIXTURE = readFileSync(join(REPO, 'e2e', 'identical', 'fixture.ts'), 'utf8')

/** A proto as the identical fixture holds it (one source of truth: its `const NAME = \`...\`` text). */
function identicalText(name) {
  const found = new RegExp(`const ${name} = \`([\\s\\S]*?)\``).exec(IDENTICAL_FIXTURE)
  if (!found) throw new Error(`e2e/identical/fixture.ts no longer defines ${name}`)
  return found[1]
}
export const AUTH_PROTO = identicalText('AUTH_PROTO')
export const PLAYER_PROTO = identicalText('PLAYER_PROTO')
const SDK_CLASS = identicalText('SDK_CLASS')
const SDK_REQUESTS = identicalText('SDK_REQUESTS')

/** The u64 case (step 4): installed into the running app after the reference-state shots are taken. */
export const NUMBERS_PROTO = `syntax = "proto3";
package e2enum;

message MaxRequest {}

message MaxResponse {
  uint64 value = 1;
  int64 smallest = 2;
}

service Numbers {
  rpc Max (MaxRequest) returns (MaxResponse);
}
`

/** The harness's three environments (CP/QAT, CP/UAT, CP/STRESS) with its two addresses. */
const ENVS = ['QAT', 'UAT', 'STRESS'].map((environment) => ({ site: 'CP', environment, variables: ADDRESS }))

const write = (path, text) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text) }

function writePackage(base, name, files, extra = {}) {
  const dir = join(base, 'node_modules', ...name.split('/'))
  write(join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0', ...extra }, null, 2))
  for (const [relative, text] of Object.entries(files)) write(join(dir, relative), text)
}

/** @grpc/grpc-js and @grpc/proto-loader, installed from the public registry into a scratch prefix, then copied. */
function grpcRuntime(scratch) {
  const prefix = join(scratch, 'grpc-runtime')
  mkdirSync(prefix, { recursive: true })
  writeFileSync(join(prefix, 'package.json'), '{"name":"grpc-runtime","version":"1.0.0","private":true}')
  // An empty user config: the user's own ~/.npmrc (registry tokens) is never read.
  writeFileSync(join(scratch, 'empty.npmrc'), '')
  execFileSync('npm', ['install', '--no-audit', '--no-fund', '--ignore-scripts', '--prefer-offline',
    '--userconfig', join(scratch, 'empty.npmrc'), '--cache', join(scratch, 'npm-cache'),
    '@grpc/grpc-js@1.14.4', '@grpc/proto-loader@0.8.1'], { cwd: prefix, stdio: 'pipe' })
  return join(prefix, 'node_modules')
}

export async function createFixtureHome({ theme = 'light' } = {}) {
  const temp = realpathSync(tmpdir())
  const root = mkdtempSync(join(temp, 'penguin-phase-e-packaged-'))
  const home = join(root, 'home')
  const scratch = join(root, 'scratch')
  mkdirSync(home, { mode: 0o700 })
  mkdirSync(scratch)

  // gRPC (native): the runtime the sidecar loads, and @snsoft/demo-grpc.
  const grpc = join(home, '.penguin', 'grpc')
  cpSync(grpcRuntime(scratch), join(grpc, 'node_modules'), { recursive: true })
  writePackage(grpc, '@snsoft/demo-grpc', { 'dist/protos/auth.proto': AUTH_PROTO })
  write(join(grpc, 'package.json'), JSON.stringify({ name: 'penguin-packages', version: '1.0.0', private: true,
    dependencies: { '@grpc/grpc-js': '1.14.4', '@grpc/proto-loader': '0.8.1', '@snsoft/demo-grpc': '1.0.0' } }, null, 2))

  // gRPC-Web: @snsoft/demo-grpc-web with its protos and a real generated bundle.
  const web = join(home, '.penguin', 'grpc-web')
  const bundled = await build({ entryPoints: [join(HERE, 'demo-grpc-web-bundle.mjs')], bundle: true, format: 'esm',
    platform: 'browser', write: false, logLevel: 'silent', nodePaths: [join(REPO, 'node_modules', '.pnpm', 'node_modules')] })
  writePackage(web, '@snsoft/demo-grpc-web', {
    'dist/protos/auth.proto': AUTH_PROTO, 'dist/protos/player.proto': PLAYER_PROTO, 'dist/bundle.esm.js': bundled.outputFiles[0].text,
  }, { module: 'dist/bundle.esm.js' })
  write(join(web, 'package.json'), JSON.stringify({ name: 'penguin-packages', version: '1.0.0', private: true,
    dependencies: { '@snsoft/demo-grpc-web': '1.0.0' } }, null, 2))

  // JS-SDK: @snsoft/js-sdk (listed only; no SDK call is made in this run).
  const sdk = join(home, '.penguin', 'sdk')
  writePackage(sdk, '@snsoft/js-sdk', { 'dist/module/player.d.ts': SDK_CLASS, 'dist/module/interfaces/request/player.d.ts': SDK_REQUESTS })
  write(join(sdk, 'package.json'), JSON.stringify({ name: 'penguin-packages', version: '1.0.0', private: true,
    dependencies: { '@snsoft/js-sdk': '1.0.0' } }, null, 2))

  // The app's database: the harness's environments and first-run values, in the app's own app_kv table.
  const values = {
    ...environmentValues(ENVS),
    'penguin-username': 'Penguin',
    'penguin-release-welcome-seen-version': JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')).version,
    'penguin-startup-splash-seen-version': JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')).version,
    'penguin-active-module': 'client',
    'penguin-theme': theme,
  }
  const db = new DatabaseSync(join(root, 'penguin.sqlite3'))
  db.exec('CREATE TABLE IF NOT EXISTS app_kv (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL, updated_at INTEGER NOT NULL)')
  const insert = db.prepare('INSERT INTO app_kv (key, value, updated_at) VALUES (?, ?, ?)')
  for (const [key, value] of Object.entries(values)) insert.run(key, value, Date.now())
  db.close()
  rmSync(scratch, { recursive: true, force: true })

  return {
    root,
    home,
    keychainFile: join(root, 'packaged-e2e.keychain-db'),
    cleanup: () => cleanupFixtureHome(root),
  }
}

/** The run's gRPC runtime (the specs' servers use the same @grpc/grpc-js the app's sidecar loads). */
export const grpcModulesOf = (root) => join(root, 'home', '.penguin', 'grpc', 'node_modules')

/** Adds the u64 package to the running app's gRPC packages (the app watches ~/.penguin and refreshes). */
export function installNumbersPackage(root) {
  const grpc = join(root, 'home', '.penguin', 'grpc')
  writePackage(grpc, '@snsoft/e2e-numbers-grpc', { 'dist/protos/numbers.proto': NUMBERS_PROTO })
  const manifest = JSON.parse(readFileSync(join(grpc, 'package.json'), 'utf8'))
  manifest.dependencies['@snsoft/e2e-numbers-grpc'] = '1.0.0'
  write(join(grpc, 'package.json'), JSON.stringify(manifest, null, 2))
}

export function cleanupFixtureHome(root) {
  // The run's keychain file is removed with `security delete-keychain`, which also takes it out of any list.
  try { execFileSync('security', ['delete-keychain', join(root, 'packaged-e2e.keychain-db')], { stdio: 'pipe' }) } catch { /* never created */ }
  rmSync(root, { recursive: true, force: true })
}
