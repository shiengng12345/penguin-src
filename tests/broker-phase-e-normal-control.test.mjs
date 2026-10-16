import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync,renameSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createNormalAppControl} from '../scripts/broker-phase-e-normal-control.mjs';
import {fullStartupLaunchBinding,requestNormalAppMeasurement,collectFullStartupInventory} from '../scripts/broker-phase-e-full-startup-run.mjs';

test('original private control binds one root, appends scoped commands, rejects credentials/config overrides',()=>{
  const parent=mkdtempSync(join(tmpdir(),'penguin-phase-e-full-startup-control-'));let control;
  try{control=createNormalAppControl({parent,reportNonce:'run',fixtureNonce:'fixture',surface:'product',mode:'diagnostic'});
    assert.throws(()=>control.request('actions'),/bound/);control.bindRoot(123);assert.throws(()=>control.bindRoot(124),/original/);
    for(const operation of ['token','set-store','mode'])assert.throws(()=>control.request(operation),/operation/);
    const original=readFileSync(control.path),action=control.request('actions');assert.equal(action.rootPid,123);assert.ok(readFileSync(control.path).subarray(0,original.length).equals(original));
    const rows=readFileSync(control.path,'utf8').trim().split('\n').map(line=>JSON.parse(line));assert.equal(rows.length,3);assert.equal(rows[2].uiIterations,5);assert.equal(rows[2].idleWindowMs,2000);
    assert.ok(!/token|password|hash|devMode/.test(JSON.stringify(rows)));control.close();assert.throws(()=>control.capture(),/live/);
  }finally{control?.close();rmSync(parent,{recursive:true,force:true});}
});
test('a replaced control path cannot authorize commands or removal of an unbound file',()=>{
  const parent=mkdtempSync(join(tmpdir(),'penguin-phase-e-full-startup-control-'));const control=createNormalAppControl({parent,reportNonce:'run',fixtureNonce:'fixture'}),original=readFileSync(control.path);
  const old=control.path+'.original';renameSync(control.path,old);writeFileSync(control.path,original,{mode:0o600});
  try{assert.throws(()=>control.bindRoot(123),/identity/);assert.throws(()=>control.close(),/identity/);}finally{rmSync(control.path);renameSync(old,control.path);control.close();rmSync(parent,{recursive:true,force:true});}
});
test('JSON cannot impersonate the original full-startup launch handle for sampling or commands',async()=>{
  const forged={rootPid:123,reportNonce:'run',scope:'normal-App-full-startup-diagnostic'};
  assert.throws(()=>fullStartupLaunchBinding(forged),/creator-owned/);assert.throws(()=>requestNormalAppMeasurement(forged,'actions'),/creator-owned/);
  await assert.rejects(collectFullStartupInventory(forged),/creator-owned/);
});

test('active overhead operations stay scoped in the original append-only control',()=>{
  const parent=mkdtempSync(join(tmpdir(),'penguin-phase-e-full-startup-control-'));const control=createNormalAppControl({parent,reportNonce:'run',fixtureNonce:'fixture'});
  try{control.bindRoot(123);for(const operation of ['active-start','active-run','active-end'])assert.equal(control.request(operation).request.operation,operation);}
  finally{control.close();rmSync(parent,{recursive:true,force:true});}
});
