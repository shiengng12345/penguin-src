import {readSampleJournal} from './broker-phase-e-sample-journal.mjs';
import {verifyM2ActiveOverheadOverlap} from './broker-phase-e-m2-content.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { lstatSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { recordOwnedObservation, captureOwnedBuildEnvironment } from './broker-phase-e-owned-sampler.mjs';
import { readBoundOwnedBytes, readBoundOwnedJson, verifyOwnedXpcSnapshot, verifyOwnedXpcInventorySnapshot } from './broker-phase-e-xpc-ownership.mjs';
import { readNativeOwnedSeries, verifyNativeOwnedParallel } from './broker-phase-e-native-ownership.mjs';
import { checkedStartupFile, parseFullStartupRecords, privateObservationEnvironment } from './broker-phase-e-full-startup.mjs';
import { validateNativeReleaseRecord } from './broker-phase-e-gate.mjs';
import { normalAppMeasurementDescriptor,normalAppResourceBoundary } from '../e2e/phase-e-normal-protocol.mjs';
import { PHASE_E_BUDGETS } from './broker-phase-e-contract.mjs';
import {verifyM2MachineCondition,verifyM2WorkloadParity,verifyM2OverheadBindings,verifyM2OverheadPhases,m2PoolConfiguration} from './broker-phase-e-m2-content.mjs';
import { captureResidentReport, extractResidentProducer, verifyResidentReadbackLifetime, residentWarmupPolicy, DEFERRED_WARMUP_POLICY, verifyDeferredWarmupHandoff } from './broker-phase-e-resident-warmup.mjs';
export {captureM2MachineCondition,verifyM2MachineCondition,m2FrontendFiles,verifyM2OverheadPhases,m2ReferenceTopics,m2ReferenceActions,verifyM2WorkloadParity,verifyM2OverheadBindings,recordM2OverheadWindow,m2PoolConfiguration} from './broker-phase-e-m2-content.mjs';

const check=(ok,message)=>{if(!ok)throw new TypeError('M2 '+message);};
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const boundedJson=(reference,options)=>readBoundOwnedJson(reference,{...options,maximumBytes:16*1024*1024});
const generatedRoots=['packages/knowledge-core/dist','packages/knowledge-indexer/dist','packages/knowledge-cli/dist','packages/knowledge-cli/bundle','packages/mcp/dist','packages/mcp/bundle'];
function currentGeneratedFiles(sourceRoot){
  const files=[];
  const walk=relative=>{
    const absolute=join(sourceRoot,relative),stat=lstatSync(absolute);
    check(!stat.isSymbolicLink(),'generated artifact inventory contains an alias');
    if(stat.isDirectory())for(const name of readdirSync(absolute).sort())walk(relative+'/'+name);
    else {check(stat.isFile(),'generated artifact inventory contains an unsupported path');const value=checkedStartupFile(absolute,{maxBytes:512*1024*1024});files.push({path:relative,bytes:value.bytes,sha256:value.sha256});}
  };
  generatedRoots.forEach(walk);return files.sort((a,b)=>a.path.localeCompare(b.path));
}
function gitReader(sourceRoot,artifactRoot){const env=privateObservationEnvironment(artifactRoot);return args=>execFileSync('rtk',['proxy','git','-c','core.excludesFile=/dev/null',...args],{cwd:sourceRoot,env,encoding:'utf8',maxBuffer:16*1024*1024});}
const sourcePaths=git=>[...new Set(git(['ls-files','--cached','--others','--exclude-standard','-z']).split('\0').filter(path=>path&&!path.startsWith('.superpowers/')&&!path.startsWith('test-results/')))].sort();
function currentSourcePaths(git,sourceRoot){const files=[],deleted=[];for(const path of sourcePaths(git)){try{const stat=lstatSync(join(sourceRoot,path));check(stat.isFile()&&!stat.isSymbolicLink(),'source path is not a regular file');files.push(path);}catch(error){if(error.code!=='ENOENT')throw error;deleted.push(path);}}return {files,deleted};}

export function captureM2SourceFreeze({sourceRoot,artifactRoot}) {
  const git=gitReader(sourceRoot,artifactRoot),nonce=randomUUID();
  const write=(name,value)=>{const path=join(artifactRoot,`${name}-${nonce}`),bytes=typeof value==='string'?value:JSON.stringify(value);writeFileSync(path,bytes,{flag:'wx',mode:0o600});return {path,bytes:Buffer.byteLength(bytes),sha256:digest(bytes)};};
  const paths=currentSourcePaths(git,sourceRoot),files=paths.files.map(path=>{const value=checkedStartupFile(join(sourceRoot,path));return {path,bytes:value.bytes,sha256:value.sha256};});
  const source={schemaVersion:'phase-e-m2-source-v1',gitHead:git(['rev-parse','HEAD']).trim(),dirtyDiff:write('m2-dirty.diff',git(['diff','--binary','HEAD'])),files,deletedPaths:paths.deleted,generatedFiles:currentGeneratedFiles(sourceRoot)};
  const reference=write('m2-source.json',source);
  verifyM2SourceFreeze(reference,{sourceRoot,artifactRoot});return reference;
}

