import assert from 'node:assert/strict';
import test from 'node:test';
import * as normal from '../scripts/broker-phase-e-normal-run.mjs';
test('synthetic absent genuine gate beyond 60 seconds stays cancellable without arming',async()=>{
 assert.equal(typeof normal.waitForNormalAppMessage,'function');
 let now=0, polls=0;const abort=new AbortController();
 await assert.rejects(normal.waitForNormalAppMessage({kind:'normal-workflow-prepared',timeoutMs:60000,humanWait:true,signal:abort.signal,
 read:()=>{polls++;return [];},now:()=>now,sleep:async()=>{now+=31000;if(polls===4)abort.abort();}}),/cancel/);
 assert.equal(polls,4);assert.ok(now>60000);
});

import {mkdtempSync,rmSync,readFileSync,writeFileSync,realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
test('journal keeps every immutable original with bounded live state and rejects omission/tamper',async t=>{
 const journal=await import('../scripts/broker-phase-e-sample-journal.mjs');
 const root=realpathSync(mkdtempSync(join(tmpdir(),'handoff-journal-')));t.after(()=>rmSync(root,{recursive:true}));
 const binding={reportNonce:'synthetic',rootPid:123};const writer=journal.createSampleJournal({artifactRoot:root,binding,maxSamples:3});
 for(let i=0;i<3;i++)writer.append({status:i===1?'blocked':'inventory-proved',sequence:i});
 const receipt=writer.receipt();assert.equal(receipt.count,3);assert.equal(writer.retainedSamples,0);
 assert.deepEqual([...journal.readSampleJournal(receipt,{artifactRoot:root,binding})].map(s=>s.sequence),[0,1,2]);
 assert.throws(()=>writer.append({sequence:3}),/capacity/);assert.equal(writer.receipt().terminal.status,'failed');
 assert.deepEqual([...journal.readSampleJournal(writer.receipt(),{artifactRoot:root,binding,allowFailure:true})].map(s=>s.sequence),[0,1,2,3,undefined]);
 assert.throws(()=>[...journal.readSampleJournal({...receipt,count:2},{artifactRoot:root,binding})],/chain|count/);
 const path=join(receipt.directory,'00000001.json');writeFileSync(path,readFileSync(path,'utf8').replace('blocked','omitted'));
 assert.throws(()=>[...journal.readSampleJournal(receipt,{artifactRoot:root,binding})],/chain|digest/);
});

test('synthetic deferred collector releases workflow once and preserves measured timeout/failures',async()=>{
 let now=0;const rows=[];const workflow={kind:'normal-workflow-prepared'};
 const value=await normal.waitForNormalAppMessage({kind:'normal-workflow-prepared',humanWait:true,read:()=>rows,now:()=>now,sleep:async()=>{now+=31000;if(now>60000)rows.push(workflow);}});
 assert.equal(value,workflow);assert.equal(now,62000);
 await assert.rejects(normal.waitForNormalAppMessage({kind:'normal-actions',timeoutMs:10,read:()=>[],now:()=>now,sleep:async()=>{now+=11;}}),/timed out/);
 await assert.rejects(normal.waitForNormalAppMessage({kind:'normal-workflow-prepared',humanWait:true,read:()=>[{kind:'normal-observer-blocked',status:'blocked'}]}),/protocol failed/);
 await assert.rejects(normal.waitForNormalAppMessage({kind:'normal-workflow-prepared',humanWait:true,read:()=>[workflow,workflow]}),/duplicate/);
});
