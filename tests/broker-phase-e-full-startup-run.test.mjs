import {appendFileSync} from 'node:fs';
import {recordOwnedObservation} from '../scripts/broker-phase-e-owned-sampler.mjs';
import {verifyNativeReadinessObservation} from '../scripts/broker-phase-e-native-ownership.mjs';
import {preserveOwnedNativeReport} from '../scripts/broker-phase-e-native-run.mjs';
import {normalAppMeasurementDescriptor} from '../e2e/phase-e-normal-protocol.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as normal from '../scripts/broker-phase-e-full-startup-run.mjs';
import { createFullStartupFixture,prepareFullStartupDatabases,checkedStartupFile,checkedStartupExecutable } from '../scripts/broker-phase-e-full-startup.mjs';
import { chmodSync,linkSync,symlinkSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,rmSync,writeFileSync } from 'node:fs';
import { basename,dirname,join,resolve } from 'node:path';
import { tmpdir } from 'node:os';
import childProcess from 'node:child_process';

test('pre-dispatch setup failure closes actual creator descriptors and preserves the primary error',async t=>{
  for(const fault of ['environment','stdout-allocation','stderr-allocation','stdout-identity','stderr-identity','partial-secondary-cleanup','pre-dispatch-validation','synchronous-spawn','secondary-cleanup','frozen-primary'])await t.test(fault,async t=>{
    const parent=realpathSync(mkdtempSync(join(tmpdir(),'penguin-normal-setup-fault-'))),creator=lstatSync(parent);
    const cli=join(parent,'cli'),mcp=join(parent,'mcp'),artifactRoot=join(parent,'observations'),appPath=join(parent,'Unlaunched.app'),probePath=join(parent,'unexecuted-probe');
    for(const path of [cli,join(mcp,'dist'),artifactRoot,join(appPath,'Contents/MacOS')])mkdirSync(path,{recursive:true,mode:0o700});
    for(const path of [join(cli,'node'),join(cli,'penguin.mjs'),join(mcp,'dist/index.js'),join(appPath,'Contents/MacOS/penguin-app'),join(appPath,'Contents/Info.plist'),probePath])writeFileSync(path,'unexecuted synthetic asset',{mode:0o600});
    const original={openSync:fs.openSync,closeSync:fs.closeSync,lstatSync:fs.lstatSync,fstatSync:fs.fstatSync,spawn:childProcess.spawn},observers=[],retained=new Set(),attempts=[];
    t.after(async()=>{
      fs.openSync=original.openSync;fs.closeSync=original.closeSync;fs.lstatSync=original.lstatSync;fs.fstatSync=original.fstatSync;childProcess.spawn=original.spawn;syncBuiltinESMExports();
      await Promise.all(observers);
      // A RED run must still clean up precisely the descriptors it acquired.
      for(const fd of retained){try{fs.fstatSync(fd);original.closeSync(fd);}catch(error){if(error.code!=='EBADF')throw error;}}
      const current=lstatSync(parent);assert.deepEqual([current.dev,current.ino,current.uid],[creator.dev,creator.ino,creator.uid]);assert.ok(current.isDirectory()&&!current.isSymbolicLink());
      rmSync(parent,{recursive:true});
    });
    // Only the pre-dispatch AppKit observer is synthetic; the real observation
    // recorder, subprocess wait/reap, fixture, mailbox and log allocation run.
    childProcess.spawn=(command,args,options)=>{
      if(command!=='rtk'||args[0]!=='proxy'||args[1]!=='/usr/bin/osascript')return original.spawn(command,args,options);
      assert.equal(command,'rtk');assert.deepEqual(args.slice(0,2),['proxy','/usr/bin/osascript']);
      const child=original.spawn('rtk',['proxy',process.execPath,'-e',"process.stdout.write('[]')"],options);
      observers.push(new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',(code,signal)=>{try{assert.equal(code,0);assert.equal(signal,null);resolve();}catch(error){reject(error);}});}));return child;
    };syncBuiltinESMExports();
    for(let attempt=0;attempt<3;attempt++){
      const fixture=createFullStartupFixture({parent,cliBundle:cli,mcpBundle:mcp});await prepareFullStartupDatabases(fixture,{artifactRoot});
      const primary=Object.assign(new Error('controlled '+fault+' setup failure'),{code:fault==='stdout-allocation'?'EMFILE':fault==='stderr-allocation'?'ENOSPC':'ESETUP'}),secondary=new Error('controlled secondary close failure');
      if(fault==='frozen-primary')Object.freeze(primary);
      const owned=[];let mailbox,logsReady=false,spawnAttempts=0,cleanupFault=false;
      fs.openSync=(path,flags,...args)=>{
        if(mailbox!==undefined&&((fault==='stdout-allocation'&&String(path).endsWith('.stdout.log'))||(['stderr-allocation','partial-secondary-cleanup'].includes(fault)&&String(path).endsWith('.stderr.log'))))throw primary;
        const fd=original.openSync(path,flags,...args);
        if((flags&fs.constants.O_CREAT)!==0&&(path===join(fixture.home,'.owned-warmup-request.json')||/^startup-.*\.(stdout|stderr)\.log$/.test(basename(String(path))))){
          const kind=path===join(fixture.home,'.owned-warmup-request.json')?'mailbox':String(path).endsWith('.stdout.log')?'stdout':'stderr';
          owned.push({fd,path,kind});retained.add(fd);if(kind==='mailbox')mailbox=fd;if(kind==='stderr')logsReady=true;
        }
        return fd;
      };
      fs.lstatSync=(path,...args)=>{if(path===fixture.root&&mailbox!==undefined&&(fault==='environment'||(fault==='pre-dispatch-validation'&&logsReady)))throw primary;return original.lstatSync(path,...args);};
      fs.fstatSync=(fd,...args)=>{if(owned.some(row=>row.fd===fd&&row.kind===(fault==='stdout-identity'?'stdout':fault==='stderr-identity'?'stderr':null)))throw primary;return original.fstatSync(fd,...args);};
      fs.closeSync=fd=>{const result=original.closeSync(fd);if(['secondary-cleanup','partial-secondary-cleanup','frozen-primary'].includes(fault)&&owned.some(row=>row.fd===fd&&row.kind==='stdout')&&!cleanupFault){cleanupFault=true;throw secondary;}return result;};
      syncBuiltinESMExports();
      let failure;
      try{await normal.launchFullStartupApp({fixture,appPath,artifactRoot,probePath,spawnProcess:()=>{spawnAttempts++;throw primary;}});assert.fail('setup fault must reject');}catch(error){failure=error;}
      finally{fs.openSync=original.openSync;fs.closeSync=original.closeSync;fs.lstatSync=original.lstatSync;fs.fstatSync=original.fstatSync;syncBuiltinESMExports();}
      const descriptors=owned.map(row=>{let status;try{fs.fstatSync(row.fd);status='open';}catch(error){status=error.code;}return {...row,status};});
      attempts.push({attempt,primaryPreserved:failure===primary,liveHandleInvented:failure?.launchHandle!==undefined,spawnAttempts,cleanupFault,secondaryRecorded:failure?.cleanupErrors?.includes(secondary)??false,descriptors});
    }
    await Promise.all(observers);t.diagnostic(JSON.stringify({fault,attempts,observerCount:observers.length,observersReaped:true,actualAppDispatches:0}));
    for(const attempt of attempts){
      assert.equal(attempt.primaryPreserved,true,'the original primary exception must survive');assert.equal(attempt.liveHandleInvented,false,'no returned child means no live launch handle');
      assert.equal(attempt.spawnAttempts,['synchronous-spawn','secondary-cleanup','frozen-primary'].includes(fault)?1:0);
      assert.ok(attempt.descriptors.some(row=>row.kind==='mailbox'),'real original mailbox descriptor must be acquired before the fault');
      for(const row of attempt.descriptors)assert.equal(row.status,'EBADF',`${row.kind} descriptor remains open after owned attempt ${attempt.attempt}`);
      if(['secondary-cleanup','partial-secondary-cleanup','frozen-primary'].includes(fault)){assert.equal(attempt.cleanupFault,true);if(fault!=='frozen-primary')assert.equal(attempt.secondaryRecorded,true);}
      if(['secondary-cleanup','frozen-primary','stderr-identity'].includes(fault))assert.equal(attempt.descriptors.length,3);
      if(['stderr-allocation','stdout-identity','partial-secondary-cleanup'].includes(fault))assert.equal(attempt.descriptors.length,2);
    }
  });
});

// Exercise the actual collector and observer subprocess/reap boundaries. The
// selected AppKit/SDK transports return explicitly synthetic protocol data;
// they do not launch an App or establish native SDK/AppKit acceptance.
test('an original ChildProcess failed spawn has no dispatched launcher and closes creator setup descriptors',async t=>{
  const parent=realpathSync(mkdtempSync(join(tmpdir(),'penguin-normal-undispatched-'))),creator=lstatSync(parent);
  const cli=join(parent,'cli'),mcp=join(parent,'mcp'),artifactRoot=join(parent,'observations'),appPath=join(parent,'Unlaunched.app'),probePath=join(parent,'unexecuted-probe');
  for(const path of [cli,join(mcp,'dist'),artifactRoot,join(appPath,'Contents/MacOS')])mkdirSync(path,{recursive:true,mode:0o700});
  for(const path of [join(cli,'node'),join(cli,'penguin.mjs'),join(mcp,'dist/index.js'),join(appPath,'Contents/MacOS/penguin-app'),join(appPath,'Contents/Info.plist'),probePath])writeFileSync(path,'unexecuted synthetic asset',{mode:0o600});
  const fixture=createFullStartupFixture({parent,cliBundle:cli,mcpBundle:mcp});await prepareFullStartupDatabases(fixture,{artifactRoot});
  const originalOpen=fs.openSync,originalSpawn=childProcess.spawn,held=[],observers=[];let child,terminal,spawnError,closeResult,dispatchHooks=0;
  t.after(async()=>{
    fs.openSync=originalOpen;childProcess.spawn=originalSpawn;syncBuiltinESMExports();await Promise.all(observers);await terminal;
    for(const {fd} of held){try{fs.fstatSync(fd);fs.closeSync(fd);}catch(error){if(error.code!=='EBADF')throw error;}}
    const current=lstatSync(parent);assert.deepEqual([current.dev,current.ino,current.uid],[creator.dev,creator.ino,creator.uid]);assert.ok(current.isDirectory()&&!current.isSymbolicLink());rmSync(parent,{recursive:true});
  });
  fs.openSync=(path,flags,...args)=>{const fd=originalOpen(path,flags,...args);if((flags&fs.constants.O_CREAT)!==0&&(path===join(fixture.home,'.owned-warmup-request.json')||/^startup-.*\.(stdout|stderr)\.log$/.test(basename(String(path)))))held.push({path,fd});return fd;};
  childProcess.spawn=(command,args,options)=>{
    assert.equal(command,'rtk');assert.deepEqual(args.slice(0,2),['proxy','/usr/bin/osascript']);
    const observer=originalSpawn('rtk',['proxy',process.execPath,'-e',"process.stdout.write('[]')"],options);
    observers.push(new Promise((resolve,reject)=>{observer.once('error',reject);observer.once('close',(code,signal)=>{try{assert.equal(code,0);assert.equal(signal,null);resolve();}catch(error){reject(error);}});}));return observer;
  };syncBuiltinESMExports();
  const failure=await normal.launchFullStartupApp({fixture,appPath,artifactRoot,probePath,timeoutMs:1000,onDispatched:()=>dispatchHooks++,spawnProcess:()=>{
    child=originalSpawn(join(fixture.home,'nonexistent-launcher'),[],{stdio:['ignore','ignore','ignore']});
    child.once('error',error=>{spawnError=error;});terminal=new Promise(resolve=>child.once('close',(code,signal)=>{closeResult={code,signal,pid:child.pid??null};resolve(closeResult);}));return child;
  }}).then(()=>assert.fail('an undispatched launcher must reject'),error=>error);
  await terminal;await Promise.all(observers);
  const descriptors=held.map(row=>{let status;try{fs.fstatSync(row.fd);status='open';}catch(error){status=error.code;}return {...row,status};});
  t.diagnostic(JSON.stringify({failedSpawn:{error:String(spawnError),errno:spawnError?.code,close:closeResult},primaryPreserved:failure===spawnError,liveHandleInvented:failure?.launchHandle!==undefined,descriptors,observersReaped:true,actualAppDispatches:0}));
  assert.equal(child.pid,undefined);assert.equal(spawnError.code,'ENOENT');assert.equal(closeResult.signal,null);
  assert.equal(dispatchHooks,0,'failed-no-PID dispatch must not start an observer');
  assert.equal(failure,spawnError,'preserve the original asynchronous spawn error');assert.equal(failure.launchHandle,undefined);
  assert.equal(descriptors.length,3);for(const row of descriptors)assert.equal(row.status,'EBADF','undispatched resources must close after original error/close');
});
async function controlledQuit(t,{request='accept',root='same',metadata='same',exit=true,inventory=false,childAlive=false,launchFault,warmupLateSpan=false,reportHooks={},onLauncherCreated,earlyLauncherExit=false,captureDescriptors=false,warmupStartPolicy='immediate',retention={}}={}){
  const parent=realpathSync(mkdtempSync(join(tmpdir(),'penguin-normal-graceful-'))),creator=lstatSync(parent);
  const cli=join(parent,'cli'),mcp=join(parent,'mcp'),artifactRoot=join(parent,'observations'),appPath=join(parent,'Controlled.app'),executablePath=join(appPath,'Contents/MacOS/penguin-app'),probePath=join(parent,'probe');
  for(const path of [cli,join(mcp,'dist'),artifactRoot,dirname(executablePath)])mkdirSync(path,{recursive:true,mode:0o700});
  for(const path of [join(cli,'node'),join(cli,'penguin.mjs'),join(mcp,'dist/index.js'),executablePath,join(appPath,'Contents/Info.plist'),probePath])writeFileSync(path,'unexecuted synthetic asset',{mode:0o600});
  fs.utimesSync(executablePath,1791000000,1791000000);
  const fixture=createFullStartupFixture({parent,cliBundle:cli,mcpBundle:mcp});await prepareFullStartupDatabases(fixture,{artifactRoot});
  let launcher,terminal,identity,member,memberTerminal,memberIdentity,resourceSerial=0,quitCount=0,launched=false,live=true,rootChecks=0,signalAttempts=[];const transports=[];
  const originalSpawn=childProcess.spawn,originalKill=process.kill,originalOpen=fs.openSync,originalWrite=fs.writeFileSync;
  const primary=new Error('controlled positive-PID launch persistence failure'),diagnosticFailure=Object.assign(new Error('controlled diagnostic persistence failure'),{code:launchFault==='eacces'?'EACCES':'ENOSPC'}),held=[];
  if(launchFault==='frozen-primary')Object.freeze(primary);
  const helper=(body,options)=>originalSpawn('rtk',['proxy',process.execPath,'-e',body],options);
  childProcess.spawn=(command,args,options)=>{
    if(command==='rtk'&&args[0]==='proxy'&&args[1]==='/bin/launchctl'){
      const domain=`pid/${identity.pid} = {\n\ttype = pid\n\thandle = ${identity.pid}\n\toriginator = ${appPath}\n\tcreator = penguin-app[${identity.pid}]\n\tcreator euid = ${process.getuid()}\n\tuniqueid = 12972177\n\tservice count = 0\n\tactive service count = 0\n\tservices = {\n\t}\n}\n`;
      return helper(`process.stdout.write(${JSON.stringify(domain)})`,options);
    }
    if(command==='rtk'&&args[0]==='proxy'&&args[1]==='/usr/bin/osascript'){
      const script=args.at(-1);transports.push({kind:'public-AppKit-protocol',script});
      if(script.includes('.terminate')){
        quitCount++;
        if(request==='accept'&&exit){live=false;launcher.stdin.end('quit\n');}
        const response={pid:request==='wrong-pid'?identity.pid+1:identity.pid,bundlePath:request==='wrong-bundle'?appPath+'-other':appPath,executablePath:request==='wrong-executable'?executablePath+'-other':executablePath,accepted:request==='nonboolean'?'true':!['refuse'].includes(request)};
        if(request==='extra')response.extra=true;
        const body=request==='timeout'?'setTimeout(()=>process.exit(0),3000)':request==='failed'?'process.exit(7)':`process.stdout.write(${JSON.stringify(request==='malformed'?'invalid-json':JSON.stringify(response))})`;
        return helper(body,options);
      }
      const row={pid:identity?.pid,bundlePath:metadata==='wrong-bundle'?appPath+'-other':appPath,executablePath:metadata==='wrong-executable'?executablePath+'-other':executablePath};
      const rows=!launched||!live||metadata==='absent-after-launch'?[]:metadata==='shared'?[row,{...row,pid:row.pid+1}]:[row];
      const output=`process.stdout.write(${JSON.stringify(JSON.stringify(rows))})`;
      const stdoutPath=held.find(row=>row.path.endsWith('.stdout.log'))?.path;
      return helper(launchFault==='overflow'&&launched&&live?`const fs=require('node:fs');function emit(){if(fs.statSync(${JSON.stringify(stdoutPath)}).size>1024*1024){${output}}else setTimeout(emit,5);}emit();`:output,options);
    }
    if(command==='rtk'&&args[0]==='proxy'&&args[1]===probePath){
      if(args[2]==='--owned-resources'){
        const identities=[identity,...(inventory?[memberIdentity]:[])],rows=identities.map(id=>({pid:id.pid,parentPid:id.parentPid,uid:id.uid,startSeconds:id.startSeconds,startMicroseconds:id.startMicroseconds}));
        const offset=++resourceSerial*1000;
        const body={schemaVersion:'phase-e-public-resources-v1',status:'pass',timebase:{numerator:1,denominator:1},startedAtTicks:String(offset+100),finishedAtTicks:String(offset+200),inventory:{api:'proc_listpids:PROC_PPID_ONLY+PROC_PIDTBSDINFO',seeds:[identity.pid],before:rows,after:rows},processes:identities.map(id=>({identityBefore:id,identityAfter:id,task:{api:'proc_pidinfo:PROC_PIDTASKINFO',rssBytes:'1024',userTicks:'10',systemTicks:'0',sampledAtTicks:String(offset+150)}}))};
        return helper(`process.stdout.write(${JSON.stringify(JSON.stringify(body))})`,options);
      }
      rootChecks++;const pid=Number(args.at(-1)),present=pid===identity.pid?live:childAlive;
      const observed={...(pid===identity.pid?identity:memberIdentity),pid};if(rootChecks>1&&root==='reused')observed.startMicroseconds=(observed.startMicroseconds+1)%1000000;
      if(rootChecks>1&&root==='wrong-uid')observed.uid++;
      if(rootChecks>1&&root==='wrong-pid')observed.pid++;
      if(rootChecks>1&&root==='wrong-executable')observed.executablePath+='-other';
      if(rootChecks>1&&root==='wrong-seconds')observed.startSeconds++;
      const body=present?JSON.stringify(observed):JSON.stringify({status:'unavailable',pid,errno:root==='permission'?1:3,bytes:0});
      transports.push({kind:'synthetic-SDK-protocol',pid,present,body});
      const delay=warmupLateSpan&&resourceSerial>0&&pid===identity.pid&&live?3100:0;
      return helper(`setTimeout(()=>{process.stdout.write(${JSON.stringify(body)});process.exit(${present?0:3});},${delay});`,options);
    }
    return originalSpawn(command,args,options);
  };syncBuiltinESMExports();
  // Observer signal-zero cleanup remains real. Catch any collector signal to
  // the creator-owned root before it can affect a helper or unrelated process.
  process.kill=(pid,signal)=>{if(pid===identity?.pid&&signal!==0){signalAttempts.push({pid,signal});throw new Error('abrupt collector signal forbidden');}return originalKill(pid,signal);};
  t.after(async()=>{
    if(launcher){launcher.stdin.end();await terminal;}
    if(member){member.stdin.end();await memberTerminal;}
    childProcess.spawn=originalSpawn;fs.openSync=originalOpen;fs.writeFileSync=originalWrite;syncBuiltinESMExports();process.kill=originalKill;
    // RED must release only descriptors this controlled creator actually opened.
    for(const {fd,identity:originalIdentity} of held)try{const current=fs.fstatSync(fd);if(current.dev===originalIdentity.dev&&current.ino===originalIdentity.ino)fs.closeSync(fd);}catch(error){if(error.code!=='EBADF')throw error;}
    const current=lstatSync(parent);assert.deepEqual([current.dev,current.ino,current.uid],[creator.dev,creator.ino,creator.uid]);
    assert.ok(current.isDirectory()&&!current.isSymbolicLink());
    t.diagnostic(JSON.stringify({syntheticTransport:true,transports,quitCount,signalAttempts,launcher:await terminal,member:await memberTerminal,rawObservations:readdirSync(artifactRoot).filter(name=>name.endsWith('.json')).sort().map(name=>({name,raw:readFileSync(join(artifactRoot,name),'utf8')})),exactCreatorDirectoryRemoved:parent}));
    rmSync(parent,{recursive:true});
  });
  if(launchFault||captureDescriptors){
    fs.openSync=(path,flags,...args)=>{const fd=originalOpen(path,flags,...args);if((flags&fs.constants.O_CREAT)!==0&&(path===join(fixture.home,'.owned-warmup-request.json')||/^startup-.*\.(stdout|stderr)\.log$/.test(basename(String(path)))||/^normal-control-.*\.jsonl$/.test(basename(String(path)))))held.push({path,fd,identity:fs.fstatSync(fd)});return fd;};
    if(launchFault)fs.writeFileSync=(path,...args)=>{const name=basename(String(path));if(name.startsWith('normal-launch-failure-'))throw diagnosticFailure;if(name.startsWith('normal-launch-')&&launchFault!=='overflow')throw primary;return originalWrite(path,...args);};syncBuiltinESMExports();
  }
  let failure;
  const launchedHandle=await normal.launchFullStartupApp({fixture,appPath,artifactRoot,probePath,timeoutMs:1000,warmupStartPolicy,...retention,...reportHooks,spawnProcess:()=>{
    const overflow=launchFault==='overflow'?`require('node:fs').writeFileSync(${JSON.stringify(held.find(row=>row.path.endsWith('.stdout.log')).path)},Buffer.alloc(1024*1024+1,0x61));`:'';
    launcher=helper(overflow+(earlyLauncherExit?"process.exit(0);":"")+"process.stdin.resume();process.stdin.once('data',()=>process.exit(0));process.stdin.once('end',()=>process.exit(0));setTimeout(()=>process.exit(0),5000);",{stdio:['pipe','pipe','pipe']});
    const birth=Date.now();identity={status:'pass',api:'proc_pidinfo:PROC_PIDTBSDINFO',pid:launcher.pid,parentPid:process.pid,uid:process.getuid(),startSeconds:Math.floor(birth/1000),startMicroseconds:(birth%1000)*1000,executablePath};launched=true;
    terminal=new Promise(resolve=>launcher.once('close',(code,signal)=>resolve({pid:launcher.pid,code,signal,reaped:true})));
    onLauncherCreated?.({pid:launcher.pid,birth});
    return launcher;
  }}).catch(error=>{if(!launchFault&&!reportHooks.expectFailure)throw error;failure=error;});
  fs.openSync=originalOpen;fs.writeFileSync=originalWrite;syncBuiltinESMExports();
  const handle=launchedHandle??failure?.launchHandle;
  if(inventory){
    const memberPath=join(appPath,'Contents/MacOS/controlled-member');writeFileSync(memberPath,'unexecuted synthetic member',{mode:0o600});
    member=helper("process.stdin.resume();process.stdin.once('end',()=>process.exit(0));setTimeout(()=>process.exit(0),5000);",{stdio:['pipe','pipe','pipe']});
    memberTerminal=new Promise(resolve=>member.once('close',(code,signal)=>resolve({pid:member.pid,code,signal,reaped:true})));
    memberIdentity={...identity,pid:member.pid,parentPid:identity.pid,executablePath:memberPath};
    const runtime=join(fixture.home,'.penguin/runtimes'),generation=join(runtime,'controlled');mkdirSync(generation,{recursive:true,mode:0o700});const bytes=Buffer.from('unexecuted synthetic asset');writeFileSync(join(generation,'node'),bytes,{mode:0o700});
    let hash=0xcbf29ce484222325n;for(const byte of Buffer.concat([Buffer.from('node'),bytes]))hash=BigInt.asUintN(64,(hash^BigInt(byte))*0x100000001b3n);
    writeFileSync(join(generation,'manifest.json'),JSON.stringify({buildId:'controlled',nodePath:'node',ready:true,fileHashes:{node:hash.toString(16).padStart(16,'0')}}),{mode:0o600});writeFileSync(join(generation,'.ready'),'controlled',{mode:0o600});symlinkSync('controlled',join(runtime,'current'));
  }
  return {handle,fixture,failure,primary,diagnosticFailure,held,identity,parent,appPath,executablePath,probePath,artifactRoot,transports,signalAttempts,get quitCount(){return quitCount;},get live(){return live;},setAbsent(){live=false;launcher.stdin.end('quit\n');},async reaped(){return terminal;},async memberExit(){childAlive=false;member.stdin.end();return memberTerminal;},setRoot(value){root=value;},setRequest(value){request=value;},setMetadata(value){metadata=value;}};
}

test('blocked pre-readback warmup retains the original failing packet and cleanup-only identities without successful warmup fields',async t=>{
  const c=await controlledQuit(t,{inventory:true,warmupLateSpan:true}),encode=value=>Buffer.from(JSON.stringify(value)+'\n').toString('base64');
  const log=join(c.artifactRoot,readdirSync(c.artifactRoot).find(name=>name.endsWith('.stderr.log')));
  const tasks=['migrate_legacy_pengvi_dir','capture_user_path','checkpoint_product_db','start_package_watcher','sync_knowledge_runtime_on_startup','prewarm','install_cli_command','sync_stable_mcp_server_on_startup','restore_watch_autostart'];
  writeFileSync(log,tasks.map(task=>['begin','done'].map(state=>'PENGUIN_STARTUP '+JSON.stringify({task,state,branch:'owned-full',...(state==='done'?{error:null}:{})})+'\n').join('')).join(''));
  await normal.collectFullStartupCompletion(c.handle,{timeoutMs:1000});
  const originalWrite=fs.writeFileSync;let sourceSnapshot;
  fs.writeFileSync=(path,...args)=>{
    const result=originalWrite(path,...args);
    if(basename(String(path)).startsWith('normal-warmup-control-')){
      const control=JSON.parse(String(args[0])),config=control.config,trigger=control.trigger;
      const request={type:'request',id:trigger.request.id,capabilityId:'knowledge.cli',input:{args:['status','--json']}},response={type:'response',id:trigger.request.id,ok:true,result:{repos:[]}};
      const atMs=Date.now(),atNs=String(process.hrtime.bigint()),requestBytesBase64=encode(request),responseBytesBase64=encode(response);
      sourceSnapshot={kind:'native-resident-warmup',reportNonce:config.reportNonce,fixtureRoot:config.fixtureRoot,fixtureNonce:config.fixtureNonce,rootIdentity:c.identity,requestId:request.id,sourceAssets:config.sourceAssets,sourceModelManifest:config.sourceModelManifest,executableBinding:checkedStartupExecutable(config.executable),
        status:'pass',writeOutcome:'flushed',readOutcome:'matched',outputTruncated:false,controllerOutcome:'completed',flushOutcome:'flushed',writtenBytes:Buffer.from(requestBytesBase64,'base64').length,attemptedRequestBytesBase64:requestBytesBase64,requestBytesBase64,responseBytesBase64,
        originalStdoutLines:[{bytesBase64:responseBytesBase64,truncated:false}],clock:'native-process-instant-relative-nanoseconds',startedAtMs:atMs,finishedAtMs:atMs,startedAtMonotonicNs:atNs,finishedAtMonotonicNs:atNs};
      // Explicit synthetic producer protocol, no App or resident request runs.
      fs.appendFileSync(config.reportFile.path,JSON.stringify(sourceSnapshot)+'\n');
    }
    return result;
  };syncBuiltinESMExports();
  let failure;try{failure=await normal.collectFullStartupWarmup(c.handle).then(()=>assert.fail('late actual observer span must block'),error=>error);}
  finally{fs.writeFileSync=originalWrite;syncBuiltinESMExports();}
  assert.match(String(failure),/complete owned inventory/);const blocked=JSON.parse(readFileSync(failure.evidence.path,'utf8'));
  assert.equal(sourceSnapshot.executableBinding.freshContentRead,true);assert.equal(sourceSnapshot.executableBinding.sha256,checkedStartupFile(c.executablePath).sha256);
  assert.ok(blocked.preReadbackInventory,'retain the original failing sample reference before readback');
  const packet=JSON.parse(readFileSync(blocked.preReadbackInventory.path,'utf8'));
  assert.match(packet.executionError,/span/);assert.equal(packet.sdkBracketTiming.maximumSpanMs,3000);
  assert.ok(BigInt(packet.sdkBracketTiming.elapsedMonotonicNs)>3_000_000_000n);
  assert.equal(blocked.preReadbackSummary.status,'blocked');assert.equal(blocked.preReadbackSummary.cleanupOnlyOwnership.identities.length,2);
  assert.equal(blocked.readback,null);assert.equal(blocked.postReadbackInventory,null);assert.equal(blocked.formalPerformancePass,false);
  for(const field of ['actualPublishedRuntime','residentExchange','idleReadyAtMs'])assert.equal(blocked[field],undefined);
  await assert.rejects(normal.collectFullStartupWarmup(c.handle),/one-shot/);
  c.setAbsent();await c.memberExit();const stopped=await normal.stopFullStartupApp(c.handle,{timeoutMs:1000});
  assert.equal(stopped.result.completeInventoryObserved,false);assert.equal(stopped.result.observedProcessExits.observations.length,2);
  assert.equal(stopped.result.observedProcessExits.status,'pass');assert.equal(stopped.result.formalPerformancePass,false);
  assert.deepEqual(c.signalAttempts,[]);assert.equal(c.quitCount,0);
  t.diagnostic(JSON.stringify({syntheticProducer:true,failedSample:blocked.preReadbackInventory,bracket:packet.sdkBracketTiming,cleanupOnlyPids:blocked.preReadbackSummary.cleanupOnlyOwnership.identities.map(id=>id.pid),wholeAppRamAdmitted:false}));
});

test('positive-PID failure diagnostics retain the original usable handle and complete controlled normal cleanup',async t=>{
  for(const launchFault of ['overflow','enospc','eacces','frozen-primary'])await t.test(launchFault,async t=>{
    const c=await controlledQuit(t,{launchFault});assert.ok(c.failure,'launch must fail after an actual positive-PID dispatch');assert.ok(c.identity.pid>0);assert.equal(c.live,true);
    if(launchFault==='overflow')assert.match(String(c.failure),/startup log.*bound|startup log.*oversized|startup log.*identity/);
    else if(launchFault==='frozen-primary')assert.equal(c.failure.cause,c.primary,'immutable primary stays accessible by exact cause identity');
    else assert.equal(c.failure,c.primary,'diagnostics must preserve the mutable original Error');
    assert.ok(c.failure.launchHandle,'caller must receive the same original WeakMap handle');assert.equal(c.handle,c.failure.launchHandle);
    assert.ok(c.failure.diagnosticErrors?.length);if(launchFault!=='overflow')assert.ok(c.failure.diagnosticErrors.includes(c.diagnosticFailure));
    assert.equal(c.held.length,3);for(const {path,fd} of c.held)assert.equal(fs.fstatSync(fd).ino,lstatSync(path).ino,'resources stay owned by the original handle');
    const originalWrite=fs.writeFileSync;
    fs.writeFileSync=(path,...args)=>{if(basename(String(path)).startsWith('normal-cleanup-'))throw c.diagnosticFailure;return originalWrite(path,...args);};syncBuiltinESMExports();
    let stopped;try{stopped=await normal.stopFullStartupApp(c.handle,{timeoutMs:1000});}finally{fs.writeFileSync=originalWrite;syncBuiltinESMExports();}
    assert.equal(stopped.evidence,undefined,'failed persistence must not fabricate an evidence reference');assert.ok(stopped.result.diagnosticErrors.some(reason=>reason.includes('controlled diagnostic persistence failure')));
    assert.equal(stopped.result.terminationRequest.response.accepted,true);assert.equal(c.quitCount,1);assert.equal(stopped.result.observedProcessExits.status,'pass');assert.equal(stopped.result.launcherReaped,true);
    const terminal=await c.reaped();assert.equal(terminal.reaped,true);assert.equal(terminal.code,0);assert.equal(terminal.signal,null);assert.deepEqual(c.signalAttempts,[]);
    for(const {fd} of c.held)assert.throws(()=>fs.fstatSync(fd),{code:'EBADF'},'original mailbox/log descriptors close after owned absence and original wait/reap');
    t.diagnostic(JSON.stringify({launchFault,actualPositivePid:c.identity.pid,sameHandleUsed:c.handle===c.failure.launchHandle,primaryPreserved:c.failure===c.primary,originalFrozenCause:c.failure.cause===c.primary,diagnosticErrors:c.failure.diagnosticErrors.map(String),normalQuitCount:c.quitCount,ownedAbsence:stopped.result.observedProcessExits.status,terminal}));
  });
});

test('report allocation independently closes both acquired FDs and preserves primary validation error',async t=>{
  for(const fault of ['validation-and-file-close','frozen-validation-and-file-close','file-close-only'])await t.test(fault,async t=>{
    const parent=realpathSync(mkdtempSync(join(tmpdir(),'penguin-report-close-fault-'))),creator=lstatSync(parent),cli=join(parent,'cli'),mcp=join(parent,'mcp'),artifactRoot=join(parent,'observations'),appPath=join(parent,'Unlaunched.app'),probePath=join(parent,'probe');
    for(const path of [cli,join(mcp,'dist'),artifactRoot,join(appPath,'Contents/MacOS')])mkdirSync(path,{recursive:true,mode:0o700});
    for(const path of [join(cli,'node'),join(cli,'penguin.mjs'),join(mcp,'dist/index.js'),join(appPath,'Contents/MacOS/penguin-app'),join(appPath,'Contents/Info.plist'),probePath])writeFileSync(path,'unexecuted synthetic asset',{mode:0o600});
    const fixture=createFullStartupFixture({parent,cliBundle:cli,mcpBundle:mcp});await prepareFullStartupDatabases(fixture,{artifactRoot});
    const original={openSync:fs.openSync,closeSync:fs.closeSync,fstatSync:fs.fstatSync,spawn:childProcess.spawn},observers=[],closeAttempts=[];
    const primary=new Error('controlled original report validation'),secondary=new Error('controlled report close after actual close');if(fault.startsWith('frozen'))Object.freeze(primary);
    let parentFd,fileFd,dispatches=0;
    t.after(async()=>{
      fs.openSync=original.openSync;fs.closeSync=original.closeSync;fs.fstatSync=original.fstatSync;childProcess.spawn=original.spawn;syncBuiltinESMExports();await Promise.all(observers);
      for(const fd of [fileFd,parentFd])if(fd!==undefined)try{original.fstatSync(fd);original.closeSync(fd);}catch(error){if(error.code!=='EBADF')throw error;}
      const current=lstatSync(parent);assert.deepEqual([current.dev,current.ino,current.uid],[creator.dev,creator.ino,creator.uid]);rmSync(parent,{recursive:true});
    });
    childProcess.spawn=(command,args,options)=>{assert.equal(command,'rtk');assert.deepEqual(args.slice(0,2),['proxy','/usr/bin/osascript']);const child=original.spawn('rtk',['proxy',process.execPath,'-e',"process.stdout.write('[]')"],options);observers.push(new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',(code,signal)=>{try{assert.equal(code,0);assert.equal(signal,null);resolve();}catch(error){reject(error);}});}));return child;};
    fs.openSync=(path,flags,...args)=>{const fd=original.openSync(path,flags,...args);if(path===parent&&(flags&fs.constants.O_DIRECTORY)!==0)parentFd=fd;if(basename(String(path)).startsWith('normal-report-')&&(flags&fs.constants.O_EXCL)!==0)fileFd=fd;return fd;};
    fs.fstatSync=(fd,...args)=>{if(fd===fileFd&&fault!=='file-close-only')throw primary;return original.fstatSync(fd,...args);};
    fs.closeSync=fd=>{if(fd===fileFd||fd===parentFd)closeAttempts.push(fd);const result=original.closeSync(fd);if(fd===fileFd)throw secondary;return result;};syncBuiltinESMExports();
    const failure=await normal.launchFullStartupApp({fixture,appPath,artifactRoot,probePath,spawnProcess:()=>{dispatches++;throw new Error('must not dispatch');}}).then(()=>assert.fail('allocation must reject'),error=>error);
    assert.equal(failure,fault==='file-close-only'?secondary:primary,'original validation wins over a secondary close failure');
    assert.ok(Number.isInteger(fileFd)&&Number.isInteger(parentFd));assert.deepEqual(closeAttempts,[fileFd,parentFd],'each original creator FD gets one independent close');
    assert.throws(()=>original.fstatSync(fileFd),{code:'EBADF'});assert.throws(()=>original.fstatSync(parentFd),{code:'EBADF'});assert.equal(dispatches,0);assert.equal(failure.launchHandle,undefined);
    if(fault==='validation-and-file-close')assert.deepEqual(failure.cleanupErrors,[secondary]);
    t.diagnostic(JSON.stringify({fault,fileFd,parentFd,closeAttempts,primaryPreserved:failure===primary,dispatches,originalObserversReaped:true}));
  });
});

test('normal collector requests public graceful termination and independently reaps its creator launcher',async t=>{
  const c=await controlledQuit(t);const stopped=await normal.stopFullStartupApp(c.handle,{timeoutMs:1000});
  assert.equal(stopped.result.terminationRequest.response.accepted,true);assert.equal(c.quitCount,1);
  assert.equal(stopped.result.signal,undefined);assert.deepEqual(c.signalAttempts,[]);
  assert.equal(stopped.result.launcherReaped,true);assert.equal(stopped.result.observedProcessExits.status,'pass');
  assert.equal(stopped.result.completeInventoryObserved,false);assert.equal(stopped.result.writerLeaseResidueProof,'pending');assert.equal(stopped.result.fixtureRetained,true);
  assert.deepEqual(await c.reaped(),{pid:c.identity.pid,code:0,signal:null,reaped:true});
  assert.ok(stopped.result.terminationRequest.evidence.path);assert.ok(stopped.result.terminationRequest.command.includes('/usr/bin/osascript'));
  const script=stopped.result.terminationRequest.command.at(-1);assert.match(script,/NSRunningApplication\.runningApplicationWithProcessIdentifier/);assert.match(script,/a\.terminate/);assert.match(script,new RegExp('expectedPid='+c.identity.pid));assert.equal(script.includes(c.appPath),true);assert.equal(script.includes(c.executablePath),true);assert.doesNotMatch(script,/forceTerminate|System Events|doShellScript|SIGTERM|SIGKILL|keystroke/);
  const retried=await normal.stopFullStartupApp(c.handle,{timeoutMs:1000});assert.equal(c.quitCount,1);assert.equal(retried.result.observedProcessExits.status,'pass');
});

test('graceful cleanup admits only a fresh same-content ctime transition and records its original binding',async t=>{
  const c=await controlledQuit(t),before=checkedStartupFile(c.executablePath);
  chmodSync(c.executablePath,Number(fs.lstatSync(c.executablePath).mode&0o777));
  const after=checkedStartupFile(c.executablePath);assert.notEqual(after.identity.ctimeNs,before.identity.ctimeNs);
  for(const key of ['dev','ino','uid','mode','nlink','bytes','mtimeNs'])assert.equal(after.identity[key],before.identity[key]);
  assert.equal(after.sha256,before.sha256);
  const stopped=await normal.stopFullStartupApp(c.handle,{timeoutMs:1000});
  const observation=stopped.result.terminationRequest.executableBinding;
  assert.equal(observation.freshContentRead,true);assert.equal(observation.heldNamedStableDuringRead,true);
  assert.deepEqual(observation.originalIdentity,before.identity);assert.deepEqual(observation.observedIdentity,after.identity);
  assert.deepEqual(observation.ctimeTransition,{fromNs:before.identity.ctimeNs,toNs:after.identity.ctimeNs,changedFields:['ctimeNs'],contentSha256Verified:true,cause:'NOT_ATTRIBUTED'});
  assert.equal(observation.sha256,before.sha256);assert.equal(c.quitCount,1);assert.deepEqual(c.signalAttempts,[]);
  assert.equal(stopped.result.launcherReaped,true);assert.equal(stopped.result.formalPerformancePass,false);
});

test('graceful cleanup refuses same-size executable mutation with the exact original mtime restored',async t=>{
  const c=await controlledQuit(t),before=checkedStartupFile(c.executablePath);
  writeFileSync(c.executablePath,Buffer.alloc(before.bytes,0x32));fs.utimesSync(c.executablePath,1791000000,1791000000);
  const after=checkedStartupFile(c.executablePath);
  for(const key of ['dev','ino','uid','mode','nlink','bytes','mtimeNs'])assert.equal(after.identity[key],before.identity[key]);
  assert.notEqual(after.sha256,before.sha256);
  await assert.rejects(normal.stopFullStartupApp(c.handle,{timeoutMs:1000}),/content SHA256 changed/);
  assert.equal(c.quitCount,0);assert.equal(c.live,true);assert.deepEqual(c.signalAttempts,[]);
});

test('accepted graceful request never substitutes for actual exit and a retry never requests twice',async t=>{
  const c=await controlledQuit(t,{exit:false});const first=await normal.stopFullStartupApp(c.handle,{timeoutMs:500});
  assert.equal(first.result.terminationRequest.response.accepted,true);assert.equal(first.result.observedProcessExits.status,'blocked');assert.equal(first.result.launcherReaped,false);assert.equal(c.live,true);
  const retry=await normal.stopFullStartupApp(c.handle,{timeoutMs:100});assert.equal(retry.result.observedProcessExits.status,'blocked');assert.equal(c.quitCount,1);assert.deepEqual(c.signalAttempts,[]);
  c.setAbsent();const final=await normal.stopFullStartupApp(c.handle,{timeoutMs:1000});assert.equal(final.result.launcherReaped,true);assert.equal(final.result.observedProcessExits.status,'pass');assert.equal(c.quitCount,1);
});

test('concurrent creator cleanup cannot dispatch duplicate graceful requests',async t=>{
  const c=await controlledQuit(t,{exit:false});const pending=normal.stopFullStartupApp(c.handle,{timeoutMs:500});
  await assert.rejects(normal.stopFullStartupApp(c.handle,{timeoutMs:1000}),/already in progress/);
  const stopped=await pending;assert.equal(stopped.result.terminationRequest.response.accepted,true);assert.equal(c.quitCount,1);assert.equal(stopped.result.observedProcessExits.status,'blocked');
  c.setAbsent();await normal.stopFullStartupApp(c.handle,{timeoutMs:1000});assert.equal(c.quitCount,1);
});

test('graceful refusal, malformed/failed/timed out requests retain retryable launch without fallback',async t=>{
  for(const request of ['refuse','malformed','failed','timeout','wrong-pid','wrong-bundle','wrong-executable','nonboolean','extra'])await t.test(request,async t=>{
    const c=await controlledQuit(t,{request,exit:false});
    const rejected=await normal.stopFullStartupApp(c.handle,{timeoutMs:500}).then(()=>assert.fail('request must reject'),error=>error);
    assert.match(String(rejected),/graceful|termination|request/);assert.ok(rejected.evidence);assert.equal(c.quitCount,1);assert.equal(c.live,true);assert.deepEqual(c.signalAttempts,[]);
    c.setRequest('accept');c.setAbsent();const stopped=await normal.stopFullStartupApp(c.handle,{timeoutMs:1000});assert.equal(c.quitCount,1);assert.equal(stopped.result.observedProcessExits.status,'pass');
  });
});

test('wrong/reused root or exact App metadata reject before public termination',async t=>{
  for(const attack of ['reused','wrong-uid','wrong-pid','wrong-seconds','wrong-sdk-executable','wrong-bundle','wrong-executable','shared','changed-executable','changed-plist','bundle-alias'])await t.test(attack,async t=>{
    const c=await controlledQuit(t);if(['reused','wrong-uid','wrong-pid','wrong-seconds','wrong-sdk-executable'].includes(attack))c.setRoot(attack==='wrong-sdk-executable'?'wrong-executable':attack);else if(['wrong-bundle','wrong-executable','shared'].includes(attack))c.setMetadata(attack);
    else if(attack==='changed-executable')writeFileSync(c.executablePath,'changed');else if(attack==='changed-plist')writeFileSync(join(c.appPath,'Contents/Info.plist'),'changed');
    else{const alternate=c.appPath+'-moved';await import('node:fs').then(fs=>fs.renameSync(c.appPath,alternate));symlinkSync(alternate,c.appPath);}
    await assert.rejects(normal.stopFullStartupApp(c.handle,{timeoutMs:1000}),/identity|metadata|canonical|changed|App|root/);assert.equal(c.quitCount,0);assert.equal(c.live,true);assert.deepEqual(c.signalAttempts,[]);
  });
});

test('already exited root requires exact SDK absence and creator launcher reap, permission stays blocked',async t=>{
  const c=await controlledQuit(t);c.setAbsent();await c.reaped();c.setRoot('permission');
  await assert.rejects(normal.stopFullStartupApp(c.handle,{timeoutMs:1000}),/identity|root/);assert.equal(c.quitCount,0);c.setRoot('same');
  const stopped=await normal.stopFullStartupApp(c.handle,{timeoutMs:1000});assert.equal(stopped.result.terminationRequest.status,'already-exited');assert.equal(stopped.result.launcherReaped,true);assert.equal(stopped.result.observedProcessExits.status,'pass');assert.equal(c.quitCount,0);
});

test('cleanup retains original bounded input validation without signalling',async t=>{
  const c=await controlledQuit(t);
  for(const timeoutMs of [0,-1,60001,NaN,Infinity])await assert.rejects(normal.stopFullStartupApp(c.handle,{timeoutMs}),/bounded cleanup deadline/);
  assert.equal(c.quitCount,0);assert.deepEqual(c.signalAttempts,[]);
  await normal.stopFullStartupApp(c.handle,{timeoutMs:1000});
});

test('an incomplete sampled inventory keeps unknown-member qualification false after root exit',async t=>{
  const c=await controlledQuit(t);
  const window=await normal.collectWholeAppResourceWindow(c.handle,{phase:'idle',durationMs:250,intervalMs:50});assert.equal(window.result.ownershipStatus,'blocked');
  const stopped=await normal.stopFullStartupApp(c.handle,{timeoutMs:1000});assert.equal(stopped.result.completeInventoryObserved,false);assert.equal(stopped.result.observedProcessExits.status,'pass');assert.equal(stopped.result.formalPerformancePass,false);assert.equal(stopped.result.fixtureRetained,true);assert.equal(stopped.result.writerLeaseResidueProof,'pending');
});

test('proved known child survives normal request: bounded cleanup stays blocked and safe retry proves actual member exit',async t=>{
  const c=await controlledQuit(t,{inventory:true,childAlive:true});
  const window=await normal.collectWholeAppResourceWindow(c.handle,{phase:'idle',durationMs:250,intervalMs:50});
  assert.equal(window.result.ownershipStatus,'inventory-proved');assert.equal(window.result.formalPerformancePass,false);
  const started=Date.now(),stopped=await normal.stopFullStartupApp(c.handle,{timeoutMs:500});
  assert.equal(stopped.result.completeInventoryObserved,true);assert.equal(stopped.result.observedProcessExits.status,'blocked');assert.equal(stopped.result.launcherReaped,true);assert.equal(stopped.result.fixtureRetained,true);
  assert.equal(stopped.result.observedProcessExits.observations.length,2);assert.ok(stopped.result.exitObservationAttempts.length>1);assert.ok(Date.now()-started<2000);assert.equal(c.quitCount,1);assert.deepEqual(c.signalAttempts,[]);
  const member=await c.memberExit();assert.equal(member.reaped,true);assert.equal(member.signal,null);
  const retried=await normal.stopFullStartupApp(c.handle,{timeoutMs:1000});assert.equal(retried.result.observedProcessExits.status,'pass');assert.equal(c.quitCount,1);assert.equal(retried.result.writerLeaseResidueProof,'pending');
});

test('returned resource snapshot cannot mutate retained creator identity or proved member inventory',async t=>{
  await t.test('creator identity remains immutable',async t=>{
    const c=await controlledQuit(t,{inventory:true,childAlive:true}),window=await normal.collectWholeAppResourceWindow(c.handle,{phase:'idle',durationMs:250,intervalMs:50});
    assert.equal(window.result.ownershipStatus,'inventory-proved');const root=window.result.samples[0].snapshot.rootIdentity;
    assert.throws(()=>{root.startMicroseconds=(root.startMicroseconds+1)%1000000;},TypeError);
  });
  await t.test('exported summaries cannot erase retained members',async t=>{
    const c=await controlledQuit(t,{inventory:true,childAlive:true}),window=await normal.collectWholeAppResourceWindow(c.handle,{phase:'idle',durationMs:250,intervalMs:50});
    assert.equal(window.result.ownershipStatus,'inventory-proved');for(const sample of window.result.samples){assert.throws(()=>{sample.summary.status='blocked';},TypeError);assert.throws(()=>{sample.summary.observations.pop();},TypeError);assert.throws(()=>{sample.summary.observations[1].identity.pid++;},TypeError);}
    const stopped=await normal.stopFullStartupApp(c.handle,{timeoutMs:500});assert.equal(stopped.result.completeInventoryObserved,true);assert.equal(stopped.result.observedProcessExits.observations.length,2);assert.equal(stopped.result.observedProcessExits.status,'blocked');assert.equal(c.quitCount,1);
  });
});
test('normal App launch rejects an unseeded or changed fixture before creating any process',async t=>{
  assert.equal(typeof normal.launchFullStartupApp,'function');
  const parent=mkdtempSync(join(tmpdir(),'penguin-normal-collector-'));t.after(()=>rmSync(parent,{recursive:true,force:true}));
  const cli=join(parent,'cli'),mcp=join(parent,'mcp');mkdirSync(cli);mkdirSync(join(mcp,'dist'),{recursive:true});
  for(const path of [join(cli,'node'),join(cli,'penguin.mjs'),join(mcp,'dist/index.js')])writeFileSync(path,'unexecuted fixture',{mode:0o600});
  const fixture=createFullStartupFixture({parent,cliBundle:cli,mcpBundle:mcp});
  let calls=0;const options={fixture,appPath:join(parent,'Unlaunched.app'),artifactRoot:parent,probePath:join(parent,'unexecuted-probe'),spawnProcess:()=>{calls++;throw new Error('must not spawn');}};
  await assert.rejects(normal.launchFullStartupApp(options),/seed|SQLite/);assert.equal(calls,0);
  await prepareFullStartupDatabases(fixture,{artifactRoot:parent});writeFileSync(join(fixture.home,'.zprofile'),'changed profile');
  await assert.rejects(normal.launchFullStartupApp(options),/changed/);assert.equal(calls,0);
});
test('whole-App resource window refuses invented readiness and never promotes raw ownership to performance',async()=>{
  assert.equal(typeof normal.collectWholeAppResourceWindow,'function');
  await assert.rejects(normal.collectWholeAppResourceWindow({status:'pass',rootPid:123},{phase:'idle',durationMs:2000}),/handle|creator|launch/);
});
test('normal App dispatch places its nonce-bound report directly in the native process OS temp directory',async t=>{
  const parent=realpathSync(mkdtempSync(join(tmpdir(),'penguin-normal-report-contract-'))),identity=lstatSync(parent);
  t.after(()=>{
    const current=lstatSync(parent);
    assert.deepEqual([current.dev,current.ino,current.uid],[identity.dev,identity.ino,identity.uid]);
    assert.ok(current.isDirectory()&&!current.isSymbolicLink());
    rmSync(parent,{recursive:true});
    t.diagnostic(JSON.stringify({exactCreatorDirectoryRemoved:parent,identity:{dev:identity.dev,ino:identity.ino,uid:identity.uid}}));
  });
  const cli=join(parent,'cli'),mcp=join(parent,'mcp'),artifactRoot=join(parent,'observations'),appPath=join(parent,'Unlaunched.app'),probePath=join(parent,'unexecuted-probe');
  for(const path of [cli,join(mcp,'dist'),artifactRoot,join(appPath,'Contents/MacOS')])mkdirSync(path,{recursive:true,mode:0o700});
  for(const path of [join(cli,'node'),join(cli,'penguin.mjs'),join(mcp,'dist/index.js'),join(appPath,'Contents/MacOS/penguin-app'),join(appPath,'Contents/Info.plist'),probePath])writeFileSync(path,'unexecuted synthetic asset',{mode:0o600});
  const fixture=createFullStartupFixture({parent,cliBundle:cli,mcpBundle:mcp});
  await prepareFullStartupDatabases(fixture,{artifactRoot});
  let dispatched,terminal,reportAtDispatch;
  const originalOpen=fs.openSync,held=[];
  fs.openSync=(path,flags,...args)=>{
    const fd=originalOpen(path,flags,...args);
    if((flags&fs.constants.O_CREAT)!==0&&(path===join(fixture.home,'.owned-warmup-request.json')||/^startup-.*\.(stdout|stderr)\.log$/.test(basename(String(path)))))held.push({path,fd,identity:fs.fstatSync(fd)});
    return fd;
  };syncBuiltinESMExports();
  t.after(async()=>{
    fs.openSync=originalOpen;syncBuiltinESMExports();await terminal;
    // Preserve the real failure's descriptor disposition; release only an
    // original creator FD if an earlier assertion interrupted cleanup.
    for(const {fd,identity} of held)try{const current=fs.fstatSync(fd);assert.deepEqual([current.dev,current.ino],[identity.dev,identity.ino]);fs.closeSync(fd);}catch(error){if(error.code!=='EBADF')throw error;}
  });
  const helperSource=`const fs=require('node:fs'),keys=['HOME','ZDOTDIR','XDG_CONFIG_HOME','XDG_CACHE_HOME','XDG_DATA_HOME','TMPDIR','BROKER_PHASE_E_NATIVE_FULL_STARTUP','BROKER_PHASE_E_NATIVE_FIXTURE_ROOT','BROKER_PHASE_E_NATIVE_REPORT_FILE','BROKER_PHASE_E_NATIVE_REPORT_NONCE'];const env=Object.fromEntries(keys.map(key=>[key,process.env[key]])),p=env.BROKER_PHASE_E_NATIVE_REPORT_FILE;let report;try{const before=fs.lstatSync(p),fd=fs.openSync(p,fs.constants.O_WRONLY|fs.constants.O_APPEND|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);try{const held=fs.fstatSync(fd);fs.writeSync(fd,JSON.stringify({kind:'controlled-native-report-append',reportNonce:env.BROKER_PHASE_E_NATIVE_REPORT_NONCE})+'\\n');fs.fsyncSync(fd);const after=fs.fstatSync(fd);report={before:{dev:before.dev,ino:before.ino,uid:before.uid,mode:before.mode&0o7777,nlink:before.nlink,size:before.size},held:{dev:held.dev,ino:held.ino},after:{dev:after.dev,ino:after.ino,size:after.size}};}finally{fs.closeSync(fd);}}catch(error){report={error:String(error),code:error.code};process.exitCode=1;}process.stdout.write(JSON.stringify({pid:process.pid,tmpdir:require('node:os').tmpdir(),env,report}));`;
  const failure=await normal.launchFullStartupApp({fixture,appPath,artifactRoot,probePath,timeoutMs:1000,spawnProcess:(command,args,options)=>{
    dispatched={command,args,env:options.env};
    try{const p=options.env.BROKER_PHASE_E_NATIVE_REPORT_FILE,stat=lstatSync(p);reportAtDispatch={exists:true,dev:stat.dev,ino:stat.ino,uid:stat.uid,mode:stat.mode&0o7777,nlink:stat.nlink,size:stat.size,empty:readFileSync(p).length===0};}catch(error){reportAtDispatch={exists:false,error:String(error)};}
    // Capture the real producer's launch boundary without executing open or an App.
    const child=spawn('rtk',['proxy',process.execPath,'-e',helperSource],{env:options.env,stdio:['ignore','pipe','pipe']});
    let stdout='',stderr='';
    child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8');
    child.stdout.on('data',chunk=>{stdout+=chunk;});child.stderr.on('data',chunk=>{stderr+=chunk;});
    terminal=new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',(code,signal)=>resolve({supervisorPid:child.pid,code,signal,stdout,stderr,reaped:true}));});
    return child;
  }}).then(()=>assert.fail('a controlled transport cannot prove an App root'),error=>error);
  assert.ok(dispatched&&terminal,'launch must reach the controlled native transport');
  const helper=await terminal;
  assert.equal(held.length,3,'capture the original mailbox and both log descriptors');
  for(const {path,fd,identity} of held){const named=lstatSync(path);assert.deepEqual([identity.dev,identity.ino],[named.dev,named.ino]);assert.throws(()=>fs.fstatSync(fd),{code:'EBADF'});}
  assert.equal(failure.creatorCleanup.scope,'creator-setup-only');assert.equal(failure.creatorCleanup.creatorResourcesReleased,true);assert.equal(failure.creatorCleanup.originalAppRootProven,false);assert.equal(failure.creatorCleanup.formalPerformancePass,false);
  assert.ok(failure.launchHandle);assert.ok(failure.evidence,'actually dispatched failure retains diagnostic evidence and the original handle');
  await assert.rejects(normal.stopFullStartupApp(failure.launchHandle,{timeoutMs:1000}),/no proven creator root/);
  t.diagnostic(JSON.stringify({dispatched,reportAtDispatch,helper,launchFailure:String(failure),rawObservations:readdirSync(artifactRoot).filter(name=>name.endsWith('.json')).sort().map(name=>({name,raw:readFileSync(join(artifactRoot,name),'utf8')}))}));
  assert.equal(reportAtDispatch.exists,true,'native sink requires a precreated report before dispatch');
  assert.equal(reportAtDispatch.empty,true);assert.equal(reportAtDispatch.size,0);assert.equal(reportAtDispatch.mode,0o600);assert.equal(reportAtDispatch.nlink,1);assert.equal(reportAtDispatch.uid,process.getuid());
  assert.equal(helper.code,0);assert.equal(helper.signal,null);assert.equal(helper.stderr,'');assert.equal(helper.reaped,true);
  assert.match(String(failure),/public launch exited before creator root proof|public launch root proof timed out/);
  const observed=JSON.parse(helper.stdout),env=observed.env,reportFile=env.BROKER_PHASE_E_NATIVE_REPORT_FILE;
  assert.equal(failure.launchHandle.reportFile.path,reportFile);assert.equal(failure.launchHandle.reportFile.bytes,0);
  const allocation=JSON.parse(readFileSync(failure.launchHandle.reportAllocation.path,'utf8'));assert.equal(allocation.nativeCompletion,false);assert.equal(allocation.format,'native-appended-jsonl');assert.deepEqual(allocation.creator,{pid:process.pid,uid:process.getuid()});assert.deepEqual(allocation.file,failure.launchHandle.reportFile);
  assert.deepEqual(observed.report.before,{dev:reportAtDispatch.dev,ino:reportAtDispatch.ino,uid:process.getuid(),mode:0o600,nlink:1,size:0});
  assert.deepEqual(observed.report.held,{dev:reportAtDispatch.dev,ino:reportAtDispatch.ino});assert.equal(observed.report.after.ino,reportAtDispatch.ino);assert.ok(observed.report.after.size>0);
  assert.deepEqual(JSON.parse(readFileSync(reportFile,'utf8')),{kind:'controlled-native-report-append',reportNonce:env.BROKER_PHASE_E_NATIVE_REPORT_NONCE});
  assert.equal(dispatched.command,'rtk');assert.deepEqual(dispatched.args.slice(0,4),['proxy','/usr/bin/open','-W','-n']);assert.equal(dispatched.args.at(-1),appPath);
  const forwarded={};
  for(let i=0;i<dispatched.args.length;i++)if(dispatched.args[i]==='--env'){
    const pair=dispatched.args[++i],equals=pair.indexOf('=');assert.ok(equals>0);
    const key=pair.slice(0,equals);assert.equal(Object.hasOwn(forwarded,key),false);forwarded[key]=pair.slice(equals+1);
  }
  assert.deepEqual(forwarded,dispatched.env);
  for(const [key,value] of Object.entries(env))assert.equal(value,forwarded[key]);
  assert.equal(realpathSync(dirname(reportFile)),realpathSync(observed.tmpdir),'Rust report_path requires the report to be a direct file under the native OS temp directory');
  assert.equal(env.TMPDIR,fixture.parent);assert.equal(env.HOME,fixture.home);assert.equal(env.ZDOTDIR,fixture.home);
  assert.equal(env.BROKER_PHASE_E_NATIVE_FIXTURE_ROOT,fixture.root);assert.equal(env.BROKER_PHASE_E_NATIVE_FULL_STARTUP,'1');
  for(const [key,name] of [['XDG_CONFIG_HOME','xdg-config'],['XDG_CACHE_HOME','xdg-cache'],['XDG_DATA_HOME','xdg-data']])assert.equal(env[key],join(fixture.root,name));
  assert.match(env.BROKER_PHASE_E_NATIVE_REPORT_NONCE,/^[A-Za-z0-9-]{1,128}$/);
  assert.ok(basename(reportFile).includes(env.BROKER_PHASE_E_NATIVE_REPORT_NONCE));assert.equal(basename(reportFile).endsWith('.json'),true);
  assert.notEqual(dirname(reportFile),fixture.root);assert.notEqual(reportFile,appPath);
  assert.equal(lstatSync(env.TMPDIR).mode&0o777,0o700);
});

test('normal App report allocation refuses collisions without dispatch or changing the extant target',async t=>{
  for(const attack of ['regular','symlink','public-mode','hardlink'])await t.test(attack,async t=>{
    const parent=realpathSync(mkdtempSync(join(tmpdir(),'penguin-report-collision-'))),creator=lstatSync(parent);
    t.after(()=>{const current=lstatSync(parent);assert.deepEqual([current.dev,current.ino,current.uid],[creator.dev,creator.ino,creator.uid]);assert.ok(current.isDirectory()&&!current.isSymbolicLink());rmSync(parent,{recursive:true});t.diagnostic(JSON.stringify({exactCreatorDirectoryRemoved:parent}));});
    const cli=join(parent,'cli'),mcp=join(parent,'mcp'),artifactRoot=join(parent,'observations'),appPath=join(parent,'Unlaunched.app'),probePath=join(parent,'probe');
    for(const path of [cli,join(mcp,'dist'),artifactRoot,join(appPath,'Contents/MacOS')])mkdirSync(path,{recursive:true,mode:0o700});
    for(const path of [join(cli,'node'),join(cli,'penguin.mjs'),join(mcp,'dist/index.js'),join(appPath,'Contents/MacOS/penguin-app'),join(appPath,'Contents/Info.plist'),probePath])writeFileSync(path,'synthetic unexecuted asset',{mode:0o600});
    const fixture=createFullStartupFixture({parent,cliBundle:cli,mcpBundle:mcp});
    await prepareFullStartupDatabases(fixture,{artifactRoot});
    const nonce='aabbbccc-1111-2222-3333-444455556666',target=join(parent,`normal-report-${nonce}.json`),canary=join(parent,'canary');
    writeFileSync(canary,'untouched private canary',{mode:0o600,flag:'wx'});
    if(attack==='symlink')symlinkSync(canary,target);
    else if(attack==='hardlink')linkSync(canary,target);
    else{writeFileSync(target,'extant report',{mode:attack==='public-mode'?0o644:0o600,flag:'wx'});if(attack==='public-mode')chmodSync(target,0o644);}
    const beforeTarget=lstatSync(target,{bigint:true}),beforeCanary=lstatSync(canary,{bigint:true}),beforeBytes=readFileSync(canary);
    let calls=0,first=true;
    const original=crypto.randomUUID;
    crypto.randomUUID=(...args)=>{if(first){first=false;return nonce;}return original(...args);};syncBuiltinESMExports();
    try{
      await assert.rejects(normal.launchFullStartupApp({fixture,appPath,artifactRoot,probePath,spawnProcess:()=>{calls++;throw new Error('unexpected dispatch');}}),/EEXIST/);
      assert.equal(calls,0,'collision must be refused before native dispatch');
      for(const [path,before] of [[target,beforeTarget],[canary,beforeCanary]]){const after=lstatSync(path,{bigint:true});for(const key of ['dev','ino','uid','gid','mode','nlink','size','mtimeNs','ctimeNs'])assert.equal(after[key],before[key],key);}
      assert.deepEqual(readFileSync(canary),beforeBytes);
      t.diagnostic(JSON.stringify({attack,dispatches:calls,targetIdentity:{dev:String(beforeTarget.dev),ino:String(beforeTarget.ino),uid:String(beforeTarget.uid)},unchanged:true}));
    }finally{crypto.randomUUID=original;syncBuiltinESMExports();}
  });
});

// Actual production launcher, recorder and strict reader; public SDK/App and
// appended frontend messages are controlled doubles, not native App evidence.
test('production launch hook and actual readiness recorder join strict dispatch reader without relabelling clocks',async t=>{
 for(const position of ['pre-dispatch','after-dispatch'])await t.test(position,async child=>{
  let allocation,actual,observation,promise;const hook=()=>{const worker=checkedStartupFile(resolve('scripts/broker-phase-e-native-ready-observer.mjs'));observation={workerInput:worker,reportFile:allocation.reportFile,timeoutMs:2000};promise=recordOwnedObservation([process.execPath,worker.path,'--report-file',allocation.reportFile,'--report-nonce',allocation.reportNonce,'--artifact-root',dirname(allocation.reportFile),'--timeout-ms','2000'],{artifactRoot:dirname(allocation.reportFile),timeoutMs:5000}).then(result=>{actual=result;observation.evidence=result.reference;return result;});promise.catch(()=>{});};
  const c=await controlledQuit(child,{reportHooks:{onReportAllocated:event=>{allocation=event;if(position==='pre-dispatch')hook();},onDispatched:()=>{if(position==='after-dispatch')hook();}},onLauncherCreated:({pid})=>{
   const common={phase:'E',stage:'E1',environment:'native-macos',reportNonce:allocation.reportNonce};allocation.common=common;
   appendFileSync(allocation.reportFile,JSON.stringify({...common,kind:'native-process-started',claimClass:'diagnostic',result:{pid}})+'\n'+JSON.stringify({...common,kind:'ready',claimClass:'diagnostic',result:{measurement:normalAppMeasurementDescriptor('reference'),buildProfile:'release',endpoint:'normal-App-module-navigation-second-paint',documentVisibility:'visible',webviewReadyAtEpochMs:Date.now()}})+'\n');
  }});
  assert(promise,'after-dispatch callback must actually start the original observer');await promise;assert.equal(actual.raw.exitCode,0,actual.raw.stderr);assert.equal(actual.raw.observerCleanup.status,'pass');assert.equal(actual.raw.observerProcessReaped,true);
  appendFileSync(allocation.reportFile,JSON.stringify({...allocation.common,kind:'final',claimClass:'diagnostic',result:{}})+'\n');
  const binding=normal.fullStartupLaunchBinding(c.handle),options={sourceRoot:resolve('.'),artifactRoot:c.parent,reportArtifact:preserveOwnedNativeReport(allocation.reportFile,{artifactRoot:c.parent,reportNonce:allocation.reportNonce}),reportNonce:allocation.reportNonce,rootPid:c.identity.pid,dispatchAtMs:binding.dispatchAtMs,dispatchAtMonotonicNs:binding.dispatchAtMonotonicNs,finalAtMs:Date.now(),finalAtMonotonicNs:String(process.hrtime.bigint())};
  if(position==='pre-dispatch'){assert(BigInt(actual.raw.startedAtMonotonicNs)<BigInt(binding.dispatchAtMonotonicNs));assert.throws(()=>verifyNativeReadinessObservation(observation,options),/ordered|outside/);}
  else{assert(BigInt(actual.raw.startedAtMonotonicNs)>=BigInt(binding.dispatchAtMonotonicNs));assert.equal(verifyNativeReadinessObservation(observation,options).rootPid,c.identity.pid);}
  const cleanup=await normal.stopFullStartupApp(c.handle,{timeoutMs:1000});assert.equal(cleanup.result.launcherReaped,true);assert.equal(cleanup.result.observedProcessExits.status,'pass');assert.equal(c.signalAttempts.length,0);
  child.diagnostic(JSON.stringify({controlledAppAndSdk:true,nativeAppProof:false,position,dispatchAtMonotonicNs:binding.dispatchAtMonotonicNs,observerStartedAtMonotonicNs:actual.raw.startedAtMonotonicNs,actualRecorder:actual.reference,creatorCleanup:cleanup.evidence}));
 });
});

test('after-dispatch callback failure keeps the original root/handle and drains its actual observer and creator resources',async t=>{
 const abort=new AbortController(),primary=new Error('controlled observer setup callback failure');let allocation,observer;
 const c=await controlledQuit(t,{captureDescriptors:true,reportHooks:{expectFailure:true,normalMeasurement:{surface:'reference',mode:'reference'},onReportAllocated:event=>allocation=event,onDispatched:()=>{
  const worker=checkedStartupFile(resolve('scripts/broker-phase-e-native-ready-observer.mjs'));observer=recordOwnedObservation([process.execPath,worker.path,'--report-file',allocation.reportFile,'--report-nonce',allocation.reportNonce,'--artifact-root',dirname(allocation.reportFile),'--timeout-ms','2000'],{artifactRoot:dirname(allocation.reportFile),timeoutMs:5000,signal:abort.signal});observer.catch(()=>{});throw primary;
 }}});
 assert.equal(c.failure,primary);assert(c.failure.launchHandle);assert.equal(normal.fullStartupLaunchBinding(c.handle).rootPid,c.identity.pid);abort.abort();const actual=await observer;assert.equal(actual.raw.observerAborted,true);assert.equal(actual.raw.observerProcessReaped,true);assert.equal(actual.raw.observerCleanup.status,'pass');
 const cleanup=await normal.stopFullStartupApp(c.handle,{timeoutMs:1000});assert.equal(cleanup.result.launcherReaped,true);assert.equal(cleanup.result.observedProcessExits.status,'pass');assert.equal(c.signalAttempts.length,0);assert.equal(c.held.length,4);for(const row of c.held)assert.throws(()=>fs.fstatSync(row.fd),{code:'EBADF'});
 t.diagnostic(JSON.stringify({controlledAppAndSdk:true,nativeAppProof:false,originalObserver:actual.reference,creatorCleanup:cleanup.evidence}));
});
test('early original launcher exit leaves no invented App root, closes only creator FDs and drains the original readiness observer',async t=>{
 const abort=new AbortController();let allocation,observer;
 const c=await controlledQuit(t,{earlyLauncherExit:true,metadata:'absent-after-launch',captureDescriptors:true,reportHooks:{expectFailure:true,normalMeasurement:{surface:'reference',mode:'reference'},onReportAllocated:event=>allocation=event,onDispatched:()=>{
  const worker=checkedStartupFile(resolve('scripts/broker-phase-e-native-ready-observer.mjs'));observer=recordOwnedObservation([process.execPath,worker.path,'--report-file',allocation.reportFile,'--report-nonce',allocation.reportNonce,'--artifact-root',dirname(allocation.reportFile),'--timeout-ms','2000'],{artifactRoot:dirname(allocation.reportFile),timeoutMs:5000,signal:abort.signal});observer.catch(()=>{});
 }}});
 assert.match(c.failure.message,/before creator root proof/);assert.equal(c.failure.creatorCleanup.scope,'creator-setup-only');assert.equal(c.failure.creatorCleanup.creatorResourcesReleased,true);assert.equal(c.failure.creatorCleanup.originalAppRootProven,false);assert.equal(c.failure.creatorCleanup.formalPerformancePass,false);assert.equal((await c.reaped()).reaped,true);assert.equal(c.held.length,4);for(const row of c.held)assert.throws(()=>fs.fstatSync(row.fd),{code:'EBADF'});
 abort.abort();const actual=await observer;assert.equal(actual.raw.observerAborted,true);assert.equal(actual.raw.observerProcessReaped,true);assert.equal(actual.raw.observerCleanup.status,'pass');await assert.rejects(normal.stopFullStartupApp(c.handle),/no proven creator root/);assert.equal(c.signalAttempts.length,0);
 t.diagnostic(JSON.stringify({controlledAppAndSdk:true,nativeAppProof:false,originalObserver:actual.reference,blockedLaunchEvidence:c.failure.evidence,creatorOnlyCleanup:c.failure.creatorCleanup}));
});

// Faults occur after a real creator-owned launcher has been dispatched. SDK and
// AppKit transports remain synthetic; original child/FD lifecycle is real.
test('journal faults retain blocked evidence while draining the original root and creator resources',async t=>{
 for(const fault of ['malformed-chunk','missing-chunk','malformed-terminal','missing-terminal','capacity-enospc','partial-write'])await t.test(fault,async t=>{
  const c=await controlledQuit(t,{inventory:true,captureDescriptors:true,warmupStartPolicy:'after-authenticated-workflow-request'});
  await normal.collectFullStartupInventory(c.handle);
  const directory=join(c.artifactRoot,readdirSync(c.artifactRoot).find(name=>name.startsWith('normal-samples-')));
  const originalWrite=fs.writeFileSync;let originalFailure;
  if(['capacity-enospc','partial-write','missing-terminal'].includes(fault)){
   fs.writeFileSync=(path,...args)=>{
    if(String(path).startsWith(directory+'/')){
     if(fault==='partial-write'&&basename(String(path))!=='terminal.json')originalWrite(path,'{"partial":',{flag:'wx',mode:0o600});
     if(basename(String(path))!=='terminal.json'||fault==='missing-terminal')throw Object.assign(new Error('controlled journal disk capacity exhausted'),{code:'ENOSPC'});
    }
    return originalWrite(path,...args);
   };syncBuiltinESMExports();
   try{await normal.collectFullStartupInventory(c.handle);}catch(error){originalFailure=error;}
   finally{fs.writeFileSync=originalWrite;syncBuiltinESMExports();}
   assert.match(String(originalFailure),/capacity exhausted/);
  }else if(fault==='missing-chunk')fs.unlinkSync(join(directory,'00000000.json'));
  else writeFileSync(join(directory,fault==='malformed-chunk'?'00000000.json':'terminal.json'),'malformed',{mode:0o600});
  await c.memberExit();
  const stopped=await normal.stopFullStartupApp(c.handle,{timeoutMs:2000});
  assert.equal(c.quitCount,1,'journal failure must not prevent exact original-root termination');
  assert.equal((await c.reaped()).reaped,true);assert.equal(stopped.result.launcherReaped,true);
  assert.equal(stopped.result.completeInventoryObserved,false);assert.equal(stopped.result.formalPerformancePass,false);
  assert.equal(stopped.result.historyVerification.status,'blocked');
  assert.ok(stopped.result.diagnosticErrors.length>0);
  assert.equal(stopped.result.observedProcessExits.observations.length,2,'retain valid historical child even if its chunk disappeared');
  assert.equal(stopped.result.observedProcessExits.status,'pass');
  for(const {fd} of c.held)assert.throws(()=>fs.fstatSync(fd),{code:'EBADF'});
  assert.throws(()=>normal.fullStartupLaunchBinding(c.handle),/live creator-owned/);
  t.diagnostic(JSON.stringify({fault,originalFailure:String(originalFailure),result:stopped.result,evidence:stopped.evidence,originalChild:await c.reaped()}));
 });
});

test('finite journal and cleanup identity capacities retain the final owned member and drain blocked',async t=>{
 for(const capacity of ['journal','identities'])await t.test(capacity,async t=>{
  const c=await controlledQuit(t,{inventory:true,captureDescriptors:true,warmupStartPolicy:'after-authenticated-workflow-request',retention:capacity==='journal'?{sampleJournalMaxSamples:1}:{maxCleanupIdentities:1}});
  if(capacity==='journal')await normal.collectFullStartupInventory(c.handle);
  const failure=await normal.collectFullStartupInventory(c.handle).then(()=>assert.fail('finite capacity must fail closed'),error=>error);
  assert.match(String(failure),/capacity exhausted/);
  await assert.rejects(normal.collectFullStartupInventory(c.handle),error=>error===failure,'failure is latched before further collection');
  await c.memberExit();
  const stopped=await normal.stopFullStartupApp(c.handle,{timeoutMs:2000});
  assert.equal(c.quitCount,1);assert.equal((await c.reaped()).reaped,true);
  assert.equal(stopped.result.completeInventoryObserved,false);assert.equal(stopped.result.historyVerification.status,'blocked');assert.equal(stopped.result.formalPerformancePass,false);
  assert.equal(stopped.result.observedProcessExits.status,'pass');assert.equal(stopped.result.observedProcessExits.observations.length,2);
  for(const {fd} of c.held)assert.throws(()=>fs.fstatSync(fd),{code:'EBADF'});
  t.diagnostic(JSON.stringify({capacity,failure:String(failure),result:stopped.result}));
 });
});

test('slow failed journal verification cannot consume the original-root release budget',async t=>{
 const c=await controlledQuit(t,{inventory:true,captureDescriptors:true,warmupStartPolicy:'after-authenticated-workflow-request'});
 await normal.collectFullStartupInventory(c.handle);await c.memberExit();
 const directory=join(c.artifactRoot,readdirSync(c.artifactRoot).find(name=>name.startsWith('normal-samples-')));
 const originalRead=fs.readFileSync;let stopped,delayed=false;
 fs.readFileSync=(path,...args)=>{if(String(path).startsWith(directory+'/')){assert.equal(c.quitCount,1,'termination must precede slow journal access');assert.equal(c.live,false);delayed=true;Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,1200);throw new Error('controlled slow journal read failure');}return originalRead(path,...args);};syncBuiltinESMExports();
 try{stopped=await normal.stopFullStartupApp(c.handle,{timeoutMs:1000});}finally{fs.readFileSync=originalRead;syncBuiltinESMExports();}
 assert.equal(delayed,true);assert.ok(stopped.result.ownedReleaseObservedAtMs<=stopped.result.cleanupDeadlineAtMs,'owned exit proof must stay inside the original release budget');assert.equal(c.quitCount,1);assert.equal((await c.reaped()).reaped,true);
 assert.equal(stopped.result.completeInventoryObserved,false);assert.equal(stopped.result.observedProcessExits.status,'pass');assert.equal(stopped.result.observedProcessExits.observations.length,2);
 assert.match(stopped.result.diagnosticErrors.join(' '),/slow journal read failure/);assert.equal(stopped.result.formalPerformancePass,false);
 for(const {fd} of c.held)assert.throws(()=>fs.fstatSync(fd),{code:'EBADF'});
});
