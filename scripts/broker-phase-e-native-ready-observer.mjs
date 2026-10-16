import { isDeepStrictEqual } from 'node:util';
import { normalAppMeasurementDescriptor } from '../e2e/phase-e-normal-protocol.mjs';
import {createHash,randomUUID} from 'node:crypto';
import {closeSync,constants,fstatSync,lstatSync,openSync,readSync,realpathSync,writeFileSync} from 'node:fs';
import {dirname,isAbsolute,join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const MAX_REPORT_BYTES=8*1024*1024;
const monotonic=()=>process.hrtime.bigint();
const clock='node-process-hrtime-nanoseconds';
const check=(condition,message)=>{if(!condition)throw new TypeError(message);};
const wait=ms=>new Promise(done=>setTimeout(done,ms));

function privateDirectory(path){
  check(typeof path==='string'&&isAbsolute(path),'absolute owned private directory required');
  const s=lstatSync(path);
  check(s.isDirectory()&&!s.isSymbolicLink()&&s.uid===process.getuid?.()&&(s.mode&0o777)===0o700,
    'owned nonsymlink mode-700 directory required');
  return {path:realpathSync(path),dev:s.dev,ino:s.ino};
}

function reportStat(path,fd,identity){
  const s=fstatSync(fd),named=lstatSync(path);
  const valid=x=>x.isFile()&&!x.isSymbolicLink()&&x.uid===process.getuid?.()&&x.nlink===1&&
    (x.mode&0o777)===0o600&&x.size>=0&&x.size<=MAX_REPORT_BYTES;
  check(valid(s)&&valid(named)&&s.dev===named.dev&&s.ino===named.ino&&
    (!identity||(s.dev===identity.dev&&s.ino===identity.ino)),'native report was linked, replaced or lost its private file identity');
  return s;
}

function prefixBytes(path,fd,identity){
  const before=reportStat(path,fd,identity),bytes=Buffer.alloc(before.size);
  let offset=0;
  while(offset<bytes.length){const read=readSync(fd,bytes,offset,bytes.length-offset,offset);check(read>0,'native report changed while reading');offset+=read;}
  const after=reportStat(path,fd,identity);
  check(after.size>=before.size,'native report was truncated while observing readiness');
  const again=Buffer.alloc(bytes.length);offset=0;
  while(offset<again.length){const read=readSync(fd,again,offset,again.length-offset,offset);check(read>0,'native report changed while rereading');offset+=read;}
  check(bytes.equals(again),'native report prefix changed during readiness observation');
  reportStat(path,fd,identity);
  const newline=bytes.lastIndexOf(0x0a);
  return newline<0?Buffer.alloc(0):bytes.subarray(0,newline+1);
}

function parsePrefix(bytes,nonce){
  let text,rows;
  try{text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);rows=text.split('\n').filter(Boolean).map(line=>JSON.parse(line));}
  catch{throw new TypeError('invalid owned native report JSONL');}
  check(rows.every(row=>row&&typeof row==='object'&&typeof row.kind==='string'&&row.reportNonce===nonce),
    'native report prefix has an invalid message or a different nonce');
  check(!rows.some(row=>row.kind==='blocked'||row.status==='blocked'||row.status==='fail'),
    'failed native IPC cannot provide readiness');
  const ready=rows.filter(row=>row.kind==='ready'),started=rows.filter(row=>row.kind==='native-process-started');
  check(ready.length<=1&&started.length<=1,'duplicate native startup or readiness message');
  if(ready.length===0)return null;
  const normal=ready[0].result?.measurement?.surface==='normal-App'&&isDeepStrictEqual(ready[0].result.measurement,normalAppMeasurementDescriptor(ready[0].result.measurement.mode))&&
    ready[0].claimClass==='diagnostic'&&ready[0].result.buildProfile==='release'&&ready[0].result.endpoint==='normal-App-module-navigation-second-paint'&&ready[0].result.documentVisibility==='visible';
  check(rows.every(row=>row.phase==='E'&&row.stage==='E1'&&row.environment==='native-macos')&&(normal||
    (ready[0].result?.measurement?.surface!=='normal-App'&&ready[0].claimClass==='reference-performance'&&ready[0].result?.subject==='penguin-tauri-native-app'&&
    ready[0].result.buildProfile==='release'&&ready[0].result.referenceMachine===true)),
    'native readiness is not the declared Phase E Release reference');
  check(Number.isFinite(ready[0].result.webviewReadyAtEpochMs)&&ready[0].result.webviewReadyAtEpochMs>0&&
    ready[0].result.webviewReadyAtEpochMs<=Number.MAX_SAFE_INTEGER&&
    ready[0].result.webviewReadyAtEpochMs<=Date.now(),'native readiness epoch is missing, invalid or in the future');
  check(started.length===1&&Number.isSafeInteger(started[0].result?.pid)&&started[0].result.pid>0&&
    rows.indexOf(started[0])<rows.indexOf(ready[0]),'readiness lacks an earlier valid native startup message');
  check(!rows.some(row=>row.kind==='final'),'readiness was only observed after the final report');
  return ready[0];
}

