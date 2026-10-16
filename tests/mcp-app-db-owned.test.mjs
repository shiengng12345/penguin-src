import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import cp from 'node:child_process';
import { join, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { before, after, test } from 'node:test';
import ts from 'typescript';

const repo = process.cwd();
const wrapperRoot = process.env.BROKER_PHASE_E_NATIVE_FIXTURE_ROOT;
assert(wrapperRoot && fs.realpathSync(wrapperRoot) === wrapperRoot, 'protected wrapper required');
const mode = process.env.PENGUIN_APPDB_TEST_DRIVER ?? 'cli';
assert(['native', 'cli'].includes(mode));
let app, moduleRoot;
const modules = [];
const sha = b => createHash('sha256').update(b).digest('hex');
const publishedG = '/private/var/tmp/penguin-phase-e-current-full-startup-r7-gxzuwD/attempts/native-r13-JVl0VZ/fixtures/penguin-phase-e-native-full-GB1bUK/home/.penguin/runtimes/1.16.0-2d764b293bfbf070';
function transpile(path) {
  return ts.transpileModule(fs.readFileSync(path, 'utf8'), { compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2022 } }).outputText;
}
function dataUrl(text) { return 'data:text/javascript;base64,' + Buffer.from(text).toString('base64'); }
before(async () => {
  moduleRoot = fs.mkdtempSync(join(wrapperRoot, 'appdb-test-modules-'));
  let text = transpile(join(repo, 'packages/mcp/src/app-db.ts'));
  const core = dataUrl(transpile(join(repo, 'packages/knowledge-core/src/owned-storage.ts')));
  text = text.replace(/from ["']@penguin\/knowledge-core["']/g, 'from ' + JSON.stringify(core));
  const helper = join(repo, 'packages/mcp/src/owned-app-db.ts');
  if (fs.existsSync(helper)) {
    const boundary = dataUrl(transpile(helper).replace(/from ["']@penguin\/knowledge-core["']/g, 'from ' + JSON.stringify(core)));
    text = text.replace(/from ["']\.\/owned-app-db\.js["']/g, 'from ' + JSON.stringify(boundary));
  }
  const path = join(moduleRoot, 'actual-app-db.mjs'); fs.writeFileSync(path, text, { flag: 'wx', mode: 0o600 }); modules.push(path);
  console.log(JSON.stringify({event:'transpiled_binding',mode,typescript:ts.version,compiler:{module:'ES2022',target:'ES2022'},source:sha(fs.readFileSync(join(repo,'packages/mcp/src/app-db.ts'))),helper:sha(fs.readFileSync(helper)),core:sha(fs.readFileSync(join(repo,'packages/knowledge-core/src/owned-storage.ts'))),output:{path,bytes:Buffer.byteLength(text),sha256:sha(text)},rewrite:'Exact core bare and private helper relative imports to actual-source transpiled data URLs; no driver/SQL logic rewrite'}));
  if (mode === 'native') {
    assert.equal(process.version,'v22.23.1');assert.equal(process.versions.modules,'127');
    app = await import(pathToFileURL(path));
    const req = createRequire(path); const resolved = req.resolve('better-sqlite3'); assert.equal(resolved,join(publishedG,'node_modules/better-sqlite3/lib/index.js'));
    console.log(JSON.stringify({ event: 'actual_driver_resolution', mode, runtime: process.version, abi: process.versions.modules, resolved }));
  } else app = await import(dataUrl(text));
});
after(() => { if(mode==='native'){const loaded=Object.keys(createRequire(modules[0]).cache).filter(p=>p.endsWith('.node'));const expected=join(publishedG,'node_modules/better-sqlite3/build/Release/better_sqlite3.node');assert.deepEqual(loaded,[expected]);console.log(JSON.stringify({event:'actual_native_addon',loaded,bytes:fs.statSync(expected).size,sha256:sha(fs.readFileSync(expected))}));} const s = fs.lstatSync(moduleRoot); assert(s.isDirectory() && s.uid === process.getuid()); fs.rmSync(moduleRoot, { recursive: true }); });
const entryNames = ['readAppValues', 'listAppValueKeys', 'readDefaultHeaders', 'readRequestHistory', 'readSavedRequests', 'desktopStateStatus'];
function call(name, path) {
  switch (name) {
    case 'readAppValues': return app.readAppValues(path, ['marker']);
    case 'listAppValueKeys': return app.listAppValueKeys(path);
    case 'readDefaultHeaders': return app.readDefaultHeaders({ dbPath: path, protocol: 'rest' });
    case 'readRequestHistory': return app.readRequestHistory({ dbPath: path });
    case 'readSavedRequests': return app.readSavedRequests({ dbPath: path });
    case 'desktopStateStatus': return app.desktopStateStatus(path);
  }
}
function identity(path) { const s = fs.lstatSync(path, { bigint: true }); return { dev: String(s.dev), ino: String(s.ino), uid: String(s.uid) }; }
function fixture() {
  const root = fs.mkdtempSync(join(wrapperRoot, 'appdb-owned-')); const home = join(root, 'home'), parent = join(home, '.penguin');
  fs.mkdirSync(home, { mode: 0o700 }); fs.mkdirSync(parent, { mode: 0o700 });
  const db = join(parent, 'penguin.sqlite3');
  const sql = `CREATE TABLE app_kv(key TEXT PRIMARY KEY,value TEXT,updated_at INTEGER);
CREATE TABLE request_history(entry_json TEXT,timestamp INTEGER);
CREATE TABLE saved_requests(entry_json TEXT,saved_at INTEGER);
INSERT INTO app_kv VALUES('marker','fixture-only',0);
INSERT INTO app_kv VALUES('rest:secret:test','synthetic-never-return',0);
INSERT INTO app_kv VALUES('penguin-default-headers','{"rest":[{"key":"x-fixture","value":"fixture-only","enabled":true}]}',0);
INSERT INTO request_history VALUES('{"id":"fixture-history","protocol":"rest","requestBody":"{}"}',1);
INSERT INTO saved_requests VALUES('{"id":"fixture-saved","protocol":"rest","requestBody":"{}"}',1);`;
  cp.execFileSync('rtk', ['proxy', '/usr/bin/sqlite3', db, sql], { timeout: 10000, stdio: 'ignore' }); fs.chmodSync(db, 0o600);
  const context = { version: 1, root, home, rootIdentity: identity(root), homeIdentity: identity(home) };
  const initial = new Map([root, home, parent, db].map(p => [p, identity(p)]));
  return { root, home, parent, db, context, initial, cleanup() {
    const s = fs.lstatSync(root); assert(s.isDirectory() && s.uid === process.getuid()); fs.rmSync(root, { recursive: true });
    assert(!fs.existsSync(root));
  } };
}
function owned(f, run, ...supplied) {
  const marker = supplied.length > 0 ? supplied[0] : '1';
  const raw = supplied.length > 1 ? supplied[1] : JSON.stringify(f.context);
  const old = [process.env.PENGUIN_KNOWLEDGE_OWNED_MODE, process.env.PENGUIN_KNOWLEDGE_OWNED_CONTEXT];
  if (marker === undefined) delete process.env.PENGUIN_KNOWLEDGE_OWNED_MODE; else process.env.PENGUIN_KNOWLEDGE_OWNED_MODE = marker;
  if (raw === undefined) delete process.env.PENGUIN_KNOWLEDGE_OWNED_CONTEXT; else process.env.PENGUIN_KNOWLEDGE_OWNED_CONTEXT = raw;
  try { return run(); } finally { for (const [i, key] of ['PENGUIN_KNOWLEDGE_OWNED_MODE','PENGUIN_KNOWLEDGE_OWNED_CONTEXT'].entries()) { if (old[i] === undefined) delete process.env[key]; else process.env[key] = old[i]; } }
}
function rejectReaders(f, path = f.db) {
  for (const name of entryNames) assert.throws(() => call(name, path), e => ['OWNED_STORAGE','OWNED_APP_DB'].includes(e.code), name + ' must reject boundary, not incidental SQL failure');
}
function fdSample(f) {
  const ids = [...f.initial.values(), ...[f.root, f.home, f.parent, f.db].flatMap(p => { try { return [identity(p)]; } catch (e) { if (e.code === 'ENOENT') return []; throw e; } })];
  const found = [];
  for (const name of fs.readdirSync('/dev/fd')) if (/^[0-9]+$/.test(name)) try { const s = fs.fstatSync(Number(name), { bigint: true }); if (ids.some(i => i.dev === String(s.dev) && i.ino === String(s.ino))) found.push(Number(name)); } catch (e) { assert.equal(e.code, 'EBADF'); }
  assert.deepEqual(found, [], 'selected fixture directory/database descriptors must close');
}
test('all six owned readers return meaningful canonical explicit and default results', () => {
  const f = fixture(); try { owned(f, () => {
    for (const path of [f.db, undefined]) {
      assert.equal(call('readAppValues', path).marker, 'fixture-only'); assert(!call('listAppValueKeys', path).includes('rest:secret:test'));
      assert.equal(call('readDefaultHeaders', path).rest[0].value, 'fixture-only'); assert.equal(call('readRequestHistory', path)[0].id, 'fixture-history'); assert.equal(call('readSavedRequests', path)[0].id, 'fixture-saved');
      const status = call('desktopStateStatus', path); assert.equal(status.ok, true); assert.equal(status.historyCount, 1); assert.equal(status.savedRequestCount, 1);
    }
  }); fdSample(f); } finally { f.cleanup(); }
});
for (const [label, marker, raw] of [['bad-json','1','{'],['bad-shape','1','{}'],['marker-only','1',undefined],['context-only',undefined,'{}'],['wrong-marker','0','{}']]) test('all six readers fail closed for partial/malformed context: ' + label, () => {
  const f=fixture();try { owned(f,()=> { rejectReaders(f); assert.throws(()=>app.readAppValues(f.db,[]),e=>e.code==='OWNED_STORAGE'); assert.throws(()=>app.readAppValues(f.db,['rest:secret:test']),e=>e.code==='OWNED_STORAGE'); },marker,raw);fdSample(f); } finally {f.cleanup();}
});
for (const variant of ['symlink','hardlink','directory','fifo','public-mode','case-alias']) test('all six readers reject unsafe canonical database: ' + variant, () => {
  const f=fixture();try { const saved=f.db+'.retained';fs.renameSync(f.db,saved);
    if(variant==='symlink')fs.symlinkSync(saved,f.db);if(variant==='hardlink')fs.linkSync(saved,f.db);if(variant==='directory')fs.mkdirSync(f.db,{mode:0o700});if(variant==='fifo')cp.execFileSync('rtk',['proxy','mkfifo','-m','600',f.db],{timeout:10000,stdio:'ignore'});if(variant==='public-mode'){fs.renameSync(saved,f.db);fs.chmodSync(f.db,0o644);}if(variant==='case-alias')fs.renameSync(saved,join(f.parent,'PENGUIN.SQLITE3'));
    owned(f,()=>rejectReaders(f));fdSample(f);
  } finally {f.cleanup();}
});
for(const suffix of ['-wal','-shm','-journal']) for(const variant of ['symlink','hardlink','directory','fifo','public-mode']) test('present '+suffix+' is rejected before read and fastpath: '+variant,()=>{
 const f=fixture();try{const target=join(f.root,'outside-canary');fs.writeFileSync(target,'creator-owned-canary',{flag:'wx',mode:0o600});const leaf=f.db+suffix;
 if(variant==='symlink')fs.symlinkSync(target,leaf);if(variant==='hardlink')fs.linkSync(target,leaf);if(variant==='directory')fs.mkdirSync(leaf,{mode:0o700});if(variant==='fifo')cp.execFileSync('rtk',['proxy','mkfifo','-m','600',leaf],{timeout:10000,stdio:'ignore'});if(variant==='public-mode'){fs.writeFileSync(leaf,'',{flag:'wx',mode:0o600});fs.chmodSync(leaf,0o644);assert.equal(fs.statSync(leaf).mode&0o777,0o644);}
 owned(f,()=>{rejectReaders(f);assert.throws(()=>app.readAppValues(f.db,[]),e=>e.code==='OWNED_APP_DB');fs.unlinkSync(f.db);rejectReaders(f);assert.throws(()=>app.readAppValues(f.db,['rest:secret:test']),e=>e.code==='OWNED_APP_DB');});assert.equal(fs.readFileSync(target,'utf8'),'creator-owned-canary');fdSample(f);
 }finally{f.cleanup();}
});
test('raw outside, dot segments and parent case aliases are rejected before normalization',()=>{const f=fixture();try{owned(f,()=>{for(const p of [join(f.root,'outside.sqlite3'),f.parent+'/./penguin.sqlite3',f.parent+'/../.penguin/penguin.sqlite3',f.home+'/.PENGUIN/penguin.sqlite3'])rejectReaders(f,p);});}finally{f.cleanup();}});
for(const part of ['root','home','parent']) test('unsafe '+part+' directory fails all readers and closes held descriptors',()=>{const f=fixture();try{fs.chmodSync(f[part],0o755);owned(f,()=>rejectReaders(f));fdSample(f);}finally{f.cleanup();}});
for(const part of ['root','home']) test('context '+part+' identity mismatch is rejected',()=>{const f=fixture();try{f.context[part+'Identity'].ino='1';owned(f,()=>rejectReaders(f));fdSample(f);}finally{f.cleanup();}});
test('canonical missing DB and absent parent return empty only after owned validation',()=>{const f=fixture();try{fs.unlinkSync(f.db);owned(f,()=>{assert.deepEqual(app.readAppValues(f.db,[]),{});assert.deepEqual(app.listAppValueKeys(),[]);assert.equal(app.desktopStateStatus().ok,true);});fs.rmdirSync(f.parent);owned(f,()=>{assert.deepEqual(app.readAppValues(undefined,['marker']),{});assert.equal(app.desktopStateStatus().exists,false);});fdSample(f);}finally{f.cleanup();}});
test('CLI uses actual readonly argument and preserves quoting and synchronous return',(t)=>{if(mode!=='cli'){t.skip('actual native route; CLI policy exercised separately');return;}const f=fixture();const original=cp.execFileSync,calls=[];try{cp.execFileSync=function(command,args,options){calls.push({command,args,timeout:options.timeout,maxBuffer:options.maxBuffer});return original(command,args,options);};syncBuiltinESMExports();owned(f,()=>assert.equal(app.readAppValues(f.db,["marker","it's-quoted?"]).marker,'fixture-only'));assert(calls.length);for(const c of calls){assert.equal(c.command,'/usr/bin/sqlite3');assert(c.args.includes('-readonly'));assert.equal(c.timeout,10000);assert.equal(c.maxBuffer,16*1024*1024);}fdSample(f);}finally{cp.execFileSync=original;syncBuiltinESMExports();f.cleanup();}});

function observeActualRead(afterRead) {
  const connections = []; let reads = 0, restore;
  if (mode === 'cli') {
    const original = cp.execFileSync;
    cp.execFileSync = function(...args) { const value = original(...args); if(args[0] === '/usr/bin/sqlite3') { reads++; afterRead(); } return value; };
    syncBuiltinESMExports(); restore = () => { cp.execFileSync = original; syncBuiltinESMExports(); };
  } else {
    const Driver = createRequire(modules[0])('better-sqlite3'), original = Driver.prototype.prepare;
    Driver.prototype.prepare = function(...args) { const statement = original.apply(this,args), all = statement.all; connections.push(this); statement.all = function(...params) { const value = all.apply(this,params); reads++; afterRead(); return value; }; return statement; };
    restore = () => { Driver.prototype.prepare = original; };
  }
  return { restore, closed() { assert(reads > 0, 'real SQL result observed'); for(const db of connections) assert.equal(db.open,false,'actual native connection closed'); } };
}
for (const part of ['root','home','parent','db','-wal','-shm','-journal']) test('actual read result cannot escape after controlled replacement: '+part,()=>{
 const f=fixture();let observer;const target=part.startsWith('-')?f.db+part:f[part];let originalBytes;
 try {
  if(part.startsWith('-'))fs.writeFileSync(target,'',{flag:'wx',mode:0o600});
  if(part==='db')originalBytes=fs.readFileSync(f.db);
  let changed=false;
  observer=observeActualRead(()=>{
   if(changed)return;changed=true;
   fs.renameSync(target,target+'.retained');
   if(['root','home','parent'].includes(part))fs.mkdirSync(target,{mode:0o700});else fs.writeFileSync(target,'replacement-canary',{flag:'wx',mode:0o600});
  });
  owned(f,()=>assert.throws(()=>app.readAppValues(f.db,['marker']),e=>e.code==='OWNED_APP_DB'));
  observer.closed();observer.restore();observer=undefined;
  assert.equal(changed,true);
  if(part==='db'){assert.deepEqual(fs.readFileSync(f.db+'.retained'),originalBytes);assert.equal(fs.readFileSync(f.db,'utf8'),'replacement-canary');}
  if(part.startsWith('-'))assert.equal(fs.readFileSync(target,'utf8'),'replacement-canary');
  // Retain the original ancestor/bytes while the real native connection closes.
  if(part==='root'){fs.rmdirSync(f.root);fs.renameSync(f.root+'.retained',f.root);}
  fdSample(f);
 }finally{observer?.restore();if(fs.existsSync(f.root+'.retained')){fs.rmSync(f.root,{recursive:true});fs.renameSync(f.root+'.retained',f.root);}f.cleanup();}
});
test('held descriptor zero closes after both successful read and constructor failure', async()=>{
 const f=fixture();const script=join(moduleRoot,'fd-zero-child.mjs');
 const code=`import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';import {pathToFileURL} from 'node:url';
const [modulePath,raw,mode]=process.argv.slice(2), context=JSON.parse(raw),text=fs.readFileSync(modulePath,'utf8');
const app=await import(mode==='native'?pathToFileURL(modulePath):'data:text/javascript;base64,'+Buffer.from(text).toString('base64'));
const originalOpen=fs.openSync,originalClose=fs.closeSync;let heldZero=0,closedZero=0;
fs.closeSync(0);fs.openSync=function(path,...args){const fd=originalOpen(path,...args);if(path===context.root&&fd===0)heldZero++;return fd;};fs.closeSync=function(fd){if(fd===0)closedZero++;return originalClose(fd);};syncBuiltinESMExports();
process.env.PENGUIN_KNOWLEDGE_OWNED_MODE='1';process.env.PENGUIN_KNOWLEDGE_OWNED_CONTEXT=raw;
assert.equal(app.readAppValues(undefined,['marker']).marker,'fixture-only');assert.throws(()=>fs.fstatSync(0),e=>e.code==='EBADF');
const wrong={...context,homeIdentity:{...context.homeIdentity,ino:'1'}};process.env.PENGUIN_KNOWLEDGE_OWNED_CONTEXT=JSON.stringify(wrong);assert.throws(()=>app.readAppValues(undefined,[]),e=>e.code==='OWNED_APP_DB');assert.throws(()=>fs.fstatSync(0),e=>e.code==='EBADF');
assert.equal(heldZero,2);assert(closedZero>=2);assert.equal(originalOpen('/dev/null',fs.constants.O_RDONLY),0);fs.openSync=originalOpen;fs.closeSync=originalClose;syncBuiltinESMExports();console.log(JSON.stringify({event:'fd0_closed',heldZero,closedZero,runtime:process.version,abi:process.versions.modules}));`;
 fs.writeFileSync(script,code,{flag:'wx',mode:0o600});let child,timer;
 try{
  child=cp.spawn(process.execPath,[script,modules[0],JSON.stringify(f.context),mode],{stdio:['ignore','pipe','pipe']});let stdout='',stderr='';child.stdout.on('data',b=>{stdout+=b;assert(stdout.length<32768);});child.stderr.on('data',b=>{stderr+=b;assert(stderr.length<32768);});
  timer=setTimeout(()=>child.kill('SIGTERM'),5000);const terminal=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',(code,signal)=>resolve({code,signal}));});clearTimeout(timer);
  console.log(JSON.stringify({event:'fd0_child_reaped',pid:child.pid,terminal,stdout,stderr}));assert.equal(terminal.code,0,stderr);assert.equal(terminal.signal,null);assert.match(stdout,/fd0_closed/);fdSample(f);
 }finally{clearTimeout(timer);child?.stdout?.destroy();child?.stderr?.destroy();f.cleanup();}
});
test('absent required root/home and replaced parent bindings fail without fallback',()=>{
 const f=fixture();try{
  owned(f,()=>{fs.renameSync(f.home,f.home+'.retained');try{rejectReaders(f);}finally{fs.renameSync(f.home+'.retained',f.home);}fs.renameSync(f.root,f.root+'.retained');try{rejectReaders(f);}finally{fs.renameSync(f.root+'.retained',f.root);}fs.renameSync(f.parent,f.parent+'.retained');try{fs.symlinkSync(f.parent+'.retained',f.parent);rejectReaders(f);}finally{fs.unlinkSync(f.parent);fs.renameSync(f.parent+'.retained',f.parent);}});fdSample(f);
 }finally{f.cleanup();}
});

test('every sidecar case alias is rejected even with missing main and empty keys',()=>{const f=fixture();try{fs.unlinkSync(f.db);for(const suffix of ['-wal','-shm','-journal']){const alias=f.db+suffix.toUpperCase();fs.writeFileSync(alias,'creator-canary',{flag:'wx',mode:0o600});try{owned(f,()=>{rejectReaders(f);assert.throws(()=>app.readAppValues(f.db,[]),e=>e.code==='OWNED_APP_DB');});assert.equal(fs.readFileSync(alias,'utf8'),'creator-canary');}finally{fs.unlinkSync(alias);}}fdSample(f);}finally{f.cleanup();}});
test('context owner mismatch rejects all readers without reading synthetic values',()=>{const f=fixture();try{f.context.rootIdentity.uid=String(process.getuid()+1);f.context.homeIdentity.uid=f.context.rootIdentity.uid;owned(f,()=>rejectReaders(f));fdSample(f);}finally{f.cleanup();}});
test('controlled wrong-owner metadata fails before database open',()=>{const f=fixture(),original=fs.lstatSync;let seen=0;try{fs.lstatSync=function(path,...args){const s=original(path,...args);if(path===f.db){seen++;Object.defineProperty(s,'uid',{value:typeof s.uid==='bigint'?s.uid+1n:s.uid+1});}return s;};syncBuiltinESMExports();owned(f,()=>rejectReaders(f));assert(seen>0);}finally{fs.lstatSync=original;syncBuiltinESMExports();fdSample(f);f.cleanup();}});
test('real retained WAL content remains readable and final writer close releases sidecars',()=>{if(process.versions.modules!=='127')return;const f=fixture();let writer;try{const Driver=createRequire(join(publishedG,'penguin.mjs'))('better-sqlite3');writer=new Driver(f.db);writer.pragma('journal_mode = WAL');writer.prepare("UPDATE app_kv SET value='wal-fixture-only' WHERE key='marker'").run();for(const suffix of ['-wal','-shm']){assert(fs.existsSync(f.db+suffix));fs.chmodSync(f.db+suffix,0o600);}owned(f,()=>assert.equal(app.readAppValues(f.db,['marker']).marker,'wal-fixture-only'));writer.close();writer=undefined;assert.equal(fs.existsSync(f.db+'-wal'),false);assert.equal(fs.existsSync(f.db+'-shm'),false);fdSample(f);}finally{writer?.close();f.cleanup();}});

test('actual case-only root rename cannot return a result through old canonical spelling',(t)=>{
 const f=fixture(),renamed=f.root.replace('/appdb-owned-','/APPDB-OWNED-');let observer;
 const restore=()=>{if(fs.existsSync(renamed)){assert.deepEqual(identity(renamed),f.initial.get(f.root));if(fs.realpathSync.native(renamed)!==f.root)fs.renameSync(renamed,f.root);}};
 try{
  fs.renameSync(f.root,renamed);const oldSpellingStillResolves=fs.existsSync(f.root),actualCanonical=fs.realpathSync.native(renamed);
  console.log(JSON.stringify({event:'actual_case_volume',oldSpellingStillResolves,actualCanonicalChanged:actualCanonical!==f.root,legacyOldSpelling:fs.realpathSync(f.root),nativeOldSpelling:fs.realpathSync.native(f.root),actualParentLeaf:fs.readdirSync(dirname(f.root)).find(n=>n.toLowerCase()===f.root.split('/').at(-1).toLowerCase()),sameRootIdentity:JSON.stringify(identity(renamed))===JSON.stringify(f.initial.get(f.root))}));
  restore();if(!oldSpellingStillResolves){t.skip('creator volume is case-sensitive; aliases do not reach the same inode');return;}
  assert.notEqual(actualCanonical,f.root);let swapped=false;
  observer=observeActualRead(()=>{if(!swapped){swapped=true;fs.renameSync(f.root,renamed);assert.deepEqual(identity(f.root),f.initial.get(f.root));assert.notEqual(fs.realpathSync.native(f.root),f.root);}});
  owned(f,()=>assert.throws(()=>app.readAppValues(f.db,['marker']),e=>e.code==='OWNED_APP_DB'));
  observer.closed();assert.equal(swapped,true);restore();fdSample(f);
 }finally{observer?.restore();restore();f.cleanup();}
});
