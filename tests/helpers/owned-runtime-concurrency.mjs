import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

// Scheduling adapter only. Every observation and mutation still uses the real
// filesystem. No fake ENOENT/EEXIST/stat result is supplied to production code.
const hook = `import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
const lstat=fs.lstatSync, list=fs.readdirSync; let stopped=false;
function pause(kind,path){if(stopped||String(path)!==process.env.OWNED_RACE_PATH||kind!==process.env.OWNED_RACE_KIND)return;stopped=true;fs.writeSync(2,'OWNED_RACE_WINDOW '+kind+'\\n');const b=Buffer.alloc(1);if(fs.readSync(3,b,0,1,null)!==1||b[0]!==67)throw Error('bad race handshake');}
fs.lstatSync=function(path,...args){try{return lstat(path,...args)}catch(e){if(e.code==='ENOENT')pause('missing',path);throw e}};
fs.readdirSync=function(path,...args){const actual=list(path,...args);pause('listed',path);return actual};syncBuiltinESMExports();`;

function copyPrivate(source, target) {
  const st = fs.lstatSync(source);
  assert.equal(st.isSymbolicLink(), false, `fixture asset alias: ${source}`);
  if (st.isDirectory()) { fs.mkdirSync(target, { recursive: true, mode: 0o700 }); for (const name of fs.readdirSync(source)) copyPrivate(join(source, name), join(target, name)); }
  else { assert(st.isFile()); fs.copyFileSync(source, target); fs.chmodSync(target, st.mode & 0o111 ? 0o700 : 0o600); }
}

class OwnedChild {
  constructor(node, args, env) {
    this.child = spawn(node, args, { env, stdio: ['pipe', 'pipe', 'pipe', 'pipe'] });
    this.stdout = ''; this.stderr = ''; this.listeners = new Set();
    this.child.stdout.on('data', b => { this.stdout += b; this.notify(); });
    this.child.stderr.on('data', b => { this.stderr += b; this.notify(); });
    this.closed = new Promise(resolve => this.child.once('close', (code, signal) => { this.result = { code, signal }; this.notify(); resolve(this.result); }));
    this.child.once('error', error => { this.error = error; this.notify(); });
  }
  notify() { for (const notify of this.listeners) notify(); }
  async until(predicate) {
    return new Promise((resolve, reject) => {
      const finish = (error, value) => { clearTimeout(timer); this.listeners.delete(check); error ? reject(error) : resolve(value); };
      const check = () => { const value = predicate(); if (value) finish(null, value); else if (this.result || this.error) finish(new Error(`owned child exited: ${JSON.stringify(this.result)} ${this.error ?? ''}\n${this.stderr}`)); };
      const timer = setTimeout(() => finish(new Error(`owned child deadline\n${this.stderr}`)), 15000);
      this.listeners.add(check); check();
    });
  }
  async window() { await this.until(() => this.stderr.includes('OWNED_RACE_WINDOW')); }
  resume() { this.child.stdio[3].write('C'); }
  async rpc(id, method, params) {
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    return this.until(() => this.stdout.split('\n').filter(Boolean).map(line => { try { return JSON.parse(line); } catch { return null; } }).find(frame => frame?.id === id));
  }
  async health() {
    const hello = await this.rpc(1, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'owned-race-fixture', version: '1' } }); assert(hello.result, JSON.stringify(hello));
    this.child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    const health = await this.rpc(2, 'tools/call', { name: 'mcp_health', arguments: {} }); assert(health.result && !health.result.isError, JSON.stringify(health));
  }
  async stop() {
    if (!this.result) this.child.kill('SIGTERM');
    const timer = setTimeout(() => { if (!this.result) this.child.kill('SIGKILL'); }, 2000);
    try { await this.closed; } finally { clearTimeout(timer); }
    console.error(`OWNED_RUNTIME_CHILD pid=${this.child.pid} reaped=true code=${this.result.code} signal=${this.result.signal}`);
  }
}

