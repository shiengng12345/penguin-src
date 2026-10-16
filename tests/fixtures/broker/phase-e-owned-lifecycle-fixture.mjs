import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Rehashed synthetic command bytes exercise content validation only. They do
// not claim that these process IDs or lifecycle events occurred on the host.
export function createOwnedLifecycleFixture(t, { staticHelper = false, parentDir = tmpdir(), startSeconds = 1791643321, ownedBundlePaths = false } = {}) {
  const artifactRoot = mkdtempSync(join(parentDir, 'penguin-owned-lifecycle-test-'));
  t.after(() => rmSync(artifactRoot, { recursive: true, force: true }));
  const probePath = join(artifactRoot, 'probe');
  let serial = 0;
  const save = (command, stdout, at, exitCode = 0, stderr = '') => {
    const raw = { command, executionCommand: ['rtk', 'proxy', ...command], stdout, stderr, exitCode,
      timedOut: false, outputTruncated: false, startedAtMs: at, finishedAtMs: at + 1,
      observerProcessGroup: 42, observerCleanup: { status: 'pass', api: 'kill:signal-zero-owned-process-group', pgid: 42, errno: 3 } };
    const path = join(artifactRoot, `raw-${serial++}.json`);
    writeFileSync(path, JSON.stringify(raw));
    const bytes = readFileSync(path);
    return { path, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  };
  const mutate = (ref, edit) => {
    const raw = JSON.parse(readFileSync(ref.path, 'utf8')); edit(raw);
    writeFileSync(ref.path, JSON.stringify(raw)); const bytes = readFileSync(ref.path);
    Object.assign(ref, { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
  };
  const roots = [101, 102]; const xpcs = [201, 202]; const children = [301, 302];
  const labels = [0,1].map(i => `com.apple.WebKit.WebContent.242DA175-A9E9-4CD6-84B3-083715468AB${i}`);
  const program = '/System/Library/Frameworks/WebKit.framework/Versions/A/XPCServices/com.apple.WebKit.WebContent.xpc/Contents/MacOS/com.apple.WebKit.WebContent';
  const helperLabel = staticHelper === 'theme-widget'
    ? 'com.apple.appkit.xpc.ThemeWidgetControlViewService' : 'com.apple.SafariPlatformSupport.Helper';
  const helperBundle = staticHelper === 'theme-widget'
    ? '/System/Library/Frameworks/AppKit.framework/Versions/C/XPCServices/ThemeWidgetControlViewService.xpc'
    : '/System/Library/PrivateFrameworks/SafariPlatformSupport.framework/Versions/A/XPCServices/com.apple.SafariPlatformSupport.Helper.xpc';
  const helperProgram = `${helperBundle}/Contents/MacOS/${staticHelper === 'theme-widget' ? 'ThemeWidgetControlViewService' : helperLabel}`;
  const identity = (pid, parentPid, executablePath) => ({ status: 'pass', api: 'proc_pidinfo:PROC_PIDTBSDINFO',
    pid, parentPid, uid: process.getuid(), startSeconds, startMicroseconds: pid, executablePath });
  const roles = [0,1].map(i => {
    const bundlePath = ownedBundlePaths ? join(artifactRoot, i === 0 ? 'A.app' : 'B.app') : `/owned/${i === 0 ? 'A' : 'B'}.app`;
    const identities = [identity(roots[i],1,`${bundlePath}/Contents/MacOS/penguin`), identity(xpcs[i],1,program),
      identity(children[i],roots[i],`${bundlePath}/Contents/MacOS/owned-helper`)];
    if(staticHelper)identities.push(identity(401+i,1,helperProgram));
    return { role: i === 0 ? 'A' : 'B', bundlePath, rootIdentity: identities[0], identities };
  });
  function snapshot(i, at) {
    const r = roles[i], pid = roots[i], label = labels[i];
    const seeds=[pid,xpcs[i],...(staticHelper?[401+i]:[])];
    const domain = `pid/${pid} = {\n\ttype = pid\n\thandle = ${pid}\n\toriginator = ${r.bundlePath}\n\tcreator = penguin[${pid}]\n\tcreator euid = ${process.getuid()}\n\tuniqueid = ${12972177+i}\n\tservice count = ${staticHelper?2:1}\n\tactive service count = ${staticHelper?2:1}\n\tservices = {\n\t\t ${xpcs[i]} - ${label}\n${staticHelper?`\t\t ${401+i} - ${helperLabel}\n`:''}\t}\n}\n`;
    const resources = { schemaVersion: 'phase-e-public-resources-v1', status: 'pass',
      timebase: { numerator:125, denominator:3 }, startedAtTicks:'23999990', finishedAtTicks:'24000010',
      inventory: { api:'proc_listpids:PROC_PPID_ONLY+PROC_PIDTBSDINFO', seeds,
        before:r.identities.map(({pid,parentPid,uid,startSeconds,startMicroseconds}) => ({pid,parentPid,uid,startSeconds,startMicroseconds})),
        after:r.identities.map(({pid,parentPid,uid,startSeconds,startMicroseconds}) => ({pid,parentPid,uid,startSeconds,startMicroseconds})) },
      processes:r.identities.map(id => ({ identityBefore:id, identityAfter:id,
        task:{api:'proc_pidinfo:PROC_PIDTASKINFO',rssBytes:'1048576',userTicks:'240000',systemTicks:'0',sampledAtTicks:'24000000'} })) };
    const service = `pid/${pid}/${label} = {\n\toriginal = com.apple.WebKit.WebContent\n\ttype = XPCService\n\tstate = running\n\tprogram = ${program}\n\tdomain = pid/${pid} [penguin]\n\tpid = ${xpcs[i]}\n\tproperties = xpc bundle | is copy\n}\n`;
    const instances=[{pid:xpcs[i],label,service:save(['/bin/launchctl','print',`pid/${pid}/${label}`],service,at+4)}];
    if(staticHelper){
      const helper=`pid/${pid}/${helperLabel} = {\n\tpath = ${helperBundle}\n\tbundle id = ${helperLabel}\n\ttype = XPCService\n\tstate = running\n\tprogram = ${helperProgram}\n\tdomain = pid/${pid} [penguin]\n\tpid = ${401+i}\n\tproperties = xpc bundle\n}\n`;
      instances.push({pid:401+i,label:helperLabel,service:save(['/bin/launchctl','print',`pid/${pid}/${helperLabel}`],helper,at+4)});
    }
    const value = { schemaVersion:'phase-e-owned-xpc-snapshot-v2', bundlePath:r.bundlePath, rootIdentity:r.rootIdentity,
      rootBefore:save([probePath,'--identity',String(pid)],JSON.stringify(r.rootIdentity),at),
      domainBefore:save(['/bin/launchctl','print',`pid/${pid}`],domain,at+2),
      instances,
      resources:save([probePath,'--owned-resources',...seeds.map(String)],JSON.stringify(resources),at+6),
      domainAfter:save(['/bin/launchctl','print',`pid/${pid}`],domain,at+8),
      rootAfter:save([probePath,'--identity',String(pid)],JSON.stringify(r.rootIdentity),at+10) };
    return save(['synthetic-snapshot-container'],JSON.stringify(value),at); // only reference identity is used
  }
  const snapshotReference = (i,at) => {
    const ref = snapshot(i,at); const raw=JSON.parse(readFileSync(ref.path,'utf8'));
    writeFileSync(ref.path,raw.stdout);const bytes=readFileSync(ref.path);
    return {...ref,bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')};
  };
  const packet={schemaVersion:'phase-e-owned-xpc-parallel-lifecycle-v1',roles:roles.map((r,i)=>({
    role:r.role,bundlePath:r.bundlePath,rootIdentity:r.rootIdentity,beforeControls:snapshotReference(i,1000+i*20),
    afterControls:snapshotReference(i,1080+i*20)})),crossControls:[],
    survivor:snapshotReference(1,1180),stops:[],exits:[]};
  for(let i=0;i<2;i++){
    const target=1-i;
    const targetSnapshot=JSON.parse(readFileSync(packet.roles[target].beforeControls.path,'utf8'));
    for(const label of [labels[i],...(staticHelper?[helperLabel]:[])]){
      const match=targetSnapshot.instances.find(item=>item.label===label);
      const targetService=match?JSON.parse(readFileSync(match.service.path,'utf8')).stdout:null;
      packet.crossControls.push({sourceRole:roles[i].role,targetRole:roles[target].role,label,command:
        save(['/bin/launchctl','print',`pid/${roots[target]}/${label}`],targetService??'\n',1050+i*2,
          targetService?0:113,targetService?'':`Bad request.\nCould not find service "${label}" in domain for pid: ${roots[target]}\n`)});
    }
    const at=i===0?1140:1210;
    packet.stops.push({role:roles[i].role,identity:save([probePath,'--identity',String(roots[i])],JSON.stringify(roles[i].rootIdentity),at),
      signal:save(['/bin/kill','-TERM',String(roots[i])],'',at+2)});
    packet.exits.push({role:roles[i].role,observations:roles[i].identities.map((id,index)=>({identity:id,
      command:save([probePath,'--identity',String(id.pid)],JSON.stringify({status:'unavailable',pid:id.pid,errno:3,bytes:0}),at+10+index*2,3)}))});
  }
  return {packet,options:{artifactRoot,probePath,resolveExecutable:path=>path},mutate};
}
