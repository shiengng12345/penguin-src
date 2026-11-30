#!/usr/bin/env node
// Focus guard for every packaged run: the owner works on this Mac while it runs, so the test app must never come to
// the front. Records the frontmost app before the app starts, then every second. If the frontmost app ever becomes
// the test app, it kills the test app at once and leaves STOP_FILE, which makes run.mjs refuse every later packaged
// run until a person removes it. Any other change of the frontmost app is logged (the owner switching apps).
//   node e2e/packaged/focus-guard.mjs <evidence dir> <pid to follow>   (run.mjs starts it; it exits with that pid)
import { execFileSync } from 'node:child_process'
import { appendFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const STOP_FILE = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src-tauri', 'target', 'packaged-e2e', 'FOCUS-VIOLATION')
const TEST_APP = 'com.pengvi.packaged-e2e'

const frontmost = () => {
  const ask = (what) => execFileSync('osascript', ['-e', `tell application "System Events" to get ${what} of first application process whose frontmost is true`], { encoding: 'utf8', timeout: 5_000 }).trim()
  try { return { name: ask('name'), bundle: ask('bundle identifier') } } catch (error) { return { error: String(error).split('\n')[0] } }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [out, followPid] = process.argv.slice(2)
  const log = (entry) => appendFileSync(join(out, 'focus-guard.jsonl'), JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n')
  const baseline = frontmost()
  log({ baseline })
  let last = JSON.stringify(baseline)
  let checks = 0
  const tick = () => {
    try { process.kill(Number(followPid), 0) } catch { log({ end: 'run finished', checks }); process.exit(0) }
    const now = frontmost()
    checks += 1
    if (now.bundle === TEST_APP) {
      try { execFileSync('pkill', ['-f', 'Penguin E2E.app/Contents/MacOS']) } catch { /* already gone */ }
      writeFileSync(STOP_FILE, JSON.stringify({ at: new Date().toISOString(), baseline, frontmost: now }) + '\n')
      log({ VIOLATION: 'the test app became frontmost; killed it, packaged runs stopped', frontmost: now, checks })
      process.exit(3)
    }
    if (JSON.stringify(now) !== last) { log({ changed: now, checks }); last = JSON.stringify(now) } else log({ check: checks, frontmost: now.bundle ?? now.error })
  }
  setInterval(tick, 1000)
}