export async function runtimeConcurrencyTests(t) {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'penguin-owned-runtime-race-'))); fs.chmodSync(root, 0o700);
  const home = join(root, 'home'); fs.mkdirSync(home, { mode: 0o700 });
  const runtimes = join(home, '.penguin/runtimes'), generation = join(runtimes, 'race-build');
  fs.mkdirSync(generation, { recursive: true, mode: 0o700 });
  const repo = resolve(new URL('../..', import.meta.url).pathname);
  const children = [];
  try {
    copyPrivate(join(repo, 'packages/knowledge-cli/bundle'), generation);
    copyPrivate(join(repo, 'packages/mcp/bundle'), join(generation, 'mcp'));
    const manifest = { schemaVersion: 1, ready: true, buildId: 'race-build', appVersion: 'owned-race', capabilityHash: 'a'.repeat(64), contractSchemaVersion: 18, contractVersion: '2', modelHash: 'b'.repeat(64), nodePath: 'node', cliEntry: 'penguin.mjs', mcpEntry: 'mcp/dist/index.js', wasmPath: 'wasm' };
    for (const path of [join(generation, 'manifest.json'), join(runtimes, 'manifest.json')]) fs.writeFileSync(path, JSON.stringify(manifest), { mode: 0o600 });
    fs.writeFileSync(join(generation, '.ready'), 'race-build', { mode: 0o600 }); fs.symlinkSync('race-build', join(runtimes, 'current'));
    const preload = join(root, 'schedule.mjs'); fs.writeFileSync(preload, hook, { mode: 0o600 });
    const identity = path => { const s = fs.lstatSync(path, { bigint: true }); return { dev: String(s.dev), ino: String(s.ino), uid: String(s.uid) }; };
    for (const path of ['tmp', 'config', 'cache', 'data']) fs.mkdirSync(join(home, path), { mode: 0o700 });
    const env = { PATH: '/usr/bin:/bin', HOME: home, ZDOTDIR: home, TMPDIR: join(home, 'tmp'), XDG_CONFIG_HOME: join(home, 'config'), XDG_CACHE_HOME: join(home, 'cache'), XDG_DATA_HOME: join(home, 'data'), LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8', PENGUIN_RUNTIME_ROOT: runtimes, PENGUIN_KNOWLEDGE_OWNED_MODE: '1', PENGUIN_KNOWLEDGE_OWNED_CONTEXT: JSON.stringify({ version: 1, root, home, rootIdentity: identity(root), homeIdentity: identity(home), repositoryRoots: [] }), PENGUIN_KNOWLEDGE_ALLOWED_ROOTS: '', PENGUIN_MCP_WORKSPACE_ROOTS: '' };
    const leases = join(generation, '.leases');
    const launch = (entry, raceKind, racePath, args = []) => {
      const child = new OwnedChild(join(generation, 'node'), [...(raceKind ? ['--import', pathToFileURL(preload).href] : []), entry, ...args], { ...env, ...(raceKind ? { OWNED_RACE_KIND: raceKind, OWNED_RACE_PATH: racePath } : {}) }); children.push(child); return child;
    };
    await t.test('two actual MCP creators observing missing .leases both initialize and release', async () => {
      fs.rmSync(leases, { recursive: true, force: true });
      const a = launch(join(generation, 'mcp/dist/index.js'), 'missing', leases);
      const b = launch(join(generation, 'mcp/dist/index.js'), 'missing', leases);
      try {
        await Promise.all([a.window(), b.window()]);
        a.resume(); await a.health(); b.resume(); await b.health();
        for (const c of [a, b]) assert(fs.existsSync(join(leases, `${c.child.pid}.lease`)));
      } finally { await a.stop(); await b.stop(); }
      assert.deepEqual(fs.readdirSync(leases), []);
    });
    for (const kind of ['cli', 'mcp']) await t.test(`actual ${kind} launcher survives peer lease release after enumeration`, async () => {
      const creator = launch(join(generation, 'mcp/dist/index.js')); let next;
      try {
        await creator.health(); const lease = join(leases, `${creator.child.pid}.lease`); assert(fs.existsSync(lease));
        next = launch(join(repo, `scripts/knowledge-${kind}-launcher.mjs`), 'listed', leases, kind === 'cli' ? ['capabilities', '--json'] : []);
        await next.window(); await creator.stop(); assert.equal(fs.existsSync(lease), false); next.resume();
        if (kind === 'mcp') await next.health();
        else { const result = await next.closed; assert.equal(result.code, 0, next.stderr); assert(JSON.parse(next.stdout).capabilityHash); }
      } finally { await creator.stop(); if (next) await next.stop(); }
      assert.deepEqual(fs.readdirSync(leases), []);
    });
    for (const attack of ['symlink', 'hardlink', 'public-mode', 'unexpected-name', 'directory']) await t.test(`both launchers reject extant unsafe lease ${attack}`, async () => {
      fs.mkdirSync(leases, { recursive: true, mode: 0o700 });
      const canary = join(root, 'canary'); fs.writeFileSync(canary, 'private canary', { mode: 0o600 });
      const leaf = join(leases, attack === 'unexpected-name' ? 'unexpected' : '999999999.lease');
      if (attack === 'symlink') fs.symlinkSync(canary, leaf);
      else if (attack === 'hardlink') fs.linkSync(canary, leaf);
      else if (attack === 'directory') fs.mkdirSync(leaf, { mode: 0o700 });
      else { fs.writeFileSync(leaf, 'lease', { mode: 0o600 }); if (attack === 'public-mode') fs.chmodSync(leaf, 0o644); }
      const before = fs.lstatSync(canary, { bigint: true });
      try {
        for (const kind of ['cli', 'mcp']) {
          const child = launch(join(repo, `scripts/knowledge-${kind}-launcher.mjs`), undefined, undefined, ['--version']);
          const result = await child.closed; assert.notEqual(result.code, 0, `${kind} accepted ${attack}`); await child.stop();
        }
        const after = fs.lstatSync(canary, { bigint: true });
        for (const key of ['dev', 'ino', 'nlink', 'mode', 'size', 'mtimeNs', 'ctimeNs']) assert.equal(after[key], before[key]);
        assert.equal(fs.readFileSync(canary, 'utf8'), 'private canary');
      } finally { fs.rmSync(leaf, { recursive: true }); fs.unlinkSync(canary); }
    });
    for (const asset of ['penguin.mjs', 'mcp/dist/index.js', 'manifest.json', '.ready', 'node']) await t.test(`both launchers reject missing immutable ${asset}`, async () => {
      const file = join(generation, asset), saved = join(root, 'saved-asset'); fs.renameSync(file, saved);
      try {
        for (const kind of ['cli', 'mcp']) {
          if ((kind === 'cli' && asset === 'mcp/dist/index.js') || (kind === 'mcp' && asset === 'penguin.mjs')) continue;
          // The outer executable remains the same trusted bundled Node22;
          // missing generation/node must reach the actual launcher validator.
          const child = new OwnedChild(join(repo, 'packages/knowledge-cli/bundle/node'), [join(repo, `scripts/knowledge-${kind}-launcher.mjs`), '--version'], env); children.push(child);
          const result = await child.closed; assert.notEqual(result.code, 0, `${kind} accepted missing ${asset}`); await child.stop();
        }
      } finally { fs.renameSync(saved, file); }
    });
  } finally {
    for (const child of children) if (!child.result) await child.stop();
    fs.rmSync(root, { recursive: true }); assert.equal(fs.existsSync(root), false);
  }
}
