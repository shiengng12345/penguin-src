import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';

export const FULL_STARTUP_TASKS = Object.freeze(['migrate_legacy_pengvi_dir','capture_user_path','checkpoint_product_db','start_package_watcher','sync_knowledge_runtime_on_startup','prewarm','install_cli_command','sync_stable_mcp_server_on_startup','restore_watch_autostart']);
const MAX_LOG_BYTES = 1024 * 1024;
const requireThat = (condition, message) => { if (!condition) throw new TypeError(message); };
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const statIdentity = s => ({dev:String(s.dev),ino:String(s.ino),uid:String(s.uid),mode:Number(s.mode),nlink:Number(s.nlink),bytes:String(s.size),mtimeNs:String(s.mtimeNs),ctimeNs:String(s.ctimeNs)});
const same = (a,b) => JSON.stringify(a)===JSON.stringify(b);
const verifiedFileCache=new Map();
const xdgDirectories=['xdg-config','xdg-cache','xdg-data'];
export const MANAGED_MODEL_MANIFEST='models/nomic-embed-text-v1.5/manifest.json';
const nativeMetadataNames=['manifest.json','.ready','.leases'];

function requireRuntimeDeadline(deadlineAtMonotonicNs){
  if(deadlineAtMonotonicNs===undefined)return;
  requireThat(typeof deadlineAtMonotonicNs==='string'&&/^[0-9]{1,24}$/.test(deadlineAtMonotonicNs),'bounded monotonic runtime deadline required');
  requireThat(process.hrtime.bigint()<BigInt(deadlineAtMonotonicNs),'managed runtime original preparation deadline elapsed');
}

function checkedDirectory(path) {
  requireThat(isAbsolute(path) && resolve(path)===path && realpathSync(path)===path, 'private directory alias or noncanonical path');
  const s=lstatSync(path,{bigint:true});
  requireThat(s.isDirectory() && !s.isSymbolicLink() && Number(s.uid)===process.getuid() && Number(s.mode&0o777n)===0o700,'private owned mode-700 directory required');
  return {dev:String(s.dev),ino:String(s.ino),uid:String(s.uid)};
}

export function checkedStartupFile(path,{privateFile=false,maxBytes=128*1024*1024,checksumRelativePath,deadlineAtMonotonicNs}={}) {
  requireRuntimeDeadline(deadlineAtMonotonicNs);
  requireThat(isAbsolute(path)&&resolve(path)===path&&realpathSync(path)===path,'startup asset alias');
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const first=fstatSync(fd,{bigint:true});
    requireThat(first.isFile()&&Number(first.uid)===process.getuid()&&Number(first.mode&0o022n)===0&&Number(first.size)<=maxBytes,'unsafe or unbounded startup asset');
    if(privateFile)requireThat(first.nlink===1n&&Number(first.mode&0o777n)===0o600,'private mode-600 single-link file required');
    const identity=statIdentity(first),cacheKey=path+'\0'+JSON.stringify(identity)+'\0'+(checksumRelativePath===undefined?'sha256-only':'fnv-path:'+checksumRelativePath);
    let digest=verifiedFileCache.get(cacheKey);
    if(!digest){
      const hash=createHash('sha256'),buffer=Buffer.alloc(64*1024);
      // Native FNV-1a64 is a checksum, not cryptographic attestation. Two uint32
      // limbs implement wrapping * (2^40 + 435) without per-byte BigInt.
      let hi=0xcbf29ce4,lo=0x84222325;
      const updateChecksum=bytes=>{for(const byte of bytes){lo=(lo^byte)>>>0;const product=lo*435;hi=(hi*435+Math.floor(product/0x100000000)+lo*256)>>>0;lo=product>>>0;}};
      if(checksumRelativePath!==undefined)updateChecksum(Buffer.from(checksumRelativePath,'utf8'));
      let size;while((size=readSync(fd,buffer,0,buffer.length,null))>0){requireRuntimeDeadline(deadlineAtMonotonicNs);const chunk=buffer.subarray(0,size);hash.update(chunk);if(checksumRelativePath!==undefined)updateChecksum(chunk);}
      digest={sha256:hash.digest('hex'),...(checksumRelativePath!==undefined?{checksum:{algorithm:'fnv1a64-path-and-content',value:hi.toString(16).padStart(8,'0')+lo.toString(16).padStart(8,'0')}}:{})};
    }
    requireThat(same(identity,statIdentity(fstatSync(fd,{bigint:true})))&&same(identity,statIdentity(lstatSync(path,{bigint:true}))),'startup asset changed during read');
    requireRuntimeDeadline(deadlineAtMonotonicNs);
    verifiedFileCache.set(cacheKey,digest);
    return {path,bytes:Number(first.size),...digest,...(digest.checksum?{checksum:{...digest.checksum}}:{}),identity};
  } finally {closeSync(fd);}
}

