import assert from 'node:assert/strict';
import test from 'node:test';
const api=await import('../e2e/phase-e-frame-window.mjs').catch(error=>{
 if(error.code==='ERR_MODULE_NOT_FOUND')return {};
 throw error;
});
function fixture(){
 assert.equal(typeof api.createPhaseEFrameWindow,'function','action-window frame collector must exist');
 let now=0,serial=0,requested=0;const pending=new Map();
 const sampler=api.createPhaseEFrameWindow({now:()=>now,requestFrame:callback=>{const id=++serial;pending.set(id,callback);requested++;return id;},cancelFrame:id=>pending.delete(id)});
 return {sampler,pending,setNow:value=>{now=value;},requested:()=>requested,fire:at=>{const [id,callback]=pending.entries().next().value;pending.delete(id);callback(at);}};
}
test('frame observation schedules no idle work and stops every pending callback after an action',()=>{
 const f=fixture();assert.equal(f.pending.size,0);assert.equal(f.requested(),0);
 f.setNow(10);f.sampler.start();assert.equal(f.pending.size,1);
 f.fire(26);f.fire(42);assert.deepEqual(f.sampler.stop(),[16,16]);
 assert.equal(f.pending.size,0);assert.equal(f.sampler.active,false);
 const requests=f.requested();f.setNow(1000000);assert.equal(f.requested(),requests);
});
test('frame gaps begin at their action boundary and exclude elapsed time between actions',()=>{
 const f=fixture();f.setNow(100);f.sampler.start();f.fire(120);assert.deepEqual(f.sampler.stop(),[20]);
 f.setNow(5000);f.sampler.start();f.fire(5017);assert.deepEqual(f.sampler.stop(),[17]);
 assert.equal(f.pending.size,0);
});
test('a cancelled old callback cannot mutate or reschedule a subsequent action window',()=>{
 const f=fixture();f.setNow(100);f.sampler.start();const stale=f.pending.values().next().value;
 assert.throws(()=>f.sampler.start(),/active|overlap/i);
 f.sampler.stop();f.setNow(1000);f.sampler.start();const requests=f.requested();
 stale(1001);assert.equal(f.pending.size,1);assert.equal(f.requested(),requests);
 f.fire(1016);assert.deepEqual(f.sampler.stop(),[16]);
});
test('invalid clocks and failed actions stop observation without inventing passing zero frame gaps',async()=>{
 const f=fixture();f.setNow(Number.NaN);assert.throws(()=>f.sampler.start(),/time|clock/i);assert.equal(f.pending.size,0);
 f.setNow(100);f.sampler.start();f.fire(99);assert.throws(()=>f.sampler.stop(),/time|frame/i);assert.equal(f.pending.size,0);
 f.setNow(200);f.sampler.start();await assert.rejects(async()=>{try{throw new Error('owned action failed');}finally{f.sampler.stop();}},/action failed/);
 assert.equal(f.pending.size,0);
});
