import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chmodSync, constants, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { execFileSync, spawn } from 'node:child_process';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { KnowledgeStore, Ledger, eventChecksum, readLedgerFile, openDatabase, schemaMigrationBackupPath } from '../packages/knowledge-core/dist/index.js';
import { recreateCurrentSchemaObjects } from '../packages/knowledge-core/dist/schema.js';
import { OwnedStorage } from '../packages/knowledge-core/dist/owned-storage.js';
import { QueryWorkerPool } from '../packages/knowledge-cli/dist/query-server.js';

const MODE = 'PENGUIN_KNOWLEDGE_OWNED_MODE', CONTEXT = 'PENGUIN_KNOWLEDGE_OWNED_CONTEXT';
console.log(JSON.stringify({ event: 'owned_storage_test_process', pid: process.pid, uid: process.getuid(), executable: process.execPath }));
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'penguin-owned-storage-')));
  chmodSync(root, 0o700);
  const rootIdentity = lstatSync(root, { bigint: true });
  const home = join(root, 'home'); mkdirSync(home, { mode: 0o700 });
  const directory = join(home, '.penguin', 'knowledge'); mkdirSync(directory, { recursive: true, mode: 0o700 });
  const identity = path => { const s = lstatSync(path, { bigint: true }); return { dev: String(s.dev), ino: String(s.ino), uid: String(s.uid) }; };
  const context = JSON.stringify({ version: 1, root, home, rootIdentity: identity(root), homeIdentity: identity(home) });
  const previous = [process.env[MODE], process.env[CONTEXT]];
  process.env[MODE] = '1'; process.env[CONTEXT] = context;
  const paths = { dbPath: join(directory, 'knowledge.db'), ledgerPath: join(directory, 'ledger.jsonl') };
  return { root, home, directory, paths, context, cleanup() {
    for (const [key, value] of [[MODE, previous[0]], [CONTEXT, previous[1]]]) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    const current = lstatSync(root, { bigint: true });
    assert.ok(current.isDirectory() && current.ino === rootIdentity.ino && current.dev === rootIdentity.dev);
    rmSync(root, { recursive: true });
  } };
}
const input = { type: 'node_alias_added', origin: 'system', method: 'EXTRACTED', actor: { type: 'system', id: 'synthetic' }, target: { node_id: 'synthetic-node' }, payload: { alias_key: 'synthetic:alias', alias_type: 'qualified_name', reason: 'test' } };
function rejected(run) { assert.throws(run, /OWNED_STORAGE/); }

test('owned mode rejects outside DB before any SQLite open', () => {
  const f = fixture();
  try { const outside = join(f.root, 'canary.db'); writeFileSync(outside, 'synthetic-canary', { mode: 0o600 }); rejected(() => KnowledgeStore.open({ ...f.paths, dbPath: outside })); assert.equal(readFileSync(outside, 'utf8'), 'synthetic-canary'); }
  finally { f.cleanup(); }
});
test('owned mode rejects a valid outside ledger alias before reading or replaying it', () => {
  const f = fixture();
  try {
    delete process.env[MODE]; delete process.env[CONTEXT];
    const outside = join(f.root, 'canary-ledger'); Ledger.open(outside).ledger.append(input); const before = readFileSync(outside);
    process.env[MODE] = '1'; process.env[CONTEXT] = f.context;
    symlinkSync(outside, f.paths.ledgerPath);
    rejected(() => KnowledgeStore.open(f.paths)); assert.deepEqual(readFileSync(outside), before);
  } finally { f.cleanup(); }
});
for (const bad of ['missing', 'malformed', 'context-alone', 'invalid-marker']) test(`owned context ${bad} fails closed`, () => {
  const f = fixture(); try {
    if (bad === 'missing') delete process.env[CONTEXT];
    if (bad === 'malformed') process.env[CONTEXT] = '{}';
    if (bad === 'context-alone') delete process.env[MODE];
    if (bad === 'invalid-marker') process.env[MODE] = '0';
    rejected(() => KnowledgeStore.open(f.paths));
  } finally { f.cleanup(); }
});
for (const bad of ['version', 'root-identity', 'home-identity', 'owner', 'home-outside']) test(`owned context ${bad} fails before mkdir`, () => {
  const f = fixture(); try {
    rmSync(join(f.home, '.penguin'), { recursive: true }); const context = JSON.parse(f.context);
    if (bad === 'version') context.version = 2;
    if (bad === 'root-identity') context.rootIdentity.ino = '0';
    if (bad === 'home-identity') context.homeIdentity.ino = '0';
    if (bad === 'owner') context.rootIdentity.uid = String(process.getuid() + 1);
    if (bad === 'home-outside') context.home = f.root;
    process.env[CONTEXT] = JSON.stringify(context); rejected(() => KnowledgeStore.open(f.paths)); assert.equal(existsSync(join(f.home, '.penguin')), false);
  } finally { f.cleanup(); }
});
for (const leaf of ['knowledge.db', 'knowledge.db-wal', 'knowledge.db-shm', 'knowledge.db-journal', 'ledger.jsonl', 'ledger.jsonl.lock', 'ledger.jsonl.corrupt']) {
  for (const kind of ['symlink', 'hardlink', 'directory', 'public']) test(`owned ${leaf} rejects ${kind}`, () => {
    const f = fixture(); try {
      const canary = join(f.root, 'canary'); writeFileSync(canary, 'owned-canary', { mode: 0o600 });
      const path = join(f.directory, leaf);
      if (kind === 'symlink') symlinkSync(canary, path);
      if (kind === 'hardlink') linkSync(canary, path);
      if (kind === 'directory') mkdirSync(path, { mode: 0o700 });
      if (kind === 'public') { writeFileSync(path, '', { mode: 0o600 }); chmodSync(path, 0o644); }
      rejected(() => KnowledgeStore.open(f.paths)); assert.equal(readFileSync(canary, 'utf8'), 'owned-canary');
    } finally { f.cleanup(); }
  });
}
test('fresh schema18 and current schema18 replay an ahead ledger while allowSchemaMutation=false', () => {
  const f = fixture(); try {
    let store = KnowledgeStore.open(f.paths); assert.equal(store.db.prepare("SELECT value FROM meta WHERE key='schema_version'").get().value, '18'); store.close();
    Ledger.open(f.paths.ledgerPath).ledger.append(input);
    store = KnowledgeStore.open({ ...f.paths, allowSchemaMutation: false });
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM events').get().n, 1);
    store.recordKnowledge({ ...input, payload: { ...input.payload, alias_key: 'synthetic:second' } }); store.close();
    assert.equal(readLedgerFile(f.paths.ledgerPath).events.length, 2);
    for (const path of [f.paths.dbPath, f.paths.ledgerPath]) assert.equal(lstatSync(path).mode & 0o777, 0o600);
  } finally { f.cleanup(); }
});
test('owned append repairs corrupt tail using safe private archive and releases lock', () => {
  const f = fixture(); try {
    const store = KnowledgeStore.open(f.paths); store.recordKnowledge(input); store.close();
    writeFileSync(f.paths.ledgerPath, readFileSync(f.paths.ledgerPath, 'utf8') + 'partial-json');
    Ledger.open(f.paths.ledgerPath).ledger.append(input);
    assert.equal(readLedgerFile(f.paths.ledgerPath).events.length, 2);
    assert.ok(readFileSync(f.paths.ledgerPath + '.corrupt', 'utf8').includes('partial-json'));
  } finally { f.cleanup(); }
});

