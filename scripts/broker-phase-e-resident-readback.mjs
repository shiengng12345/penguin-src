// A separate bounded observer. It cannot migrate, replay or repair storage.
import { createRequire } from 'node:module';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { checkedStartupFile } from './broker-phase-e-full-startup.mjs';
process.umask(0o077);
checkedStartupFile(process.argv[2],{privateFile:true,maxBytes:1024*1024});
const input=JSON.parse(readFileSync(process.argv[2],'utf8'));
const check=(ok,msg)=>{if(!ok)throw new TypeError('owned readonly '+msg);};
check(input.schemaVersion==='phase-e-resident-readback-input-v1'&&typeof input.reportNonce==='string'&&typeof input.fixtureNonce==='string'&&Number.isSafeInteger(input.expectedLedgerSeq)&&input.expectedLedgerSeq>0,'run binding required');
const validate=()=>{
  for(const [path,id] of [[input.fixtureRoot,input.rootIdentity],[join(input.fixtureRoot,'home'),input.homeIdentity]]){const s=lstatSync(path,{bigint:true});check(s.isDirectory()&&!s.isSymbolicLink()&&realpathSync(path)===path&&(s.mode&0o7777n)===0o700n&&s.uid===BigInt(process.getuid())&&['dev','ino','uid'].every(k=>String(s[k])===id[k]),'creator fixture identity changed');}
  check(input.databasePath===join(input.fixtureRoot,'home/.penguin/knowledge/knowledge.db'),'synthetic DB path required');
  const database=checkedStartupFile(input.databasePath,{privateFile:true});
  for(const path of [dirname(input.databasePath),dirname(dirname(input.databasePath))]){const s=lstatSync(path);check(s.isDirectory()&&!s.isSymbolicLink()&&realpathSync(path)===path&&s.uid===process.getuid()&&(s.mode&0o7777)===0o700,'private database parent required');}
  check(typeof input.nativeModule?.path==='string'&&input.nativeModule.path.startsWith(join(input.fixtureRoot,'home/.penguin/runtimes/') )&&input.nativeModule.path.endsWith('/node_modules/better-sqlite3/build/Release/better_sqlite3.node'),'owned bundled native required');
  const native=checkedStartupFile(input.nativeModule.path);check(native.sha256===input.nativeModule.sha256&&native.bytes===input.nativeModule.bytes,'bundled native bytes changed');
  return database;
};
const before=validate();const Database=createRequire(input.nativeModule.path)(input.nativeModule.path.replace('/build/Release/better_sqlite3.node',''));
let db,result;
try {
  db=new Database(input.databasePath,{readonly:true,fileMustExist:true});
  check(db.readonly===true,'readonly connection required');
  const schemaVersion=Number(db.prepare("SELECT value FROM meta WHERE key='schema_version'").get()?.value);
  const materializedSeq=Number(db.prepare("SELECT materialized_seq FROM ledger_state WHERE id='main'").get()?.materialized_seq);
  const alias=db.prepare('SELECT node_id,alias_key FROM node_aliases WHERE node_id=? AND alias_key=?').get('collector-node','collector:startup');
  result={fixtureRoot:input.fixtureRoot,fixtureNonce:input.fixtureNonce,reportNonce:input.reportNonce,rootPid:input.rootPid,openMode:'readonly-fileMustExist',expectedLedgerSeq:input.expectedLedgerSeq,schemaVersion,materializedSeq,alias:alias??null};
  check(schemaVersion===18&&Number.isSafeInteger(materializedSeq)&&materializedSeq>=input.expectedLedgerSeq&&alias?.node_id==='collector-node'&&alias.alias_key==='collector:startup','replay sequence or synthetic alias missing');
}finally{db?.close();}
const after=validate();check(['dev','ino','uid','mode','nlink'].every(k=>before.identity[k]===after.identity[k]),'database identity changed during readonly query');
process.stdout.write(JSON.stringify({...result,connectionsClosed:true,syntheticOnly:true,databaseBefore:before,databaseAfter:after,nativeModule:input.nativeModule})+'\n');
