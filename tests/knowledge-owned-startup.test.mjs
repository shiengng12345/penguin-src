import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { KnowledgeStore } from '../packages/knowledge-core/dist/index.js';
import { startWatcher } from '../packages/knowledge-indexer/dist/index.js';
import { parseWorkspaceRoots, assertWorkspacePath } from '../packages/knowledge-core/dist/workspace-scope.js';
import { runtimeConcurrencyTests } from './helpers/owned-runtime-concurrency.mjs';

test('owned runtime legitimate creator concurrency', runtimeConcurrencyTests);

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'penguin-owned-full-startup-')));
  chmodSync(root, 0o700);
  const home = join(root, 'home'); mkdirSync(home, { mode: 0o700 });
  const repo = join(home, 'repos', 'allowed'); mkdirSync(repo, { recursive: true, mode: 0o700 });
  const identity = path => { const s = lstatSync(path, { bigint: true }); return { dev: String(s.dev), ino: String(s.ino), uid: String(s.uid) }; };
  const env = { PENGUIN_KNOWLEDGE_OWNED_MODE: '1', PENGUIN_KNOWLEDGE_OWNED_CONTEXT: JSON.stringify({ version: 1, root, home, rootIdentity: identity(root), homeIdentity: identity(home), repositoryRoots: [repo] }) };
  const before = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]])); Object.assign(process.env, env);
  return { root, home, repo, cleanup() { for (const [k, v] of Object.entries(before)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } rmSync(root, { recursive: true }); } };
}
test('owned workspace selection cannot inherit a missing or empty allowlist as cwd', () => {
  const f = fixture(); try {
    assert.throws(() => parseWorkspaceRoots(undefined, f.repo), /OWNED|WORKSPACE_SCOPE/);
    assert.deepEqual(parseWorkspaceRoots('', f.repo), []);
  } finally { f.cleanup(); }
});
test('owned workspace refuses a supplied external root even when explicitly listed', () => {
  const f = fixture(); try { assert.throws(() => parseWorkspaceRoots(f.root, f.repo), /OWNED|WORKSPACE_SCOPE/); } finally { f.cleanup(); }
});
test('owned workspace accepts its explicit repository but refuses aliases and traversal trees', () => {
  const f = fixture(); try {
    const roots = parseWorkspaceRoots(f.repo, f.home); assert.deepEqual(roots, [f.repo]);
    assert.equal(assertWorkspacePath(f.repo, roots), f.repo);
    symlinkSync(f.repo, join(f.home, 'alias'));
    assert.throws(() => assertWorkspacePath(join(f.home, 'alias'), roots), /OWNED|WORKSPACE_SCOPE/);
    writeFileSync(join(f.root, 'protected'), 'synthetic-canary', { mode: 0o600 });
    symlinkSync(join(f.root, 'protected'), join(f.repo, 'outside.ts'));
    assert.throws(() => assertWorkspacePath(f.repo, roots), /OWNED|WORKSPACE_SCOPE/);
  } finally { f.cleanup(); }
});

for (const route of ['gitdir', 'include', 'alternates']) test(`owned repository rejects Git ${route} indirection before indexing`, () => {
  const f = fixture(); try {
    if (route === 'gitdir') writeFileSync(join(f.repo, '.git'), `gitdir: ${f.root}/outside-git\n`, { mode: 0o600 });
    else {
      mkdirSync(join(f.repo, '.git'), { mode: 0o700 });
      if (route === 'include') writeFileSync(join(f.repo, '.git/config'), `[include]\npath = ${f.root}/protected\n`, { mode: 0o600 });
      else { mkdirSync(join(f.repo, '.git/objects/info'), { recursive: true, mode: 0o700 }); writeFileSync(join(f.repo, '.git/objects/info/alternates'), `${f.root}/outside-objects\n`, { mode: 0o600 }); }
    }
    assert.throws(() => assertWorkspacePath(f.repo, [f.repo]), /WORKSPACE_SCOPE_DENIED/);
  } finally { f.cleanup(); }
});

test('owned watcher stopping queued native file mutation drains idle and prevents indexing', async () => {
  const f = fixture(); let store, watcher;
  try {
    const directory = join(f.home, '.penguin', 'knowledge'); mkdirSync(directory, { recursive: true, mode: 0o700 });
    store = KnowledgeStore.open({ dbPath: join(directory, 'knowledge.db'), ledgerPath: join(directory, 'ledger.jsonl') });
    watcher = startWatcher({ store, rootPath: f.repo, debounceMs: 1000 });
    for (let n = 0; n < 100 && !watcher.status().watching; n++) await delay(20);
    assert.equal(watcher.status().watching, true);
    writeFileSync(join(f.repo, 'changed.ts'), 'export function privateFixtureChange() { return 1; }', { mode: 0o600 });
    for (let n = 0; n < 100 && watcher.status().queued === 0; n++) await delay(20);
    assert.equal(watcher.status().queued, 1);
    const idle = watcher.whenIdle(); await watcher.stop();
    assert.equal(watcher.status().queued, 0);
    assert.equal(await Promise.race([idle.then(() => 'drained'), delay(100).then(() => 'stuck')]), 'drained');
    assert.equal(watcher.status().runs, 0);
  } finally { await watcher?.stop(); store?.close(); f.cleanup(); }
});

test('owned native watcher indexes a changed private repository and rejects a later external alias', async () => {
  const f = fixture(); let store, watcher;
  try {
    const directory = join(f.home, '.penguin', 'knowledge'); mkdirSync(directory, { recursive: true, mode: 0o700 });
    store = KnowledgeStore.open({ dbPath: join(directory, 'knowledge.db'), ledgerPath: join(directory, 'ledger.jsonl') });
    const reports = [];
    watcher = startWatcher({ store, rootPath: f.repo, debounceMs: 60, onRun: report => reports.push(report) });
    for (let n = 0; n < 100 && !watcher.status().watching; n++) await delay(20);
    assert.equal(watcher.status().watching, true);
    writeFileSync(join(f.repo, 'changed.ts'), 'export function ownedIncrementalSymbol() { return 42; }', { mode: 0o600 });
    for (let n = 0; n < 250 && reports.length === 0; n++) await delay(20);
    assert.equal(reports.length, 1, watcher.status().lastError);
    assert.ok(store.resolveIdentity(`${reports[0].repoId}::changed.ts::ownedIncrementalSymbol`));
    writeFileSync(join(f.root, 'protected.ts'), 'export function neverReadOutside() {}', { mode: 0o600 });
    symlinkSync(join(f.root, 'protected.ts'), join(f.repo, 'outside.ts'));
    writeFileSync(join(f.repo, 'changed.ts'), 'export function triggerRecheck() {}', { mode: 0o600 });
    for (let n = 0; n < 100 && !watcher.status().lastError; n++) await delay(20);
    assert.match(watcher.status().lastError ?? '', /WORKSPACE_SCOPE_DENIED/);
    assert.equal(reports.length, 1);
    await watcher.stop(); assert.equal(watcher.status().watching, false);
  } finally { await watcher?.stop(); store?.close(); f.cleanup(); }
});
