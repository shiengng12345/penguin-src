#!/usr/bin/env node
// Removes what the old bundled preset (.penguin.config.json) left in an installed Penguin: the default site and its
// environments, the preset-named Client environments, the Jenkins address and the preset copy at ~/.penguin/config.json.
// Leaves REST, keychain credentials, Pulsar connections and history alone. Quit Penguin first.
//   node scripts/reset-presets.mjs --dry-run   # print only
//   node scripts/reset-presets.mjs             # back up, then remove
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import assert from 'node:assert/strict'

const DRY = process.argv.includes('--dry-run')
const HOME = homedir()
const DIR = join(HOME, '.penguin')
const DB = join(DIR, 'penguin.sqlite3') // src-tauri/src/db.rs penguin_db_path
const CONFIG = join(DIR, 'config.json') // first candidate of read_config (src-tauri/src/app_paths.rs)
const SQLITE = '/usr/bin/sqlite3'

// Environment names the old preset put in the Client lists (17 in the last preset, plus the three UAT variants).
const PRESET = ['QAT', 'UAT', 'NP - UAT', 'BP - UAT', 'BP - UAT - V2', 'admin', 'auth', 'card-system', 'cms',
  'game-provider', 'internal', 'livechat', 'payment', 'player', 'promotion', 'proposal', 'push', 'recommend',
  'risk-control', 'user-engagement']
// Same rule as environmentCode in src/workbench/client/penguinEnvironments.ts: that is the site_envs spelling.
const code = (name) => { const t = String(name).trim(); return /^[A-Za-z0-9_-]+$/.test(t) ? t : t.replace(/[^A-Za-z0-9_-]/g, '_') || '_' }
const PRESET_CODES = new Set(PRESET.map((n) => code(n).toLowerCase()))
const isPreset = (env) => PRESET_CODES.has(code(env.name).toLowerCase()) && (!env.site || env.site.trim().toUpperCase() === 'LOCAL')
assert.equal(code('BP - UAT - V2'), 'BP_-_UAT_-_V2')
assert.ok(isPreset({ name: 'np - uat' }) && !isPreset({ name: 'QAT', site: 'CP' }) && !isPreset({ name: 'QAT1' }))

const PROTOCOLS = ['grpc-web', 'grpc', 'sdk'] // REST's list (penguin-rest-environments) is not touched
const JENKINS_KEYS = ['sites.jenkins_url', 'penguin-jenkins-data'] // the second is a legacy key nothing reads now

// 1. Refuse while Penguin runs (its binary is `penguin`: /Applications/Penguin.app/Contents/MacOS/penguin).
const running = execFileSync('/bin/ps', ['-axo', 'pid=,comm='], { encoding: 'utf8' })
  .split('\n').map((l) => l.trim()).filter((l) => basename(l.split(/\s+/).slice(1).join(' ')) === 'penguin')
if (running.length) {
  console.error(`Penguin is running (${running.join('; ')}). Quit it and run this again.`)
  process.exit(1)
}
if (!existsSync(DB)) { console.error(`No database at ${DB}; nothing to do.`); process.exit(1) }

const query = (sql) => { const out = execFileSync(SQLITE, ['-json', DB, sql], { encoding: 'utf8' }).trim(); return out ? JSON.parse(out) : [] }
const lit = (s) => `'${String(s).replace(/'/g, "''")}'`
const kv = (key) => query(`SELECT value FROM app_kv WHERE key = ${lit(key)}`)[0]?.value ?? null

// 2. Work out every change before touching anything.
const sql = []
const report = []

const defaults = query("SELECT key FROM sites WHERE is_default = 1 OR upper(key) = 'LOCAL'")
for (const { key } of defaults) {
  const envs = query(`SELECT env FROM site_envs WHERE site_key = ${lit(key)} ORDER BY position`).map((r) => r.env)
  const bound = query(`SELECT connection_id FROM site_pulsars WHERE site_key = ${lit(key)}`).map((r) => r.connection_id)
  report.push(`site ${key} with ${envs.length} environments: ${envs.join(', ') || '-'}`)
  if (bound.length) report.push(`  Pulsar bindings on it (the connections themselves stay): ${bound.join(', ')}`)
  for (const table of ['site_envs', 'site_pulsars', 'site_endpoint_status']) sql.push(`DELETE FROM ${table} WHERE site_key = ${lit(key)};`)
  sql.push(`DELETE FROM sites WHERE key = ${lit(key)};`)
}

