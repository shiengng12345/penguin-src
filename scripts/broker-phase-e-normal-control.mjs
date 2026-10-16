import { randomUUID } from 'node:crypto';
import { closeSync,constants,fstatSync,lstatSync,openSync,readFileSync,realpathSync,writeSync,fsyncSync } from 'node:fs';
import { join } from 'node:path';
const check=(value,message)=>{if(!value)throw new TypeError(message);};
export function createNormalAppControl({parent,reportNonce,fixtureNonce,surface='product',mode='diagnostic'}) {
  const dir=lstatSync(parent);check(dir.isDirectory()&&!dir.isSymbolicLink()&&dir.uid===process.getuid()&&(dir.mode&0o777)===0o700&&realpathSync(parent)===parent,'private original control parent required');
  check(/^[a-zA-Z0-9-]{1,128}$/.test(reportNonce)&&/^[a-zA-Z0-9-]{1,128}$/.test(fixtureNonce)&&['product','reference'].includes(surface)&&['diagnostic','reference'].includes(mode),'normal control configuration required');
  const path=join(parent,'normal-control-'+reportNonce+'.jsonl');
  const fd=openSync(path,constants.O_WRONLY|constants.O_APPEND|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600),identity=fstatSync(fd);let closed=false,rootPid=null;
  const base={schemaVersion:'phase-e-normal-control-v1',reportNonce,fixtureNonce,surface,mode,uiIterations:5,idleWindowMs:2000};
  const validate=()=>{check(!closed,'live original control required');const held=fstatSync(fd),named=lstatSync(path),parentNow=lstatSync(parent);check(held.isFile()&&named.isFile()&&!named.isSymbolicLink()&&held.uid===process.getuid()&&held.nlink===1&&(held.mode&0o7777)===0o600&&held.dev===identity.dev&&held.ino===identity.ino&&named.dev===held.dev&&named.ino===held.ino&&held.size<=128*1024&&parentNow.dev===dir.dev&&parentNow.ino===dir.ino&&!parentNow.isSymbolicLink()&&(parentNow.mode&0o7777)===0o700,'normal control original identity changed');};
  const append=request=>{validate();const record={...base,rootPid,request},bytes=Buffer.from(JSON.stringify(record)+'\n');check(fstatSync(fd).size+bytes.length<=128*1024,'normal control size bound exceeded');let at=0;while(at<bytes.length){const n=writeSync(fd,bytes,at);check(n>0,'normal control write made no progress');at+=n;}fsyncSync(fd);validate();return record;};
  append(null);
  return {path,base,identity:{dev:identity.dev,ino:identity.ino,uid:identity.uid},validate,
    bindRoot(pid){check(rootPid===null&&Number.isSafeInteger(pid)&&pid>0,'one original positive root required');rootPid=pid;return append(null);},
    request(operation){check(rootPid!==null&&['actions','idle-start','idle-end','active-start','active-run','active-end','final'].includes(operation),'bound original control operation required');return append({id:randomUUID(),operation,requestedAtMs:Date.now()});},
    capture(){validate();return {path,identity:{dev:identity.dev,ino:identity.ino,uid:identity.uid},bytesBase64:readFileSync(path).toString('base64')};},
    close(){if(closed)return;validate();closeSync(fd);closed=true;},
  };
}