export async function observeOwnedNativeReadiness({reportFile,reportNonce,artifactRoot,timeoutMs=20000}={}){
  check(typeof reportFile==='string'&&isAbsolute(reportFile),'absolute owned native report required');
  check(typeof reportNonce==='string'&&/^[A-Za-z0-9-]{1,128}$/.test(reportNonce),'bounded exact report nonce required');
  check(Number.isInteger(timeoutMs)&&timeoutMs>0&&timeoutMs<=60000,'bounded native readiness timeout required');
  const root=privateDirectory(artifactRoot),parent=privateDirectory(dirname(reportFile));
  const path=join(parent.path,reportFile.slice(reportFile.lastIndexOf('/')+1));
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW);
  const startedAtMonotonicNs=monotonic(),deadline=startedAtMonotonicNs+BigInt(timeoutMs)*1000000n;
  try{
    const identity=reportStat(path,fd);
    while(monotonic()<deadline){
      const bytes=prefixBytes(path,fd,identity),message=parsePrefix(bytes,reportNonce);
      if(message){
        const readyObservedAtMonotonicNs=monotonic(),readyObservedAtMs=Date.now();
        check(monotonic()<=deadline,'native readiness observation exceeded its deadline');
        const current=privateDirectory(root.path);check(current.dev===root.dev&&current.ino===root.ino,'readiness artifact directory changed');
        const prefix=join(root.path,`native-ready-prefix-${randomUUID()}.jsonl`);
        writeFileSync(prefix,bytes,{flag:'wx',mode:0o600});
        const after=privateDirectory(root.path);check(after.dev===root.dev&&after.ino===root.ino,'readiness artifact directory changed while preserving its prefix');
        return {schemaVersion:'phase-e-native-readiness-observation-v1',status:'ready-observed',
          scope:'independent-readiness-observation-only',formalM2Pass:false,processOwnershipPass:false,
          reportNonce,reportFile:path,readyMessage:message,workerPid:process.pid,workerParentPid:process.ppid,
          monotonicClock:clock,startedAtMonotonicNs:String(startedAtMonotonicNs),
          readyObservedAtMonotonicNs:String(readyObservedAtMonotonicNs),readyObservedAtMs,
          finishedAtMonotonicNs:String(monotonic()),
          reportPrefix:{path:prefix,bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')}};
      }
      await wait(10);
    }
    throw new TypeError('owned native readiness deadline expired without a complete ready message');
  }finally{closeSync(fd);}
}

async function main(){
  try{
    const flags=new Map();
    for(let i=2;i<process.argv.length;i+=2){const key=process.argv[i],value=process.argv[i+1];
      check(['--report-file','--report-nonce','--artifact-root','--timeout-ms'].includes(key)&&value!==undefined&&!flags.has(key),
        'exact native readiness observer arguments required');flags.set(key,value);}
    const result=await observeOwnedNativeReadiness({reportFile:flags.get('--report-file'),reportNonce:flags.get('--report-nonce'),
      artifactRoot:flags.get('--artifact-root'),timeoutMs:Number(flags.get('--timeout-ms')??20000)});
    process.stdout.write(JSON.stringify(result)+'\n');
  }catch(error){
    process.stdout.write(JSON.stringify({schemaVersion:'phase-e-native-readiness-observation-v1',status:'blocked',
      scope:'independent-readiness-observation-only',formalM2Pass:false,processOwnershipPass:false,
      reason:error instanceof TypeError?error.message:'owned native readiness file or directory observation failed'})+'\n');
    process.exitCode=2;
  }
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url)await main();
