import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import * as ownership from '../scripts/broker-phase-e-xpc-ownership.mjs';
import { createOwnedLifecycleFixture as fixture } from './fixtures/broker/phase-e-owned-lifecycle-fixture.mjs';

// Rehashed synthetic command bytes exercise content validation only. They do
// not claim that these process IDs or lifecycle events occurred on the host.

test('parallel lifecycle evidence recomputes both domains, all cross controls, survivor identity and every owned exit', t => {
  assert.equal(typeof ownership.verifyOwnedParallelLifecycle,'function');
  const {packet,options}=fixture(t);const result=ownership.verifyOwnedParallelLifecycle(packet,options);
  assert.equal(result.scope,'owned-parallel-and-process-lifecycle-only');
  assert.equal(result.crossControls,2); assert.equal(result.publicExits,6);
  assert.equal(result.formalPerformancePass,false);
});

test('static Safari labels bind to the other owned domain and a distinct complete public identity', t => {
  const {packet,options}=fixture(t,{staticHelper:true});
  const result=ownership.verifyOwnedParallelLifecycle(packet,options);
  assert.equal(result.crossControls,4);assert.equal(result.publicExits,8);
});

test('rehashed omissions, shared identities, wrong controls, stale survivor and false cleanup fail closed', t => {
  for(const change of ['header-only','missing-cross','duplicate-cross','wrong-cross-domain','cross-permission-denied',
    'cross-timeout','control-after-stop','missing-child-exit','exit-permission-denied','exit-timeout',
    'exit-before-stop','live-observer-group','wrong-stop-target','invalid-stop-identity','shared-xpc','reused-survivor','missing-survivor']){
    const {packet,options,mutate}=fixture(t);
    if(change==='header-only'){ for(const k of Object.keys(packet))if(k!=='schemaVersion')delete packet[k];packet.status='pass'; }
    if(change==='missing-cross')packet.crossControls.pop();
    if(change==='duplicate-cross')packet.crossControls[1]=packet.crossControls[0];
    if(change==='wrong-cross-domain')mutate(packet.crossControls[0].command,r=>{r.command[2]=r.command[2].replace('pid/102/','pid/101/');r.executionCommand=['rtk','proxy',...r.command];});
    if(change==='cross-permission-denied')mutate(packet.crossControls[0].command,r=>{r.exitCode=1;r.stderr='Operation not permitted';});
    if(change==='cross-timeout')mutate(packet.crossControls[0].command,r=>{r.timedOut=true;});
    if(change==='control-after-stop')mutate(packet.crossControls[0].command,r=>{r.startedAtMs=1145;r.finishedAtMs=1146;});
    if(change==='missing-child-exit')packet.exits[0].observations.pop();
    if(change==='exit-permission-denied')mutate(packet.exits[0].observations[0].command,r=>{r.stdout=JSON.stringify({status:'unavailable',pid:101,errno:1,bytes:0});r.exitCode=3;});
    if(change==='exit-timeout')mutate(packet.exits[0].observations[0].command,r=>{r.timedOut=true;});
    if(change==='exit-before-stop')mutate(packet.exits[0].observations[0].command,r=>{r.startedAtMs=1130;r.finishedAtMs=1131;});
    if(change==='live-observer-group')mutate(packet.exits[0].observations[0].command,r=>{r.observerCleanup.errno=1;});
    if(change==='wrong-stop-target')mutate(packet.stops[0].signal,r=>{r.command[2]='102';r.executionCommand=['rtk','proxy',...r.command];});
    if(change==='invalid-stop-identity')mutate(packet.stops[0].identity,r=>{const id=JSON.parse(r.stdout);id.status='unavailable';r.stdout=JSON.stringify(id);});
    if(change==='shared-xpc')for(const ref of [packet.roles[1].beforeControls,packet.roles[1].afterControls,packet.survivor]){
      mutate(ref,s=>{
        s.instances[0].pid=201;
        for(const d of [s.domainBefore,s.domainAfter])mutate(d,r=>{r.stdout=r.stdout.replace('202 -','201 -');});
        mutate(s.instances[0].service,r=>{r.stdout=r.stdout.replace('pid = 202','pid = 201');});
        mutate(s.resources,r=>{
          const body=JSON.parse(r.stdout);
          body.inventory.seeds=body.inventory.seeds.map(p=>p===202?201:p);
          for(const rows of [body.inventory.before,body.inventory.after])for(const id of rows)if(id.pid===202){id.pid=201;id.startMicroseconds=201;}
          for(const row of body.processes)for(const k of ['identityBefore','identityAfter'])if(row[k].pid===202){row[k].pid=201;row[k].startMicroseconds=201;}
          r.stdout=JSON.stringify(body);r.command=r.command.map(p=>p==='202'?'201':p);r.executionCommand=['rtk','proxy',...r.command];
        });
      });
    }
    if(change==='reused-survivor'){
      mutate(packet.survivor,s=>mutate(s.rootBefore,r=>{const id=JSON.parse(r.stdout);id.startMicroseconds++;r.stdout=JSON.stringify(id);}));
    }
    if(change==='missing-survivor')delete packet.survivor;
    assert.throws(()=>ownership.verifyOwnedParallelLifecycle(packet,options),undefined,change);
  }
});