const kept = []
for (const protocol of PROTOCOLS) {
  const listKey = `penguin-${protocol}-environments`
  const activeKey = `penguin-${protocol}-active-env`
  const raw = kv(listKey)
  if (!raw) continue
  let list
  try { list = JSON.parse(raw) } catch { report.push(`skipped ${listKey}: not JSON`); continue }
  if (!Array.isArray(list)) continue
  const gone = list.filter(isPreset)
  if (!gone.length) continue
  const rest = list.filter((env) => !isPreset(env))
  kept.push(...rest.filter((env) => !env.site).map((env) => `${protocol}:${env.name}`))
  report.push(`Client ${protocol} environments: ${gone.map((env) => env.name).join(', ')}`)
  // Written as a list (even an empty one), never deleted: a missing key would let the legacy browser-storage
  // migration in src/lib/app-persistence.ts bring the old list back.
  sql.push(`UPDATE app_kv SET value = ${lit(JSON.stringify(rest))}, updated_at = ${Date.now()} WHERE key = ${lit(listKey)};`)
  const active = kv(activeKey)
  if (active && gone.some((env) => env.id === active)) {
    report.push(`  active ${protocol} environment pointer (it named a removed one)`)
    sql.push(`DELETE FROM app_kv WHERE key = ${lit(activeKey)};`)
  }
}

for (const key of JENKINS_KEYS) {
  if (kv(key) === null) continue
  report.push(key === 'sites.jenkins_url' ? 'Jenkins address (sites.jenkins_url)' : `legacy Jenkins data (${key})`)
  sql.push(`DELETE FROM app_kv WHERE key = ${lit(key)};`)
}

// ~/.penguin/config.json is still read (read_config -> usePackages auto-installs its `packages`). Remove it only
// when it is the preset copy: every environment it names is a preset name.
let removeConfig = false
if (existsSync(CONFIG)) {
  try {
    const parsed = JSON.parse(readFileSync(CONFIG, 'utf8'))
    const names = Object.values(parsed).flatMap((section) => section?.environments ?? []).map((env) => env.name)
    removeConfig = names.length > 0 && names.every((name) => PRESET_CODES.has(code(name).toLowerCase()))
    report.push(removeConfig ? `preset copy ${CONFIG} (${names.length} environment entries)` : `kept ${CONFIG}: it names environments outside the preset`)
  } catch { report.push(`kept ${CONFIG}: not JSON`) }
}

if (!sql.length && !removeConfig) { console.log('Nothing from the preset is left. No change.'); process.exit(0) }
console.log(`${DRY ? 'Would remove' : 'Removing'}:\n${report.map((line) => `  - ${line}`).join('\n')}`)
if (kept.length) console.log(`\nKept (not preset names, no site; the new Penguin does not show environments without a site): ${kept.join(', ')}`)
console.log('\nUntouched: REST projects and environments, keychain credentials, Pulsar connections, request history.')
if (DRY) { console.log('\nDry run: nothing changed.'); process.exit(0) }

// 3. Back up every file this touches, then change it in one transaction.
const backup = join(DIR, 'backups', `reset-presets-${new Date().toISOString().replace(/[:.]/g, '-')}`)
mkdirSync(backup, { recursive: true })
for (const file of [DB, `${DB}-wal`, `${DB}-shm`, ...(removeConfig ? [CONFIG] : [])]) {
  if (existsSync(file)) copyFileSync(file, join(backup, basename(file)))
}
console.log(`\nBackup: ${backup}`)
if (sql.length) execFileSync(SQLITE, ['-bail', DB], { input: `BEGIN IMMEDIATE;\n${sql.join('\n')}\nCOMMIT;\n`, stdio: ['pipe', 'inherit', 'inherit'] })
if (removeConfig) unlinkSync(CONFIG)
console.log('Done. On next launch Settings › 站点与环境 is empty and there is no Jenkins address.')
console.log(`To undo: quit Penguin, delete ${DB}-wal and -shm, then copy the files in ${backup} back to ${DIR}.`)
