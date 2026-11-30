// End-to-end AI bridge latency: the real MCP server (packages/mcp/dist/index.js) over stdio -> the real Rust bridge
// (a test binary holding `ai_bridge::server` on a temp socket, see docs/upgrade/final/performance.md) -> a tool with
// local SQLite I/O. Everything runs under a temp HOME; nothing touches ~/.penguin.
//   node e2e/perf/mcp-bridge-perf.mjs <rust test binary> [out.json]
import { spawn, execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from 'esbuild'

const root = new URL('../..', import.meta.url).pathname
const [binary, outFile] = process.argv.slice(2)
const base = mkdtempSync(join(tmpdir(), 'pgperf-'))
const home = join(base, 'h')
const dir = join(home, '.penguin')
mkdirSync(dir, { recursive: true })
chmodSync(dir, 0o700)

const pct = (v) => {
  v.sort((a, b) => a - b)
  const p = (q) => +v[Math.round((v.length - 1) * q)].toFixed(3)
  return { n: v.length, p50: p(0.5), p95: p(0.95), p99: p(0.99), max: +v.at(-1).toFixed(3) }
}
const rss = (pid) => Number(execFileSync('ps', ['-o', 'rss=', '-p', String(pid)]).toString().trim())

const app = spawn(binary, ['--ignored', '--exact', '--nocapture', 'ai_bridge::tests::perf_measure::perf_hold_bridge'], {
  env: { ...process.env, HOME: home, PERF_BRIDGE_DIR: dir, PERF_HOLD_SECS: '240' }, stdio: ['ignore', 'pipe', 'pipe'],
})
let appLog = ''
app.stdout.on('data', (c) => { appLog += c })
app.stderr.on('data', (c) => { appLog += c })
const results = {}
try {
  for (let i = 0; i < 300 && !existsSync(join(dir, 'ready')); i++) await new Promise((r) => setTimeout(r, 100))
  if (!existsSync(join(dir, 'ready'))) throw new Error(`bridge did not start: ${appLog.slice(-500)}`)
  writeFileSync(join(dir, 'gate-state.json'), JSON.stringify({ version: 1, phase: 'open', open: true, overrideUntil: null, updatedAt: Date.now(), ranges: ['197.18.0.0/15'], targets: ['a.b:80'] }), { mode: 0o600 })
  results.appRssKbIdle = rss(app.pid)

  // 1. The MCP side's client (one connection per request, as packages/mcp does).
  const entry = 'export * from "./bridge-client.ts";'
  const out = await build({ stdin: { contents: entry, resolveDir: join(root, 'packages/mcp/src'), loader: 'ts' }, bundle: true, platform: 'node', format: 'esm', write: false, logLevel: 'silent' })
  const client = await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`)
  for (let i = 0; i < 200; i++) await client.bridgeEcho({ x: 1 }, { dir })
  let v = []
  for (let i = 0; i < 3000; i++) { const t = performance.now(); await client.bridgeEcho({ x: 1 }, { dir }); v.push(performance.now() - t) }
  results.nodeClientEcho = pct(v)
  v = []
  for (let i = 0; i < 500; i++) { const t = performance.now(); await client.bridgeCall('client_history_list', { limit: 50 }, { dir, reason: 'perf' }); v.push(performance.now() - t) }
  results.nodeClientHistoryList50 = pct(v)

  // 2. The real MCP server over stdio.
  const started = performance.now()
  const mcp = spawn(process.execPath, [join(root, 'packages/mcp/dist/index.js')], { env: { ...process.env, PENGUIN_BRIDGE_DIR: dir, HOME: home }, stdio: ['pipe', 'pipe', 'pipe'] })
  let buffer = ''
  const waiting = new Map()
  mcp.stdout.setEncoding('utf8')
  mcp.stdout.on('data', (chunk) => {
    buffer += chunk
    let i
    while ((i = buffer.indexOf('\n')) >= 0) { const msg = JSON.parse(buffer.slice(0, i)); buffer = buffer.slice(i + 1); waiting.get(msg.id)?.(msg) }
  })
  let id = 0
  const request = (method, params) => new Promise((resolve) => { const n = ++id; waiting.set(n, resolve); mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: n, method, params })}\n`) })
  await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'perf', version: '1.0' } })
  results.mcpStartToInitializeMs = +(performance.now() - started).toFixed(1)
  mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)
  let t = performance.now()
  const list = await request('tools/list', {})
  results.mcpToolsList = { ms: +(performance.now() - t).toFixed(1), tools: list.result.tools.length }
  const call = async (name, args) => { const t = performance.now(); const r = await request('tools/call', { name, arguments: args }); if (r.result?.isError) throw new Error(`${name}: ${r.result.content[0].text.slice(0, 300)}`); return performance.now() - t }
  for (let i = 0; i < 50; i++) await call('client_history_list', { limit: 50, reason: 'perf' })
  v = []
  for (let i = 0; i < 500; i++) v.push(await call('client_history_list', { limit: 50, reason: 'perf' }))
  results.mcpClientHistoryList50 = pct(v)
  v = []
  for (let i = 0; i < 200; i++) v.push(await call('client_history_list', { limit: 500, reason: 'perf' }))
  results.mcpClientHistoryList500 = pct(v)
  v = []
  for (let i = 0; i < 300; i++) v.push(await call('ai_permissions_read', {}))
  results.mcpAiPermissionsRead = pct(v)
  v = []
  for (let i = 0; i < 300; i++) v.push(await call('list_packages', {}))
  results.mcpListPackagesLocalFs = pct(v)
  results.mcpRssKb = rss(mcp.pid)
  results.appRssKbAfter = rss(app.pid)
  mcp.kill()
} finally {
  app.kill()
  rmSync(base, { recursive: true, force: true })
}
console.log(JSON.stringify(results, null, 2))
if (outFile) writeFileSync(outFile, `${JSON.stringify(results, null, 2)}\n`)
