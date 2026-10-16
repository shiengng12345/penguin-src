// Owned diagnostic originals. One bounded sample per immutable file; readers
// walk forward without loading an arbitrary-duration human interval at once.
import {createHash,randomUUID} from 'node:crypto';
import {mkdirSync,lstatSync,realpathSync,writeFileSync} from 'node:fs';
import {join,relative} from 'node:path';
import {readBoundOwnedBytes} from './broker-phase-e-xpc-ownership.mjs';
import {checkedStartupFile} from './broker-phase-e-full-startup.mjs';
const check=(ok,message)=>{if(!ok)throw new TypeError('sample journal '+message);};
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const LIMIT=16384,MAX_BYTES=256*1024*1024,MAX_SAMPLE=1024*1024;
const id=path=>{const s=lstatSync(path,{bigint:true});check(s.isDirectory()&&!s.isSymbolicLink()&&s.uid===BigInt(process.getuid())&&(s.mode&0o7777n)===0o700n&&realpathSync(path)===path,'private original directory required');return {dev:String(s.dev),ino:String(s.ino),uid:String(s.uid)};};
const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
export function createSampleJournal({artifactRoot,binding,maxSamples=LIMIT}){
 check(Number.isSafeInteger(maxSamples)&&maxSamples>0&&maxSamples<=LIMIT,'finite capacity required');
 const directory=join(artifactRoot,'normal-samples-'+randomUUID());mkdirSync(directory,{mode:0o700});const identity=id(directory);
 const originalBinding=structuredClone(binding);let headBinding=null;let count=0,bytes=0,head='0'.repeat(64),terminal=null;
 const receipt=()=>({schemaVersion:'phase-e-sample-journal-v1',directory,identity,binding:structuredClone(originalBinding),count,bytes,head,headBinding,maxSamples,maxBytes:MAX_BYTES,terminal});
 const fail=(reason,attempt)=>{if(!terminal){terminal={status:'failed',reason:String(reason),atMs:Date.now(),count,...(attempt?{attempt}:{})};writeFileSync(join(directory,'terminal.json'),JSON.stringify(terminal)+'\n',{flag:'wx',mode:0o600});}return terminal;};
 return {get retainedSamples(){return 0;},receipt,fail,append(sample){
  check(!terminal,'already terminal');check(equal(id(directory),identity),'directory replaced');
  const encoded=Buffer.from(JSON.stringify({schemaVersion:'phase-e-sample-chunk-v1',index:count,previous:head,previousBinding:headBinding,binding:originalBinding,sample})+'\n');
  if(count>=maxSamples||bytes+encoded.length>MAX_BYTES||encoded.length>MAX_SAMPLE){
   // Retain the final observed sample too. It is cleanup-only after capacity
   // failure; it can never be admitted as a successful truncated prefix.
   const path=join(directory,'capacity-failure.json');
   try{writeFileSync(path,encoded,{flag:'wx',mode:0o600});fail('finite evidence capacity exhausted',checkedStartupFile(path,{privateFile:true,maxBytes:MAX_SAMPLE}));}
   catch(error){try{fail(error);}catch(archiveError){error.archiveError=archiveError;}throw error;}
   throw new Error('sample journal capacity exhausted');
  }
  try{writeFileSync(join(directory,String(count).padStart(8,'0')+'.json'),encoded,{flag:'wx',mode:0o600});}
  catch(error){try{fail(error);}catch(archiveError){error.archiveError=archiveError;}throw error;}
  head=sha(encoded);headBinding=checkedStartupFile(join(directory,String(count).padStart(8,'0')+'.json'),{privateFile:true,maxBytes:MAX_SAMPLE});bytes+=encoded.length;count++;return receipt();
 }};
}
export function* readSampleJournal(receipt,{artifactRoot,binding,allowFailure=false}={}){
 check(receipt?.schemaVersion==='phase-e-sample-journal-v1'&&Number.isSafeInteger(receipt.count)&&receipt.count>=0&&receipt.count<=LIMIT&&Number.isSafeInteger(receipt.bytes)&&receipt.bytes<=MAX_BYTES,'bounded receipt required');
 check(relative(artifactRoot,receipt.directory).match(/^normal-samples-[0-9a-f-]{36}$/)&&equal(id(receipt.directory),receipt.identity),'original artifact directory required');
 check(equal(receipt.binding,binding),'root/run binding differs');
 check(allowFailure||receipt.terminal===null,'failed capacity/cancel receipt cannot pass');
 let actualTerminal;
 try{const ref=checkedStartupFile(join(receipt.directory,'terminal.json'),{privateFile:true,maxBytes:16384});actualTerminal=JSON.parse(readBoundOwnedBytes(ref,{artifactRoot,maximumBytes:16384}));}catch(error){if(error.code!=='ENOENT')throw error;}
 check(equal(actualTerminal??null,receipt.terminal),'terminal chain receipt differs');
 try{lstatSync(join(receipt.directory,String(receipt.count).padStart(8,'0')+'.json'));throw new TypeError('sample journal count omitted retained original');}catch(error){if(error.code!=='ENOENT')throw error;}
 let priorBinding=null,head='0'.repeat(64),bytes=0;
 for(let index=0;index<receipt.count;index++){
  const ref=checkedStartupFile(join(receipt.directory,String(index).padStart(8,'0')+'.json'),{privateFile:true,maxBytes:MAX_SAMPLE});
  const raw=readBoundOwnedBytes(ref,{artifactRoot,maximumBytes:MAX_SAMPLE}),chunk=JSON.parse(raw.toString('utf8'));
  check(chunk.schemaVersion==='phase-e-sample-chunk-v1'&&chunk.index===index&&chunk.previous===head&&equal(chunk.previousBinding,priorBinding)&&equal(chunk.binding,binding),'chunk chain or binding differs');
  head=sha(raw);priorBinding=ref;bytes+=raw.length;yield chunk.sample;
 }
 check(head===receipt.head&&bytes===receipt.bytes&&equal(priorBinding,receipt.headBinding),'final chain digest/count differs');
 if(allowFailure&&receipt.terminal?.attempt){
   const chunk=JSON.parse(readBoundOwnedBytes(receipt.terminal.attempt,{artifactRoot,maximumBytes:MAX_SAMPLE}));
   check(chunk.index===receipt.count&&chunk.previous===receipt.head&&equal(chunk.previousBinding,receipt.headBinding)&&equal(chunk.binding,binding),'capacity failure original sample differs');yield chunk.sample;
 }
 if(receipt.terminal)yield {status:'blocked',reason:receipt.terminal.reason};
}
