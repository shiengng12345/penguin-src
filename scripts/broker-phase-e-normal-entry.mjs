import {DEFERRED_WARMUP_POLICY} from './broker-phase-e-resident-warmup.mjs';
// Executable same-process formal bootstrap. JSON cannot restore original handles.
import {createHash,randomUUID} from 'node:crypto';
import {writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createFullStartupFixture,validateFullStartupFixture,checkedStartupFile} from './broker-phase-e-full-startup.mjs';
import {normalAppBrokerFixtureBinding,validateNormalAppBrokerSeed,closeNormalAppBrokerFixture} from './broker-phase-e-normal-fixture.mjs';
import {readBoundOwnedJson} from './broker-phase-e-xpc-ownership.mjs';
const entries=new WeakMap(),check=(ok,message)=>{if(!ok)throw new TypeError('normal formal entry '+message);};
const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const put=(root,name,value)=>{const path=join(root,name+'-'+randomUUID()+'.json'),bytes=JSON.stringify(value);writeFileSync(path,bytes,{flag:'wx',mode:0o600});return {path,bytes:Buffer.byteLength(bytes),sha256:createHash('sha256').update(bytes).digest('hex')};};
export function validateNormalAppFixturePairs(fixtures,handles,runs){
 check(Number.isSafeInteger(runs)&&runs>0&&fixtures?.length===runs&&handles?.length===runs&&new Set(handles).size===runs&&new Set(fixtures.map(f=>f.root)).size===runs&&new Set(fixtures.map(f=>f.nonce)).size===runs,'one distinct original live handle and cold fixture per run required');
 return fixtures.map((fixture,index)=>{validateFullStartupFixture(fixture);check(fixture.creator.pid===process.pid&&fixture.creator.uid===process.getuid(),'cold fixture must originate in this process');const binding=normalAppBrokerFixtureBinding(handles[index]);validateNormalAppBrokerSeed(binding,{fixtureRoot:fixture.root});check(equal(fixture.databaseSeed?.brokerSeed?.fixture,binding)&&fixture.databaseSeed.brokerSeed.topicCount===1000&&fixture.databaseSeed.brokerSeed.authenticationSeeded===false,'original seeded cold mapping differs');return {index,root:fixture.root,nonce:fixture.nonce,brokerFixture:binding};});
}
export function normalAppFormalEntryBinding(handle,fixtures,handles){
 const state=entries.get(handle);check(state&&!state.closed,'live ORIGINAL same-process entry handle required');check(fixtures===state.fixtures&&handles===state.handles,'entry cold mapping was replaced');
 check(equal(validateNormalAppFixturePairs(fixtures,handles,state.record.request.runs),state.record.coldMappings),'entry original cold mapping changed');
 check(equal(readBoundOwnedJson(state.evidence,{artifactRoot:state.artifactRoot}),state.record),'entry original source/argv receipt changed');
 for(const ref of [state.record.driverSource,state.record.callerSource]){const current=checkedStartupFile(ref.path);check(current.bytes===ref.bytes&&current.sha256===ref.sha256,'entry driver/caller source changed');}
 check(equal(state.record.actualArgv,process.argv)&&state.record.creator.pid===process.pid,'entry belongs to another process/argv');return {...state.record,evidence:state.evidence};
}
export async function runNormalAppFormalEntry(options,{runBatch}={}){
 const {app,output,fixtureParent,artifactRoot,cliBundle,mcpBundle,m2Freeze,ownershipControls,runs=20,timeoutMs=60000,warmupStartPolicy='immediate'}=options;
 check(['immediate',DEFERRED_WARMUP_POLICY].includes(warmupStartPolicy),'unknown warmup policy');
 const cancellation=new AbortController(),cancel=()=>cancellation.abort();
 const signal=cancellation.signal,callerSignal=options.signal;
 const forwardAbort=()=>cancellation.abort(callerSignal.reason);
 check([app,output,fixtureParent,artifactRoot,cliBundle,mcpBundle,m2Freeze,ownershipControls].every(path=>typeof path==='string'&&resolve(path)===path)&&Number.isSafeInteger(runs)&&runs>=20&&Number.isSafeInteger(timeoutMs)&&timeoutMs>0&&timeoutMs<=60000,'explicit absolute inputs, M2/controls and at least20 cold runs required');
 const fixtures=[],handles=[];let state,evidence,primary,record,failed=false;const cleanup=[];
 try{
  process.once('SIGINT',cancel);process.once('SIGTERM',cancel);
  if(callerSignal){callerSignal.addEventListener('abort',forwardAbort,{once:true});if(callerSignal.aborted)forwardAbort();}
  signal.throwIfAborted();
  const {prepareNormalAppMeasurementFixture}=await import('./broker-phase-e-normal-run.mjs');
  for(let index=0;index<runs;index++){signal.throwIfAborted();const fixture=createFullStartupFixture({parent:fixtureParent,cliBundle,mcpBundle});fixtures.push(fixture);handles.push(await prepareNormalAppMeasurementFixture(fixture,{artifactRoot}));signal.throwIfAborted();}
  const driverSource=checkedStartupFile(import.meta.filename),callerSource=checkedStartupFile(resolve(process.argv[1]));
  const original={schemaVersion:'phase-e-normal-formal-entry-v1',mode:callerSource.path===driverSource.path?'executable-cli':'same-process-api',actualArgv:[...process.argv],creator:{pid:process.pid,uid:process.getuid()},driverSource,callerSource,request:{app,output,fixtureParent,artifactRoot,cliBundle,mcpBundle,m2Freeze,ownershipControls,runs,timeoutMs,warmupStartPolicy,humanAssisted:warmupStartPolicy===DEFERRED_WARMUP_POLICY},coldMappings:validateNormalAppFixturePairs(fixtures,handles,runs)};
  evidence=put(artifactRoot,'normal-formal-entry',original);const handle=Object.freeze({scope:'original-normal-formal-entry'});state={record:original,evidence,artifactRoot,fixtures,handles,closed:false};entries.set(handle,state);
  const batch=runBatch??(await import('./broker-phase-e-native-run.mjs')).runNativeReleaseReference;
  record=await batch({app,output,runs,timeoutMs,m2Freeze,ownershipControls,fullStartupFixtures:fixtures,fullStartupFixtureHandles:handles,executionEntry:handle,warmupStartPolicy,signal});
 }catch(error){primary=error;failed=true;}
 finally{
  process.removeListener('SIGINT',cancel);process.removeListener('SIGTERM',cancel);
  callerSignal?.removeEventListener('abort',forwardAbort);
  // Close consumed AND unconsumed original providers on every preflight/failure.
  for(const handle of handles)try{cleanup.push(await closeNormalAppBrokerFixture(handle));}catch(error){cleanup.push({closed:false,reason:String(error)});if(!failed){primary=error;failed=true;}}
  if(state)state.closed=true;
 }
 const cleanupEvidence=put(artifactRoot,'normal-formal-entry-cleanup',{schemaVersion:'phase-e-normal-formal-entry-cleanup-v1',entry:evidence??null,createdFixtures:fixtures.map(f=>({root:f.root,nonce:f.nonce})),cleanup,complete:cleanup.length===handles.length&&cleanup.every(row=>row.closed)});
 if(failed){if((typeof primary!=='object'&&typeof primary!=='function')||primary===null||!Object.isExtensible(primary))primary=new Error('normal formal entry failed',{cause:primary});primary.executionEntryReceipt=evidence;primary.entryCleanup=cleanup;primary.entryCleanupEvidence=cleanupEvidence;throw primary;}
 return {record,executionEntry:evidence,entryCleanup:cleanupEvidence};
}
export function parseNormalAppFormalEntryArgs(argv){
 const names={app:'app',output:'output','fixture-parent':'fixtureParent','artifact-root':'artifactRoot','cli-bundle':'cliBundle','mcp-bundle':'mcpBundle','ownership-controls':'ownershipControls','m2-freeze':'m2Freeze',runs:'runs','timeout-ms':'timeoutMs','warmup-start-policy':'warmupStartPolicy'},options={};
 for(let i=0;i<argv.length;i+=2){const key=argv[i]?.slice(2),name=names[key];check(argv[i]?.startsWith('--')&&name&&!(name in options)&&typeof argv[i+1]==='string'&&!argv[i+1].startsWith('--'),'unknown/duplicate/missing entry argument');options[name]=['runs','timeoutMs'].includes(name)?Number(argv[i+1]):argv[i+1];}
 check(['app','output','fixtureParent','artifactRoot','cliBundle','mcpBundle','ownershipControls','m2Freeze'].every(name=>typeof options[name]==='string')&&Number.isSafeInteger(options.runs??20)&&(options.runs??20)>=20,'explicit formal inputs and minimum20 required');return {...options,runs:options.runs??20};
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){runNormalAppFormalEntry(parseNormalAppFormalEntryArgs(process.argv.slice(2))).then(result=>{process.stdout.write(JSON.stringify(result)+'\n');if(result.record.status!=='pass')process.exitCode=2;}).catch(error=>{process.stderr.write(String(error.message)+'\n');process.exitCode=1;});}