const writeProof=(artifactRoot,label,value)=>{const path=join(artifactRoot,`${label}-${randomUUID()}.json`),bytes=JSON.stringify(value);writeFileSync(path,bytes,{flag:'wx',mode:0o600});return {path,bytes:Buffer.byteLength(bytes),sha256:digest(bytes)};};
const sourceContent=source=>({gitHead:source.gitHead,dirtyDiffSha256:source.dirtyDiff.sha256,files:source.files,deletedPaths:source.deletedPaths,generatedFiles:source.generatedFiles});
function executionTree(root){
  check(realpathSync(root)===root&&!lstatSync(root).isSymbolicLink()&&lstatSync(root).isDirectory(),'execution frontend directory alias');
  const files=[];const walk=path=>{for(const name of readdirSync(path).sort()){const file=join(path,name),stat=lstatSync(file);check(!stat.isSymbolicLink(),'execution frontend input alias');if(stat.isDirectory())walk(file);else files.push(checkedStartupFile(file,{maxBytes:512*1024*1024}));}};walk(root);return files;
}
const buildSources=['src-tauri/Cargo.toml','src-tauri/Cargo.lock','src-tauri/build.rs','src-tauri/tauri.conf.json','vite.config.ts','index.html','package.json','pnpm-lock.yaml'];
function privateExecutionInput(path,sourceRoot){check(typeof path==='string'&&resolve(path)===path&&path.startsWith(join(sourceRoot,'.superpowers')+'/'),'private owned build input must be inside evidence scope');return checkedStartupFile(path,{privateFile:true});}
export function parseM2ExecutionInputs(command,{sourceRoot,source}) {
  check(Array.isArray(command)&&command[0]==='rtk'&&command[1]==='proxy'&&command.every(x=>typeof x==='string'),'execution requires exact RTK proxy argv');
  const argv=command.slice(2),tool=basename(argv[0]??'');let kind,paths=[],extra={};
  if(tool==='cargo'&&argv[1]==='build'&&argv.includes('--release')){
    check(argv.includes('--manifest-path'),'native build must name its intended Cargo manifest');
    const manifest=argv[argv.indexOf('--manifest-path')+1];
    check(resolve(sourceRoot,manifest??'')===join(sourceRoot,'src-tauri/Cargo.toml'),'native build targets another manifest');kind='native-release-build';
    paths=buildSources;
    check(!argv.some(x=>x==='--target-dir'||x.startsWith('--config')||x==='--profile'),'unparsed Cargo build override');
  }else if(tool==='pnpm'&&equal(argv.slice(1,8),['exec','tauri','build','--no-sign','--bundles','app','--features'])){
    check(argv.length===11&&argv[8]==='owned-fixture-db,phase-e-native-harness,tauri/custom-protocol'&&argv[9]==='--config','only the bound default-Release Tauri App route is supported; debug/profile/extra overrides reject');
    const configFile=privateExecutionInput(argv[10],sourceRoot),config=JSON.parse(readFileSync(configFile.path,'utf8'));
    check(config.build?.beforeBuildCommand===''&&typeof config.build?.frontendDist==='string'&&resolve(config.build.frontendDist)===config.build.frontendDist&&config.build.frontendDist.startsWith(join(sourceRoot,'.superpowers')+'/'),'Tauri config must name the separately built owned normal frontend');
    const externalInputs=[configFile];
    for(const path of Object.keys(config.bundle?.resources??{}))if(path.startsWith('/'))externalInputs.push(privateExecutionInput(path,sourceRoot));
    kind='native-release-build';paths=buildSources;extra={buildDriver:'tauri',profile:'release',externalInputs,frontendRoot:config.build.frontendDist,frontendAssets:executionTree(config.build.frontendDist)};
    check(extra.frontendAssets.length>0,'nonempty actual normal frontend inputs required');
  }else if(['node','nodejs'].includes(tool)&&argv.length===2&&/^build-full-app-package-r\d+-frontend\.mjs$/.test(basename(argv[1]))){
    const helper=privateExecutionInput(argv[1],sourceRoot),text=readFileSync(helper.path,'utf8'),repo=text.match(/const repo = ("[^"\n]+");/),output=text.match(/const output = ("[^"\n]+");/);
    const normalObserver=text.includes("configFile: path.join(repo, 'vite.phase-e-normal.config.ts')");
    check(repo&&JSON.parse(repo[1])===sourceRoot&&output&&(normalObserver||text.includes("configFile: path.join(repo, 'vite.config.ts')"))&&text.includes('publicDir: false'),'frontend helper does not target a frozen normal Vite entry');
    const frontendRoot=JSON.parse(output[1]);check(resolve(frontendRoot)===frontendRoot&&frontendRoot.startsWith(join(sourceRoot,'.superpowers')+'/'),'frontend output escapes owned evidence');
    kind='frontend-build';paths=normalObserver?[...buildSources,'vite.phase-e-normal.config.ts','src/main.tsx','src/App.tsx','src/diagnostics/phase-e-normal-observer.ts','e2e/phase-e-normal-protocol.mjs']:buildSources;extra={externalInputs:[helper],frontendRoot,entry:normalObserver?'normal-App-with-owned-observer':'ordinary-App'};
  }else if(['node','nodejs'].includes(tool)&&['--test','--check'].includes(argv[1])){
    kind='regression';paths=argv.slice(2).filter(x=>!x.startsWith('-'));
    check(paths.length>0&&argv.slice(2).filter(x=>x.startsWith('-')).every(x=>/^--test-(?:concurrency|name-pattern)=/.test(x)),'unparsed regression arguments');
  }else if(tool==='tsc'&&argv.slice(1).every(x=>['--noEmit','--pretty','false'].includes(x))){kind='regression';paths=['tsconfig.json'];}
  else throw new TypeError('M2 unsupported execution argv; output text cannot identify a build');
  const inputs=paths.map(path=>{const relative=resolve(sourceRoot,path).slice(sourceRoot.length+1);check(resolve(sourceRoot,path).startsWith(sourceRoot+'/'),'execution input escapes source');const row=source.files.find(x=>x.path===relative);check(row,'execution input absent from frozen source: '+relative);return row;});
  return {kind,command,inputs,...extra};
}

