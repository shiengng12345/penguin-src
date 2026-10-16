import assert from 'node:assert/strict';
import test from 'node:test';
import { parseLaunchctlPidDomainInventory, parseLaunchctlXpcInstance, verifyOwnedParallelLifecycle } from '../scripts/broker-phase-e-xpc-ownership.mjs';
import { createOwnedLifecycleFixture } from './fixtures/broker/phase-e-owned-lifecycle-fixture.mjs';

// Reduced diagnostics reproduce the two real full-App observations. These
// synthetic cases verify rejection behavior, not native process ownership.
const label='com.apple.appkit.xpc.ThemeWidgetControlViewService';
const bundle='/System/Library/Frameworks/AppKit.framework/Versions/C/XPCServices/ThemeWidgetControlViewService.xpc';
const program=bundle+'/Contents/MacOS/ThemeWidgetControlViewService';
const root={status:'pass',api:'proc_pidinfo:PROC_PIDTBSDINFO',pid:101,parentPid:1,uid:process.getuid(),startSeconds:1791643321,startMicroseconds:100,executablePath:'/owned/A.app/Contents/MacOS/penguin'};
const publicIdentity={...root,pid:201,startMicroseconds:200,executablePath:program};
const inventory=pid=>`pid/101 = {\n\ttype = pid\n\thandle = 101\n\toriginator = /owned/A.app\n\tcreator = penguin[101]\n\tcreator euid = ${root.uid}\n\tuniqueid = 12345\n\tservice count = 1\n\tactive service count = ${pid===0?0:1}\n\tservices = {\n\t\t ${pid} - ${label}\n\t}\n}\n`;
const job=`pid/101/${label} = {\n\tpath = ${bundle}\n\ttype = XPCService\n\tstate = running\n\tbundle id = ${label}\n\tprogram = ${program}\n\tdomain = pid/101 [penguin]\n\tpid = 201\n\tproperties = xpc bundle | system service\n}\n`;
const input=()=>({rootIdentity:root,instance:{pid:201,label},publicIdentity:{...publicIdentity},resolveExecutable:path=>path});

test('observed AppKit label is retained in active and inactive domain inventories',()=>{
 const options={rootIdentity:root,bundlePath:'/owned/A.app'};
 assert.deepEqual(parseLaunchctlPidDomainInventory(inventory(201),options).instances,[{pid:201,label}]);
 assert.deepEqual(parseLaunchctlPidDomainInventory(inventory(0),options).inactiveRegistrations,[{pid:0,label}]);
 for(const name of [label+'.UNRELATED','com.apple.appkit.xpc.UnknownViewService'])assert.throws(()=>parseLaunchctlPidDomainInventory(inventory(201).replace(label,name),options),/unclassified/);
});

test('AppKit helper requires its exact PID domain, bundle and public executable identity',()=>{
 const observed=parseLaunchctlXpcInstance(job,input());
 assert.equal(observed.classification,'domain-local-appkit-theme-widget-helper');
 assert.equal(observed.canonicalExecutable,program);
 assert.equal(observed.identity.startMicroseconds,200);
});

for(const [name,edit] of [
 ['other PID domain',text=>text.replace('domain = pid/101','domain = pid/102')],
 ['inherited GUI domain',text=>text.replace('domain = pid/101 [penguin]','domain = gui/502')],
 ['wrong bundle ID',text=>text.replace(`bundle id = ${label}`,'bundle id = unrelated')],
 ['wrong bundle path',text=>text.replace(`path = ${bundle}`,'path = /System/other.xpc')],
 ['wrong program',text=>text.replace(`program = ${program}`,'program = /System/other')],
 ['wrong job PID',text=>text.replace('pid = 201','pid = 202')],
 ['inactive job',text=>text.replace('state = running','state = not running')],
 ['daemon instead of XPC',text=>text.replace('type = XPCService','type = daemon')],
 ['inherited visibility',text=>text.replace('properties = xpc bundle','properties = inherited')],
 ['duplicate program',text=>text.replace(`\tprogram = ${program}`,`\tprogram = ${program}\n\tprogram = ${program}`)],
])test('AppKit helper rejects '+name,()=>assert.throws(()=>parseLaunchctlXpcInstance(edit(job),input())));

test('AppKit public identity rejects other UID, PID, executable and missing start identity',()=>{
 for(const change of [{uid:root.uid+1},{pid:202},{executablePath:program+'.UNRELATED'},{startMicroseconds:undefined}]){
  const options=input();Object.assign(options.publicIdentity,change);assert.throws(()=>parseLaunchctlXpcInstance(job,options));
 }
});

test('AppKit helper is included in both resource snapshots, cross controls and every lifecycle exit',t=>{
 const {packet,options}=createOwnedLifecycleFixture(t,{staticHelper:'theme-widget'});
 const verified=verifyOwnedParallelLifecycle(packet,options);
 assert.equal(verified.crossControls,4);assert.equal(verified.publicExits,8);assert.equal(verified.formalPerformancePass,false);
});

for(const change of ['missing-theme-exit','same-PID-cross-control','wrong-domain-cross-control','permission-denied-theme-exit'])test('AppKit lifecycle rejects '+change,t=>{
 const {packet,options,mutate}=createOwnedLifecycleFixture(t,{staticHelper:'theme-widget'});
 const cross=packet.crossControls.find(row=>row.sourceRole==='A'&&row.label===label);
 const exit=packet.exits[0].observations.find(row=>row.identity.pid===401);
 if(change==='missing-theme-exit')packet.exits[0].observations=packet.exits[0].observations.filter(row=>row!==exit);
 if(change==='same-PID-cross-control')mutate(cross.command,row=>{row.stdout=row.stdout.replace('pid = 402','pid = 401');});
 if(change==='wrong-domain-cross-control')mutate(cross.command,row=>{row.stdout=row.stdout.replace('domain = pid/102','domain = pid/101');});
 if(change==='permission-denied-theme-exit')mutate(exit.command,row=>{row.stdout=JSON.stringify({status:'unavailable',pid:401,errno:13,bytes:0});});
 assert.throws(()=>verifyOwnedParallelLifecycle(packet,options));
});
