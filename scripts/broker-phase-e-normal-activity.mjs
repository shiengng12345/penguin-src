// The formal endpoint is the ORIGINAL requested ten-action trace, not final IPC
// delivery or the end of diagnostic observation. Later samples remain retained.
import {createHash,randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {readFileSync,writeFileSync,lstatSync,realpathSync} from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import {readBoundOwnedJson,readBoundOwnedBytes} from './broker-phase-e-xpc-ownership.mjs';
import {checkedStartupFile} from './broker-phase-e-full-startup.mjs';
import {normalAppResourceBoundary} from '../e2e/phase-e-normal-protocol.mjs';
import {m2ReferenceActions} from './broker-phase-e-m2-content.mjs';
const check=(ok,message)=>{if(!ok)throw new TypeError('normal formal activity '+message);};
// Original report/control binding stays byte-order sensitive. Only action
// contracts ignore JSON object member order introduced by native serialization.
const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const sources=['src/diagnostics/phase-e-normal-observer.ts','e2e/phase-e-normal-protocol.mjs','e2e/phase-e-normal-protocol.d.mts','scripts/broker-phase-e-normal-activity.mjs'];
const endpoint='normal-actions-final-second-paint';
function validate(record){
 check(record.schemaVersion==='phase-e-normal-formal-activity-v1'&&record.completedEndpoint===endpoint&&record.reportMessage?.kind==='normal-actions'&&record.reportMessage.reportNonce===record.reportNonce&&Number.isSafeInteger(record.rootPid)&&record.rootPid>0,'exact original endpoint/run/root required');
 const result=record.reportMessage.result,request=record.request;
 check(request?.operation==='actions'&&request.id===result.requestId&&Number.isFinite(request.requestedAtMs)&&request.requestedAtMs<=result.startedAtMs&&result.completedEndpoint===endpoint,'original actions request differs');
 const expected=Array.from({length:5},(_,iteration)=>m2ReferenceActions().map(action=>({...action,iteration}))).flat();
 check(Array.isArray(result.actions)&&result.actions.length===10&&Array.isArray(result.uiRuns)&&result.uiRuns.length===5,'five original serial iterations required');
 let end=result.startedAtMs;check(Number.isFinite(end),'actual action start required');
 for(let i=0;i<10;i++){const row=result.actions[i],wanted=expected[i];check(row.id===wanted.id&&row.iteration===wanted.iteration&&isDeepStrictEqual(row.input,wanted.input)&&isDeepStrictEqual(row.result,wanted.expected)&&isDeepStrictEqual(row.expected,wanted.expected)&&Number.isFinite(row.startedAtMs)&&Number.isFinite(row.finishedAtMs)&&row.startedAtMs>=end&&row.finishedAtMs>=row.startedAtMs,'original input/completed second-paint serial trace differs');end=row.finishedAtMs;}
 check(end===result.finishedAtMs&&end===record.finishedAtMs,'formal end must equal the last ORIGINAL second-paint completion');
 return result;
}
export function writeNormalAppFormalActivity({artifactRoot,reportNonce,rootPid,request,reportMessage,sourceRoot}){
 const record={schemaVersion:'phase-e-normal-formal-activity-v1',reportNonce,rootPid,request,reportMessage,completedEndpoint:endpoint,finishedAtMs:reportMessage.result.finishedAtMs,sourceInputs:sources.map(name=>checkedStartupFile(join(sourceRoot,name)))};validate(record);
 const path=join(artifactRoot,'normal-formal-activity-'+randomUUID()+'.json'),bytes=JSON.stringify(record);writeFileSync(path,bytes,{flag:'wx',mode:0o600});return {path,bytes:Buffer.byteLength(bytes),sha256:createHash('sha256').update(bytes).digest('hex')};
}
export function verifyNormalAppFormalActivity(run,{sourceRoot=resolve(import.meta.dirname,'..'),artifactRoot=dirname(run?.formalActivity?.path??'')}={}){
 const record=readBoundOwnedJson(run?.formalActivity,{artifactRoot}),result=validate(record);
 check(record.reportNonce===run.reportNonce&&record.rootPid===run.processRootPid,'endpoint belongs to another run/root');
 check(record.sourceInputs?.length===sources.length,'complete endpoint source inputs required');
 for(let i=0;i<sources.length;i++){const ref=record.sourceInputs[i],current=checkedStartupFile(join(sourceRoot,sources[i]));check(ref.path===current.path&&ref.bytes===current.bytes&&ref.sha256===current.sha256,'endpoint source changed');}
 const body=readBoundOwnedBytes(run.reportArtifact,{artifactRoot,maximumBytes:8*1024*1024}).toString(),lines=body.split('\n');check(lines.pop()==='','complete original report JSONL required');const reports=lines.filter(Boolean).map(JSON.parse),matches=reports.filter(row=>row.kind==='normal-actions');
 check(matches.length===1&&equal(matches[0],record.reportMessage)&&run.reportMessages?.filter(row=>row.kind==='normal-actions').length===1&&run.reportMessages.some(row=>equal(row,record.reportMessage)),'endpoint differs from ORIGINAL report bytes');
 check(equal(result.actions,run.finalMessage.result.actions)&&equal(result.uiRuns,run.finalMessage.result.uiRuns),'formal five iterations were replaced by later diagnostic work');
 const archive=readBoundOwnedJson(run.normalControl,{artifactRoot}),stat=lstatSync(archive.path);
 check(stat.isFile()&&!stat.isSymbolicLink()&&stat.nlink===1&&stat.uid===process.getuid()&&(stat.mode&0o7777)===0o600&&realpathSync(archive.path)===archive.path&&stat.dev===archive.identity.dev&&stat.ino===archive.identity.ino&&stat.uid===archive.identity.uid,'original control identity changed');
 const bytes=readFileSync(archive.path);check(bytes.toString('base64')===archive.bytesBase64&&bytes.length<=128*1024,'original control bytes changed');const requests=bytes.toString().trim().split('\n').map(JSON.parse).filter(row=>row.request?.id===record.request.id);
 check(requests.length===1&&requests[0].reportNonce===run.reportNonce&&requests[0].rootPid===run.processRootPid&&equal(requests[0].request,record.request),'endpoint request is detached from ORIGINAL control');
 const boundary=normalAppResourceBoundary(run);check(result.startedAtMs>=boundary.idleReadyAtMs+2000&&record.finishedAtMs<=run.finalAtMs,'endpoint escapes original idle/actions/final order');
 return {finishedAtMs:record.finishedAtMs,startedAtMs:result.startedAtMs,completedEndpoint:endpoint,requestId:record.request.id,reportNonce:record.reportNonce,rootPid:record.rootPid};
}