// Execution may change ctime without changing the selected executable bytes.
// This exception is scoped to the original executable, never fixture files or
// an immutable read: every call hashes fresh held bytes and checks named/held
// metadata (including ctime) before and after that read.
export function checkedStartupExecutable(reference,{deadlineAtMonotonicNs}={}) {
  const path=reference?.path,maxBytes=128*1024*1024;
  requireRuntimeDeadline(deadlineAtMonotonicNs);
  requireThat(typeof path==='string'&&isAbsolute(path)&&resolve(path)===path&&realpathSync(path)===path,'executable binding alias');
  requireThat(Number.isSafeInteger(reference.bytes)&&reference.bytes>=0&&reference.bytes<=maxBytes&&/^[a-f0-9]{64}$/.test(reference.sha256??''),'bounded executable SHA256 reference required');
  const parent=dirname(path),parentFd=openSync(parent,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  let fd;
  try {
    const parentId=fstatSync(parentFd,{bigint:true});
    const checkParent=()=>{const held=fstatSync(parentFd,{bigint:true}),named=lstatSync(parent,{bigint:true});requireThat(held.isDirectory()&&named.isDirectory()&&!named.isSymbolicLink()&&held.uid===BigInt(process.getuid())&&(held.mode&0o022n)===0n&&['dev','ino','uid','mode'].every(key=>held[key]===parentId[key]&&held[key]===named[key])&&realpathSync(parent)===parent,'executable parent binding changed');};
    checkParent();fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    const first=fstatSync(fd,{bigint:true}),identity=statIdentity(first);
    requireThat(first.isFile()&&first.uid===BigInt(process.getuid())&&(first.mode&0o022n)===0n&&first.nlink===1n&&first.size<=BigInt(maxBytes),'unsafe or unbounded executable binding');
    const stable=['dev','ino','uid','mode','nlink','bytes','mtimeNs'];
    requireThat(reference.identity&&stable.every(key=>identity[key]===reference.identity[key])&&Number(first.size)===reference.bytes&&typeof reference.identity.ctimeNs==='string'&&/^-?\d+$/.test(reference.identity.ctimeNs),'original executable stable identity changed');
    requireThat(same(identity,statIdentity(lstatSync(path,{bigint:true})))&&realpathSync(path)===path,'executable held/named binding changed before read');
    const hash=createHash('sha256'),buffer=Buffer.alloc(64*1024);let total=0,count;
    while((count=readSync(fd,buffer,0,buffer.length,null))>0){requireRuntimeDeadline(deadlineAtMonotonicNs);total+=count;requireThat(total<=reference.bytes&&total<=maxBytes,'executable changed or exceeded read bound');hash.update(buffer.subarray(0,count));}
    requireThat(total===reference.bytes&&same(identity,statIdentity(fstatSync(fd,{bigint:true})))&&same(identity,statIdentity(lstatSync(path,{bigint:true})))&&realpathSync(path)===path,'executable changed during fresh read');
    checkParent();requireRuntimeDeadline(deadlineAtMonotonicNs);
    const sha256=hash.digest('hex');requireThat(sha256===reference.sha256,'original executable content SHA256 changed');
    return {schemaVersion:'phase-e-executable-binding-v1',status:'pass',path,bytes:total,sha256,originalIdentity:{...reference.identity},observedIdentity:identity,freshContentRead:true,heldNamedStableDuringRead:true,ctimeTransition:identity.ctimeNs===reference.identity.ctimeNs?null:{fromNs:reference.identity.ctimeNs,toNs:identity.ctimeNs,changedFields:['ctimeNs'],contentSha256Verified:true,cause:'NOT_ATTRIBUTED'}};
  } finally {try{if(fd!==undefined)closeSync(fd);}finally{closeSync(parentFd);}}
}

export function parseFullStartupRecords(raw) {
  requireThat(typeof raw==='string'&&Buffer.byteLength(raw)<=MAX_LOG_BYTES,'startup log bound exceeded');
  const records=[],states=new Map();
  for(const line of raw.split('\n')) {
    if(!line.includes('PENGUIN_STARTUP'))continue;
    requireThat(line.startsWith('PENGUIN_STARTUP ')&&Buffer.byteLength(line)<=8192,'invalid startup marker protocol');
    let item;try{item=JSON.parse(line.slice(16));}catch{throw new TypeError('malformed startup JSON');}
    requireThat(item&&typeof item==='object'&&!Array.isArray(item)&&FULL_STARTUP_TASKS.includes(item.task)&&item.branch==='owned-full','unknown startup task or branch');
    requireThat(Object.keys(item).every(key=>['task','state','branch','error'].includes(key)),'unknown startup marker field');
    requireThat(['begin','done','error'].includes(item.state),'invalid startup state');
    requireThat(item.state==='begin'? !states.has(item.task):states.get(item.task)==='begin','duplicate or out-of-order startup state');
    requireThat(item.state!=='error' && (item.error===null||item.error===undefined),'startup task error');
    states.set(item.task,item.state);records.push(item);
  }
  requireThat(FULL_STARTUP_TASKS.every(task=>states.get(task)==='done')&&records.length===18,'missing startup begin or terminal marker');
  return {status:'pass',records,packageWatcherProof:'registration-only',serviceBehaviorProof:false};
}

export function nativeBirthAnchor({identity,rootPid,executablePath,reportNonce,message,dispatchAtMs,dispatchAtMonotonicNs,observedAtMs,observedAtMonotonicNs}) {
  requireThat(identity&&Number.isSafeInteger(rootPid)&&rootPid>0&&identity.pid===rootPid&&identity.uid===process.getuid()&&identity.executablePath===executablePath,'SDK root identity mismatch');
  requireThat(typeof reportNonce==='string'&&/^[A-Za-z0-9-]{1,128}$/.test(reportNonce)&&message?.reportNonce===reportNonce&&Number(message.result?.pid)===rootPid,'native nonce/root binding mismatch');
  requireThat(Number.isSafeInteger(identity.startSeconds)&&identity.startSeconds>0&&Number.isSafeInteger(identity.startMicroseconds)&&identity.startMicroseconds>=0&&identity.startMicroseconds<1000000,'invalid SDK birth');
  requireThat([dispatchAtMs,observedAtMs].every(Number.isFinite)&&/^\d+$/.test(dispatchAtMonotonicNs)&&/^\d+$/.test(observedAtMonotonicNs),'missing birth observation bounds');
  const elapsed=Number(BigInt(observedAtMonotonicNs)-BigInt(dispatchAtMonotonicNs))/1e6;
  const launchedAtMs=identity.startSeconds*1000+identity.startMicroseconds/1000;
  requireThat(elapsed>=0&&observedAtMs>=dispatchAtMs&&Math.abs((observedAtMs-dispatchAtMs)-elapsed)<=100&&launchedAtMs>=dispatchAtMs&&launchedAtMs<=observedAtMs,'stale or impossible SDK birth anchor');
  return {launchedAtMs,source:'public-sdk-process-birth',identity,reportNonce,dispatchAtMs,dispatchAtMonotonicNs,observedAtMs,observedAtMonotonicNs};
}

export function createStartupLogs(artifactRoot,{reportNonce,fixtureRoot}) {
  checkedDirectory(artifactRoot);checkedDirectory(fixtureRoot);
  requireThat(typeof reportNonce==='string'&&/^[A-Za-z0-9-]{1,128}$/.test(reportNonce),'bounded log nonce required');
  const handles=[];
  const closeHandles=()=>{
    const errors=[];
    for(const handle of handles)try{closeSync(handle.fd);}catch(error){errors.push(error);}
    return errors;
  };
  try {
    for(const stream of ['stdout','stderr']) {
      const path=join(artifactRoot,`startup-${reportNonce}.${stream}.log`);
      const fd=openSync(path,constants.O_RDWR|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
      const handle={path,fd};handles.push(handle);
      handle.identity=statIdentity(fstatSync(fd,{bigint:true}));
    }
  } catch(error){
    const cleanupErrors=closeHandles();
    if(cleanupErrors.length)try{error.cleanupErrors=[...(error.cleanupErrors??[]),...cleanupErrors];}catch{}
    throw error;
  }
  let closed=false;
  const captureOne=handle=>{
    requireThat(!closed,'startup log descriptor closed');
    const first=fstatSync(handle.fd,{bigint:true}),named=lstatSync(handle.path,{bigint:true}),id=statIdentity(first);
    requireThat(first.isFile()&&named.isFile()&&!named.isSymbolicLink()&&same(id,statIdentity(named))&&['dev','ino','uid','mode','nlink'].every(k=>id[k]===handle.identity[k]),'startup log held/named identity changed');
    requireThat(first.size<=BigInt(MAX_LOG_BYTES),'startup log bound exceeded');
    const bytes=Buffer.alloc(Number(first.size));let offset=0;
    while(offset<bytes.length){const n=readSync(handle.fd,bytes,offset,bytes.length-offset,offset);requireThat(n>0,'startup log truncated');offset+=n;}
    requireThat(same(id,statIdentity(fstatSync(handle.fd,{bigint:true})))&&same(id,statIdentity(lstatSync(handle.path,{bigint:true}))),'startup log changed while captured');
    return {path:handle.path,bytes:bytes.length,sha256:sha(bytes),identity:id,raw:bytes.toString('utf8')};
  };
  const captureRaw=({rootIdentity,appPath})=>{
    const stdout=captureOne(handles[0]),stderr=captureOne(handles[1]);
    return {reportNonce,fixtureRoot,rootIdentity,appPath,stdout,stderr};
  };
  return {stdout:handles[0],stderr:handles[1],captureRaw,capture(options) {
    const captured=captureRaw(options);return {...captured,startup:parseFullStartupRecords(captured.stderr.raw)};
  },close(){if(!closed){
    closed=true;const [error,...cleanupErrors]=closeHandles();
    if(error){if(cleanupErrors.length)try{error.cleanupErrors=[...(error.cleanupErrors??[]),...cleanupErrors];}catch{}throw error;}
  }}};
}

// Capture from the independently selected CLI source bundle, never modelHash in
// the mutable managed-generation manifest. Tiny fixtures may have no models.
export function captureSourceModelManifest(cliBundle,{deadlineAtMonotonicNs}={}) {
  requireRuntimeDeadline(deadlineAtMonotonicNs);
  const models=join(cliBundle,'models');
  try {const stat=lstatSync(models);requireThat(stat.isDirectory()&&!stat.isSymbolicLink()&&realpathSync(models)===models,'source model directory alias');}
  catch(error){if(error.code==='ENOENT')return null;throw error;}
  const file=checkedStartupFile(join(cliBundle,MANAGED_MODEL_MANIFEST),{maxBytes:1024*1024,deadlineAtMonotonicNs});
  requireThat(file.identity.nlink===1,'source model manifest must be single-link');
  return file;
}

export function createFullStartupFixture({parent,cliBundle,mcpBundle,caseKind='destination-existing'}) {
  checkedDirectory(parent);
  requireThat(['migration-positive','destination-existing'].includes(caseKind),'explicit startup fixture case required');
  const assets={version:1,cliBundle,mcpBundle,cliSha256:checkedStartupFile(join(cliBundle,'penguin.mjs')).sha256,mcpSha256:checkedStartupFile(join(mcpBundle,'dist/index.js')).sha256,nodeSha256:checkedStartupFile(join(cliBundle,'node')).sha256};
  const sourceModelManifest=captureSourceModelManifest(cliBundle);
  const assetBindings=[join(cliBundle,'penguin.mjs'),join(cliBundle,'node'),join(mcpBundle,'dist/index.js')].map(path=>checkedStartupFile(path));
  const root=mkdtempSync(join(parent,'penguin-phase-e-native-full-')),home=join(root,'home'),nonce=randomUUID();
  for(const path of [home,join(root,'xdg-config'),join(root,'xdg-cache'),join(root,'xdg-data'),join(home,'repos'),join(home,'repos/collector'),join(home,'.codex'),join(home,'Library'),join(home,'Library/Application Support'),join(home,'Library/Application Support/Claude')])mkdirSync(path,{mode:0o700});
  const store=join(home,caseKind==='migration-positive'?'.pengvi':'.penguin');mkdirSync(store,{mode:0o700});
  const files=[];const put=(path,value)=>{writeFileSync(path,value,{flag:'wx',mode:0o600});files.push(checkedStartupFile(path,{privateFile:true}));};
  put(join(home,'.owned-startup.json'),JSON.stringify(assets));
  put(join(home,'.zprofile'),'# synthetic owned profile\nexport PATH=/usr/bin:/bin:/usr/sbin:/sbin\n');put(join(home,'.zshrc'),'# synthetic owned rc\n');
  put(join(home,'repos/collector/index.ts'),'export const collector = "synthetic owned startup repository";\n');
  put(join(store,'owned-repositories.json'),JSON.stringify(['repos/collector']));
  put(join(store,'watch-autostart.json'),JSON.stringify({'collector-owned':join(home,'repos/collector')}));
  const client=JSON.stringify({fixtureUnknown:'preserved',mcpServers:{unrelated:{command:'/usr/bin/true',fixtureUnknown:'preserved'}}});
  put(join(home,'.claude.json'),client);put(join(home,'Library/Application Support/Claude/claude_desktop_config.json'),client);
  put(join(home,'.codex/config.toml'),'fixture_unknown = "preserved"\n[mcp_servers.unrelated]\ncommand = "/usr/bin/true"\n');
  put(join(store,'migration-sentinel.txt'),'owned migration positive sentinel\n');
  const fixture={version:1,root,home,parent,caseKind,nonce,creator:{pid:process.pid,uid:process.getuid()},rootIdentity:checkedDirectory(root),homeIdentity:checkedDirectory(home),parentIdentity:checkedDirectory(parent),assets,assetBindings,sourceModelManifest,files,databaseSeed:null};
  fixture.xdgIdentities=Object.fromEntries(xdgDirectories.map(name=>[name,checkedDirectory(join(root,name))]));
  return fixture;
}

export function validateFullStartupFixture(fixture) {
  requireThat(fixture?.version===1&&fixture.home===join(fixture.root,'home')&&dirname(fixture.root)===fixture.parent,'invalid full startup context');
  for(const [path,wanted] of [[fixture.root,fixture.rootIdentity],[fixture.home,fixture.homeIdentity],[fixture.parent,fixture.parentIdentity]])requireThat(same(checkedDirectory(path),wanted),'private fixture identity changed');
  requireThat(fixture.xdgIdentities&&same(Object.keys(fixture.xdgIdentities).sort(),[...xdgDirectories].sort()),'complete private XDG directory identity set required');
  for(const name of xdgDirectories)requireThat(same(checkedDirectory(join(fixture.root,name)),fixture.xdgIdentities[name]),'private XDG directory identity changed');
  requireThat(fixture.assets?.version===1&&Object.keys(fixture.assets).sort().join(',')==='cliBundle,cliSha256,mcpBundle,mcpSha256,nodeSha256,version','exact FullStartupAssets contract required');
  requireThat(Array.isArray(fixture.assetBindings)&&fixture.assetBindings.length===3&&
    same(fixture.assetBindings.map(ref=>ref.path),[join(fixture.assets.cliBundle,'penguin.mjs'),join(fixture.assets.cliBundle,'node'),join(fixture.assets.mcpBundle,'dist/index.js')]),'complete ordered startup asset identities required');
  requireThat(fixture.assetBindings[0].sha256===fixture.assets.cliSha256&&fixture.assetBindings[1].sha256===fixture.assets.nodeSha256&&fixture.assetBindings[2].sha256===fixture.assets.mcpSha256,'asset contract and source identity differ');
  requireThat(same(captureSourceModelManifest(fixture.assets.cliBundle),fixture.sourceModelManifest??null),'independent source model manifest binding changed or missing');
  const store=join(fixture.home,fixture.caseKind==='migration-positive'?'.pengvi':'.penguin');
  const expectedFiles=['.owned-startup.json','.zprofile','.zshrc','repos/collector/index.ts','.claude.json','Library/Application Support/Claude/claude_desktop_config.json','.codex/config.toml'].map(name=>join(fixture.home,name));
  expectedFiles.push(...['owned-repositories.json','watch-autostart.json','migration-sentinel.txt'].map(name=>join(store,name)));
  requireThat(Array.isArray(fixture.files)&&same(fixture.files.map(ref=>ref.path).sort(),expectedFiles.sort()),'required startup fixture files missing or aliased');
  for(const binding of fixture.assetBindings)requireThat(same(checkedStartupFile(binding.path),binding),'startup asset changed');
  for(const binding of fixture.files)requireThat(same(checkedStartupFile(binding.path,{privateFile:true}),binding),'startup fixture changed');
  if(fixture.databaseSeed!==null){
    const seed=fixture.databaseSeed;
    requireThat(seed?.nonce===fixture.nonce&&seed.schemaVersion===18&&seed.productRows===1&&seed.connectionsClosed===true&&Number.isSafeInteger(seed.ledgerSeq)&&seed.ledgerSeq>seed.materializedSeq,'actual current-schema ahead-ledger seed required');
    requireThat(Array.isArray(seed.files)&&same(seed.files.map(ref=>ref.path),[join(fixture.root,'penguin.sqlite3'),join(store,'knowledge/knowledge.db'),join(store,'knowledge/ledger.jsonl')]),'complete exact database seed files required');
    for(const binding of seed.files)requireThat(same(checkedStartupFile(binding.path,{privateFile:true}),binding),'startup database seed changed');
    requireThat(seed.helper?.path===join(import.meta.dirname,'broker-phase-e-full-startup-seed.mjs')&&same(checkedStartupFile(seed.helper.path),seed.helper),'current database seed helper binding required');
    const observation=checkedStartupFile(seed.observation.path,{privateFile:true,maxBytes:1024*1024});
    requireThat(observation.bytes===seed.observation.bytes&&observation.sha256===seed.observation.sha256,'database seed raw observation changed');
    const raw=JSON.parse(readFileSync(observation.path,'utf8')),result=JSON.parse(raw.stdout);
    requireThat(raw.exitCode===0&&!raw.timedOut&&!raw.outputTruncated&&raw.observerCleanup?.status==='pass'&&result.nonce===seed.nonce&&result.ledgerSeq===seed.ledgerSeq&&result.materializedSeq===seed.materializedSeq&&result.schemaVersion===seed.schemaVersion&&result.productRows===1&&result.connectionsClosed===true,'database seed raw result differs');
  }
  requireThat(same(JSON.parse(readFileSync(join(fixture.home,'.owned-startup.json'),'utf8')),fixture.assets),'startup context bytes differ from declared assets');
  for(const name of ['.zprofile.zwc','.zshrc.zwc','.zshenv.zwc','.zlogin.zwc','.zwc','.zshenv','.zlogin']) {
    try{lstatSync(join(fixture.home,name));}catch(error){if(error.code==='ENOENT')continue;throw error;}
    throw new TypeError('unexpected compiled or additional startup profile');
  }
  return fixture;
}

export async function prepareFullStartupDatabases(fixture,{artifactRoot,brokerFixture}) {
  validateFullStartupFixture(fixture);checkedDirectory(artifactRoot);
  requireThat(fixture.databaseSeed===null,'startup database seed already prepared');
  const input=join(artifactRoot,`seed-${fixture.nonce}.json`);
  if(brokerFixture){const {validateNormalAppBrokerSeed}=await import('./broker-phase-e-normal-fixture.mjs');validateNormalAppBrokerSeed(brokerFixture,{fixtureRoot:fixture.root});}
  writeFileSync(input,JSON.stringify({...fixture,...(brokerFixture?{brokerFixture}:{})}),{flag:'wx',mode:0o600});
  const script=join(import.meta.dirname,'broker-phase-e-full-startup-seed.mjs');
  const helper=checkedStartupFile(script);
  const {recordOwnedObservation}=await import('./broker-phase-e-owned-sampler.mjs');
  const observed=await recordOwnedObservation([process.execPath,script,input],{artifactRoot,timeoutMs:15000});
  requireThat(observed.raw.exitCode===0&&!observed.raw.timedOut&&!observed.raw.outputTruncated&&observed.raw.observerCleanup?.status==='pass','owned database seed helper failed; raw retained');
  const result=JSON.parse(observed.raw.stdout);
  requireThat(result.nonce===fixture.nonce&&result.connectionsClosed===true&&result.ledgerSeq>result.materializedSeq&&result.productRows===1,'owned database seed result mismatch');
  const store=join(fixture.home,fixture.caseKind==='migration-positive'?'.pengvi':'.penguin');
  fixture.databaseSeed={...result,helper,observation:observed.reference,files:[join(fixture.root,'penguin.sqlite3'),join(store,'knowledge/knowledge.db'),join(store,'knowledge/ledger.jsonl')].map(path=>checkedStartupFile(path,{privateFile:true}))};
  return fixture.databaseSeed;
}

export function fullStartupEnvironment(fixture,{reportFile,reportNonce}) {
  validateFullStartupFixture(fixture);
  requireThat(isAbsolute(reportFile)&&typeof reportNonce==='string'&&/^[A-Za-z0-9-]{1,128}$/.test(reportNonce),'report path and nonce required');
  return {HOME:fixture.home,ZDOTDIR:fixture.home,XDG_CONFIG_HOME:join(fixture.root,'xdg-config'),XDG_CACHE_HOME:join(fixture.root,'xdg-cache'),XDG_DATA_HOME:join(fixture.root,'xdg-data'),TMPDIR:fixture.parent,PATH:'/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',LANG:'en_US.UTF-8',LC_ALL:'en_US.UTF-8',TZ:'UTC',GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1',BROKER_PHASE_E_NATIVE_FULL_STARTUP:'1',BROKER_PHASE_E_NATIVE_FIXTURE_ROOT:fixture.root,BROKER_PHASE_E_NATIVE_REPORT_FILE:reportFile,BROKER_PHASE_E_NATIVE_REPORT_NONCE:reportNonce};
}

export function privateObservationEnvironment(artifactRoot) {
  const canonical=realpathSync(artifactRoot);checkedDirectory(canonical);
  const base=join(canonical,'observer-private');
  for(const path of [base,...['home','tmp','config','cache','data'].map(name=>join(base,name))]) {
    try{mkdirSync(path,{mode:0o700});}catch(error){if(error.code!=='EEXIST')throw error;}
    checkedDirectory(path);
  }
  return {HOME:join(base,'home'),ZDOTDIR:join(base,'home'),TMPDIR:join(base,'tmp'),XDG_CONFIG_HOME:join(base,'config'),XDG_CACHE_HOME:join(base,'cache'),XDG_DATA_HOME:join(base,'data'),PATH:'/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',LANG:'en_US.UTF-8',LC_ALL:'en_US.UTF-8',TZ:'UTC',GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1'};
}

export function captureManagedRuntime({fixtureRoot,reportNonce,sourceNode,sourceModelManifest,deadlineAtMonotonicNs}) {
  requireRuntimeDeadline(deadlineAtMonotonicNs);
  checkedDirectory(fixtureRoot);const home=join(fixtureRoot,'home');checkedDirectory(home);
  requireThat(typeof reportNonce==='string'&&/^[A-Za-z0-9-]{1,128}$/.test(reportNonce),'managed runtime nonce binding required');
  requireThat(sourceNode&&same(checkedStartupFile(sourceNode.path,{deadlineAtMonotonicNs}),sourceNode),'managed runtime current source Node changed');
  const currentSourceModel=captureSourceModelManifest(dirname(sourceNode.path),{deadlineAtMonotonicNs});
  requireThat(same(currentSourceModel,sourceModelManifest??null),'managed runtime independent source model manifest binding changed or missing');
  const runtime=join(home,'.penguin/runtimes');checkedDirectory(join(home,'.penguin'));checkedDirectory(runtime);
  const current=join(runtime,'current'),pointer=lstatSync(current,{bigint:true});
  requireThat(pointer.isSymbolicLink()&&Number(pointer.uid)===process.getuid()&&pointer.nlink===1n,'managed current must be an owned single-link generation pointer');
  const buildId=readlinkSync(current);
  requireThat(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(buildId)&&!buildId.startsWith('.'),'managed generation name is invalid');
  const generation=join(runtime,buildId);checkedDirectory(generation);
  requireThat(realpathSync(current)===generation,'managed current alias escapes generation');
  const manifestFile=checkedStartupFile(join(generation,'manifest.json'),{privateFile:true,maxBytes:1024*1024,deadlineAtMonotonicNs});
  const manifest=JSON.parse(readFileSync(manifestFile.path,'utf8'));
  const readyFile=checkedStartupFile(join(generation,'.ready'),{privateFile:true,maxBytes:1024,deadlineAtMonotonicNs});
  requireThat(manifest.buildId===buildId&&manifest.nodePath==='node'&&manifest.ready===true&&readFileSync(readyFile.path,'utf8').trim()===buildId,'managed generation is not ready or manifest is inconsistent');
  requireThat(manifest.fileHashes&&typeof manifest.fileHashes==='object'&&!Array.isArray(manifest.fileHashes)&&Object.keys(manifest.fileHashes).length>0,'managed generation file inventory missing');
  const inventory=[];let hasModels=false;
  const walk=(directory,prefix='')=>{
    requireRuntimeDeadline(deadlineAtMonotonicNs);
    checkedDirectory(directory);
    for(const entry of readdirSync(directory).sort()){
      if(prefix===''&&nativeMetadataNames.includes(entry))continue;
      const path=join(directory,entry),relative=prefix+entry,stat=lstatSync(path);
      requireThat(!stat.isSymbolicLink(),'managed generation inventory contains an alias');
      requireThat(!nativeMetadataNames.includes(entry)||relative===MANAGED_MODEL_MANIFEST,'managed generation inventory includes unknown nested metadata');
      if(stat.isDirectory()){if(relative==='models')hasModels=true;walk(path,relative+'/');}
      else {requireThat(stat.isFile(),'managed generation inventory contains an unsupported entry');inventory.push(relative);}
    }
  };
  walk(generation);
  requireThat(!hasModels||currentSourceModel,'models-present generation requires independently bound source model manifest');
  const expectedInventory=[...Object.keys(manifest.fileHashes),...(currentSourceModel?[MANAGED_MODEL_MANIFEST]:[])];
  requireThat(same(inventory.sort(),expectedInventory.sort()),'managed generation inventory includes unlisted or missing files');
  const files=[];
  for(const [relative,expected] of Object.entries(manifest.fileHashes).sort(([a],[b])=>a.localeCompare(b))) {
    requireThat(/^[A-Za-z0-9@_+.,/-]+$/.test(relative)&&relative.split('/').every(part=>part!==''&&part!=='.'&&part!=='..')&&!isAbsolute(relative)&&!relative.split('/').some(part=>nativeMetadataNames.includes(part))&&/^[a-f0-9]{16}$/.test(expected),'unsafe managed manifest file entry');
    const file=checkedStartupFile(join(generation,relative),{maxBytes:512*1024*1024,checksumRelativePath:relative,deadlineAtMonotonicNs});requireThat(file.identity.nlink===1&&file.checksum.value===expected,'managed generation file checksum or link identity changed');files.push(file);
  }
  if(currentSourceModel){
    const model=checkedStartupFile(join(generation,MANAGED_MODEL_MANIFEST),{privateFile:true,maxBytes:1024*1024,deadlineAtMonotonicNs});
    requireThat(model.bytes===currentSourceModel.bytes&&model.sha256===currentSourceModel.sha256,'managed model manifest differs from independently bound source bytes');files.push(model);
  }
  const node=files.find(file=>file.path===join(generation,'node'));
  requireThat(node&&node.sha256===sourceNode.sha256&&(node.identity.mode&0o111)!==0,'managed Node differs from current candidate or is not executable');
  requireThat(same(statIdentity(pointer),statIdentity(lstatSync(current,{bigint:true})))&&readlinkSync(current)===buildId,'managed generation activation changed');
  requireThat(same(checkedStartupFile(manifestFile.path,{privateFile:true,maxBytes:1024*1024,deadlineAtMonotonicNs}),manifestFile)&&same(checkedStartupFile(readyFile.path,{privateFile:true,maxBytes:1024,deadlineAtMonotonicNs}),readyFile),'managed generation metadata changed during capture');
  requireThat(same(checkedStartupFile(sourceNode.path,{deadlineAtMonotonicNs}),sourceNode)&&same(captureSourceModelManifest(dirname(sourceNode.path),{deadlineAtMonotonicNs}),currentSourceModel),'managed runtime independent source changed during capture');
  requireRuntimeDeadline(deadlineAtMonotonicNs);
  return {schemaVersion:'phase-e-managed-runtime-v1',checksumTrust:'noncryptographic-checksum',fixtureRoot,reportNonce,sourceNode,sourceModelManifest:currentSourceModel,generation,buildId,pointer:{path:current,identity:statIdentity(pointer),target:buildId},manifestFile,readyFile,files,node};
}

export function verifyManagedRuntime(captured,{fixtureRoot,reportNonce,sourceNode,sourceModelManifest,executablePath,deadlineAtMonotonicNs}) {
  requireThat(sourceNode&&same(sourceNode,captured?.sourceNode),'independent current candidate source Node binding required');
  requireThat(same(sourceModelManifest??null,captured?.sourceModelManifest??null),'independent source model manifest binding required');
  requireThat(captured?.schemaVersion==='phase-e-managed-runtime-v1'&&captured.fixtureRoot===fixtureRoot&&captured.reportNonce===reportNonce,'managed runtime fixture/nonce binding differs');
  requireThat(executablePath===join(captured.generation,'node'),'unclassified helper executable outside exact managed generation');
  requireThat(same(captureManagedRuntime({fixtureRoot,reportNonce,sourceNode,sourceModelManifest,deadlineAtMonotonicNs}),captured),'managed runtime identity or content changed');
  return true;
}