export function verifyM2BuildOutputs(inputs,{outputs,artifact,launchBundle}){
  if(inputs.kind==='native-release-build'){
    const target=inputs.nativeOutput;
    check(target&&artifact?.path===target.executablePath&&launchBundle?.path===target.bundlePath&&launchBundle?.infoPlist?.path===target.infoPlistPath&&equal(outputs.map(file=>file.path).sort(),[target.executablePath,target.infoPlistPath].sort()),'native output destination differs from the actual produced bundle');
    check(artifact&&outputs.some(file=>file.path===artifact.path&&file.sha256===artifact.sha256&&file.bytes===artifact.bytes),'native App was not bound as a produced build artifact');
    if(launchBundle)check(outputs.some(file=>file.path===launchBundle.infoPlist?.path&&file.sha256===launchBundle.infoPlist.sha256&&file.bytes===launchBundle.infoPlist.bytes),'actual App Info.plist was detached from its build output');
    const plist=readFileSync(target.infoPlistPath,'utf8'),executable=plist.match(/<key>CFBundleExecutable<\/key>\s*<string>([^<]+)<\/string>/);
    check(executable&&executable[1]===basename(target.executablePath),'produced bundle plist executable differs');
  }
  if(inputs.kind==='frontend-build')check(equal(outputs,executionTree(inputs.frontendRoot)),'complete produced normal frontend differs');
}