for (const parent of ['home', '.penguin', 'knowledge']) test(`owned parent ${parent} alias is rejected without outside mkdir`, () => {
  const f = fixture(); try {
    const path = parent === 'home' ? f.home : parent === '.penguin' ? join(f.home, parent) : f.directory;
    const saved = path + '-saved', outside = join(f.root, 'outside-parent'); mkdirSync(outside, { mode: 0o700 });
    renameSync(path, saved); symlinkSync(outside, path);
    rejected(() => KnowledgeStore.open(f.paths)); assert.equal(existsSync(join(outside, 'knowledge.db')), false); assert.equal(existsSync(join(outside, '.penguin')), false);
  } finally { f.cleanup(); }
});
for (const pathSelector of ['root', 'home', 'directory']) test(`owned ${pathSelector} rejects public permissions`, () => {
  const f = fixture(); try { chmodSync(f[pathSelector], 0o755); rejected(() => KnowledgeStore.open(f.paths)); }
  finally { chmodSync(f[pathSelector], 0o700); f.cleanup(); }
});
for (const leaf of ['knowledge.db', 'knowledge.db-wal', 'knowledge.db-shm', 'knowledge.db-journal', 'ledger.jsonl', 'ledger.jsonl.lock', 'ledger.jsonl.corrupt']) test(`owned ${leaf} rejects FIFO without blocking`, () => {
  const f = fixture(); try { execFileSync('rtk', ['proxy', '/usr/bin/mkfifo', join(f.directory, leaf)]); rejected(() => KnowledgeStore.open(f.paths)); }
  finally { f.cleanup(); }
});
test('raw aliased DB spelling fails before creating knowledge parents', () => {
  const f = fixture(); try {
    rmSync(join(f.home, '.penguin'), { recursive: true });
    rejected(() => KnowledgeStore.open({ ...f.paths, dbPath: f.paths.dbPath.replace('/knowledge/', '/knowledge/../knowledge/') }));
    assert.equal(existsSync(join(f.home, '.penguin')), false);
  } finally { f.cleanup(); }
});
test('held leaf and lock identities reject replaced files and preserve the replacement', () => {
  const f = fixture(); let guard;
  try {
    guard = OwnedStorage.fromEnvironment(f.paths);
    writeFileSync(f.paths.ledgerPath, 'first', { mode: 0o600 }); assert.equal(guard.read(f.paths.ledgerPath), 'first');
    renameSync(f.paths.ledgerPath, f.paths.ledgerPath + '.saved'); writeFileSync(f.paths.ledgerPath, 'replacement', { mode: 0o600 });
    rejected(() => guard.read(f.paths.ledgerPath)); assert.equal(readFileSync(f.paths.ledgerPath, 'utf8'), 'replacement');
    const path = f.paths.ledgerPath + '.lock'; writeFileSync(path, '', { mode: 0o600 }); const before = guard.fileIdentity(path);
    renameSync(path, path + '.saved'); writeFileSync(path, 'replacement-lock', { mode: 0o600 });
    rejected(() => guard.unlinkBound(path, before)); assert.equal(readFileSync(path, 'utf8'), 'replacement-lock');
  } finally { guard?.close(); f.cleanup(); }
});
test('stale owned lock is reaped and append remains sequential', () => {
  const f = fixture(); try {
    writeFileSync(f.paths.ledgerPath + '.lock', '', { mode: 0o600 }); utimesSync(f.paths.ledgerPath + '.lock', new Date(0), new Date(0));
    assert.equal(Ledger.open(f.paths.ledgerPath).ledger.append(input).seq, 1);
    assert.equal(existsSync(f.paths.ledgerPath + '.lock'), false);
  } finally { f.cleanup(); }
});
test('append release rejects an actual replacement lock without unlinking it or leaking descriptors', () => {
  const f = fixture(); try {
    const path = f.paths.ledgerPath + '.lock';
    rejected(() => Ledger.open(f.paths.ledgerPath).ledger.append(input, () => {
      renameSync(path, path + '.original'); writeFileSync(path, 'replacement-lock', { mode: 0o600 }); return new Date().toISOString();
    }));
    assert.equal(readFileSync(path, 'utf8'), 'replacement-lock'); assert.equal(heldFixtureDescriptors(f), 0);
  } finally { f.cleanup(); }
});
// Callback-controlled lock loss is a checkable window before persistence,
// not the remaining final-check-to-syscall race. Verify bytes, not only errors.
for (const corrupt of [false, true]) for (const callback of ['now', 'payload-toJSON', 'final-toJSON']) for (const loss of ['disappear', 'replace', 'competing']) {
  test(`owned append prevents mutation after ${callback} lock ${loss}${corrupt ? ' with corrupt tail' : ''}`, () => {
    const f = fixture(); try {
      const ledger = Ledger.open(f.paths.ledgerPath).ledger; ledger.append(input);
      if (corrupt) writeFileSync(f.paths.ledgerPath, readFileSync(f.paths.ledgerPath, 'utf8') + 'partial-json');
      const lockPath = f.paths.ledgerPath + '.lock'; let expectedLedger, expectedArchive, changed = false;
      function loseLock() {
        assert.equal(changed, false); changed = true;
        renameSync(lockPath, lockPath + '.original');
        if (loss === 'competing') {
          const inner = Ledger.open(f.paths.ledgerPath).ledger.append({ ...input, payload: { ...input.payload, alias_key: 'synthetic:inner' } });
          assert.equal(inner.seq, 2);
        }
        if (loss === 'replace') writeFileSync(lockPath, 'replacement-lock', { mode: 0o600 });
        expectedLedger = readFileSync(f.paths.ledgerPath);
        expectedArchive = existsSync(f.paths.ledgerPath + '.corrupt') ? readFileSync(f.paths.ledgerPath + '.corrupt') : null;
      }
      const timestamp = '2026-10-11T12:00:00.000Z';
      let eventInput = input, now = () => timestamp;
      if (callback === 'now') now = () => { loseLock(); return timestamp; };
      if (callback === 'payload-toJSON') eventInput = { ...input, payload: { toJSON() { loseLock(); return input.payload; } } };
      // ts remains outside normalized fields; its toJSON runs in the final
      // disk serialization, after checksum construction, on the old path.
      if (callback === 'final-toJSON') now = () => ({ toJSON() { loseLock(); return timestamp; } });
      rejected(() => ledger.append(eventInput, now));
      assert.equal(changed, true); assert.deepEqual(readFileSync(f.paths.ledgerPath), expectedLedger);
      assert.deepEqual(existsSync(f.paths.ledgerPath + '.corrupt') ? readFileSync(f.paths.ledgerPath + '.corrupt') : null, expectedArchive);
      if (corrupt && loss !== 'competing') { assert.ok(expectedLedger.toString().endsWith('partial-json')); assert.equal(expectedArchive, null); }
      if (loss === 'replace') assert.equal(readFileSync(lockPath, 'utf8'), 'replacement-lock'); else assert.equal(existsSync(lockPath), false);
      const read = readLedgerFile(f.paths.ledgerPath);
      assert.deepEqual(read.events.map(event => event.seq), loss === 'competing' ? [1, 2] : [1]);
      if (!corrupt || loss === 'competing') assert.equal(read.truncatedAtLine, null);
      else assert.equal(read.truncatedAtLine, 2);
      assert.equal(heldFixtureDescriptors(f), 0);
    } finally { f.cleanup(); }
  });
}
for (const boundary of ['repair-timestamp', 'repair-truncate-open']) test(`owned repair revalidates lock at ${boundary} before mutation`, () => {
  const f = fixture(), iso = Date.prototype.toISOString, openFile = OwnedStorage.prototype.openFile;
  try {
    const ledger = Ledger.open(f.paths.ledgerPath).ledger; ledger.append(input);
    writeFileSync(f.paths.ledgerPath, readFileSync(f.paths.ledgerPath, 'utf8') + 'partial-json');
    const lockPath = f.paths.ledgerPath + '.lock'; let expectedLedger, expectedArchive, changed = false;
    function replaceLock() {
      assert.equal(changed, false); changed = true; renameSync(lockPath, lockPath + '.original');
      writeFileSync(lockPath, 'replacement-lock', { mode: 0o600 });
      expectedLedger = readFileSync(f.paths.ledgerPath);
      expectedArchive = existsSync(f.paths.ledgerPath + '.corrupt') ? readFileSync(f.paths.ledgerPath + '.corrupt') : null;
    }
    if (boundary === 'repair-timestamp') Date.prototype.toISOString = function () { replaceLock(); return iso.call(this); };
    else OwnedStorage.prototype.openFile = function (path, flags) {
      const fd = openFile.call(this, path, flags);
      if (path === f.paths.ledgerPath && flags === constants.O_WRONLY) replaceLock();
      return fd;
    };
    rejected(() => ledger.append(input, () => '2026-10-11T12:00:00.000Z'));
    assert.equal(changed, true); assert.deepEqual(readFileSync(f.paths.ledgerPath), expectedLedger);
    assert.deepEqual(existsSync(f.paths.ledgerPath + '.corrupt') ? readFileSync(f.paths.ledgerPath + '.corrupt') : null, expectedArchive);
    assert.equal(readFileSync(lockPath, 'utf8'), 'replacement-lock'); assert.equal(heldFixtureDescriptors(f), 0);
  } finally { Date.prototype.toISOString = iso; OwnedStorage.prototype.openFile = openFile; f.cleanup(); }
});
for (const initial of ['absent', 'current', 'corrupt']) for (const callback of ['now', 'payload-toJSON']) test(`owned ledger snapshot ${initial} stays current after ${callback}`, () => {
  const f = fixture(); try {
    const ledger = Ledger.open(f.paths.ledgerPath).ledger;
    if (initial !== 'absent') ledger.append(input);
    if (initial === 'corrupt') writeFileSync(f.paths.ledgerPath, readFileSync(f.paths.ledgerPath, 'utf8') + 'partial-json');
    const lockPath = f.paths.ledgerPath + '.lock'; let expectedLedger, expectedArchive, innerSeq, calls = 0;
    function appendInner() {
      assert.equal(calls++, 0); const before = lstatSync(lockPath, { bigint: true });
      renameSync(lockPath, lockPath + '.held');
      innerSeq = Ledger.open(f.paths.ledgerPath).ledger.append({ ...input, payload: { ...input.payload, alias_key: 'synthetic:inner-snapshot' } }).seq;
      renameSync(lockPath + '.held', lockPath);
      const restored = lstatSync(lockPath, { bigint: true }); assert.equal(restored.ino, before.ino); assert.equal(restored.dev, before.dev);
      expectedLedger = readFileSync(f.paths.ledgerPath); expectedArchive = existsSync(f.paths.ledgerPath + '.corrupt') ? readFileSync(f.paths.ledgerPath + '.corrupt') : null;
    }
    let now = () => '2026-10-11T12:00:00.000Z', eventInput = input;
    if (callback === 'now') now = () => { appendInner(); return '2026-10-11T12:00:00.000Z'; };
    else eventInput = { ...input, payload: { toJSON() { appendInner(); return input.payload; } } };
    let outerError; try { ledger.append(eventInput, now); } catch (error) { outerError = error; }
    const read = readLedgerFile(f.paths.ledgerPath);
    console.log(JSON.stringify({ event: 'owned_ledger_snapshot_result', initial, callback, innerSeq, outerError: outerError?.code ?? null, persistedSeq: readFileSync(f.paths.ledgerPath, 'utf8').trim().split('\n').map(line => JSON.parse(line).seq), truncatedAtLine: read.truncatedAtLine }));
    assert.equal(outerError?.code, 'LEDGER_SNAPSHOT_CHANGED'); assert.equal(calls, 1);
    assert.deepEqual(readFileSync(f.paths.ledgerPath), expectedLedger);
    assert.deepEqual(existsSync(f.paths.ledgerPath + '.corrupt') ? readFileSync(f.paths.ledgerPath + '.corrupt') : null, expectedArchive);
    assert.deepEqual(read.events.map(event => event.seq), initial === 'absent' ? [1] : [1, 2]); assert.equal(read.truncatedAtLine, null);
    assert.equal(existsSync(lockPath), false); assert.equal(heldFixtureDescriptors(f), 0);
  } finally { f.cleanup(); }
});
for (const change of ['absent-to-empty', 'valid-byte-change']) test(`owned ledger snapshot detects ${change} before append`, () => {
  const f = fixture(); try {
    const ledger = Ledger.open(f.paths.ledgerPath).ledger;
    if (change === 'valid-byte-change') ledger.append(input);
    let expected;
    assert.throws(() => ledger.append(input, () => {
      expected = change === 'absent-to-empty' ? Buffer.alloc(0) : Buffer.concat([readFileSync(f.paths.ledgerPath), Buffer.from('\n')]);
      writeFileSync(f.paths.ledgerPath, expected, { mode: 0o600 }); return '2026-10-11T12:00:00.000Z';
    }), error => error.code === 'LEDGER_SNAPSHOT_CHANGED');
    assert.deepEqual(readFileSync(f.paths.ledgerPath), expected); assert.equal(existsSync(f.paths.ledgerPath + '.lock'), false); assert.equal(heldFixtureDescriptors(f), 0);
  } finally { f.cleanup(); }
});
test('owned ledger snapshot is revalidated after repair timestamp serialization', () => {
  const f = fixture(), iso = Date.prototype.toISOString; let changed = false;
  try {
    const ledger = Ledger.open(f.paths.ledgerPath).ledger; ledger.append(input);
    writeFileSync(f.paths.ledgerPath, readFileSync(f.paths.ledgerPath, 'utf8') + 'partial-json');
    const lockPath = f.paths.ledgerPath + '.lock'; let expectedLedger, expectedArchive;
    Date.prototype.toISOString = function () {
      if (!changed) {
        changed = true; renameSync(lockPath, lockPath + '.held');
        assert.equal(Ledger.open(f.paths.ledgerPath).ledger.append({ ...input, payload: { ...input.payload, alias_key: 'synthetic:inner-repair' } }).seq, 2);
        renameSync(lockPath + '.held', lockPath);
        expectedLedger = readFileSync(f.paths.ledgerPath); expectedArchive = readFileSync(f.paths.ledgerPath + '.corrupt');
      }
      return iso.call(this);
    };
    assert.throws(() => ledger.append(input, () => '2026-10-11T12:00:00.000Z'), error => error.code === 'LEDGER_SNAPSHOT_CHANGED');
    assert.equal(changed, true); assert.deepEqual(readFileSync(f.paths.ledgerPath), expectedLedger); assert.deepEqual(readFileSync(f.paths.ledgerPath + '.corrupt'), expectedArchive);
    assert.equal(readLedgerFile(f.paths.ledgerPath).truncatedAtLine, null); assert.equal(existsSync(lockPath), false); assert.equal(heldFixtureDescriptors(f), 0);
  } finally { Date.prototype.toISOString = iso; f.cleanup(); }
});
test('owned repair uses captured seq input at a controlled preparation-read boundary', () => {
  // A local correctness fault injection around the old preparation read,
  // using actual fixture file contents; not an OS/two-process race proof.
  const f = fixture(), originalRead = OwnedStorage.prototype.read; let preparationReads = 0;
  try {
    const ledger = Ledger.open(f.paths.ledgerPath).ledger;
    const first = ledger.append({ ...input, payload: { ...input.payload, alias_key: 'synthetic:captured' } });
    const prefix = readFileSync(f.paths.ledgerPath);
    const captured = Buffer.concat([prefix, Buffer.from('original-corrupt-tail')]); writeFileSync(f.paths.ledgerPath, captured);
    const { checksum, ...alternateBody } = { ...first, payload: { ...input.payload, alias_key: 'synthetic:transient-repair' } };
    const alternate = JSON.stringify({ ...alternateBody, checksum: eventChecksum(alternateBody) }) + '\ntemporary-corrupt-tail';
    OwnedStorage.prototype.read = function (path) {
      if (path !== f.paths.ledgerPath) return originalRead.call(this, path);
      preparationReads++;
      writeFileSync(path, alternate);
      try { return originalRead.call(this, path); }
      finally { writeFileSync(path, captured); }
    };
    assert.equal(ledger.append({ ...input, payload: { ...input.payload, alias_key: 'synthetic:appended' } }).seq, 2);
    OwnedStorage.prototype.read = originalRead;
    const result = readLedgerFile(f.paths.ledgerPath), archive = readFileSync(f.paths.ledgerPath + '.corrupt', 'utf8');
    console.log(JSON.stringify({ event: 'owned_repair_captured_input', controlledPreparationBoundary: true, preparationReads, aliases: result.events.map(event => event.payload.alias_key), archiveOriginalTail: archive.includes('original-corrupt-tail'), archiveTemporaryTail: archive.includes('temporary-corrupt-tail') }));
    assert.equal(result.truncatedAtLine, null);
    assert.deepEqual(result.events.map(event => event.payload.alias_key), ['synthetic:captured', 'synthetic:appended']);
    assert.deepEqual(readFileSync(f.paths.ledgerPath).subarray(0, prefix.length), prefix);
    assert.ok(archive.includes('original-corrupt-tail')); assert.equal(archive.includes('temporary-corrupt-tail'), false);
    assert.equal(existsSync(f.paths.ledgerPath + '.lock'), false); assert.equal(heldFixtureDescriptors(f), 0);
  } finally { OwnedStorage.prototype.read = originalRead; f.cleanup(); }
});
test('append rejects ledger replacement during JSON normalization and leaves replacement bytes intact', () => {
  const f = fixture(); try {
    const ledger = Ledger.open(f.paths.ledgerPath).ledger; ledger.append(input);
    rejected(() => ledger.append({ ...input, payload: { toJSON() { renameSync(f.paths.ledgerPath, f.paths.ledgerPath + '.original'); writeFileSync(f.paths.ledgerPath, 'replacement-ledger', { mode: 0o600 }); return {}; } } }));
    assert.equal(readFileSync(f.paths.ledgerPath, 'utf8'), 'replacement-ledger'); assert.equal(heldFixtureDescriptors(f), 0); assert.equal(existsSync(f.paths.ledgerPath + '.lock'), false);
  } finally { f.cleanup(); }
});
function heldFixtureDescriptors(f) {
  const ids = [];
  function collect(path) {
    const stat = lstatSync(path); ids.push(stat);
    if (stat.isDirectory() && !stat.isSymbolicLink()) for (const name of readdirSync(path)) collect(join(path, name));
  }
  collect(f.root);
  let count = 0;
  for (let fd = 0; fd < 1024; fd++) { try { const s = fstatSync(fd); if (ids.some(id => id.dev === s.dev && id.ino === s.ino)) count++; } catch {} }
  return count;
}
test('actual SQLite handle and owned directory descriptors close after valid-ledger replay failure', () => {
  const f = fixture();
  const Database = createRequire(new URL('../packages/knowledge-core/package.json', import.meta.url))('better-sqlite3');
  const original = Database.prototype.close; const closed = [];
  try {
    const store = KnowledgeStore.open(f.paths); store.recordKnowledge(input); store.db.prepare("UPDATE ledger_state SET materialized_seq=0 WHERE id='main'").run(); store.close();
    Database.prototype.close = function (...args) { const result = original.apply(this, args); closed.push(this); return result; };
    assert.equal(heldFixtureDescriptors(f), 0);
    for (let i = 0; i < 5; i++) assert.throws(() => KnowledgeStore.open(f.paths), /UNIQUE/);
    assert.equal(closed.length, 5); for (const db of closed) assert.equal(db.open, false);
    assert.equal(heldFixtureDescriptors(f), 0);
  } finally { Database.prototype.close = original; f.cleanup(); }
});
test('after-SQLite ledger alias failure closes native SQLite and all owned directory descriptors', () => {
  const f = fixture(); let changed = false;
  try {
    const initial = KnowledgeStore.open(f.paths); initial.db.exec('DROP INDEX idx_edges_parser_branch_file'); initial.close();
    const canary = join(f.root, 'canary'); writeFileSync(canary, 'synthetic-after-open', { mode: 0o600 });
    rejected(() => KnowledgeStore.open({ ...f.paths, onSchemaMaintenance(event) {
      if (!changed && event.operation === 'edge-replacement-indexes' && event.phase === 'start') { changed = true; symlinkSync(canary, f.paths.ledgerPath); }
    } }));
    assert.equal(changed, true); assert.equal(heldFixtureDescriptors(f), 0); assert.equal(readFileSync(canary, 'utf8'), 'synthetic-after-open');
  } finally { f.cleanup(); }
});
test('actual production worker independently replays ahead ledger with unchanged warmup', async () => {
  const f = fixture(); let pool;
  try {
    const store = KnowledgeStore.open(f.paths); store.close(); Ledger.open(f.paths.ledgerPath).ledger.append(input);
    pool = new QueryWorkerPool({ ...f.paths, size: 1, timeoutMs: 5000 });
    assert.equal(typeof (await pool.run('knowledge.warmup', {})).warmed, 'number');
    await pool.close(); pool = null;
    const db = KnowledgeStore.open({ ...f.paths, allowSchemaMutation: false }); assert.equal(db.db.prepare('SELECT COUNT(*) AS n FROM events').get().n, 1); db.close();
    assert.equal(heldFixtureDescriptors(f), 0);
  } finally { await pool?.close(); f.cleanup(); }
});
test('actual production worker rejects independently inherited invalid context and outside ledger', async () => {
  const f = fixture(); let pool;
  try {
    const store = KnowledgeStore.open(f.paths); store.close();
    process.env[CONTEXT] = '{}'; pool = new QueryWorkerPool({ ...f.paths, size: 1, timeoutMs: 2000 });
    await assert.rejects(pool.run('knowledge.warmup', {}), { code: 'QUERY_WORKER_CRASH' }); await pool.close(); pool = null;
    process.env[CONTEXT] = f.context;
    const canary = join(f.root, 'canary'); writeFileSync(canary, 'synthetic-worker', { mode: 0o600 });
    pool = new QueryWorkerPool({ ...f.paths, ledgerPath: canary, size: 1, timeoutMs: 2000 });
    await assert.rejects(pool.run('knowledge.warmup', {}), { code: 'QUERY_WORKER_CRASH' }); assert.equal(readFileSync(canary, 'utf8'), 'synthetic-worker');
  } finally { await pool?.close(); f.cleanup(); }
});

