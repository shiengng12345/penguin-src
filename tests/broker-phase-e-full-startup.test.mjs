import assert from 'node:assert/strict';
import test from 'node:test';
import * as full from '../scripts/broker-phase-e-full-startup.mjs';
import * as sampler from '../scripts/broker-phase-e-owned-sampler.mjs';
import { chmodSync, closeSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { runNativeAppOnce } from '../scripts/broker-phase-e-native-run.mjs';
import { launchFullStartupApp } from '../scripts/broker-phase-e-full-startup-run.mjs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const tasks = ['migrate_legacy_pengvi_dir','capture_user_path','checkpoint_product_db','start_package_watcher','sync_knowledge_runtime_on_startup','prewarm','install_cli_command','sync_stable_mcp_server_on_startup','restore_watch_autostart'];
const marker = (task,state,extra={}) => 'PENGUIN_STARTUP '+JSON.stringify({task,state,branch:'owned-full',...(state==='begin'?{}:{error:null}),...extra})+'\n';
const complete = () => tasks.map(task=>marker(task,'begin')+marker(task,'done')).join('');

function executableFixture(t) {
  const directory=fs.realpathSync(root(t)),path=join(directory,'executable');
  writeFileSync(path,Buffer.alloc(130*1024,0x31),{mode:0o700});fs.utimesSync(path,1791000000,1791000000);
  return {directory,path,reference:full.checkedStartupFile(path)};
}

test('executable-only binding always freshly reads held bytes and records ctime-only transitions',t=>{
  const c=executableFixture(t),originalRead=fs.readSync;let reads=0;
  fs.readSync=(...args)=>{reads++;return originalRead(...args);};syncBuiltinESMExports();
  t.after(()=>{fs.readSync=originalRead;syncBuiltinESMExports();});
  const unchanged=full.checkedStartupExecutable(c.reference);assert.ok(reads>=3,'populated generic hash cache cannot skip fresh read');
  assert.equal(unchanged.ctimeTransition,null);assert.equal(unchanged.sha256,c.reference.sha256);
  chmodSync(c.path,0o700);const observed=full.checkedStartupExecutable(c.reference);
  assert.notEqual(observed.observedIdentity.ctimeNs,c.reference.identity.ctimeNs);
  assert.deepEqual(observed.originalIdentity,c.reference.identity);
  assert.deepEqual(observed.ctimeTransition,{fromNs:c.reference.identity.ctimeNs,toNs:observed.observedIdentity.ctimeNs,changedFields:['ctimeNs'],contentSha256Verified:true,cause:'NOT_ATTRIBUTED'});
  assert.equal(observed.freshContentRead,true);assert.equal(observed.heldNamedStableDuringRead,true);
  assert.equal(full.checkedStartupFile(c.path).identity.ctimeNs,observed.observedIdentity.ctimeNs,'generic checked reader retains actual ctime');
});

test('executable-only binding rejects mutations, replacement, aliases and original security-identity drift',async t=>{
  for(const attack of ['same-size-restored-mtime','replacement','mode','hardlink','symlink','owner-reference','size-reference','sha-reference','path-reference','mtime','deadline'])await t.test(attack,t=>{
    const c=executableFixture(t),reference=structuredClone(c.reference);let options={};
    if(attack==='same-size-restored-mtime'){writeFileSync(c.path,Buffer.alloc(c.reference.bytes,0x32));fs.utimesSync(c.path,1791000000,1791000000);assert.equal(fs.lstatSync(c.path,{bigint:true}).mtimeNs.toString(),reference.identity.mtimeNs);}
    if(attack==='replacement'){renameSync(c.path,join(c.directory,'original'));writeFileSync(c.path,Buffer.alloc(reference.bytes,0x31),{mode:0o700});fs.utimesSync(c.path,1791000000,1791000000);}
    if(attack==='mode')chmodSync(c.path,0o600);
    if(attack==='hardlink')linkSync(c.path,join(c.directory,'alias'));
    if(attack==='symlink'){renameSync(c.path,join(c.directory,'original'));symlinkSync(join(c.directory,'original'),c.path);}
    if(attack==='owner-reference')reference.identity.uid=String(process.getuid()+1);
    if(attack==='size-reference')reference.bytes++;
    if(attack==='sha-reference')reference.sha256='0'.repeat(64);
    if(attack==='path-reference')reference.path=join(c.directory,'missing');
    if(attack==='mtime')fs.utimesSync(c.path,1791000001,1791000001);
    if(attack==='deadline')options={deadlineAtMonotonicNs:'0'};
    assert.throws(()=>full.checkedStartupExecutable(reference,options),/executable|alias|deadline|ENOENT|changed|binding/);
  });
});

test('executable-only fresh read rejects ctime changes or named replacement during actual reads',async t=>{
  for(const attack of ['ctime-read-race','replacement-read-race','directory-mode-race'])await t.test(attack,t=>{
    const c=executableFixture(t),originalRead=fs.readSync;let changed=false;
    fs.readSync=(...args)=>{const count=originalRead(...args);if(count>0&&!changed){changed=true;if(attack==='ctime-read-race')chmodSync(c.path,0o700);else if(attack==='directory-mode-race')chmodSync(c.directory,0o755);else{renameSync(c.path,join(c.directory,'original'));writeFileSync(c.path,Buffer.alloc(c.reference.bytes,0x31),{mode:0o700});fs.utimesSync(c.path,1791000000,1791000000);}}return count;};
    syncBuiltinESMExports();
    try{assert.throws(()=>full.checkedStartupExecutable(c.reference),/executable|changed|binding/);assert.equal(changed,true);}
    finally{fs.readSync=originalRead;syncBuiltinESMExports();chmodSync(c.directory,0o700);}
  });
});

test('executable-only fresh hashing consumes the original monotonic deadline without renewal',t=>{
  const c=executableFixture(t),originalRead=fs.readSync,deadline=process.hrtime.bigint()+100000000n;let observedRead=false;
  fs.readSync=(...args)=>{const count=originalRead(...args);if(count>0&&!observedRead){observedRead=true;while(process.hrtime.bigint()<=deadline){}}return count;};
  syncBuiltinESMExports();
  try{assert.throws(()=>full.checkedStartupExecutable(c.reference,{deadlineAtMonotonicNs:deadline.toString()}),/deadline elapsed/);assert.equal(observedRead,true);}
  finally{fs.readSync=originalRead;syncBuiltinESMExports();}
});
test('all private XDG identities fail closed before seed and either dispatch path',async t=>{
  const path=root(t),cli=join(path,'cli'),mcp=join(path,'mcp');mkdirSync(cli);mkdirSync(join(mcp,'dist'),{recursive:true});
  for(const file of [join(cli,'node'),join(cli,'penguin.mjs'),join(mcp,'dist/index.js')])writeFileSync(file,'never executed',{mode:0o600});
  for(const name of ['xdg-config','xdg-cache','xdg-data'])for(const mutation of ['missing','alias','mode','replacement','owner-binding','omitted']) {
    const fixture=full.createFullStartupFixture({parent:path,cliBundle:cli,mcpBundle:mcp}),directory=join(fixture.root,name);
    if(['missing','alias','replacement'].includes(mutation))renameSync(directory,directory+'-original');
    if(mutation==='alias')symlinkSync(directory+'-original',directory);
    if(mutation==='replacement')mkdirSync(directory,{mode:0o700});
    if(mutation==='mode')chmodSync(directory,0o755);
    if(mutation==='owner-binding')fixture.xdgIdentities={...fixture.xdgIdentities,[name]:{...fixture.xdgIdentities?.[name],uid:String(process.getuid()+1)}};
    if(mutation==='omitted')delete fixture.xdgIdentities;
    assert.throws(()=>full.validateFullStartupFixture(fixture),undefined,`${name} ${mutation}`);
    await assert.rejects(full.prepareFullStartupDatabases(fixture,{artifactRoot:path}));
    let spawned=0;const spawnProcess=()=>{spawned++;throw new Error('must not spawn');};
    await assert.rejects(launchFullStartupApp({fixture,appPath:'/unopened/App.app',artifactRoot:path,spawnProcess}));
    for(const appPath of [undefined,'/unopened/App.app'])await assert.rejects(runNativeAppOnce({fullStartupFixture:fixture,appPath,executable:'/unopened/binary',spawnProcess}));
    assert.equal(spawned,0);
  }
});
function root(t) { const path=mkdtempSync(join(tmpdir(),'penguin-full-collector-test-')); t.after(()=>rmSync(path,{recursive:true,force:true})); return path; }

test('exact nine asynchronous terminal records are required; diagnostics remain raw',()=>{
  assert.equal(typeof full.parseFullStartupRecords,'function');
  const raw='diagnostic before\n'+complete()+'diagnostic after\n';
  const result=full.parseFullStartupRecords(raw);
  assert.equal(result.status,'pass'); assert.equal(result.records.length,18);
  assert.equal(result.packageWatcherProof,'registration-only');
  for(const invalid of [complete()+marker(tasks[0],'done'),complete()+marker('unknown','begin'),complete().replace(marker(tasks[0],'done'),''),complete().replace(marker(tasks[0],'done'),marker(tasks[0],'error',{error:'failure'})),complete().replace('owned-full','other'),complete()+'PENGUIN_STARTUP {broken}\n',complete()+'PENGUIN_STARTUP ',complete().replace(marker(tasks[0],'begin'),'')]) assert.throws(()=>full.parseFullStartupRecords(invalid));
  assert.throws(()=>full.parseFullStartupRecords('x'.repeat(1024*1024+1)),/bound/i);
});

test('cold anchor is independent SDK birth with dispatch and monotonic bounds, never a late receipt',()=>{
  assert.equal(typeof full.nativeBirthAnchor,'function');
  const args={identity:{pid:101,uid:process.getuid(),startSeconds:10,startMicroseconds:125000,executablePath:'/owned/App.app/Contents/MacOS/penguin'},rootPid:101,executablePath:'/owned/App.app/Contents/MacOS/penguin',reportNonce:'nonce-1',message:{reportNonce:'nonce-1',result:{pid:101}},dispatchAtMs:10000,dispatchAtMonotonicNs:'1000000000',observedAtMs:13000,observedAtMonotonicNs:'4000000000'};
  assert.equal(full.nativeBirthAnchor(args).launchedAtMs,10125);
  for(const patch of [{rootPid:102},{reportNonce:'other'},{dispatchAtMs:11000},{observedAtMs:10001},{observedAtMonotonicNs:'999999999'},{identity:{...args.identity,startMicroseconds:1000000}},{identity:{...args.identity,uid:process.getuid()+1}},{identity:{...args.identity,executablePath:'/other'}}]) assert.throws(()=>full.nativeBirthAnchor({...args,...patch}));
});

test('private stdio is held and named, bounded and refuses links or replacement',t=>{
  assert.equal(typeof full.createStartupLogs,'function');
  const path=root(t),logs=full.createStartupLogs(path,{reportNonce:'nonce-logs',fixtureRoot:path});
  t.after(()=>logs.close());
  writeFileSync(logs.stderr.path,complete());
  assert.equal(logs.capture({rootIdentity:{pid:123},appPath:'/owned/App.app'}).startup.status,'pass');
  const other=join(path,'other');writeFileSync(other,'foreign',{mode:0o600});
  rmSync(logs.stderr.path);symlinkSync(other,logs.stderr.path);
  assert.throws(()=>logs.capture({rootIdentity:{pid:123},appPath:'/owned/App.app'}),/identity|alias|regular/i);
  assert.equal(readFileSync(other,'utf8'),'foreign');
});

test('full startup fixture creates explicit profiles, nonempty repository, client preservation and immutable asset binding',t=>{
  assert.equal(typeof full.createFullStartupFixture,'function');
  const path=root(t),cli=join(path,'cli'),mcp=join(path,'mcp');mkdirSync(cli);mkdirSync(join(mcp,'dist'),{recursive:true});
  for(const [name,bytes] of [[join(cli,'node'),'synthetic node never executed'],[join(cli,'penguin.mjs'),'export const synthetic=1;'],[join(mcp,'dist/index.js'),'export const synthetic=2;']]) writeFileSync(name,bytes,{mode:0o600});
  const fixture=full.createFullStartupFixture({parent:path,cliBundle:cli,mcpBundle:mcp,caseKind:'destination-existing'});
  const env=full.fullStartupEnvironment(fixture,{reportFile:join(path,'report'),reportNonce:'nonce-1'});
  assert.equal(env.BROKER_PHASE_E_NATIVE_FULL_STARTUP,'1');assert.equal(env.HOME,join(fixture.root,'home'));assert.equal(env.HOME,env.ZDOTDIR);
  for(const key of ['XDG_CONFIG_HOME','XDG_CACHE_HOME','XDG_DATA_HOME']) assert.ok(env[key].startsWith(fixture.root+'/'));
  assert.equal(env.TMPDIR,fixture.parent,'Rust requires the fixture directly under private temp');
  assert.equal(env.NODE_OPTIONS,undefined); assert.equal(env.GIT_CONFIG_GLOBAL,'/dev/null');
  assert.deepEqual(JSON.parse(readFileSync(join(env.HOME,'.penguin/owned-repositories.json'))),['repos/collector']);
  assert.match(readFileSync(join(env.HOME,'repos/collector/index.ts'),'utf8'),/collector/);
  assert.equal(JSON.parse(readFileSync(join(env.HOME,'.claude.json'))).fixtureUnknown,'preserved');
  full.validateFullStartupFixture(fixture);
  writeFileSync(join(cli,'penguin.mjs'),'changed');assert.throws(()=>full.validateFullStartupFixture(fixture),/asset|changed/i);
});

test('fixture preflight rejects profile aliases and hardlinks before exposing launch environment',t=>{
  assert.equal(typeof full.createFullStartupFixture,'function');
  const path=root(t),cli=join(path,'cli'),mcp=join(path,'mcp');mkdirSync(cli);mkdirSync(join(mcp,'dist'),{recursive:true});
  for(const file of [join(cli,'node'),join(cli,'penguin.mjs'),join(mcp,'dist/index.js')])writeFileSync(file,'unexecuted',{mode:0o600});
  const fixture=full.createFullStartupFixture({parent:path,cliBundle:cli,mcpBundle:mcp,caseKind:'migration-positive'}),profile=join(fixture.root,'home/.zprofile');
  linkSync(profile,join(path,'linked-profile'));assert.throws(()=>full.validateFullStartupFixture(fixture),/link|changed|private/i);rmSync(join(path,'linked-profile'));
  chmodSync(profile,0o644);assert.throws(()=>full.validateFullStartupFixture(fixture),/private|mode|changed/i);
});

test('cleanup recovery only accepts one exact public application bundle/executable and SDK birth', async()=>{
  const bundlePath='/owned/Fixture.app',executablePath=bundlePath+'/Contents/MacOS/penguin',dispatchAtMs=Date.now()-100;
  const identity={pid:919,uid:process.getuid(),executablePath,startSeconds:Math.floor((dispatchAtMs+10)/1000),startMicroseconds:Math.round((dispatchAtMs+10)%1000)*1000};
  const calls=[];
  const observe=async command=>{calls.push(command);return {raw:{stdout:JSON.stringify([{pid:919,bundlePath,executablePath}]),exitCode:0,timedOut:false,outputTruncated:false,observerCleanup:{status:'pass'}},reference:{path:'synthetic-app-metadata'}};};
  const result=await sampler.recoverOwnedRootForCleanup({artifactRoot:'/unused',probePath:'/unused',bundlePath,executablePath,dispatchAtMs,observe,verifyRoot:async()=>({identity,reference:{path:'synthetic-sdk-identity'}})});
  assert.equal(result.status,'pass-for-cleanup-only');
  assert.equal(calls[0][0],'/usr/bin/osascript');assert.equal(calls[0].includes('-f'),false);
  for(const entries of [[],[{pid:919,bundlePath,executablePath},{pid:920,bundlePath,executablePath}],[{pid:919,bundlePath:'/other',executablePath}],[{pid:919,bundlePath,executablePath:'/other'}]]) {
    const result=await sampler.recoverOwnedRootForCleanup({artifactRoot:'/unused',probePath:'/unused',bundlePath,executablePath,dispatchAtMs,observe:async()=>({raw:{stdout:JSON.stringify(entries),exitCode:0,observerCleanup:{status:'pass'}},reference:{path:'synthetic'}}),verifyRoot:async()=>({identity})});
    assert.equal(result.status,'blocked');
  }
});

test('actual observer child receives only private HOME/XDG/temp and no inherited NODE_OPTIONS or secret sentinel', async t=>{
  const path=root(t),previous=process.env.PENGUIN_COLLECTOR_SECRET_SENTINEL;process.env.PENGUIN_COLLECTOR_SECRET_SENTINEL='must-not-inherit';
  t.after(()=>{if(previous===undefined)delete process.env.PENGUIN_COLLECTOR_SECRET_SENTINEL;else process.env.PENGUIN_COLLECTOR_SECRET_SENTINEL=previous;});
  const observed=await sampler.recordOwnedObservation([process.execPath,'-e',`console.log(JSON.stringify({privateHome:process.env.HOME.startsWith(${JSON.stringify(path+'/')}),sameHome:process.env.HOME===process.env.ZDOTDIR,privateXdg:['XDG_CONFIG_HOME','XDG_CACHE_HOME','XDG_DATA_HOME','TMPDIR'].every(k=>process.env[k].startsWith(${JSON.stringify(path+'/')})),secretAbsent:process.env.PENGUIN_COLLECTOR_SECRET_SENTINEL===undefined,nodeOptionsAbsent:process.env.NODE_OPTIONS===undefined}))`],{artifactRoot:path});
  assert.equal(observed.raw.exitCode,0);assert.equal(observed.raw.observerCleanup.status,'pass');
  assert.deepEqual(JSON.parse(observed.raw.stdout),{privateHome:true,sameHome:true,privateXdg:true,secretAbsent:true,nodeOptionsAbsent:true});
});

test('real current SQLite and ahead ledger seed preserves a migration-positive destination absence',async t=>{
  assert.equal(typeof full.prepareFullStartupDatabases,'function');
  const path=root(t),cli=join(path,'cli'),mcp=join(path,'mcp');mkdirSync(cli);mkdirSync(join(mcp,'dist'),{recursive:true});
  for(const file of [join(cli,'node'),join(cli,'penguin.mjs'),join(mcp,'dist/index.js')])writeFileSync(file,'unexecuted',{mode:0o600});
  for(const caseKind of ['migration-positive','destination-existing']) {
    const fixture=full.createFullStartupFixture({parent:path,cliBundle:cli,mcpBundle:mcp,caseKind});
    const result=await full.prepareFullStartupDatabases(fixture,{artifactRoot:path});
    assert.equal(result.productRows,1);assert.equal(result.materializedSeq,0);assert.equal(result.ledgerSeq,1);assert.equal(result.schemaVersion,18);assert.equal(result.connectionsClosed,true);
    assert.ok(fixture.databaseSeed.files.length>=3);full.validateFullStartupFixture(fixture);
    if(caseKind==='migration-positive')assert.throws(()=>readFileSync(join(fixture.home,'.penguin/owned-repositories.json')),/ENOENT/);
    writeFileSync(join(fixture.root,'penguin.sqlite3'),'changed');assert.throws(()=>full.validateFullStartupFixture(fixture),/database|changed/i);
  }
});

test('managed Node admission binds exact owned generation, manifest and current source bytes; unknown or changed helpers reject',t=>{
  assert.equal(typeof full.captureManagedRuntime,'function');
  const path=root(t),home=join(path,'home');mkdirSync(home,{mode:0o700});
  const runtime=join(home,'.penguin/runtimes'),generation=join(runtime,'build-1');mkdirSync(generation,{recursive:true,mode:0o700});
  const source=join(path,'source-node');writeFileSync(source,'synthetic node bytes',{mode:0o700});writeFileSync(join(generation,'node'),'synthetic node bytes',{mode:0o700});
  const sourceBinding=full.checkedStartupFile(source);
  writeFileSync(join(generation,'manifest.json'),JSON.stringify({buildId:'build-1',nodePath:'node',ready:true,fileHashes:{node:nativeChecksum('node',Buffer.from('synthetic node bytes'))}}),{mode:0o600});
  writeFileSync(join(generation,'.ready'),'build-1',{mode:0o600});symlinkSync('build-1',join(runtime,'current'));
  const options={fixtureRoot:path,reportNonce:'managed-1',sourceNode:sourceBinding};
  const captured=full.captureManagedRuntime(options);
  assert.equal(full.verifyManagedRuntime(captured,{...options,executablePath:join(generation,'node')}),true);
  assert.throws(()=>full.verifyManagedRuntime(captured,{...options,reportNonce:'wrong',executablePath:join(generation,'node')}),/nonce|binding/);
  assert.throws(()=>full.verifyManagedRuntime(captured,{...options,executablePath:join(runtime,'.staging-1/node')}),/executable|generation/);
  assert.throws(()=>full.verifyManagedRuntime(captured,{fixtureRoot:path,reportNonce:'managed-1',executablePath:join(generation,'node')}),/source|candidate/);
  writeFileSync(join(generation,'unlisted.js'),'unlisted',{mode:0o600});
  assert.throws(()=>full.captureManagedRuntime(options),/inventory|unlisted/);
  rmSync(join(generation,'unlisted.js'));
  writeFileSync(join(generation,'node'),'changed node');assert.throws(()=>full.verifyManagedRuntime(captured,{...options,executablePath:join(generation,'node')}),/changed|hash|identity/);
});

// Independent small-fixture oracle transcribed from Rust hash_tree_inner:
// offset basis, UTF-8 relative path, then bytes, wrapping multiplication.
function nativeChecksum(relative,bytes) {
  let hash=0xcbf29ce484222325n;
  for(const byte of Buffer.concat([Buffer.from(relative),bytes]))hash=BigInt.asUintN(64,(hash^BigInt(byte))*0x100000001b3n);
  return hash.toString(16).padStart(16,'0');
}
function managedFixture(t,withModel=true) {
  const path=root(t),home=join(path,'home'),cli=join(path,'cli'),runtime=join(home,'.penguin/runtimes'),generation=join(runtime,'build-1');
  mkdirSync(home,{mode:0o700});mkdirSync(cli,{mode:0o700});mkdirSync(generation,{recursive:true,mode:0o700});
  const nodeBytes=Buffer.from('synthetic node bytes');
  writeFileSync(join(cli,'node'),nodeBytes,{mode:0o700});writeFileSync(join(generation,'node'),nodeBytes,{mode:0o700});
  const relative='models/nomic-embed-text-v1.5/manifest.json',modelBytes=Buffer.from('{"modelId":"synthetic","runtimeDownloadAllowed":false}');
  const modelPath=join(generation,relative),sourcePath=join(cli,relative);
  if(withModel)for(const [file,mode] of [[sourcePath,0o644],[modelPath,0o600]]){mkdirSync(join(file,'..'),{recursive:true,mode:0o700});writeFileSync(file,modelBytes,{mode});}
  const manifestPath=join(generation,'manifest.json');
  const manifest={buildId:'build-1',nodePath:'node',ready:true,fileHashes:{node:nativeChecksum('node',nodeBytes)}};
  writeFileSync(manifestPath,JSON.stringify(manifest),{mode:0o600});writeFileSync(join(generation,'.ready'),'build-1',{mode:0o600});symlinkSync('build-1',join(runtime,'current'));
  return {path,cli,generation,modelPath,sourcePath,manifest,manifestPath,options:{fixtureRoot:path,reportNonce:'native-shaped',sourceNode:full.checkedStartupFile(join(cli,'node')),...(withModel?{sourceModelManifest:full.checkedStartupFile(sourcePath)}:{})}};
}
test('production-shaped FNV16 inventory includes independently bound excluded model metadata with held-file SHA256',t=>{
  // Published FNV-1a64 vectors, independent of collector arithmetic.
  assert.equal(nativeChecksum('',Buffer.from('')),'cbf29ce484222325');
  assert.equal(nativeChecksum('',Buffer.from('foobar')),'85944171f73967e8');
  const f=managedFixture(t),captured=full.captureManagedRuntime(f.options);
  assert.equal(captured.files.length,2);
  assert.equal(captured.files.find(file=>file.path===f.modelPath).sha256,f.options.sourceModelManifest.sha256);
  assert.equal(captured.node.checksum.algorithm,'fnv1a64-path-and-content');
  assert.equal(captured.node.checksum.value,nativeChecksum('node',Buffer.from('synthetic node bytes')));
  assert.match(captured.node.sha256,/^[a-f0-9]{64}$/);
  assert.equal(captured.checksumTrust,'noncryptographic-checksum');
  assert.equal(full.verifyManagedRuntime(captured,{...f.options,executablePath:join(f.generation,'node')}),true);
  assert.throws(()=>full.verifyManagedRuntime(captured,{...f.options,sourceModelManifest:undefined,executablePath:join(f.generation,'node')}),/source|binding|model/);
});
test('model metadata, source binding, closed inventory and native checksum mutations fail closed',t=>{
  for(const mutation of ['missing-model','tampered-model','source-changed','unbound-model','forged-source-sha','source-path','source-alias','source-hardlink','model-alias','model-hardlink','model-public-mode','fictional-sha64','corrupt-fnv16','unknown-manifest','unknown-ready','unknown-leases','known-model-extra','unsafe-manifest-path','node-source-mismatch','current-pointer','ready']) {
    const f=managedFixture(t),options={...f.options};
    if(mutation==='missing-model')rmSync(f.modelPath);
    if(mutation==='tampered-model')writeFileSync(f.modelPath,'tampered');
    if(mutation==='source-changed')writeFileSync(f.sourcePath,'changed');
    if(mutation==='unbound-model')delete options.sourceModelManifest;
    if(mutation==='forged-source-sha')options.sourceModelManifest={...options.sourceModelManifest,sha256:'0'.repeat(64)};
    if(mutation==='source-path')options.sourceModelManifest=full.checkedStartupFile(f.modelPath);
    if(mutation==='source-alias'){renameSync(f.sourcePath,f.sourcePath+'-original');symlinkSync(f.sourcePath+'-original',f.sourcePath);}
    if(mutation==='source-hardlink')linkSync(f.sourcePath,join(f.path,'source-link'));
    if(mutation==='model-alias'){renameSync(f.modelPath,f.modelPath+'-original');symlinkSync(f.modelPath+'-original',f.modelPath);}
    if(mutation==='model-hardlink')linkSync(f.modelPath,join(f.path,'model-link'));
    if(mutation==='model-public-mode')chmodSync(f.modelPath,0o644);
    if(mutation==='fictional-sha64')f.manifest.fileHashes.node=options.sourceNode.sha256;
    if(mutation==='corrupt-fnv16')f.manifest.fileHashes.node='0000000000000000';
    if(mutation.startsWith('unknown-')){const name={'unknown-manifest':'manifest.json','unknown-ready':'.ready','unknown-leases':'.leases'}[mutation];mkdirSync(join(f.generation,'unexpected'),{mode:0o700});writeFileSync(join(f.generation,'unexpected',name),'unlisted',{mode:0o600});}
    if(mutation==='known-model-extra')writeFileSync(join(f.modelPath,'../.ready'),'unlisted',{mode:0o600});
    if(mutation==='unsafe-manifest-path')f.manifest.fileHashes['../escape']='0000000000000000';
    if(mutation==='node-source-mismatch'){writeFileSync(join(f.generation,'node'),'other node');f.manifest.fileHashes.node=nativeChecksum('node',Buffer.from('other node'));}
    if(mutation==='current-pointer'){unlinkSync(join(f.generation,'../current'));symlinkSync('../escape',join(f.generation,'../current'));}
    if(mutation==='ready')writeFileSync(join(f.generation,'.ready'),'wrong');
    writeFileSync(f.manifestPath,JSON.stringify(f.manifest));
    assert.throws(()=>full.captureManagedRuntime(options),undefined,mutation);
  }
});
test('fixture independently binds exact CLI model source, requiring models-present metadata',t=>{
  const f=managedFixture(t),mcp=join(f.path,'mcp');mkdirSync(join(mcp,'dist'),{recursive:true,mode:0o700});
  writeFileSync(join(f.cli,'penguin.mjs'),'never executed',{mode:0o600});writeFileSync(join(mcp,'dist/index.js'),'never executed',{mode:0o600});
  const fixture=full.createFullStartupFixture({parent:f.path,cliBundle:f.cli,mcpBundle:mcp});
  assert.deepEqual(fixture.sourceModelManifest,f.options.sourceModelManifest);
  full.validateFullStartupFixture(fixture);
  delete fixture.sourceModelManifest;assert.throws(()=>full.validateFullStartupFixture(fixture),/model|binding/);
  rmSync(f.sourcePath);assert.throws(()=>full.createFullStartupFixture({parent:f.path,cliBundle:f.cli,mcpBundle:mcp}),/ENOENT|model|metadata/);
});

test('held descriptor checksum matches independent vectors, path bytes and multiple 64KiB chunks',t=>{
  const path=root(t),file=join(path,'vector');
  for(const [relative,bytes,known] of [['',Buffer.from(''),'cbf29ce484222325'],['',Buffer.from('foobar'),'85944171f73967e8'],['models/weights.onnx',Buffer.from(Array.from({length:131079},(_,i)=>(i*197+255)&255)),null]]) {
    writeFileSync(file,bytes,{mode:0o600});
    const ref=full.checkedStartupFile(file,{checksumRelativePath:relative});
    assert.equal(ref.checksum.value,known??nativeChecksum(relative,bytes));
    assert.equal(ref.sha256,full.checkedStartupFile(file).sha256);
    assert.equal(ref.bytes,bytes.length);
    assert.equal(full.checkedStartupFile(file,{checksumRelativePath:relative+'other'}).checksum.value,nativeChecksum(relative+'other',bytes));
  }
});

test('even an empty models directory requires independent source metadata',t=>{
  const f=managedFixture(t,false);mkdirSync(join(f.generation,'models'),{mode:0o700});
  assert.throws(()=>full.captureManagedRuntime(f.options),/model|source|binding/);
});

test('checksum cache cannot change plain SHA bindings or be poisoned by returned checksum metadata',t=>{
  const path=root(t),file=join(path,'cache-vector');writeFileSync(file,'foobar',{mode:0o600});
  const empty=full.checkedStartupFile(file,{checksumRelativePath:''});
  assert.equal(empty.checksum.value,'85944171f73967e8');
  assert.equal(full.checkedStartupFile(file).checksum,undefined,'plain SHA reference retains its exact field contract');
});
test('checksum cache rejects poisoning through mutable returned evidence',t=>{
  const path=root(t),file=join(path,'cache-vector');writeFileSync(file,'foobar',{mode:0o600});
  const pathRef=full.checkedStartupFile(file,{checksumRelativePath:'weights'});pathRef.checksum.value='0000000000000000';
  assert.equal(full.checkedStartupFile(file,{checksumRelativePath:'weights'}).checksum.value,nativeChecksum('weights',Buffer.from('foobar')),'mutating returned evidence must not mutate checksum cache');
});