export function deriveM2NativeOutput(inputs,{sourceRoot,buildEnvironment}){
  check(inputs.kind==='native-release-build'&&inputs.buildDriver==='tauri','native App output requires the actual Tauri bundle route');
  const captured=captureOwnedBuildEnvironment(buildEnvironment),env=captured?.values;
  check(env?.CARGO_TARGET_DIR&&env.CARGO_HOME&&env.RUSTUP_HOME&&env.CARGO_NET_OFFLINE==='true'&&env.TAURI_ENV_TARGET_TRIPLE==='aarch64-apple-darwin','actual approved native-host target/cache environment required');
  const base=JSON.parse(readFileSync(join(sourceRoot,'src-tauri/tauri.conf.json'),'utf8')),override=JSON.parse(readFileSync(inputs.externalInputs[0].path,'utf8'));
  const productName=override.productName??base.productName,cargo=readFileSync(join(sourceRoot,'src-tauri/Cargo.toml'),'utf8'),packageSection=cargo.match(/\[package\]([\s\S]*?)(?=\n\[|$)/)?.[1];
  const executable=override.mainBinaryName??base.mainBinaryName??packageSection?.match(/^default-run\s*=\s*"([^"]+)"/m)?.[1]??packageSection?.match(/^name\s*=\s*"([^"]+)"/m)?.[1];
  check(typeof productName==='string'&&productName.length>0&&basename(productName)===productName&&!['.','..'].includes(productName)&&typeof executable==='string'&&/^[A-Za-z0-9_-]+$/.test(executable),'unsafe merged bundle/executable configuration');
  const bundlePath=join(env.CARGO_TARGET_DIR,'release/bundle/macos',productName+'.app');
  return {bundlePath,executablePath:join(bundlePath,'Contents/MacOS',executable),infoPlistPath:join(bundlePath,'Contents/Info.plist')};
}

export function verifyM2NativeOutputObservation(nativeOutput,observed){
  // Actual successful Tauri terminal paths corroborate the effective target.
  // A Cargo config/target redirect cannot be hidden by a caller's output list.
  const text=observed.stdout+'\n'+observed.stderr,lines=text.split(/\r?\n/).map(line=>line.trim());
  const bundleHeaders=lines.flatMap((line,i)=>/^Finished 1 bundle at:$/.test(line)?[i]:[]);
  const applicationPaths=lines.filter(line=>line.startsWith('Built application at: ')).map(line=>line.slice('Built application at: '.length));
  const targetBinary=join(nativeOutput.bundlePath,'../../..',basename(nativeOutput.executablePath));
  check(bundleHeaders.length===1&&lines[bundleHeaders[0]+1]===nativeOutput.bundlePath&&equal(applicationPaths,[targetBinary]),'actual Tauri produced bundle/target destination differs');
}

// Invoke under the protected managed supervisor. The source/config observations
// are made here around the real child, not supplied as labels by its caller.
export async function recordM2Execution({command,sourceRoot,artifactRoot,sourceInventory,producedPaths=[],buildEnvironment,timeoutMs=300000}) {
  check(realpathSync(process.cwd())===realpathSync(sourceRoot),'execution cwd differs from intended source root');
  const startedAtMs=Date.now(),before=verifyM2SourceFreeze(sourceInventory,{sourceRoot,artifactRoot});
  const inputs=parseM2ExecutionInputs(command,{sourceRoot,source:before});
  let nativeOutput;
  if(inputs.kind==='native-release-build'){
    nativeOutput=deriveM2NativeOutput(inputs,{sourceRoot,buildEnvironment});
    const intended=[nativeOutput.executablePath,nativeOutput.infoPlistPath];
    check(producedPaths.length===0||equal([...producedPaths].sort(),[...intended].sort()),'requested native output destination is detached from the build target');producedPaths=intended;
  }else check(buildEnvironment===undefined,'build environment is only accepted for the native Tauri route');
  const beforeOutputs=inputs.kind==='frontend-build'?executionTree(inputs.frontendRoot):producedPaths.map(path=>{try{return checkedStartupFile(path,{maxBytes:512*1024*1024});}catch(error){if(error.code==='ENOENT')return {path,absent:true};throw error;}});
  const observation=await recordOwnedObservation(command.slice(2),{artifactRoot,timeoutMs,buildEnvironment});
  const after=verifyM2SourceFreeze(sourceInventory,{sourceRoot,artifactRoot});
  const outputs=inputs.kind==='frontend-build'?executionTree(inputs.frontendRoot):producedPaths.map(path=>checkedStartupFile(path,{maxBytes:512*1024*1024}));
  const inputsAfter=parseM2ExecutionInputs(command,{sourceRoot,source:after});
  const execution={schemaVersion:'phase-e-m2-execution-v2',sourceRoot:realpathSync(sourceRoot),sourceInventory,startedAtMs,finishedAtMs:Date.now(),before:sourceContent(before),after:sourceContent(after),inputs,inputsAfter,beforeOutputs,outputs,observation:observation.reference,...(nativeOutput?{nativeOutput,buildEnvironment:observation.raw.buildEnvironment}:{})};
  const raw=Buffer.from(JSON.stringify({stdout:observation.raw.stdout,stderr:observation.raw.stderr})),rawPath=join(artifactRoot,`m2-execution-${randomUUID()}.log`);writeFileSync(rawPath,raw,{flag:'wx',mode:0o600});
  const receipt={command,startedAtUtc:new Date(startedAtMs).toISOString(),endedAtUtc:new Date(execution.finishedAtMs).toISOString(),elapsedSeconds:(execution.finishedAtMs-startedAtMs)/1000,exitCode:observation.raw.exitCode,ownedSupervisorPid:observation.raw.observerProcessGroup,ownedSupervisorReaped:observation.raw.observerProcessReaped===true,logSha256:digest(raw),execution};
  return {sourceInventorySha256:sourceInventory.sha256,receipt:writeProof(artifactRoot,'m2-execution-receipt',receipt),raw:{path:rawPath,bytes:raw.length,sha256:digest(raw)}};
}

export function verifyM2CommandReceipt(binding,{artifactRoot,sourceInventorySha256,sourceRoot,source,artifact,launchBundle}) {
  check(binding?.sourceInventorySha256===sourceInventorySha256&&/^[a-f0-9]{64}$/.test(sourceInventorySha256??''),'command candidate/source binding mismatch');
  const receipt=boundedJson(binding.receipt,{artifactRoot}),raw=readBoundOwnedBytes(binding.raw,{artifactRoot,maximumBytes:32*1024*1024});
  check(Array.isArray(receipt.command)&&receipt.command.length>1&&receipt.command[0]==='rtk'&&receipt.command.every(x=>typeof x==='string'),'command must retain its exact RTK argv');
  check(receipt.exitCode===0&&receipt.ownedSupervisorReaped===true&&Number.isSafeInteger(receipt.ownedSupervisorPid)&&receipt.ownedSupervisorPid>0,'command failed or its supervisor is not reaped');
  check(Number.isFinite(receipt.elapsedSeconds)&&receipt.elapsedSeconds>=0&&Number.isFinite(Date.parse(receipt.startedAtUtc))&&Date.parse(receipt.endedAtUtc)>=Date.parse(receipt.startedAtUtc),'command timestamps are invalid');
  check(receipt.logSha256===digest(raw)&&receipt.logSha256===binding.raw.sha256,'command raw hash differs from its actual output');
  const execution=receipt.execution;
  check(execution?.schemaVersion==='phase-e-m2-execution-v2'&&execution.sourceInventory?.sha256===sourceInventorySha256,'execution-time source/config proof missing or differs');
  const recordedSource=boundedJson(execution.sourceInventory,{artifactRoot});
  check(sourceRoot===execution.sourceRoot&&source&&equal(sourceContent(recordedSource),sourceContent(source))&&equal(execution.before,sourceContent(source))&&equal(execution.after,sourceContent(source)),'executed source/config before/after differ from current freeze');
  check(equal(execution.inputs,parseM2ExecutionInputs(receipt.command,{sourceRoot,source}))&&equal(execution.inputs,execution.inputsAfter),'actual command source/config/frontend inputs differ before/after');
  const observed=boundedJson(execution.observation,{artifactRoot});
  check(equal(observed.executionCommand,receipt.command)&&observed.exitCode===0&&!observed.timedOut&&!observed.outputTruncated&&observed.observerProcessReaped===true&&observed.observerCleanup?.status==='pass'&&observed.observerProcessGroup===receipt.ownedSupervisorPid,'actual execution observation failed or differs');
  check(JSON.stringify({stdout:observed.stdout,stderr:observed.stderr})===raw.toString('utf8')&&execution.startedAtMs===Date.parse(receipt.startedAtUtc)&&execution.finishedAtMs===Date.parse(receipt.endedAtUtc)&&observed.startedAtMs>=execution.startedAtMs&&observed.finishedAtMs<=execution.finishedAtMs,'actual execution raw/timing differs');
  check(Array.isArray(execution.outputs)&&Array.isArray(execution.beforeOutputs)&&(execution.inputs.kind==='frontend-build'||equal(execution.outputs.map(x=>x.path),execution.beforeOutputs.map(x=>x.path))),'produced artifact inventory missing');
  for(const file of execution.outputs)check(equal(checkedStartupFile(file.path,{maxBytes:512*1024*1024}),file),'produced artifact identity changed');
  if(execution.inputs.kind==='native-release-build'){
    check(equal(execution.buildEnvironment,observed.buildEnvironment)&&equal(observed.buildEnvironment,observed.buildEnvironmentAfter)&&equal(observed.buildEnvironment,captureOwnedBuildEnvironment(observed.buildEnvironment?.values)),'actual build environment identity differs');
    check(equal(execution.nativeOutput,deriveM2NativeOutput(execution.inputs,{sourceRoot,buildEnvironment:observed.buildEnvironment.values})),'effective native output destination differs');
    verifyM2NativeOutputObservation(execution.nativeOutput,observed);
  }
  verifyM2BuildOutputs({...execution.inputs,nativeOutput:execution.nativeOutput},{outputs:execution.outputs,artifact,launchBundle});
  return {...receipt,raw:observed.stdout+observed.stderr};
}

export function verifyM2SourceFreeze(reference,{sourceRoot,artifactRoot}) {
  const source=boundedJson(reference,{artifactRoot});
  check(source?.schemaVersion==='phase-e-m2-source-v1'&&Array.isArray(source.files)&&source.files.length>0,'complete source freeze required');
  const git=gitReader(sourceRoot,artifactRoot),paths=currentSourcePaths(git,sourceRoot);
  check(equal(paths.files,source.files.map(file=>file.path).sort())&&equal(paths.deleted,source.deletedPaths),'source freeze omits or adds current Git paths (including .nse and explicit deletions)');
  check(git(['rev-parse','HEAD']).trim()===source.gitHead,'source HEAD differs from freeze');
  const diff=readBoundOwnedBytes(source.dirtyDiff,{artifactRoot,maximumBytes:32*1024*1024});
  check(digest(git(['diff','--binary','HEAD']))===digest(diff),'current dirty diff differs from frozen content');
  for(const file of source.files){
    check(typeof file.path==='string'&&!file.path.startsWith('/')&&!file.path.split('/').includes('..'),'unsafe source inventory path');
    const current=checkedStartupFile(join(sourceRoot,file.path));
    check(current.bytes===file.bytes&&current.sha256===file.sha256,'current source bytes differ: '+file.path);
  }
  check(equal(source.generatedFiles,currentGeneratedFiles(sourceRoot)),'generated dependency/runtime/native asset inventory differs from current candidate');
  return source;
}

export function deriveM2OverheadRows(overhead,{artifactRoot,probePath,sourceInventorySha256,artifact,fixture,workload,pool,load,rawRuns}) {
  const originalWindows=verifyM2OverheadBindings(overhead,{artifactRoot,sourceInventorySha256,artifact,fixture,workload,pool,load,rawRuns});
  const rows=[];let previousEnd=0;
  for(const window of overhead.windows){
    check(['quiet','observed'].includes(window.mode)&&Array.isArray(window.snapshots)&&window.snapshots.length>=2,'complete overhead snapshot window required');
    let previous;const samples=window.snapshots.map(ref=>{const raw=boundedJson(ref,{artifactRoot});const value=verifyOwnedXpcSnapshot(raw,{artifactRoot,probePath,previous});previous=value;return value;});
    verifyM2ActiveOverheadOverlap(originalWindows[rows.length],{artifactRoot,verifiedSamples:samples});
    const first=samples[0],last=samples.at(-1);
    check(first.observationStartedAtMs>=previousEnd&&last.observationFinishedAtMs>first.observationStartedAtMs,'overhead windows overlap or have no duration');
    check(samples.every(s=>s.rootPid===first.rootPid&&s.observations.find(p=>p.identity.pid===s.rootPid)?.identity.executablePath===artifact.path),'overhead measures another App');
    previousEnd=last.observationFinishedAtMs;
    rows.push({mode:window.mode,durationMs:previousEnd-first.observationStartedAtMs,sampleCount:samples.length,rssMiB:samples.map(s=>s.rssMiB),cpuPercent:samples.slice(1).map(s=>s.cpuPercent)});
  }
  return rows;
}

function verifyOverhead(overhead,options){
  verifyM2OverheadPhases(overhead,options);
  return overhead.phases.map(phase=>{const rows=deriveM2OverheadRows(phase,options);check(equal(rows,phase.derived),'overhead summary must rederive from complete raw ownership snapshots');return {workloadPhase:phase.context.workloadPhase,rows};});
}

export function verifyM2Warmup(run,{artifactRoot,probePath,sourceRoot,source,artifact}={}) {
  const warmup=boundedJson(run.fullStartup?.warmup?.evidence,{artifactRoot});
  check(warmup.schemaVersion==='phase-e-resident-warmup-v1'&&warmup.reportNonce===run.reportNonce&&warmup.fixtureRoot===run.fullStartup.fixtureRoot,'resident warmup run binding missing');
  const exchange=boundedJson(warmup.residentExchange,{artifactRoot}),readbackRaw=boundedJson(warmup.readback,{artifactRoot});
  check(exchange.nativeProducer&&exchange.control&&exchange.launch&&exchange.observedWorker,'original native producer/control/launch provenance required');
  const control=boundedJson(exchange.control,{artifactRoot}),snapshot=boundedJson(exchange.nativeProducer,{artifactRoot}),launch=boundedJson(exchange.launch,{artifactRoot});
  const policy=residentWarmupPolicy(control.config);
  check(control.config.fixtureRoot===warmup.fixtureRoot&&control.config.fixtureNonce===warmup.fixtureNonce&&control.config.reportNonce===run.reportNonce,'original control run binding missing');
  const actualConfig=checkedStartupFile(join(warmup.fixtureRoot,'home/.owned-warmup-control.json'),{privateFile:true,maxBytes:16384});
  check(actualConfig.path===control.configBinding?.path&&actualConfig.bytes===control.configBinding.bytes&&actualConfig.sha256===control.configBinding.sha256,'original immutable control changed');
  check(equal(JSON.parse(readFileSync(actualConfig.path,'utf8')),control.config),'original control bytes differ');
  const actualTrigger=checkedStartupFile(join(warmup.fixtureRoot,'home/.owned-warmup-request.json'),{privateFile:true,maxBytes:16384});
  check(actualTrigger.path===control.trigger?.binding?.path&&actualTrigger.bytes===control.trigger.binding.bytes&&actualTrigger.sha256===control.trigger.binding.sha256&&digest(Buffer.from(control.trigger.bytesBase64??'','base64'))===actualTrigger.sha256,'original one-shot trigger changed');
  check(control.trigger.request.completedObservedAtMs===run.fullStartup.completedObservedAtMs&&control.trigger.request.requestedAtMs>=run.fullStartup.completedObservedAtMs,'original control preceded observed startup');
  check(launch.reportNonce===run.reportNonce&&launch.fixtureRoot===warmup.fixtureRoot&&launch.rootIdentity.pid===run.processRootPid&&equal(launch.reportFile,snapshot.originalAllocation)&&equal(control.config.reportFile,snapshot.originalAllocation),'native sink differs from original App allocation');
  const currentSink=captureResidentReport(snapshot.originalAllocation),captured=Buffer.from(snapshot.bytesBase64??'','base64'),current=Buffer.from(currentSink.bytesBase64,'base64');
  check(current.subarray(0,captured.length).equals(captured),'original native report prefix changed');
  const original=extractResidentProducer(snapshot,{reportNonce:run.reportNonce,requestId:control.trigger.request.id,rootIdentity:launch.rootIdentity,fixtureRoot:warmup.fixtureRoot,fixtureNonce:warmup.fixtureNonce,sourceAssets:control.config.sourceAssets,sourceModelManifest:control.config.sourceModelManifest});
  if(policy===DEFERRED_WARMUP_POLICY){
    check(run.warmupStartPolicy===policy,'deferred config cannot promote legacy run');
    const humanWait=boundedJson(run.humanWait?.evidence,{artifactRoot}),embedded={...run.humanWait};delete embedded.evidence;
    check(equal(humanWait,embedded),'original human wait receipt differs');
    const start=boundedJson(humanWait.startEvidence,{artifactRoot});
    for(const key of Object.keys(start))check(equal(start[key],humanWait[key]),'original human wait start changed');
    verifyDeferredWarmupHandoff({config:control.config,configSha256:actualConfig.sha256,trigger:control.trigger,snapshot,frame:original.frame,run,humanWait});
    let count=0,previous;
    for(const sample of readSampleJournal(run.preauthSamples,{artifactRoot,binding:{reportNonce:run.reportNonce,rootPid:run.processRootPid}})){
      check(sample.status==='inventory-proved','failed pre-auth observation cannot be omitted');
      const observed=verifyOwnedXpcInventorySnapshot(boundedJson(sample.ownershipObservation,{artifactRoot}),{artifactRoot,probePath:exchange.probe.path,previous,expectedRunBinding:{reportNonce:run.reportNonce,rootPid:run.processRootPid}});
      check(observed.status==='inventory-proved'&&observed.observationFinishedAtMs<=humanWait.finishedAtMs,'pre-auth original observation failed or outside wait');previous=observed;count++;
    }
    check(count>0,'complete original pre-auth samples required');
    const preArm=verifyOwnedXpcInventorySnapshot(boundedJson(control.preArmInventory,{artifactRoot}),{artifactRoot,probePath:exchange.probe.path,expectedRunBinding:{reportNonce:run.reportNonce,rootPid:run.processRootPid}});
    check(preArm.status==='inventory-proved'&&preArm.observationStartedAtMs>=humanWait.finishedAtMs&&preArm.observationFinishedAtMs<=control.trigger.request.requestedAtMs&&preArm.observations.some(row=>equal(row.identity,original.frame.workerIdentity)),'fresh original worker/XPC pre-arm inventory missing or changed');
  }else check(!run.humanWait&&!run.preauthSamples&&(!run.warmupStartPolicy||run.warmupStartPolicy==='immediate'),'legacy control cannot be relabeled deferred');
  const identitySame=(a,b)=>['pid','uid','startSeconds','startMicroseconds','executablePath'].every(key=>a?.[key]===b?.[key]);
  check(equal(original.request,exchange.request)&&equal(original.response,exchange.response)&&identitySame(original.frame.workerIdentity,exchange.workerIdentity)&&original.frame.startedAtMs===exchange.startedAtMs&&original.frame.finishedAtMs===exchange.finishedAtMs&&original.frame.startedAtMs>=control.trigger.request.requestedAtMs&&original.frame.controlSha256===actualConfig.sha256&&original.frame.triggerSha256===actualTrigger.sha256,'exchange differs from original native bytes/provenance');
  check(original.frame.executablePath===launch.executable.path&&control.config.executable.sha256===launch.executable.sha256,'original current App binding differs');
  if(artifact)check(launch.executable.path===artifact.path&&launch.executable.sha256===artifact.sha256&&launch.executable.bytes===artifact.bytes,'original producer used another App candidate');
  if(source&&sourceRoot)for(const ref of control.config.sourceAssets){const path=ref.path.slice(sourceRoot.length+1),row=source.generatedFiles.find(file=>file.path===path);check(ref.path.startsWith(sourceRoot+'/')&&row?.bytes===ref.bytes&&row.sha256===ref.sha256,'original producer source bundle differs from frozen candidate');}
  check(exchange.probe?.path&&(!probePath||probePath===exchange.probe.path),'original public SDK observer path differs');
  const heldProbe=checkedStartupFile(exchange.probe.path);check(heldProbe.sha256===exchange.probe.sha256&&heldProbe.bytes===exchange.probe.bytes,'original public SDK observer bytes differ');
  const observedSnapshot=boundedJson(exchange.observedWorker,{artifactRoot});
  const observed=verifyOwnedXpcInventorySnapshot(observedSnapshot,{artifactRoot,probePath:heldProbe.path,expectedRunBinding:{reportNonce:run.reportNonce,rootPid:run.processRootPid}});
  check(observed.status==='inventory-proved'&&observed.rootPid===run.processRootPid&&observed.observations.some(row=>identitySame(row.identity,original.frame.workerIdentity)),'original producer child lacks actual complete owned SDK provenance');
  const seed=boundedJson(warmup.seedObservation,{artifactRoot});let seeded;try{seeded=JSON.parse(seed.stdout);}catch{throw new TypeError('M2 independent seed stdout invalid');}
  check(seed.exitCode===0&&!seed.timedOut&&!seed.outputTruncated&&seed.observerCleanup?.status==='pass'&&seeded.nonce===warmup.fixtureNonce&&seeded.connectionsClosed===true&&Number.isSafeInteger(seeded.ledgerSeq)&&seeded.ledgerSeq>0&&Number.isSafeInteger(seeded.materializedSeq)&&seeded.materializedSeq>=0&&seeded.ledgerSeq===warmup.expectedLedgerSeq&&seeded.ledgerSeq>seeded.materializedSeq,'independent original ahead-ledger seed missing');
  const readbackInput=boundedJson(warmup.readbackInput,{artifactRoot});
  check(readbackInput.expectedLedgerSeq===seeded.ledgerSeq&&readbackInput.fixtureRoot===warmup.fixtureRoot&&readbackInput.fixtureNonce===warmup.fixtureNonce&&readbackInput.reportNonce===run.reportNonce&&readbackInput.rootPid===run.processRootPid&&readbackInput.databasePath===join(warmup.fixtureRoot,'home/.penguin/knowledge/knowledge.db')&&equal(readbackRaw.command,[exchange.workerIdentity.executablePath,warmup.readbackHelper?.path,warmup.readbackInput.path]),'original readonly helper command/input provenance differs');
  const helper=checkedStartupFile(warmup.readbackHelper.path);
  check(helper.bytes===warmup.readbackHelper.bytes&&helper.sha256===warmup.readbackHelper.sha256&&helper.path===join(import.meta.dirname,'broker-phase-e-resident-readback.mjs'),'original readonly helper bytes differ');
  check(exchange.reportNonce===run.reportNonce&&exchange.rootPid===run.processRootPid&&Number.isFinite(exchange.startedAtMs)&&exchange.startedAtMs>=run.fullStartup.completedObservedAtMs&&exchange.finishedAtMs>=exchange.startedAtMs&&exchange.finishedAtMs<=run.fullStartup.idleReadyAtMs,'resident exchange is outside the startup/idle boundary');
  const internal=exchange.transport==='resident-jsonl'&&exchange.request?.type==='request'&&exchange.request.capabilityId==='knowledge.cli';
  const outer=exchange.transport==='tauri-ipc'&&exchange.request?.command==='knowledge_query';
  const args=outer?exchange.request.args?.args:exchange.request?.input?.args;
  check((internal||outer)&&typeof exchange.request.id==='string'&&exchange.request.id.length>0&&Array.isArray(args)&&args.length>0&&args[0]!=='get-hit'&&!(args[0]==='search'&&(args.includes('--mode')||args.includes('--compact'))),'resident knowledge.cli route required to await the existing warmup promise');
  check(exchange.response?.id===exchange.request.id&&exchange.response.ok===true&&Object.hasOwn(exchange.response,'result')&&(outer||exchange.response.type==='response'),'successful matching resident response required');
  check(run.samples.some(sample=>sample.observations?.some(row=>equal(row.identity,exchange.workerIdentity)&&row.identity.pid!==run.processRootPid&&row.identity.executablePath.startsWith(join(run.fullStartup.fixtureRoot,'home/.penguin/runtimes/') )&&row.identity.executablePath.endsWith('/node'))),'resident worker identity is absent from actual complete ownership observations');
  check(readbackRaw.exitCode===0&&readbackRaw.timedOut===false&&readbackRaw.outputTruncated===false&&readbackRaw.observerCleanup?.status==='pass'&&readbackRaw.nativeRunBinding?.reportNonce===run.reportNonce&&readbackRaw.nativeRunBinding?.rootPid===run.processRootPid&&readbackRaw.startedAtMs>=exchange.finishedAtMs&&readbackRaw.finishedAtMs<=run.fullStartup.idleReadyAtMs,'owned replay readback command failed or crossed idle boundary');
  check(warmup.postReadbackInventory&&warmup.idleReadyAtMs===run.fullStartup.idleReadyAtMs,'post-readback inventory/idle-ready binding missing or changed');
  verifyResidentReadbackLifetime({before:observedSnapshot,after:boundedJson(warmup.postReadbackInventory,{artifactRoot}),readback:readbackRaw,rootIdentity:launch.rootIdentity,workerIdentity:original.frame.workerIdentity,fixtureRoot:warmup.fixtureRoot,reportNonce:run.reportNonce,idleReadyAtMs:run.fullStartup.idleReadyAtMs},{artifactRoot,probePath:heldProbe.path});
  let readback;try{readback=JSON.parse(readbackRaw.stdout);}catch{throw new TypeError('M2 replay readback stdout is not JSON');}
  check(readback.fixtureRoot===run.fullStartup.fixtureRoot&&readback.fixtureNonce===warmup.fixtureNonce&&readback.reportNonce===run.reportNonce&&readback.rootPid===run.processRootPid&&readback.connectionsClosed===true&&readback.syntheticOnly===true&&readback.schemaVersion===18&&readback.openMode==='readonly-fileMustExist'&&Number.isSafeInteger(readback.expectedLedgerSeq)&&readback.expectedLedgerSeq>0&&Number.isSafeInteger(readback.materializedSeq)&&readback.materializedSeq>=readback.expectedLedgerSeq&&readback.materializedSeq===warmup.replayedLedgerSeq&&readback.expectedLedgerSeq===run.fullStartup.warmup.expectedLedgerSeq&&readback.expectedLedgerSeq===seeded.ledgerSeq&&readback.alias?.node_id==='collector-node'&&readback.alias.alias_key==='collector:startup','owned replay readback lacks the committed sequence and synthetic row');
  return {warmupSettledBeforeResidentResponse:true,replayedLedgerSeq:readback.materializedSeq,limitation:'The production warmup catches errors; this proves settlement before a successful resident request, not absence of a prior warmup error.'};
}

// This verifies prerequisite content, not runner-origin cryptographic
// attestation. It never consumes the future formal20 results as a prerequisite.
export function admitNativeM2Freeze(reference,{sourceRoot,artifactRoot,artifact,launchBundle,machine,preflight,now=Date.now()}={}) {
  check(reference&&typeof reference.path==='string','freeze file reference is required before formal launch');
  const freeze=boundedJson(reference,{artifactRoot});
  check(freeze.schemaVersion==='phase-e-m2-freeze-v1'&&freeze.sourceRoot===realpathSync(sourceRoot),'freeze schema/source root mismatch');
  check(equal(freeze.artifact,artifact)&&equal(freeze.launchBundle,launchBundle),'native App candidate differs from freeze');
  for(const file of [artifact,launchBundle?.infoPlist]){check(file?.path,'App file reference missing');const current=checkedStartupFile(file.path);check(current.bytes===file.bytes&&current.sha256===file.sha256,'App bytes changed after M2 freeze');}
  const source=verifyM2SourceFreeze(freeze.sourceInventory,{sourceRoot,artifactRoot});
  const binding={artifactRoot,sourceInventorySha256:freeze.sourceInventory.sha256,sourceRoot,source,artifact,launchBundle};
  const build=verifyM2CommandReceipt(freeze.build,binding);
  check(build.execution.inputs.kind==='native-release-build','build receipt lacks actual native Release build command inputs');
  if(build.execution.inputs.buildDriver==='tauri'){
    const frontend=verifyM2CommandReceipt(freeze.frontendBuild,binding);
    check(frontend.execution.inputs.kind==='frontend-build'&&frontend.execution.inputs.entry==='normal-App-with-owned-observer'&&frontend.execution.inputs.frontendRoot===build.execution.inputs.frontendRoot&&equal(frontend.execution.outputs,build.execution.inputs.frontendAssets)&&Date.parse(frontend.endedAtUtc)<=Date.parse(build.startedAtUtc),'separate normal observer frontend build does not match actual Tauri inputs');
  }
  check(Array.isArray(freeze.regression)&&freeze.regression.length>0,'same-candidate regression receipts required');
  for(const regression of freeze.regression){const receipt=verifyM2CommandReceipt(regression,binding);check(receipt.execution.inputs.kind==='regression','regression command does not execute tests or checks');check(!/(?:^|\n)(?:# fail [1-9]|ℹ fail [1-9]|FAIL\b)/.test(receipt.raw),'regression raw output contains failures');}
  const release=boundedJson(freeze.release,{artifactRoot}),releaseIssue=validateNativeReleaseRecord(release,{sourceRoot});check(releaseIssue===null,'native release/profile/security content rejected: '+releaseIssue);
  check(freeze.machine?.platform==='darwin'&&freeze.machine.arch==='arm64'&&freeze.machine.memoryGiB===24&&Number.parseInt(freeze.machine.macOS,10)>=14,'reference machine/macOS freeze missing');
  check(machine&&['platform','arch','memoryGiB','macOS'].every(k=>machine[k]===freeze.machine[k])&&machine.power==='AC Power','current reference machine or AC power differs from M2');
  check(freeze.collectionInterval?.finishedAtMs===freeze.frozenAtMs&&freeze.collectionInterval.startedAtMs>=Date.parse(build.endedAtUtc),'actual freeze collection interval required');
  verifyM2MachineCondition(freeze.machine.condition,{...binding,phase:'freeze',interval:freeze.collectionInterval});
  check(preflight?.interval?.startedAtMs>=freeze.frozenAtMs&&preflight.interval.finishedAtMs<=now,'current formal entry collection interval required');
  verifyM2MachineCondition(preflight.reference,{...binding,phase:'launch-preflight',interval:preflight.interval});
  const workload=boundedJson(freeze.workload,{artifactRoot});
  check(workload.schemaVersion==='phase-e-m2-workload-v2'&&equal(workload.measurement,normalAppMeasurementDescriptor('reference'))&&workload.sourceInventorySha256===freeze.sourceInventory.sha256,'full normal App reference workload candidate differs');
  check(workload.coldMinimum===20&&workload.percentile==='linear-(n-1)*rank'&&workload.idleWindowMs===2000&&workload.retainAllAttempts===true,'original counts/windows/percentile/failure retention must remain frozen');
  check(equal(workload.budgets,Object.fromEntries(Object.entries(PHASE_E_BUDGETS).filter(([key])=>key!=='longRunHours').map(([key,value])=>[key,value.threshold]))),'original seven native budgets changed');
  const rawRuns=boundedJson(freeze.native.rawRuns,{artifactRoot});
  check(Array.isArray(rawRuns)&&rawRuns.length>0,'native diagnostic prerequisite runs missing');
  verifyM2WorkloadParity(workload.parity,{...binding,rawRuns});
  check(equal(workload.pool,m2PoolConfiguration({sourceRoot,source})),'workload pool differs from actual source defaults');
  const ownership=readNativeOwnedSeries(freeze.native.ownership,{sourceRoot,artifact,launchBundle,rawRuns});
  const parallel=verifyNativeOwnedParallel(freeze.native.parallel,{sourceRoot,artifact});
  for(const run of rawRuns){
    normalAppResourceBoundary(run);
    check(run.fullStartup?.fixtureRoot&&run.fullStartup.reportNonce===run.reportNonce&&run.fullStartup.rootIdentity?.pid===run.processRootPid,'full-startup native run binding missing');
    const logs=readBoundOwnedBytes(run.fullStartup.stderr,{artifactRoot,maximumBytes:1024*1024}).toString('utf8');parseFullStartupRecords(logs);
    check(run.fullStartup.completedObservedAtMs>=run.launchedAtMs&&run.fullStartup.completedObservedAtMs<=run.fullStartup.idleReadyAtMs,'post-startup idle/warmup window missing');
    check(run.fullStartup.warmup?.replayedLedgerSeq>=run.fullStartup.warmup?.expectedLedgerSeq&&run.fullStartup.warmup?.expectedLedgerSeq>0,'ahead ledger replay before idle remains unproved');
    verifyM2Warmup(run,{...binding,probePath:freeze.native.probePath});
  }
  const overhead=verifyOverhead(boundedJson(freeze.overhead,{artifactRoot}),{...binding,artifact,probePath:freeze.native.probePath,fixture:workload.parity.fixture,workload:freeze.workload,pool:workload.pool,load:workload.parity.load,rawRuns});
  check(Date.parse(build.endedAtUtc)<=freeze.frozenAtMs&&freeze.frozenAtMs<=now,'M2 freeze predates build or is in future');
  return Object.freeze({status:'admitted-content-verified-M2',freeze:reference,sourceInventory:freeze.sourceInventory,ownership,parallel,overhead,
    formalRunsExecuted:0,formalPerformancePass:false,limitation:'Prerequisite content verification is not cryptographic runner-origin attestation or a formal20 result.'});
}