test('owned preexisting schema17 upgrades with retained backup and reopens at18', () => {
  const f = fixture(); try {
    let store = KnowledgeStore.open(f.paths); store.db.prepare("UPDATE meta SET value='17' WHERE key='schema_version'").run(); store.close();
    store = KnowledgeStore.open(f.paths); assert.equal(store.db.prepare("SELECT value FROM meta WHERE key='schema_version'").get().value, '18'); store.close();
    const backup = schemaMigrationBackupPath(f.paths.dbPath, 17, 18); assert.ok(existsSync(backup));
    store = KnowledgeStore.open(f.paths); assert.equal(store.db.pragma('quick_check', { simple: true }), 'ok'); store.close();
    assert.equal(heldFixtureDescriptors(f), 0);
  } finally { f.cleanup(); }
});
test('normal legacy mode retains intentional DB and ledger symlinks and schema upgrade', () => {
  const f = fixture(); try {
    delete process.env[MODE]; delete process.env[CONTEXT];
    const actual = { dbPath: join(f.root, 'legacy.db'), ledgerPath: join(f.root, 'legacy.jsonl') };
    let store = KnowledgeStore.open(actual); store.recordKnowledge(input); store.db.prepare("UPDATE meta SET value='17' WHERE key='schema_version'").run(); store.close();
    symlinkSync(actual.dbPath, f.paths.dbPath); symlinkSync(actual.ledgerPath, f.paths.ledgerPath);
    store = KnowledgeStore.open(f.paths); assert.equal(store.db.prepare("SELECT value FROM meta WHERE key='schema_version'").get().value, '18');
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM events').get().n, 1); store.recordKnowledge(input); store.close();
    assert.equal(readLedgerFile(actual.ledgerPath).events.length, 2);
  } finally { f.cleanup(); }
});
function retainedBeforeCheckpoint(f, valueSql) {
  const store = KnowledgeStore.open(f.paths);
  store.db.exec(`CREATE TABLE owned_full_content(value); INSERT INTO owned_full_content(value) VALUES (${valueSql}); UPDATE meta SET value='17' WHERE key='schema_version';`); store.close();
  assert.throws(() => openDatabase(f.paths.dbPath, { onSchemaMaintenance(event) { if (event.operation === 'schema-migration-backup' && event.phase === 'complete') throw new Error('owned simulated crash after retained publication'); } }), /owned simulated crash/);
  const path = schemaMigrationBackupPath(f.paths.dbPath, 17, 18);
  return { path, backup: readFileSync(path), manifest: readFileSync(path + '.manifest.json') };
}
test('last connection checkpoint reuses unchanged retained backup and exact manifest while closing failed connection', () => {
  const f = fixture(); try {
    const retained = retainedBeforeCheckpoint(f, "9223372036854775807), (CAST(X'610062' AS TEXT)), (X'00FF'), (1.0000000000000002), ('duplicate'), ('duplicate'");
    assert.equal(heldFixtureDescriptors(f), 0);
    const db = openDatabase(f.paths.dbPath); db.close();
    assert.deepEqual(readFileSync(retained.path), retained.backup); assert.deepEqual(readFileSync(retained.path + '.manifest.json'), retained.manifest);
    assert.equal(heldFixtureDescriptors(f), 0);
  } finally { f.cleanup(); }
});
for (const [kind, original, mutation] of [
  ['duplicates', "'same'), ('same'", "INSERT INTO owned_full_content VALUES ('same')"],
  ['int64', '9223372036854775806', 'UPDATE owned_full_content SET value=9223372036854775807'],
  ['float64', '1.0000000000000002', 'UPDATE owned_full_content SET value=1.0000000000000004'],
  ['blob', "X'00FF'", "UPDATE owned_full_content SET value=X'00FE'"],
  ['NUL-text', "CAST(X'610062' AS TEXT)", "UPDATE owned_full_content SET value=CAST(X'610063' AS TEXT)"],
  ['raw-text-bytes', "CAST(X'80' AS TEXT)", "UPDATE owned_full_content SET value=CAST(X'81' AS TEXT)"],
  ['numeric-type', '1', 'UPDATE owned_full_content SET value=CAST(1 AS REAL)'],
]) test(`retained retry detects actual ${kind} data change beyond schema/meta/repos`, () => {
  const f = fixture(); try {
    const retained = retainedBeforeCheckpoint(f, original);
    const Database = createRequire(new URL('../packages/knowledge-core/package.json', import.meta.url))('better-sqlite3');
    const writer = new Database(f.paths.dbPath); writer.exec(mutation);
    const expected = writer.prepare('SELECT typeof(value) AS type, hex(value) AS value, COUNT(*) AS n FROM owned_full_content GROUP BY typeof(value), hex(value) ORDER BY 1,2').all(); writer.close();
    const db = openDatabase(f.paths.dbPath); db.close();
    assert.notDeepEqual(readFileSync(retained.path + '.manifest.json'), retained.manifest);
    const backup = new Database(retained.path, { readonly: true });
    assert.deepEqual(backup.prepare('SELECT typeof(value) AS type, hex(value) AS value, COUNT(*) AS n FROM owned_full_content GROUP BY typeof(value), hex(value) ORDER BY 1,2').all(), expected); backup.close();
    assert.equal(heldFixtureDescriptors(f), 0);
  } finally { f.cleanup(); }
});
// A real SQLite source/retained image with a supported manually generated
// format-2 manifest. This exercises public retry, not publisher provenance E2E.
function manualFormat2Retained(f, schema) {
  const Database = createRequire(new URL('../packages/knowledge-core/package.json', import.meta.url))('better-sqlite3');
  const initial = KnowledgeStore.open(f.paths);
  initial.db.exec(schema + "; UPDATE meta SET value='17' WHERE key='schema_version'"); initial.db.pragma('wal_checkpoint(TRUNCATE)'); initial.close();
  const path = schemaMigrationBackupPath(f.paths.dbPath, 17, 18);
  const source = new Database(f.paths.dbPath);
  try { source.exec(`VACUUM INTO '${path.replace(/'/g, "''")}'`); } finally { source.close(); }
  chmodSync(path, 0o600);
  function identity(db, filename) {
    const schema = db.prepare("SELECT type,name,tbl_name,COALESCE(sql,'') AS sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name").all();
    const tables = new Set(schema.filter(row => row.type === 'table').map(row => row.name));
    const meta = tables.has('meta') ? db.prepare('SELECT key,value FROM meta ORDER BY key').all() : [];
    const repos = tables.has('repos') ? db.prepare('SELECT id,name,root_path,remote_url,created_at FROM repos ORDER BY id').all() : [];
    return { path: resolve(filename), schemaVersion: 17, logicalDigest: createHash('sha256').update(JSON.stringify({ schema, meta, repos })).digest('hex'), files: ['', '-wal'].filter(suffix => existsSync(filename + suffix)).map(suffix => { const s = statSync(filename + suffix); return { suffix, size: s.size, mtimeMs: s.mtimeMs, device: s.dev, ino: s.ino, birthtimeMs: s.birthtimeMs }; }) };
  }
  const current = new Database(f.paths.dbPath, { readonly: true }), backup = new Database(path, { readonly: true });
  try { writeFileSync(path + '.manifest.json', JSON.stringify({ format: 2, fromVersion: 17, toVersion: 18, source: identity(current, f.paths.dbPath), backup: identity(backup, path), createdAt: new Date().toISOString() }), { mode: 0o600 }); }
  finally { current.close(); backup.close(); }
  return { path, manifest: readFileSync(path + '.manifest.json'), Database };
}
for (const [kind, schema, mutation, projection, reuse] of [
  ['implicit-rowid-only', "CREATE TABLE row_identity(value); INSERT INTO row_identity(rowid,value) VALUES(1,'a'),(2,'b')", 'UPDATE row_identity SET rowid=3 WHERE rowid=1', 'SELECT rowid,value FROM row_identity ORDER BY value', false],
  ['partially-shadowed-rowid', "CREATE TABLE row_identity(ROWID TEXT,value); INSERT INTO row_identity(_rowid_,ROWID,value) VALUES(1,'shadow','a'),(2,'shadow','b')", 'UPDATE row_identity SET _rowid_=3 WHERE _rowid_=1', 'SELECT _rowid_,ROWID,value FROM row_identity ORDER BY value', false],
  ['WITHOUT-ROWID', "CREATE TABLE row_identity(key TEXT PRIMARY KEY,value) WITHOUT ROWID; INSERT INTO row_identity VALUES('a','one'),('b','two')", 'UPDATE row_identity SET value=value', 'SELECT * FROM row_identity ORDER BY key', true],
  ['INTEGER-PK-alias', "CREATE TABLE row_identity(id INTEGER PRIMARY KEY,value); INSERT INTO row_identity VALUES(7,'a'),(8,'b')", 'UPDATE row_identity SET value=value', 'SELECT id,value FROM row_identity ORDER BY value', true],
  ['all-spellings-shadowed-no-alias', "CREATE TABLE row_identity(rowid TEXT,oid TEXT,_rowid_ TEXT,value); INSERT INTO row_identity VALUES('r','o','u','a'),('r','o','u','b')", 'UPDATE row_identity SET value=value', 'SELECT * FROM row_identity ORDER BY value', false],
  ['all-spellings-shadowed-INTEGER-PK-alias', "CREATE TABLE row_identity(rowid INTEGER PRIMARY KEY,oid TEXT,_rowid_ TEXT,value); INSERT INTO row_identity VALUES(7,'o','u','a'),(8,'o','u','b')", 'UPDATE row_identity SET value=value', 'SELECT * FROM row_identity ORDER BY value', true],
  ['all-spellings-shadowed-INTEGER-PK-DESC', "CREATE TABLE row_identity(rowid INTEGER PRIMARY KEY DESC,oid TEXT,_rowid_ TEXT,value); INSERT INTO row_identity VALUES(7,'o','u','a'),(8,'o','u','b')", 'UPDATE row_identity SET value=value', 'SELECT * FROM row_identity ORDER BY value', false],
]) test(`public format2 retry ${kind} proves identity or conservatively refreshes`, () => {
  const f = fixture(); try {
    const retained = manualFormat2Retained(f, schema);
    const writer = new retained.Database(f.paths.dbPath); writer.exec(mutation); const before = writer.prepare(projection).all(); writer.close();
    const db = openDatabase(f.paths.dbPath); assert.deepEqual(db.prepare(projection).all(), before); db.close();
    const currentManifest = readFileSync(retained.path + '.manifest.json');
    if (reuse) assert.deepEqual(currentManifest, retained.manifest); else assert.notDeepEqual(currentManifest, retained.manifest);
    const backup = new retained.Database(retained.path, { readonly: true }); try { assert.equal(backup.pragma('quick_check', { simple: true }), 'ok'); } finally { backup.close(); }
    assert.equal(heldFixtureDescriptors(f), 0);
  } finally { f.cleanup(); }
});
test('actual publisher VACUUM rowid renumbering cannot be called unchanged on retry', () => {
  const f = fixture(); try {
    const initial = KnowledgeStore.open(f.paths);
    initial.db.exec("CREATE TABLE row_identity(value); INSERT INTO row_identity(rowid,value) VALUES(7,'a'),(8,'b'); UPDATE meta SET value='17' WHERE key='schema_version'"); initial.close();
    assert.throws(() => openDatabase(f.paths.dbPath, { onSchemaMaintenance(event) { if (event.operation === 'schema-migration-backup' && event.phase === 'complete') throw new Error('owned published rowid fixture crash'); } }), /owned published rowid fixture crash/);
    const path = schemaMigrationBackupPath(f.paths.dbPath, 17, 18), before = readFileSync(path + '.manifest.json');
    const Database = createRequire(new URL('../packages/knowledge-core/package.json', import.meta.url))('better-sqlite3');
    const old = new Database(path, { readonly: true }); assert.deepEqual(old.prepare('SELECT rowid FROM row_identity ORDER BY value').all().map(row => row.rowid), [7, 8]); old.close();
    const vacuum = new Database(f.paths.dbPath); try { vacuum.exec('VACUUM'); assert.deepEqual(vacuum.prepare('SELECT rowid FROM row_identity ORDER BY value').all().map(row => row.rowid), [1, 2]); } finally { vacuum.close(); }
    const db = openDatabase(f.paths.dbPath); assert.deepEqual(db.prepare('SELECT rowid FROM row_identity ORDER BY value').all().map(row => row.rowid), [1, 2]); db.close();
    // A real VACUUM changed the anonymous rowids after actual publication.
    // That retained snapshot must not be declared identical on retry.
    assert.notDeepEqual(readFileSync(path + '.manifest.json'), before); assert.equal(heldFixtureDescriptors(f), 0);
  } finally { f.cleanup(); }
});
function cliChild(f, entry, node, env = {}) {
  const child = spawn(node, [entry, '__query-server'], { cwd: f.home, env: { ...process.env, HOME: f.home, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  console.log(JSON.stringify({ event: 'owned_storage_cli_started', pid: child.pid, uid: process.getuid(), executable: node }));
  let output = '', errors = '';
  child.stdout.on('data', b => output += b); child.stderr.on('data', b => errors += b);
  child.stdin.end();
  return new Promise((resolve, reject) => {
    const watchdog = setTimeout(() => { child.kill('SIGKILL'); }, 10000);
    child.once('error', error => { clearTimeout(watchdog); reject(error); });
    child.once('close', code => { clearTimeout(watchdog); console.log(JSON.stringify({ event: 'owned_storage_cli_reaped', pid: child.pid, code })); resolve({ code, output, errors, pid: child.pid }); });
  });
}
for (const runtime of ['dist', 'bundle']) test(`actual ${runtime} CLI JSONL replays ahead ledger; invalid context rejects before mkdir`, async () => {
  const f = fixture(); try {
    const store = KnowledgeStore.open(f.paths); store.close(); Ledger.open(f.paths.ledgerPath).ledger.append(input);
    const entry = new URL(runtime === 'dist' ? '../packages/knowledge-cli/dist/bin.js' : '../packages/knowledge-cli/bundle/penguin.mjs', import.meta.url).pathname;
    const node = runtime === 'dist' ? process.execPath : new URL('../packages/knowledge-cli/bundle/node', import.meta.url).pathname;
    const result = await cliChild(f, entry, node);
    assert.equal(result.code, 0, result.errors); assert.equal(JSON.parse(result.output.trim().split('\n')[0]).type, 'hello');
    const check = KnowledgeStore.open(f.paths); assert.equal(check.db.prepare('SELECT COUNT(*) AS n FROM events').get().n, 1); check.close();
    const invalid = await cliChild(f, entry, node, { [CONTEXT]: '{}' }); assert.notEqual(invalid.code, 0); assert.match(invalid.errors, /OWNED_STORAGE/);
  } finally { f.cleanup(); }
});

// S3A2 RED: these callbacks alter real migration artifacts after preflight.
// Omitting a final checked IO boundary publishes/reads an unsafe replacement.
function dynamicMigrationSeed(f) {
  const store = KnowledgeStore.open(f.paths);
  store.db.exec("CREATE TABLE dynamic_canary(value); INSERT INTO dynamic_canary VALUES ('fixture-source'); UPDATE meta SET value='17' WHERE key='schema_version'");
  store.close();
}
function dynamicAttemptLeaf(f, kind) {
  const names = readdirSync(f.directory).filter(name => kind === 'backup'
    ? /^knowledge\.db\.schema-v17-to-v18\.bak\.attempt-[0-9a-f-]{36}\.tmp$/.test(name)
    : /^knowledge\.db\.schema-v17-to-v18\.bak\.manifest\.json\.attempt-[0-9a-f-]{36}\.tmp$/.test(name));
  assert.equal(names.length, 1); return join(f.directory, names[0]);
}
for (const kind of ['symlink', 'external-hardlink', 'public']) test(`owned dynamic S3A2 after-vacuum rejects ${kind} before backup open and preserves canary`, () => {
  const f = fixture(); let changed = false; let canary, before;
  try {
    dynamicMigrationSeed(f);
    rejected(() => openDatabase(f.paths.dbPath, { onSchemaMaintenance(event) {
      if (event.operation !== 'schema-migration-backup' || event.phase !== 'after-vacuum-before-identity') return;
      changed = true; const path = dynamicAttemptLeaf(f, 'backup');
      canary = join(f.root, 'foreign-backup'); before = readFileSync(path); writeFileSync(canary, before, { mode: 0o600 });
      if (kind === 'public') chmodSync(path, 0o644);
      else { renameSync(path, path + '.saved'); if (kind === 'symlink') symlinkSync(canary, path); else linkSync(canary, path); }
    } }));
    assert.equal(changed, true); assert.deepEqual(readFileSync(canary), before);
    assert.equal(existsSync(schemaMigrationBackupPath(f.paths.dbPath, 17, 18)), false);
    assert.equal(heldFixtureDescriptors(f), 0);
  } finally { f.cleanup(); }
});
test('owned dynamic S3A2 before-publish rejects replaced private manifest and leaves it untouched', () => {
  const f = fixture(); let replaced; let replacement;
  try {
    dynamicMigrationSeed(f);
    rejected(() => openDatabase(f.paths.dbPath, { onSchemaMaintenance(event) {
      if (event.operation !== 'schema-migration-backup' || event.phase !== 'before-publish') return;
      replaced = dynamicAttemptLeaf(f, 'manifest'); replacement = readFileSync(replaced);
      renameSync(replaced, replaced + '.saved'); writeFileSync(replaced, replacement, { mode: 0o600 });
    } }));
    assert.deepEqual(readFileSync(replaced), replacement);
    assert.equal(existsSync(schemaMigrationBackupPath(f.paths.dbPath, 17, 18) + '.manifest.json'), false);
    assert.equal(heldFixtureDescriptors(f), 0);
  } finally { f.cleanup(); }
});
test('owned dynamic S3A2 held parent rejects replacement before VACUUM creates any artifact', () => {
  const f = fixture(); let replaced = false;
  try {
    dynamicMigrationSeed(f);
    rejected(() => openDatabase(f.paths.dbPath, { onSchemaMaintenance(event) {
      if (event.operation !== 'schema-migration-backup' || event.phase !== 'start') return;
      replaced = true; renameSync(f.directory, f.directory + '-held'); mkdirSync(f.directory, { mode: 0o700 });
    } }));
    assert.equal(replaced, true); assert.deepEqual(readdirSync(f.directory), []);
    assert.equal(heldFixtureDescriptors(f), 0);
  } finally { f.cleanup(); }
});
test('owned dynamic S3A2 native TEMP content uses explicit in-memory mode on real native connection', () => {
  const f = fixture(); try {
    const db = openDatabase(f.paths.dbPath);
    try { assert.equal(db.pragma('temp_store', { simple: true }), 2); db.exec("CREATE TEMP TABLE owned_temp(value); INSERT INTO owned_temp VALUES ('kept');"); assert.equal(db.prepare('SELECT value FROM owned_temp').get().value, 'kept'); }
    finally { db.close(); }
    assert.equal(heldFixtureDescriptors(f), 0);
  } finally { f.cleanup(); }
});

for (const kind of ['FIFO', 'directory', 'cross-root']) test(`owned dynamic S3A2 after-vacuum rejects ${kind} without foreign IO`, () => {
  const f = fixture(); let changed, canary;
  try {
    dynamicMigrationSeed(f);
    rejected(() => openDatabase(f.paths.dbPath, { onSchemaMaintenance(event) {
      if (event.operation !== 'schema-migration-backup' || event.phase !== 'after-vacuum-before-identity') return;
      const path = dynamicAttemptLeaf(f, 'backup'); changed = path; renameSync(path, path + '.saved');
      if (kind === 'FIFO') execFileSync('rtk', ['proxy', '/usr/bin/mkfifo', path]);
      if (kind === 'directory') mkdirSync(path, { mode: 0o700 });
      if (kind === 'cross-root') { const outside = join(f.root, 'other-private-root'); mkdirSync(outside, { mode: 0o700 }); canary = join(outside, 'image'); writeFileSync(canary, 'foreign-image', { mode: 0o600 }); symlinkSync(canary, path); }
    } }));
    assert.ok(changed); assert.ok(lstatSync(changed)); if (canary) assert.equal(readFileSync(canary, 'utf8'), 'foreign-image');
    assert.equal(heldFixtureDescriptors(f), 0);
  } finally { f.cleanup(); }
});
async function ownedMigrationCrash(f, phase) {
  const entry = new URL('../packages/knowledge-core/dist/index.js', import.meta.url).href;
  const script = `import { openDatabase } from ${JSON.stringify(entry)};
openDatabase(process.argv[1], { onSchemaMaintenance(event) { if (event.operation === 'schema-migration-backup' && event.phase === process.argv[2]) { process.stdout.write(JSON.stringify({ fixtureBoundary: event.phase, pid: process.pid }) + '\\n'); process.kill(process.pid, 'SIGKILL'); } } });`;
  const child = spawn(process.execPath, ['--input-type=module', '--eval', script, f.paths.dbPath, phase], { cwd: f.home, env: { ...process.env, HOME: f.home }, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '', errors = ''; child.stdout.on('data', b => output += b); child.stderr.on('data', b => errors += b);
  const result = await new Promise((resolve, reject) => {
    const watchdog = setTimeout(() => child.kill('SIGKILL'), 10000);
    child.once('error', error => { clearTimeout(watchdog); reject(error); });
    child.once('close', (code, signal) => { clearTimeout(watchdog); resolve({ code, signal, output, errors }); });
  });
  console.log(JSON.stringify({ event: 'owned_dynamic_child_reaped', pid: child.pid, phase, ...result }));
  assert.equal(result.signal, 'SIGKILL', result.errors); assert.match(result.output, new RegExp(phase));
  return result;
}
for (const phase of ['after-vacuum-before-identity', 'after-vacuum', 'before-publish']) test(`owned dynamic S3A2 actual interrupted ${phase} retries with owner-scoped scavenging`, async () => {
  const f = fixture(); try {
    dynamicMigrationSeed(f); await ownedMigrationCrash(f, phase);
    const old = dynamicAttemptLeaf(f, 'backup'), bytes = readFileSync(old);
    const db = openDatabase(f.paths.dbPath); assert.equal(db.prepare('SELECT value FROM dynamic_canary').get().value, 'fixture-source'); assert.equal(db.prepare("SELECT value FROM meta WHERE key='schema_version'").get().value, '18'); db.close();
    if (phase === 'after-vacuum-before-identity') assert.deepEqual(readFileSync(old), bytes); else assert.equal(existsSync(old), false);
    assert.equal(readdirSync(f.directory).some(name => name.endsWith('.owner.json')), false);
    assert.equal(heldFixtureDescriptors(f), 0);
  } finally { f.cleanup(); }
});
test('owned dynamic S3A2 interrupted genuine internal manifest pair recovers orphan and backup candidates', async () => {
  const f = fixture(); try {
    dynamicMigrationSeed(f); await ownedMigrationCrash(f, 'before-publish');
    const temp = dynamicAttemptLeaf(f, 'manifest'), fixed = schemaMigrationBackupPath(f.paths.dbPath, 17, 18) + '.manifest.json';
    linkSync(temp, fixed); assert.equal(lstatSync(temp).nlink, 2);
    const db = openDatabase(f.paths.dbPath); assert.equal(db.prepare('SELECT value FROM dynamic_canary').get().value, 'fixture-source'); db.close();
    assert.equal(existsSync(temp), false); assert.equal(lstatSync(fixed).nlink, 1);
    assert.equal(heldFixtureDescriptors(f), 0);
  } finally { f.cleanup(); }
});
test('owned dynamic S3A2 interrupted genuine internal backup and manifest pairs stay valid on retry', async () => {
  const f = fixture(); try {
    dynamicMigrationSeed(f); await ownedMigrationCrash(f, 'before-publish');
    const backup = schemaMigrationBackupPath(f.paths.dbPath, 17, 18), temp = dynamicAttemptLeaf(f, 'backup'), manifest = dynamicAttemptLeaf(f, 'manifest');
    linkSync(temp, backup); linkSync(manifest, backup + '.manifest.json');
    const image = readFileSync(backup);
    const db = openDatabase(f.paths.dbPath); assert.equal(db.prepare('SELECT value FROM dynamic_canary').get().value, 'fixture-source'); db.close();
    assert.deepEqual(readFileSync(backup), image); assert.equal(heldFixtureDescriptors(f), 0);
  } finally { f.cleanup(); }
});
test('owned dynamic S3A2 interrupted cleanup restores actual quarantine then refreshes stale backup', async () => {
  const f = fixture(); try {
    dynamicMigrationSeed(f); const retained = retainedBeforeCheckpoint(f, "'retained'");
    const Database = createRequire(new URL('../packages/knowledge-core/package.json', import.meta.url))('better-sqlite3');
    const writer = new Database(f.paths.dbPath); writer.exec("INSERT INTO dynamic_canary VALUES ('post-publication')"); writer.close();
    await ownedMigrationCrash(f, 'after-backup-quarantine');
    assert.equal(existsSync(retained.path), false); assert.equal(existsSync(retained.path + '.manifest.json.cleanup-claim.json'), true);
    const db = openDatabase(f.paths.dbPath); assert.equal(db.prepare('SELECT COUNT(*) AS n FROM dynamic_canary').get().n, 2); db.close();
    assert.equal(existsSync(retained.path), true); assert.equal(existsSync(retained.path + '.manifest.json.cleanup-claim.json'), false);
    assert.equal(readdirSync(f.directory).some(name => /\.cleanup-[0-9a-f-]{36}$/.test(name)), false); assert.equal(heldFixtureDescriptors(f), 0);
  } finally { f.cleanup(); }
});
for (const leafKind of ['owner', 'manifest', 'claim']) test(`owned dynamic S3A2 ${leafKind} external hardlink rejects before JSON read and preserves malformed foreign canary`, () => {
  const f = fixture(); try {
    dynamicMigrationSeed(f);
    const backup = schemaMigrationBackupPath(f.paths.dbPath, 17, 18);
    const path = leafKind === 'owner' ? backup + '.attempt-12345678-1234-4123-8123-123456789abc.owner.json' : backup + '.manifest.json' + (leafKind === 'claim' ? '.cleanup-claim.json' : '');
    const canary = join(f.root, 'foreign-malformed-json'); writeFileSync(canary, 'unreadable-as-json-foreign-canary', { mode: 0o600 }); linkSync(canary, path);
    rejected(() => openDatabase(f.paths.dbPath)); assert.equal(readFileSync(canary, 'utf8'), 'unreadable-as-json-foreign-canary'); assert.ok(existsSync(path)); assert.equal(heldFixtureDescriptors(f), 0);
  } finally { f.cleanup(); }
});
test('owned dynamic S3A2 nested ordinary and owned opens restore the outer checked scope', () => {
  const f = fixture(); let visited = false; try {
    dynamicMigrationSeed(f);
    const db = openDatabase(f.paths.dbPath, { onSchemaMaintenance(event) {
      if (visited || event.operation !== 'schema-migration-backup' || event.phase !== 'start') return;
      visited = true;
      delete process.env[MODE]; delete process.env[CONTEXT];
      try { const ordinaryPath = join(f.root, 'ordinary.db'); let ordinary = openDatabase(ordinaryPath); ordinary.prepare("UPDATE meta SET value='17' WHERE key='schema_version'").run(); ordinary.close(); ordinary = openDatabase(ordinaryPath); assert.equal(ordinary.pragma('temp_store', { simple: true }), 0); assert.equal(ordinary.prepare("SELECT value FROM meta WHERE key='schema_version'").get().value, '18'); ordinary.close(); }
      finally { process.env[MODE] = '1'; process.env[CONTEXT] = f.context; }
      const other = fixture(); try { let nested = openDatabase(other.paths.dbPath); nested.prepare("UPDATE meta SET value='17' WHERE key='schema_version'").run(); nested.close(); nested = openDatabase(other.paths.dbPath); assert.equal(nested.pragma('temp_store', { simple: true }), 2); assert.ok(existsSync(schemaMigrationBackupPath(other.paths.dbPath, 17, 18))); nested.close(); assert.equal(heldFixtureDescriptors(other), 0); } finally { other.cleanup(); }
    } });
    assert.equal(visited, true); assert.equal(db.prepare('SELECT value FROM dynamic_canary').get().value, 'fixture-source'); db.close(); assert.equal(heldFixtureDescriptors(f), 0);
  } finally { f.cleanup(); }
});
test('owned dynamic S3A2 exported schema recreation rejects unsafe fixed persistence before native DDL', () => {
  const f = fixture(); let db; try {
    db = openDatabase(f.paths.dbPath); db.exec('DROP INDEX idx_nodes_identity');
    writeFileSync(f.paths.ledgerPath, 'foreign-public-ledger', { mode: 0o600 }); chmodSync(f.paths.ledgerPath, 0o644);
    rejected(() => recreateCurrentSchemaObjects(db)); assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='idx_nodes_identity'").get(), undefined); assert.equal(readFileSync(f.paths.ledgerPath, 'utf8'), 'foreign-public-ledger');
    db.close(); db = null; assert.equal(heldFixtureDescriptors(f), 0);
  } finally { db?.close(); f.cleanup(); }
});

// Missing rollback around the callback leaves a proven retained backup orphaned.
test('owned dynamic S3A2 after-backup-quarantine callback rejection restores proven backup and preserves foreign manifest', () => {
  const f = fixture(); let changed; try {
    const retained = retainedBeforeCheckpoint(f, "'old'");
    const Database = createRequire(new URL('../packages/knowledge-core/package.json', import.meta.url))('better-sqlite3');
    const writer = new Database(f.paths.dbPath); writer.exec("INSERT INTO owned_full_content VALUES ('new')"); writer.close();
    const fixedManifest = retained.path + '.manifest.json';
    rejected(() => openDatabase(f.paths.dbPath, { onSchemaMaintenance(event) {
      if (event.operation !== 'schema-migration-backup' || event.phase !== 'after-backup-quarantine') return;
      changed = true; renameSync(fixedManifest, fixedManifest + '.saved'); writeFileSync(fixedManifest, 'foreign-manifest', { mode: 0o600 });
    } }));
    assert.equal(changed, true); assert.equal(readFileSync(fixedManifest, 'utf8'), 'foreign-manifest');
    assert.equal(existsSync(retained.path), true); assert.deepEqual(readFileSync(retained.path), retained.backup);
    assert.equal(heldFixtureDescriptors(f), 0);
  } finally { f.cleanup(); }
});

for (const leaf of ['KNOWLEDGE.db.schema-v17-to-v18.bak', 'knowledge.db.schema-v17-to-v18.BAK', 'knowledge.db.schema-v17-to-v18.bak.ATTEMPT-12345678-1234-4123-8123-123456789abc.TMP']) test(`owned dynamic S3A2 exact grammar rejects non-generated ${leaf}`, () => {
  const f = fixture(); let guard; try {
    const path = join(f.directory, leaf); writeFileSync(path, 'unexpected-spelling', { mode: 0o600 });
    guard = OwnedStorage.fromEnvironment(f.paths); rejected(() => guard.migrationRead(path)); assert.equal(readFileSync(path, 'utf8'), 'unexpected-spelling');
    guard.close(); guard = null; assert.equal(heldFixtureDescriptors(f), 0);
  } finally { guard?.close(); f.cleanup(); }
});

for (const parent of ['home', '.penguin', 'knowledge']) test(`owned dynamic S3A2 native close after parent ${parent} replacement preserves every replacement SQLite canary`, () => {
  const f = fixture(); let changed; const canaries = new Map();
  const Database = createRequire(new URL('../packages/knowledge-core/package.json', import.meta.url))('better-sqlite3');
  const originalClose = Database.prototype.close; const closed = [];
  try {
    dynamicMigrationSeed(f);
    Database.prototype.close = function (...args) { const result = originalClose.apply(this, args); closed.push(this); return result; };
    rejected(() => openDatabase(f.paths.dbPath, { onSchemaMaintenance(event) {
      if (event.operation !== 'schema-migration-backup' || event.phase !== 'start') return;
      changed = true; const selected = parent === 'home' ? f.home : parent === '.penguin' ? join(f.home, '.penguin') : f.directory; renameSync(selected, selected + '-held'); mkdirSync(f.directory, { recursive: true, mode: 0o700 });
      for (const leaf of ['knowledge.db', 'knowledge.db-wal', 'knowledge.db-shm', 'knowledge.db-journal', 'ledger.jsonl']) {
        const path = join(f.directory, leaf), bytes = Buffer.from('creator-owned replacement canary ' + leaf); writeFileSync(path, bytes, { mode: 0o600 }); canaries.set(path, bytes);
      }
    } }));
    assert.equal(changed, true); assert.ok(closed.length >= 1); for (const db of closed) assert.equal(db.open, false);
    const observed = [...canaries].map(([path, bytes]) => ({ path, exists: existsSync(path), unchanged: existsSync(path) && readFileSync(path).equals(bytes) }));
    console.log(JSON.stringify({ event: 'owned_dynamic_native_close_canaries', controlledCallback: true, observed }));
    for (const [path, bytes] of canaries) assert.deepEqual(readFileSync(path), bytes);
    assert.deepEqual(readdirSync(f.directory).sort(), [...canaries.keys()].map(path => path.slice(f.directory.length + 1)).sort()); assert.equal(heldFixtureDescriptors(f), 0);
  } finally { Database.prototype.close = originalClose; f.cleanup(); }
});

test('owned dynamic S3A2 attempt-owner replacement after-vacuum remains untouched', () => {
  const f = fixture(); let changed; try {
    dynamicMigrationSeed(f);
    rejected(() => openDatabase(f.paths.dbPath, { onSchemaMaintenance(event) {
      if (event.operation !== 'schema-migration-backup' || event.phase !== 'after-vacuum') return;
      changed = join(f.directory, readdirSync(f.directory).find(name => name.endsWith('.owner.json')));
      renameSync(changed, changed + '.saved'); writeFileSync(changed, 'foreign-owner', { mode: 0o600 });
    } }));
    assert.equal(readFileSync(changed, 'utf8'), 'foreign-owner'); assert.equal(heldFixtureDescriptors(f), 0);
  } finally { f.cleanup(); }
});
test('owned dynamic S3A2 private replacement before-remove is rejected before quarantine and survives', () => {
  const f = fixture(); let changed; try {
    const retained = retainedBeforeCheckpoint(f, "'old'");
    const Database = createRequire(new URL('../packages/knowledge-core/package.json', import.meta.url))('better-sqlite3');
    const writer = new Database(f.paths.dbPath); writer.exec("INSERT INTO owned_full_content VALUES ('new')"); writer.close();
    rejected(() => openDatabase(f.paths.dbPath, { onSchemaMaintenance(event) {
      if (event.operation !== 'schema-migration-backup' || event.phase !== 'before-remove') return;
      changed = true; renameSync(retained.path, retained.path + '.saved'); writeFileSync(retained.path, retained.backup, { mode: 0o600 });
    } }));
    assert.equal(changed, true); assert.deepEqual(readFileSync(retained.path), retained.backup); assert.deepEqual(readFileSync(retained.path + '.manifest.json'), retained.manifest); assert.equal(heldFixtureDescriptors(f), 0);
  } finally { f.cleanup(); }
});
test('owned dynamic S3A2 actual native TEMP policy failure closes opened DB and guard descriptors', () => {
  const f = fixture();
  const Database = createRequire(new URL('../packages/knowledge-core/package.json', import.meta.url))('better-sqlite3');
  const originalPragma = Database.prototype.pragma, originalClose = Database.prototype.close; const closed = [];
  try {
    Database.prototype.pragma = function (sql, ...args) { const actual = originalPragma.call(this, sql, ...args); return sql === 'compile_options' ? [...actual, { compile_options: 'TEMP_STORE=0' }] : actual; };
    Database.prototype.close = function (...args) { const result = originalClose.apply(this, args); closed.push(this); return result; };
    rejected(() => openDatabase(f.paths.dbPath)); assert.equal(closed.length, 1); assert.equal(closed[0].open, false); assert.equal(heldFixtureDescriptors(f), 0);
    console.log(JSON.stringify({ event: 'owned_dynamic_temp_unsupported_boundary', controlledNativeResponse: true, actualOpenedDbClosed: closed[0].open === false }));
  } finally { Database.prototype.pragma = originalPragma; Database.prototype.close = originalClose; f.cleanup(); }
});
test('owned dynamic S3A2 actual native open and close releases held directory descriptor zero', async () => {
  const f = fixture(); try {
    const entry = new URL('../packages/knowledge-core/dist/index.js', import.meta.url).href;
    const script = `import assert from 'node:assert/strict'; import { closeSync, fstatSync } from 'node:fs'; import { openDatabase } from ${JSON.stringify(entry)}; const initial = openDatabase(process.argv[1]); initial.close(); process.stdout.write('pre-close0\\n'); closeSync(0); process.stdout.write('pre-open0\\n'); const db = openDatabase(process.argv[1]); process.stdout.write('post-open0\\n'); assert.equal(String(fstatSync(0, { bigint: true }).ino), JSON.parse(process.env.${CONTEXT}).rootIdentity.ino); db.close(); assert.equal(db.open, false); assert.throws(() => fstatSync(0), { code: 'EBADF' }); process.stdout.write('heldFD0/nativeClosed\\n');`;
    const child = spawn(process.execPath, ['--input-type=module', '--eval', script, f.paths.dbPath], { cwd: f.home, env: { ...process.env, HOME: f.home }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '', errors = ''; child.stdout.on('data', b => output += b); child.stderr.on('data', b => errors += b);
    const code = await new Promise((resolve, reject) => { const watchdog = setTimeout(() => child.kill('SIGKILL'), 10000); child.once('error', error => { clearTimeout(watchdog); reject(error); }); child.once('close', code => { clearTimeout(watchdog); resolve(code); }); });
    console.log(JSON.stringify({ event: 'owned_dynamic_fd0_child_reaped', pid: child.pid, code, output, errors })); assert.equal(code, 0, errors); assert.match(output, /heldFD0.nativeClosed/); assert.equal(heldFixtureDescriptors(f), 0);
  } finally { f.cleanup(); }
});

test('owned dynamic S3A2 malformed persisted internal-link owner fails at checked boundary before native backup read', async () => {
  const f = fixture(); try {
    dynamicMigrationSeed(f); await ownedMigrationCrash(f, 'before-publish');
    const temp = dynamicAttemptLeaf(f, 'manifest'), backup = schemaMigrationBackupPath(f.paths.dbPath, 17, 18), owner = join(f.directory, readdirSync(f.directory).find(name => name.endsWith('.owner.json')));
    linkSync(temp, backup + '.manifest.json'); writeFileSync(owner, 'malformed-private-owner', { mode: 0o600 });
    const bytes = readFileSync(temp); rejected(() => openDatabase(f.paths.dbPath));
    assert.deepEqual(readFileSync(temp), bytes); assert.deepEqual(readFileSync(backup + '.manifest.json'), bytes); assert.equal(readFileSync(owner, 'utf8'), 'malformed-private-owner'); assert.equal(heldFixtureDescriptors(f), 0);
  } finally { f.cleanup(); }
});

test('owned dynamic S3A2 VACUUM retains committed WAL while older real reader keeps original snapshot', () => {
  const f = fixture(); let reader, writer;
  const Database = createRequire(new URL('../packages/knowledge-core/package.json', import.meta.url))('better-sqlite3');
  try {
    dynamicMigrationSeed(f); reader = new Database(f.paths.dbPath); reader.exec('BEGIN'); assert.equal(reader.prepare('SELECT COUNT(*) AS n FROM dynamic_canary').get().n, 1);
    writer = new Database(f.paths.dbPath); writer.exec("INSERT INTO dynamic_canary VALUES ('committed-WAL')"); writer.close(); writer = null;
    assert.ok(statSync(f.paths.dbPath + '-wal').size > 0);
    const db = openDatabase(f.paths.dbPath); assert.equal(db.prepare('SELECT COUNT(*) AS n FROM dynamic_canary').get().n, 2); assert.equal(reader.prepare('SELECT COUNT(*) AS n FROM dynamic_canary').get().n, 1); db.close();
    const backup = new Database(schemaMigrationBackupPath(f.paths.dbPath, 17, 18), { readonly: true }); assert.deepEqual(backup.prepare('SELECT value FROM dynamic_canary ORDER BY value').all().map(row => row.value), ['committed-WAL', 'fixture-source']); backup.close();
    reader.exec('ROLLBACK'); reader.close(); reader = null; assert.equal(heldFixtureDescriptors(f), 0);
  } finally { reader?.close(); writer?.close(); f.cleanup(); }
});
test('owned dynamic S3A2 callback writer commit forces dataVersion retry and retained latest preimage', () => {
  const f = fixture(); let committed = false, retried = false;
  const Database = createRequire(new URL('../packages/knowledge-core/package.json', import.meta.url))('better-sqlite3');
  try {
    dynamicMigrationSeed(f);
    const db = openDatabase(f.paths.dbPath, { onSchemaMaintenance(event) {
      if (event.operation !== 'schema-migration-backup') return;
      if (!committed && event.phase === 'before-publish') { const writer = new Database(f.paths.dbPath); try { writer.exec("INSERT INTO dynamic_canary VALUES ('callback-commit')"); } finally { writer.close(); } committed = true; }
      if (event.phase === 'before-backup-retry') retried = true;
    } });
    assert.equal(committed, true); assert.equal(retried, true); assert.equal(db.prepare('SELECT COUNT(*) AS n FROM dynamic_canary').get().n, 2); db.close();
    const backup = new Database(schemaMigrationBackupPath(f.paths.dbPath, 17, 18), { readonly: true }); assert.equal(backup.prepare('SELECT COUNT(*) AS n FROM dynamic_canary').get().n, 2); backup.close(); assert.equal(heldFixtureDescriptors(f), 0);
  } finally { f.cleanup(); }
});
function ownedBarrierMigration(f, name, scriptOverride) {
  const ready = join(f.root, name + '.ready'), release = join(f.root, name + '.release');
  const entry = new URL('../packages/knowledge-core/dist/index.js', import.meta.url).href;
  const script = `import { openDatabase } from ${JSON.stringify(entry)}; import { existsSync, writeFileSync } from 'node:fs'; let waited=false; const db=openDatabase(process.argv[1], { onSchemaMaintenance(event) { if (!waited && event.operation==='schema-migration-backup' && event.phase==='before-publish') { waited=true; writeFileSync(process.argv[2], 'ready', {flag:'wx',mode:0o600}); const until=Date.now()+10000; while(!existsSync(process.argv[3])) { if(Date.now()>until) throw new Error('fixture barrier timeout'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,5); } } } }); process.stdout.write(String(db.prepare("SELECT value FROM meta WHERE key='schema_version'").get().value)+'\\n'); db.close();`;
  const child = spawn(process.execPath, ['--input-type=module', '--eval', scriptOverride ?? script, f.paths.dbPath, ready, release], { cwd: f.home, env: { ...process.env, HOME: f.home }, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '', errors = ''; child.stdout.on('data', b => output += b); child.stderr.on('data', b => errors += b);
  const done = new Promise((resolve, reject) => { const watchdog = setTimeout(() => child.kill('SIGKILL'), 15000); child.once('error', error => { clearTimeout(watchdog); reject(error); }); child.once('close', (code, signal) => { clearTimeout(watchdog); console.log(JSON.stringify({ event: 'owned_dynamic_barrier_child_reaped', pid: child.pid, name, code, signal, output, errors })); resolve({ code, signal, output, errors }); }); });
  return { child, name, ready, release, done };
}
test('owned dynamic S3A2 two real publishers preserve winner and retry losing owned attempt', async () => {
  const f = fixture(); let one, two; try {
    dynamicMigrationSeed(f); one = ownedBarrierMigration(f, 'one'); two = ownedBarrierMigration(f, 'two');
    await waitOwnedBarrierReady([one, two]);
    writeFileSync(one.release, 'release', { mode: 0o600 }); const first = await one.done; assert.equal(first.code, 0, first.errors);
    const backup = schemaMigrationBackupPath(f.paths.dbPath, 17, 18), bytes = readFileSync(backup), manifest = readFileSync(backup + '.manifest.json');
    writeFileSync(two.release, 'release', { mode: 0o600 }); const second = await two.done; assert.equal(second.code, 0, second.errors); assert.match(second.output, /^18\n$/);
    assert.deepEqual(readFileSync(backup), bytes); assert.deepEqual(readFileSync(backup + '.manifest.json'), manifest); assert.equal(readdirSync(f.directory).some(name => name.endsWith('.owner.json')), false); assert.equal(heldFixtureDescriptors(f), 0);
  } finally {
    for (const owned of [one, two]) if (owned) { if (owned.child.exitCode === null && owned.child.signalCode === null) owned.child.kill('SIGKILL'); await owned.done; }
    f.cleanup();
  }
});

function dynamicCaseProbe(f) {
  const lower = join(f.root, 'owned-case-probe'), upper = join(f.root, 'OWNED-CASE-PROBE');
  writeFileSync(lower, 'owned-case-probe', { mode: 0o600 });
  const insensitive = existsSync(upper); rmSync(lower);
  console.log(JSON.stringify({ event: 'owned_dynamic_case_volume', caseInsensitive: insensitive, fixtureRoot: f.root }));
  return insensitive;
}
for (const operation of ['read', 'remove', 'native-open']) test(`owned dynamic S3A2 exact entry rejects canonical spelling reaching uppercase actual BAK ${operation}`, t => {
  const f = fixture(); let guard;
  try {
    if (!dynamicCaseProbe(f)) { t.skip('creator-owned fixture volume is case-sensitive; canonical spelling cannot reach uppercase entry'); return; }
    const path = schemaMigrationBackupPath(f.paths.dbPath, 17, 18), upper = path.replace('.bak', '.BAK'), bytes = Buffer.from('creator-owned uppercase backup canary');
    writeFileSync(upper, bytes, { mode: 0o600 }); guard = OwnedStorage.fromEnvironment(f.paths);
    rejected(() => operation === 'read' ? guard.migrationRead(path) : operation === 'remove' ? guard.migrationRemove(path) : guard.checkMigrationDatabase(path));
    assert.deepEqual(readFileSync(upper), bytes); assert.ok(readdirSync(f.directory).includes(upper.slice(f.directory.length + 1))); assert.equal(readdirSync(f.directory).includes(path.slice(f.directory.length + 1)), false);
  } finally { guard?.close(); assert.equal(heldFixtureDescriptors(f), 0); f.cleanup(); }
});
test('owned dynamic S3A2 actual public migration rejects uppercase actual retained backup without mutation', t => {
  const f = fixture(); try {
    if (!dynamicCaseProbe(f)) { t.skip('creator-owned fixture volume is case-sensitive'); return; }
    const retained = retainedBeforeCheckpoint(f, "'original'"), upper = retained.path.replace('.bak', '.BAK'); renameSync(retained.path, upper);
    rejected(() => openDatabase(f.paths.dbPath)); assert.deepEqual(readFileSync(upper), retained.backup); assert.deepEqual(readFileSync(retained.path + '.manifest.json'), retained.manifest);
    assert.ok(readdirSync(f.directory).includes(upper.slice(f.directory.length + 1))); assert.equal(heldFixtureDescriptors(f), 0);
  } finally { f.cleanup(); }
});
test('owned dynamic S3A2 callback case-only rename retains actual uppercase entry and bytes after native close', () => {
  const f = fixture(); let upper, bytes; const closed = [];
  const Database = createRequire(new URL('../packages/knowledge-core/package.json', import.meta.url))('better-sqlite3'); const originalClose = Database.prototype.close;
  try {
    dynamicCaseProbe(f); dynamicMigrationSeed(f);
    Database.prototype.close = function (...args) { const result = originalClose.apply(this, args); closed.push(this); return result; };
    rejected(() => openDatabase(f.paths.dbPath, { onSchemaMaintenance(event) {
      if (event.operation !== 'schema-migration-backup' || event.phase !== 'after-vacuum-before-identity') return;
      const path = dynamicAttemptLeaf(f, 'backup'); upper = path.replace('.bak', '.BAK'); bytes = readFileSync(path); renameSync(path, upper);
    } }));
    assert.ok(upper); assert.deepEqual(readFileSync(upper), bytes); assert.ok(readdirSync(f.directory).includes(upper.slice(f.directory.length + 1)));
    assert.ok(closed.length > 0); assert.ok(closed.every(db => db.open === false)); assert.equal(heldFixtureDescriptors(f), 0);
    console.log(JSON.stringify({ event: 'owned_dynamic_case_native_close', actualNativeClosed: closed.every(db => db.open === false), fixtureFDs: heldFixtureDescriptors(f), uppercaseEntryUnchanged: true }));
  } finally { Database.prototype.close = originalClose; f.cleanup(); }
});

test('owned dynamic S3A2 edited cleanup claim restores one link after callback throw and dead-owner restart reaps it', async () => {
  const f = fixture(); try {
    const retained = retainedBeforeCheckpoint(f, "'old'");
    const Database = createRequire(new URL('../packages/knowledge-core/package.json', import.meta.url))('better-sqlite3'); const writer = new Database(f.paths.dbPath); writer.exec("INSERT INTO owned_full_content VALUES ('new')"); writer.close();
    const entry = new URL('../packages/knowledge-core/dist/index.js', import.meta.url).href;
    const script = `import assert from 'node:assert/strict'; import { readFileSync,writeFileSync,readdirSync,lstatSync,fstatSync } from 'node:fs'; import {join} from 'node:path'; import {createRequire} from 'node:module'; import {openDatabase} from ${JSON.stringify(entry)}; const Database=createRequire(${JSON.stringify(new URL('../packages/knowledge-core/package.json', import.meta.url).href)})('better-sqlite3'),close=Database.prototype.close,closed=[]; Database.prototype.close=function(...args){const result=close.apply(this,args);closed.push(this);return result;};let claim,before,edited,error;try{openDatabase(process.argv[1],{onSchemaMaintenance(event){if(event.operation==='schema-migration-backup'&&event.phase==='before-remove'){claim=event.path+'.manifest.json.cleanup-claim.json';before=lstatSync(claim);edited=readFileSync(claim,'utf8')+String.fromCharCode(10);writeFileSync(claim,edited);assert.equal(lstatSync(claim).ino,before.ino);throw new Error('fixture-cleanup-sentinel');}}});}catch(e){error={message:e.message,code:e.code};}assert.ok(claim); const ids=[];function collect(path){const s=lstatSync(path);ids.push(s);if(s.isDirectory())for(const name of readdirSync(path))collect(join(path,name));}collect(process.argv[2]);let fixtureFDs=0;for(let fd=0;fd<1024;fd++){try{const s=fstatSync(fd);if(ids.some(id=>id.dev===s.dev&&id.ino===s.ino))fixtureFDs++;}catch{}}process.stdout.write(JSON.stringify({claim,edited,beforeIno:before.ino,afterIno:lstatSync(claim).ino,links:lstatSync(claim).nlink,names:readdirSync(process.argv[3]),error,nativeClosed:closed.length>0&&closed.every(db=>!db.open),fixtureFDs,pid:process.pid})+String.fromCharCode(10));`;
    const child = spawn(process.execPath, ['--input-type=module', '--eval', script, f.paths.dbPath, f.root, f.directory], { cwd: f.home, env: { ...process.env, HOME: f.home }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '', errors = ''; child.stdout.on('data', b => output += b); child.stderr.on('data', b => errors += b);
    const code = await new Promise((resolve, reject) => { const timer = setTimeout(() => child.kill('SIGKILL'), 10000); child.once('error', error => { clearTimeout(timer); reject(error); }); child.once('close', code => { clearTimeout(timer); resolve(code); }); });
    console.log(JSON.stringify({ event: 'owned_dynamic_claim_restore_child_reaped', pid: child.pid, code, output, errors })); assert.equal(code, 0, errors);
    const result = JSON.parse(output); assert.equal(result.links, 1); assert.equal(result.beforeIno, result.afterIno); assert.equal(result.names.some(name => name.includes('.release-')), false);
    assert.equal(readFileSync(result.claim, 'utf8'), result.edited); assert.equal(lstatSync(result.claim).mode & 0o077, 0); assert.match(result.error.message, /cleanup claim ownership changed before release/); assert.equal(result.nativeClosed, true); assert.equal(result.fixtureFDs, 0);
    assert.deepEqual(readFileSync(retained.path), retained.backup); assert.deepEqual(readFileSync(retained.path + '.manifest.json'), retained.manifest);
    const db = openDatabase(f.paths.dbPath); assert.equal(db.prepare("SELECT value FROM meta WHERE key='schema_version'").get().value, '18'); assert.equal(db.prepare('SELECT COUNT(*) AS n FROM owned_full_content').get().n, 2); db.close();
    assert.equal(existsSync(result.claim), false); assert.equal(readdirSync(f.directory).some(name => name.includes('.release-')), false); assert.equal(heldFixtureDescriptors(f), 0);
  } finally { f.cleanup(); }
});
for (const kind of ['claim', 'owner']) test(`owned dynamic S3A2 guarded ${kind} restore admits only its own transient aliases`, () => {
  const f = fixture(); let guard, fresh;
  try {
    const uuid = '12345678-1234-4123-8123-123456789abc', base = schemaMigrationBackupPath(f.paths.dbPath, 17, 18);
    const fixed = kind === 'claim' ? base + '.manifest.json.cleanup-claim.json' : base + '.attempt-' + uuid + '.owner.json', quarantine = fixed + (kind === 'claim' ? '.release-' : '.scavenge-') + uuid, bytes = Buffer.from('creator-owned restore metadata');
    guard = OwnedStorage.fromEnvironment(f.paths); guard.migrationWrite(fixed, bytes); guard.migrationRename(fixed, quarantine); guard.migrationLink(quarantine, fixed);
    assert.equal(lstatSync(fixed).nlink, 2); fresh = OwnedStorage.fromEnvironment(f.paths); rejected(() => fresh.migrationRead(fixed)); fresh.close(); fresh = null;
    assert.deepEqual(guard.migrationRead(fixed), bytes); guard.migrationRemove(quarantine); assert.equal(lstatSync(fixed).nlink, 1); assert.equal(existsSync(quarantine), false); assert.deepEqual(readFileSync(fixed), bytes);
  } finally { fresh?.close(); guard?.close(); assert.equal(heldFixtureDescriptors(f), 0); f.cleanup(); }
});

for (const following of ['ordinary read', 'second observation']) test(`owned publisher observation cannot release a later persistent binding from ${following}`, () => {
 const f=fixture();let guard;
 try {
  const path=schemaMigrationBackupPath(f.paths.dbPath,17,18)+'.attempt-12345678-1234-4123-8123-123456789abc.owner.json';
  const bytes=Buffer.from(JSON.stringify({ownerPid:process.pid+1}));
  writeFileSync(path,bytes,{flag:'wx',mode:0o600});guard=OwnedStorage.fromEnvironment(f.paths);
  const first=guard.observeMigrationOwner(path);
  if(following==='ordinary read')assert.deepEqual(guard.migrationRead(path),bytes);else guard.observeMigrationOwner(path);
  // Caller disposition is controlled here; the public migration integration
  // exercises actual full peer PID/birth/liveness validation separately.
  guard.releaseLivePeerOwnerObservation(first,process.pid+1);
  const old=statSync(path);renameSync(path,path+'.saved');writeFileSync(path,bytes,{flag:'wx',mode:0o600});
  assert.notEqual(statSync(path).ino,old.ino);rejected(()=>guard.checkMigrationFile(path));assert.deepEqual(readFileSync(path),bytes);
 }finally{guard?.close();assert.equal(heldFixtureDescriptors(f),0);f.cleanup();}
});

test('owned publisher observation preserves a creator-registered owner binding', () => {
  const f = fixture(); let guard;
  try {
    const path = schemaMigrationBackupPath(f.paths.dbPath, 17, 18) + '.attempt-12345678-1234-4123-8123-123456789abc.owner.json';
    const bytes = Buffer.from(JSON.stringify({ ownerPid: process.pid + 1 }));
    guard = OwnedStorage.fromEnvironment(f.paths); guard.migrationWrite(path, bytes);
    const observation = guard.observeMigrationOwner(path);
    // Only the disposition is controlled; creation and reads use the real guard.
    guard.releaseLivePeerOwnerObservation(observation, process.pid + 1);
    renameSync(path, path + '.saved'); writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 });
    rejected(() => guard.migrationRead(path)); assert.deepEqual(readFileSync(path), bytes);
  } finally { guard?.close(); assert.equal(heldFixtureDescriptors(f), 0); f.cleanup(); }
});
for (const kind of ['symlink', 'hardlink', 'public']) test(`owned publisher peer observation rejects ${kind} without reading or deleting its canary`, () => {
  const f = fixture(); let guard;
  try {
    const path = schemaMigrationBackupPath(f.paths.dbPath, 17, 18) + '.attempt-12345678-1234-4123-8123-123456789abc.owner.json';
    const canary = join(f.root, 'peer-canary'), bytes = Buffer.from(JSON.stringify({ ownerPid: process.pid + 1 }));
    writeFileSync(canary, bytes, { flag: 'wx', mode: 0o600 });
    if (kind === 'symlink') symlinkSync(canary, path);
    if (kind === 'hardlink') linkSync(canary, path);
    if (kind === 'public') { writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 }); chmodSync(path, 0o644); assert.equal(statSync(path).mode & 0o777, 0o644); }
    guard = OwnedStorage.fromEnvironment(f.paths); rejected(() => guard.observeMigrationOwner(path));
    assert.deepEqual(readFileSync(canary), bytes); assert.ok(existsSync(path));
  } finally { guard?.close(); assert.equal(heldFixtureDescriptors(f), 0); f.cleanup(); }
});
for (const change of ['identity', 'raw bytes']) test(`owned publisher dead owner retains its initial ${change} before cleanup`, async () => {
  const f = fixture(), original = OwnedStorage.prototype.observeMigrationOwner; let owner, preserved, backup, backupBytes, changed = false;
  try {
    dynamicMigrationSeed(f); await ownedMigrationCrash(f, 'after-vacuum');
    owner = join(f.directory, readdirSync(f.directory).find(name => name.endsWith('.owner.json')));
    backup = dynamicAttemptLeaf(f, 'backup'); backupBytes = readFileSync(backup);
    OwnedStorage.prototype.observeMigrationOwner = function (path) {
      const observation = original.call(this, path);
      if (path === owner && !changed) {
        changed = true; preserved = Buffer.from(observation.bytes);
        if (change === 'identity') { const before = statSync(path); renameSync(path, path + '.saved'); writeFileSync(path, preserved, { flag: 'wx', mode: 0o600 }); assert.notEqual(statSync(path).ino, before.ino); }
        else { const before = statSync(path); preserved = Buffer.concat([preserved, Buffer.from('\n')]); writeFileSync(path, preserved); assert.equal(statSync(path).ino, before.ino); }
      }
      return observation;
    };
    assert.throws(() => openDatabase(f.paths.dbPath), change === 'identity' ? /OWNED_STORAGE: migration file binding changed/ : /attempt owner sidecar changed before cleanup/);
    assert.equal(changed, true); assert.deepEqual(readFileSync(owner), preserved); assert.deepEqual(readFileSync(backup), backupBytes); assert.equal(heldFixtureDescriptors(f), 0);
  } finally { OwnedStorage.prototype.observeMigrationOwner = original; f.cleanup(); }
});

for (const change of ['owner UID metadata', 'replacement after actual read']) test(`owned publisher observation rejects ${change} and closes its read descriptor`, async () => {
  const f = fixture(); let guard, reads = 0, changed = false;
  const fs = await import('node:fs'), { syncBuiltinESMExports } = await import('node:module');
  const originalRead = fs.default.readFileSync, originalStat = fs.default.lstatSync;
  try {
    const path = schemaMigrationBackupPath(f.paths.dbPath, 17, 18) + '.attempt-12345678-1234-4123-8123-123456789abc.owner.json';
    const bytes = Buffer.from(JSON.stringify({ ownerPid: process.pid + 1 })); writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 });
    const id = statSync(path); guard = OwnedStorage.fromEnvironment(f.paths);
    fs.default.lstatSync = function (named, ...args) { const result = originalStat.call(this, named, ...args); if (named === path && change === 'owner UID metadata') { changed = true; result.uid = typeof result.uid === 'bigint' ? BigInt(process.getuid() + 1) : process.getuid() + 1; } return result; };
    fs.default.readFileSync = function (fd, ...args) {
      const result = originalRead.call(this, fd, ...args);
      if (typeof fd === 'number' && fstatSync(fd).ino === id.ino) {
        reads++;
        if (change === 'replacement after actual read' && !changed) { changed = true; renameSync(path, path + '.saved'); writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 }); }
      }
      return result;
    };
    syncBuiltinESMExports(); rejected(() => guard.observeMigrationOwner(path)); assert.equal(changed, true);
    assert.equal(reads, change === 'owner UID metadata' ? 0 : 1);
    console.log(JSON.stringify({ event: 'owned_publisher_controlled_io_boundary', change, controlledMetadata: change === 'owner UID metadata', actualReads: reads }));
    fs.default.readFileSync = originalRead; fs.default.lstatSync = originalStat; syncBuiltinESMExports();
    assert.deepEqual(readFileSync(path), bytes); guard.close(); guard = null; assert.equal(heldFixtureDescriptors(f), 0);
  } finally { fs.default.readFileSync = originalRead; fs.default.lstatSync = originalStat; syncBuiltinESMExports(); guard?.close(); f.cleanup(); }
});

for (const format of [1, 2]) test(`owned publisher legacy format${format} birthless live peer retains its inode binding`, async () => {
  const f = fixture(); let peer, owner, saved, originalOwner, oldInode, replacement, db, error;
  const Database = createRequire(new URL('../packages/knowledge-core/package.json', import.meta.url))('better-sqlite3');
  const originalClose = Database.prototype.close, closed = [];
  try {
    dynamicMigrationSeed(f); peer = ownedBarrierMigration(f, `legacy-format${format}`);
    const until = Date.now() + 10000;
    while (!existsSync(peer.ready)) { if (Date.now() > until) throw new Error('legacy peer fixture readiness timeout'); await new Promise(resolve => setTimeout(resolve, 5)); }
    assert.equal(peer.child.exitCode, null); process.kill(peer.child.pid, 0);
    owner = join(f.directory, readdirSync(f.directory).find(name => name.endsWith('.owner.json')));
    originalOwner = readFileSync(owner); oldInode = statSync(owner).ino;
    const legacy = JSON.parse(originalOwner); assert.equal(legacy.ownerPid, peer.child.pid);
    assert.equal(legacy.sourcePath, f.paths.dbPath); assert.ok(legacy.sourceIdentity.files.length > 0);
    legacy.format = format; delete legacy.ownerProcessStartToken;
    const bytes = Buffer.from(JSON.stringify(legacy) + '\n'); writeFileSync(owner, bytes);
    assert.equal(statSync(owner).ino, oldInode);
    Database.prototype.close = function (...args) { const result = originalClose.apply(this, args); closed.push(this); return result; };
    try { db = openDatabase(f.paths.dbPath, { onSchemaMaintenance(event) {
      if (event.operation !== 'schema-migration-backup' || event.phase !== 'start' || replacement) return;
      saved = owner + '.saved'; renameSync(owner, saved); writeFileSync(owner, bytes, { flag: 'wx', mode: 0o600 });
      replacement = statSync(owner); assert.notEqual(replacement.ino, oldInode); assert.equal(replacement.nlink, 1);
      assert.equal(replacement.mode & 0o777, 0o600); assert.deepEqual(readFileSync(owner), bytes);
    } }); } catch (caught) { error = caught; } finally { db?.close(); db = null; }
    console.log(JSON.stringify({ event: 'owned_publisher_legacy_live_peer_boundary', format, peerPid: peer.child.pid, oldInode, replacementInode: replacement?.ino, errorCode: error?.code ?? null, errorMessage: error?.message ?? null, actualNativeClosed: closed.length > 0 && closed.every(connection => connection.open === false), fixtureFDs: heldFixtureDescriptors(f) }));
    assert.ok(replacement); assert.equal(error?.code, 'OWNED_STORAGE'); assert.match(error.message, /migration file binding changed/);
    assert.deepEqual(readFileSync(owner), bytes); assert.equal(heldFixtureDescriptors(f), 0);
    assert.ok(closed.length > 0); assert.ok(closed.every(connection => connection.open === false));
  } finally {
    db?.close();
    Database.prototype.close = originalClose;
    // Restore only this fixture's original inode and bytes before releasing the
    // genuine publisher. The replacement is a controlled private canary.
    if (saved && existsSync(saved)) { assert.equal(statSync(saved).ino, oldInode); assert.equal(statSync(owner).ino, replacement.ino); rmSync(owner); renameSync(saved, owner); }
    if (owner && originalOwner) { assert.equal(statSync(owner).ino, oldInode); writeFileSync(owner, originalOwner); }
    if (peer) { if (!existsSync(peer.release)) writeFileSync(peer.release, 'release', { mode: 0o600 }); const result = await peer.done; assert.equal(result.code, 0, result.errors); assert.equal(result.signal, null); assert.match(result.output, /^18\n$/); }
    assert.equal(heldFixtureDescriptors(f), 0); f.cleanup();
  }
});

function ownedUpdateBarrierMigration(f) {
  const ready = join(f.root, 'update.ready'), release = join(f.root, 'update.release'), moved = join(f.root, 'update.moved'), finish = join(f.root, 'update.finish');
  const entry = new URL('../packages/knowledge-core/dist/index.js', import.meta.url).href;
  const storage = new URL('../packages/knowledge-core/dist/owned-storage.js', import.meta.url).href;
  const script = `import {openDatabase} from ${JSON.stringify(entry)}; import {OwnedStorage} from ${JSON.stringify(storage)}; import {existsSync,writeFileSync,lstatSync} from 'node:fs';
const wait = path => { const until=Date.now()+10000; while(!existsSync(path)) {if(Date.now()>until)throw new Error('owner update fixture barrier timeout');Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,5);}};
const rename=OwnedStorage.prototype.migrationRename;let waited=false;
OwnedStorage.prototype.migrationRename=function(source,target) {if(!waited && source.includes('.owner.json.update-')) {waited=true;const s=lstatSync(source);writeFileSync(process.argv[2],JSON.stringify({source,target,dev:s.dev,ino:s.ino,pid:process.pid}),{flag:'wx',mode:0o600});wait(process.argv[3]);const result=rename.call(this,source,target);writeFileSync(process.argv[4],'moved',{flag:'wx',mode:0o600});wait(process.argv[5]);return result;}return rename.call(this,source,target);};
const db=openDatabase(process.argv[1]);db.close();`;
  const child = spawn(process.execPath, ['--input-type=module', '--eval', script, f.paths.dbPath, ready, release, moved, finish], {cwd:f.home,env:{...process.env,HOME:f.home},stdio:['ignore','pipe','pipe']});
  let output='',errors='';
  child.stdout.on('data',b=>output+=b);child.stderr.on('data',b=>errors+=b);
  const done=new Promise((resolve,reject)=>{const timer=setTimeout(()=>child.kill('SIGKILL'),15000);child.once('error',error=>{clearTimeout(timer);reject(error);});child.once('close',(code,signal)=>{clearTimeout(timer);console.log(JSON.stringify({event:'owned_update_barrier_child_reaped',pid:child.pid,code,signal,output,errors}));resolve({code,signal,output,errors});});});
  return {child,ready,release,moved,finish,done};
}
for (const mutation of ['none', 'case-only', 'symlink', 'hardlink', 'public', 'missing-target', 'replacement', 'unrelated-owner', 'unrelated-source', 'self-owner', 'birthless', 'wrong-birth', 'missing-phase', 'held-source', 'held-target', 'replacement-after-read', 'parent-replacement']) test(
  mutation === 'none' ? 'owned dynamic S3A2 deterministic live owner update rename between checked lstat and exact entry' : `owned dynamic S3A2 owner update transition rejects ${mutation}`, async () => {
  const f=fixture();let peer,guard,changed=false,armed=false,mutated=false,canary,canaryBytes,reads=0;
  const fs=await import('node:fs'),{syncBuiltinESMExports}=await import('node:module'),originalStat=fs.default.lstatSync,originalRead=fs.default.readFileSync,originalFrom=OwnedStorage.fromEnvironment;
  try {
    dynamicMigrationSeed(f);peer=ownedUpdateBarrierMigration(f);
    await waitOwnedBarrierReady([peer]);
    const transition=JSON.parse(readFileSync(peer.ready,'utf8'));
    OwnedStorage.fromEnvironment=function(...args){
      const held=originalFrom.apply(this,args);guard=held;
      if(mutation==='held-source')held.migrationRead(transition.source);
      if(mutation==='held-target')held.migrationRead(transition.target);
      armed=true;return held;
    };
    fs.default.readFileSync=function(fd,...args){
      const result=originalRead.call(this,fd,...args);
      if(mutation==='replacement-after-read' && typeof fd==='number' && fstatSync(fd).ino===transition.ino){
        reads++;if(!mutated){mutated=true;canaryBytes=Buffer.from(result);renameSync(transition.target,transition.target+'.saved');writeFileSync(transition.target,canaryBytes,{flag:'wx',mode:0o600});canary=transition.target;}
      }return result;
    };
    fs.default.lstatSync=function(path,...args){
      const actual=originalStat.call(this,path,...args);
      if(armed && path===transition.source && !changed){
        changed=true;assert.equal(String(actual.dev),String(transition.dev));assert.equal(String(actual.ino),String(transition.ino));
        writeFileSync(peer.release,'release',{flag:'wx',mode:0o600});
        const until=Date.now()+10000;while(!existsSync(peer.moved)){if(Date.now()>until)throw new Error('owner update rename timeout');Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,5);}
        const target=originalStat(transition.target);
        canary=transition.target;canaryBytes=originalRead(transition.target);
        if(!['none','held-source','held-target','replacement-after-read'].includes(mutation)){
          mutated=true;
          if(mutation==='case-only'){canary=transition.source.replace('.update-','.UPDATE-');renameSync(transition.target,canary);}
          if(mutation==='symlink'){canary=transition.target+'.saved';renameSync(transition.target,canary);symlinkSync(canary,transition.target);}
          if(mutation==='hardlink'){canary=join(f.root,'update-hardlink-canary');linkSync(transition.target,canary);}
          if(mutation==='public')chmodSync(transition.target,0o644);
          if(mutation==='missing-target'){canary=transition.target+'.saved';renameSync(transition.target,canary);}
          if(mutation==='replacement'){renameSync(transition.target,transition.target+'.saved');writeFileSync(transition.target,canaryBytes,{flag:'wx',mode:0o600});}
          if(['unrelated-owner','unrelated-source','self-owner','birthless','wrong-birth','missing-phase'].includes(mutation)){
            const owner=JSON.parse(canaryBytes);
            if(mutation==='unrelated-owner')owner.attemptId='12345678-1234-4123-8123-123456789abc';
            if(mutation==='unrelated-source')owner.sourceIdentity.files[0].ino+=1;
            if(mutation==='self-owner')owner.ownerPid=process.pid;
            if(mutation==='birthless')delete owner.ownerProcessStartToken;
            if(mutation==='wrong-birth'){
              const token=owner.ownerProcessStartToken;
              if(token.startsWith('darwin-v2:')){const id=JSON.parse(Buffer.from(token.slice('darwin-v2:'.length),'base64url'));id.commandSha256='0'.repeat(64);owner.ownerProcessStartToken='darwin-v2:'+Buffer.from(JSON.stringify(id)).toString('base64url');}
              else if(token.startsWith('linux:')||token.startsWith('win32:'))owner.ownerProcessStartToken=token.replace(/[0-9]+$/,value=>String(BigInt(value)+1n));
              else owner.ownerProcessStartToken=process.platform+':Mon Jan 1 00:00:00 2001';
            }
            if(mutation==='missing-phase')delete owner.backupIdentity;
            canaryBytes=Buffer.from(JSON.stringify(owner));writeFileSync(transition.target,canaryBytes);
          }
          if(mutation==='parent-replacement'){renameSync(f.directory,f.directory+'.saved');mkdirSync(f.directory,{mode:0o700});canary=join(f.directory+'.saved',transition.target.split('/').at(-1));}
        }
        console.log(JSON.stringify({event:'owned_update_checked_interleaving',phase:'after-source-lstat-before-exact-entry',leaf:transition.source.split('/').at(-1),sourceAbsent:!existsSync(transition.source),targetExact:readdirSync(f.directory).includes(transition.target.split('/').at(-1)),observedDev:String(actual.dev),observedIno:String(actual.ino),targetDev:String(target.dev),targetIno:String(target.ino),peerPid:peer.child.pid}));
      }
      return actual;
    };syncBuiltinESMExports();
    // Exercise the public open and its initial checkPersistence against a real
    // schema publisher paused inside the real migrationRename boundary.
    if(mutation==='none'){const db=openDatabase(f.paths.dbPath);db.close();}
    else rejected(()=>openDatabase(f.paths.dbPath));
    assert.equal(changed,true);
    if(!['none','held-source','held-target'].includes(mutation))assert.equal(mutated,true);
    if(mutation==='replacement-after-read')assert.equal(reads,1);
    assert.deepEqual(originalRead(canary),canaryBytes);
    if(mutation==='none'){writeFileSync(peer.finish,'finish',{flag:'wx',mode:0o600});const result=await peer.done;assert.equal(result.code,0,result.errors);assert.equal(result.signal,null);}
  } finally {
    fs.default.lstatSync=originalStat;fs.default.readFileSync=originalRead;OwnedStorage.fromEnvironment=originalFrom;syncBuiltinESMExports();guard?.close();
    if(peer){if(peer.child.exitCode===null&&peer.child.signalCode===null)peer.child.kill('SIGKILL');await peer.done;}
    assert.equal(heldFixtureDescriptors(f),0);f.cleanup();
  }
});

async function waitOwnedBarrierReady(peers) {
  const until = Date.now() + 10000;
  const terminal = peers.map(peer => peer.done.then(result => ({ peer, result })));
  const failTerminal = ({ peer, result }) => {
    throw new Error(`fixture publisher ${peer.name ?? peer.child.pid} exited before readiness: ${result.errors.trim()} code=${result.code} signal=${result.signal}`);
  };
  while (!peers.every(peer => existsSync(peer.ready))) {
    if (Date.now() > until) throw new Error('fixture readiness timeout');
    let timer;
    try {
      const ended = await Promise.race([...terminal, new Promise(resolve => { timer = setTimeout(() => resolve(null), 5); })]);
      if (ended) failTerminal(ended);
    } finally { clearTimeout(timer); }
  }
  for (const peer of peers)
    if (peer.child.exitCode !== null || peer.child.signalCode !== null)
      failTerminal({ peer, result: await peer.done });
}
test('owned dynamic S3A2 readiness surfaces actual child terminal failure promptly', async () => {
  const f=fixture();let peer;const started=Date.now();
  try {
    peer=ownedBarrierMigration(f,'terminal-control', "process.stderr.write('owned readiness terminal sentinel');process.exit(23);");
    await assert.rejects(waitOwnedBarrierReady([peer]), /owned readiness terminal sentinel.*code=23/);
    assert.ok(Date.now()-started<2000,'actual child failure must surface without consuming the 10s readiness budget');
    const result=await peer.done;assert.equal(result.code,23);assert.equal(result.signal,null);assert.equal(existsSync(peer.ready),false);
  } finally {
    if(peer){if(peer.child.exitCode===null&&peer.child.signalCode===null)peer.child.kill('SIGKILL');await peer.done;}
    assert.equal(heldFixtureDescriptors(f),0);f.cleanup();
  }
});
