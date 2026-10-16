import assert from "node:assert/strict";
import { lstatSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  Ledger,
  materialize,
  openDatabase,
} from "../packages/knowledge-core/dist/index.js";

function tempDir() {
  return mkdtempSync(join(tmpdir(), "pk-mat-"));
}

function setup() {
  const dir = tempDir();
  const db = openDatabase(join(dir, "knowledge.db"));
  const { ledger } = Ledger.open(join(dir, "ledger.jsonl"));
  db.prepare(
    "INSERT INTO nodes (id, node_type, identity_key, title, created_at) VALUES ('node_a','symbol','repo:UserService.login','UserService.login','2026-07-07T00:00:00Z')",
  ).run();
  db.prepare(
    "INSERT INTO nodes (id, node_type, identity_key, title, created_at) VALUES ('node_b','note','cases/demo.md','Demo Case','2026-07-07T00:00:00Z')",
  ).run();
  return { db, ledger };
}

const ALIAS_EVENT = {
  type: "node_alias_added",
  origin: "system",
  method: "EXTRACTED",
  actor: { type: "system", id: "knowledge-indexer" },
  target: { node_id: "node_a" },
  payload: {
    alias_key: "repo:UserService.signIn",
    alias_type: "qualified_name",
    reason: "rename",
    confidence: 1.0,
  },
  provenance: { file: "src/auth/user.service.ts", commit: "abc123" },
};

const EDGE_EVENT = {
  type: "manual_edge_created",
  origin: "user",
  method: "ASSERTED",
  actor: { type: "user", id: "shieng" },
  target: { node_id: "node_b" },
  payload: { src: "node_b", dst: "node_a", edge_type: "wikilink" },
  provenance: {},
};

test("materialize applies alias + edge events and advances ledger_state", () => {
  const { db, ledger } = setup();
  const e1 = ledger.append(ALIAS_EVENT, () => "2026-07-07T10:00:00.000Z");
  const e2 = ledger.append(EDGE_EVENT, () => "2026-07-07T10:00:01.000Z");

  const { applied } = materialize(db, [e1, e2]);
  assert.equal(applied, 2);

  const alias = db
    .prepare("SELECT * FROM node_aliases WHERE node_id = 'node_a'")
    .get();
  assert.equal(alias.alias_key, "repo:UserService.signIn");
  assert.equal(alias.current_identity_key, "repo:UserService.login");
  assert.equal(alias.id, `alias_${e1.id}`);

  const edge = db.prepare("SELECT * FROM edges WHERE src = 'node_b'").get();
  assert.equal(edge.dst, "node_a");
  assert.equal(edge.origin, "user");
  assert.equal(edge.method, "ASSERTED");
  assert.equal(edge.id, `edge_${e2.id}`);

  const evRows = db.prepare("SELECT * FROM events ORDER BY ledger_seq").all();
  assert.equal(evRows.length, 2);
  assert.equal(evRows[0].origin, "system");
  assert.equal(evRows[0].method, "EXTRACTED");

  const state = db.prepare("SELECT * FROM ledger_state WHERE id='main'").get();
  assert.equal(state.materialized_seq, 2);
  db.close();
});

test("materialize is resumable — already-applied events are skipped", () => {
  const { db, ledger } = setup();
  const e1 = ledger.append(ALIAS_EVENT, () => "2026-07-07T10:00:00.000Z");
  materialize(db, [e1]);
  const e2 = ledger.append(EDGE_EVENT, () => "2026-07-07T10:00:01.000Z");

  const { applied } = materialize(db, [e1, e2]); // 全量传入，只应 1 条
  assert.equal(applied, 1);
  assert.equal(
    db.prepare("SELECT COUNT(*) AS n FROM events").get().n,
    2,
  );
  db.close();
});

test("alias_merge_undone sets valid_to on the alias", () => {
  const { db, ledger } = setup();
  const e1 = ledger.append(ALIAS_EVENT, () => "2026-07-07T10:00:00.000Z");
  const undo = ledger.append(
    {
      type: "alias_merge_undone",
      origin: "user",
      method: "ASSERTED",
      actor: { type: "user", id: "shieng" },
      target: { node_id: "node_a" },
      payload: {
        alias_key: "repo:UserService.signIn",
        alias_type: "qualified_name",
      },
      provenance: {},
    },
    () => "2026-07-07T11:00:00.000Z",
  );
  materialize(db, [e1, undo]);
  const alias = db
    .prepare("SELECT * FROM node_aliases WHERE node_id='node_a'")
    .get();
  assert.equal(alias.valid_to, "2026-07-07T11:00:00.000Z");
  db.close();
});

test("unknown event types land in events table only", () => {
  const { db, ledger } = setup();
  const e = ledger.append(
    {
      type: "snapshot_manifest_created",
      origin: "user",
      method: "ASSERTED",
      actor: { type: "user", id: "shieng" },
      payload: { name: "incident-42" },
      provenance: {},
    },
    () => "2026-07-07T10:00:00.000Z",
  );
  const { applied } = materialize(db, [e]);
  assert.equal(applied, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM events").get().n, 1);
  db.close();
});

const replayRuntimes=[{name:'ordinary-node',node:process.execPath,sqliteUrl:null},{name:'bundled-node22',node:new URL('../packages/knowledge-cli/bundle/node',import.meta.url).pathname,sqliteUrl:new URL('../packages/knowledge-cli/bundle/node_modules/better-sqlite3/lib/index.js',import.meta.url).href}];
for (const runtime of replayRuntimes)for (const entry of ['materialize', 'KnowledgeStore.open']) {
  test(`concurrent ${entry} on ${runtime.name} waits for the writer before selecting ledger replay`, {timeout: 10000}, async t => {
    const dir = realpathSync(tempDir()), creator = lstatSync(dir);
    const dbPath = join(dir, 'knowledge.db'), ledgerPath = join(dir, 'ledger.jsonl');
    const db = openDatabase(dbPath), {ledger} = Ledger.open(ledgerPath);
    db.prepare("INSERT INTO nodes (id,node_type,identity_key,title,created_at) VALUES ('node_a','symbol','race:alias','Race','2026-10-12T00:00:00Z')").run();
    const event = ledger.append(ALIAS_EVENT, () => '2026-10-12T00:00:00.000Z');
    const coreUrl = new URL('../packages/knowledge-core/dist/index.js', import.meta.url).href;
    // Instrument real SQL results and real transaction invocation; no result,
    // lock or database behavior is substituted. The writer commits on this frame.
    const source = `
      import {writeSync} from 'node:fs';
      import {createRequire,registerHooks} from 'node:module';
      const coreUrl=${JSON.stringify(coreUrl)}, config=${JSON.stringify({dbPath,ledgerPath,entry,event,sqliteUrl:runtime.sqliteUrl})};
      // Select the real shipped ABI-compatible SQLite dependency for Node22.
      if(config.sqliteUrl)registerHooks({resolve(specifier,context,next){return specifier==='better-sqlite3'?{url:config.sqliteUrl,shortCircuit:true}:next(specifier,context);}});
      const Database=createRequire(coreUrl)('better-sqlite3');
      const frame=value=>writeSync(1,JSON.stringify({...value,monotonicNs:process.hrtime.bigint().toString()})+'\\n');
      const prepare=Database.prototype.prepare, transaction=Database.prototype.transaction;
      Database.prototype.prepare=function(sql,...args){
        const statement=prepare.call(this,sql,...args);
        if(/SELECT materialized_seq FROM ledger_state WHERE id='main'/.test(sql)){
          const get=statement.get;
          statement.get=function(...args){const value=get.apply(this,args);frame({type:'state-read',sql,value});return value;};
        }
        return statement;
      };
      Database.prototype.transaction=function(fn){
        const actual=transaction.call(this,fn);
        const wrap=variant=>function(...args){frame({type:'transaction-dispatch',variant,inTransaction:this?.inTransaction??false});return actual[variant].apply(this,args);};
        const result=wrap('default');
        for(const variant of ['default','deferred','immediate','exclusive'])Object.defineProperty(result,variant,{value:wrap(variant)});
        return result;
      };
      frame({type:'identity',pid:process.pid,uid:process.getuid(),node:process.version,executable:process.execPath});
      let db,store;
      try{
        const core=await import(coreUrl);
        if(config.entry==='KnowledgeStore.open'){store=core.KnowledgeStore.open({dbPath:config.dbPath,ledgerPath:config.ledgerPath,allowSchemaMutation:false,skipMaintenance:true});db=store.db;}
        else{db=core.openDatabase(config.dbPath,{allowSchemaMutation:false,skipMaintenance:true});frame({type:'result',...core.materialize(db,[config.event])});}
        frame({type:'rows',events:db.prepare('SELECT id,ledger_seq FROM events ORDER BY ledger_seq').all(),aliases:db.prepare('SELECT id,alias_key FROM node_aliases').all(),state:db.prepare("SELECT materialized_seq FROM ledger_state WHERE id='main'").get()});
      }catch(error){frame({type:'failure',code:error.code,message:String(error)});process.exitCode=1;}
      finally{if(store)store.close();else db?.close();frame({type:'closed'});}
    `;
    let child, terminal, outcome, stdout='', stderr='', committed=false,commitAtMonotonicNs;
    const frames=[];
    try {
      db.exec('BEGIN IMMEDIATE');
      assert.deepEqual(materialize(db,[event]),{applied:1});
      assert.equal(db.inTransaction,true);
      child=spawn('rtk',['proxy',runtime.node,'--input-type=module','-e',source],{env:process.env,stdio:['ignore','pipe','pipe']});
      terminal=new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',(code,signal)=>{outcome={code,signal,reaped:true,supervisorPid:child.pid};resolve(outcome);});});
      child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8');
      let buffer='';
      child.stdout.on('data',chunk=>{
        stdout+=chunk;buffer+=chunk;
        let end;
        while((end=buffer.indexOf('\n'))>=0){
          const item=JSON.parse(buffer.slice(0,end));buffer=buffer.slice(end+1);frames.push(item);
          if(item.type==='transaction-dispatch'&&!committed){db.exec('COMMIT');committed=true;commitAtMonotonicNs=process.hrtime.bigint().toString();}
        }
      });
      child.stderr.on('data',chunk=>{stderr+=chunk;});
      await terminal;
      t.diagnostic(JSON.stringify({entry,runtime,writerPid:process.pid,commitAtMonotonicNs,writerHeldImmediate:true,writerCommittedOnActualTransactionDispatch:committed,frames,stdout,stderr,outcome}));
      assert.equal(committed,true,'child must reach the real materializer transaction barrier');
      assert.equal(outcome.code,0,'a peer replay must wait and resume without a duplicate event failure');
      assert.equal(outcome.signal,null);assert.equal(stderr,'');
      const identity=frames.find(f=>f.type==='identity');assert.ok(identity.pid>0&&identity.pid!==process.pid);assert.equal(identity.uid,process.getuid());
      const dispatch=frames.findIndex(f=>f.type==='transaction-dispatch'), state=frames.findIndex(f=>f.type==='state-read');
      assert.ok(dispatch>=0&&state>dispatch,'replay state must be selected after requesting the write transaction');
      assert.equal(frames[state].value.materialized_seq,1);
      if(runtime.name==='bundled-node22')assert.match(identity.node,/^v22\./);
      if(entry==='materialize')assert.equal(frames.find(f=>f.type==='result').applied,0);
      const rows=frames.find(f=>f.type==='rows');
      assert.deepEqual(rows.events,[{id:event.id,ledger_seq:1}]);
      assert.deepEqual(rows.aliases,[{id:`alias_${event.id}`,alias_key:ALIAS_EVENT.payload.alias_key}]);
      assert.equal(rows.state.materialized_seq,1);assert.equal(frames.at(-1).type,'closed');
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM events').get().n,1);
    } finally {
      if(db.inTransaction)db.exec('ROLLBACK');
      db.close();
      if(child&&!outcome){child.kill('SIGTERM');await terminal;}
      const current=lstatSync(dir);
      assert.deepEqual([current.dev,current.ino,current.uid],[creator.dev,creator.ino,creator.uid]);
      assert.ok(current.isDirectory()&&!current.isSymbolicLink());
      rmSync(dir,{recursive:true});
      t.diagnostic(JSON.stringify({exactCreatorDirectoryRemoved:dir,creator:{dev:creator.dev,ino:creator.ino,uid:creator.uid},childReaped:outcome?.reaped??false}));
    }
  });
}

test('materializer rolls back the entire batch on duplicate event ids',t=>{
  const {db,ledger}=setup();t.after(()=>db.close());
  const first=ledger.append(ALIAS_EVENT),second=ledger.append(EDGE_EVENT);
  assert.throws(()=>materialize(db,[first,{...second,id:first.id}]),/UNIQUE constraint failed: events.id/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM events').get().n,0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM node_aliases').get().n,0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM edges').get().n,0);
  assert.equal(db.prepare("SELECT materialized_seq FROM ledger_state WHERE id='main'").get().materialized_seq,0);
});
test('materializer refuses a corrupted materialized position without hiding duplicate events',t=>{
  const {db,ledger}=setup();t.after(()=>db.close());
  const event=ledger.append(ALIAS_EVENT);materialize(db,[event]);
  const original=db.prepare('SELECT * FROM events').all(),aliases=db.prepare('SELECT * FROM node_aliases').all();
  db.prepare("UPDATE ledger_state SET materialized_seq=0 WHERE id='main'").run();
  assert.throws(()=>materialize(db,[event]),/UNIQUE constraint failed: events.id/);
  assert.deepEqual(db.prepare('SELECT * FROM events').all(),original);
  assert.deepEqual(db.prepare('SELECT * FROM node_aliases').all(),aliases);
  assert.equal(db.prepare("SELECT materialized_seq FROM ledger_state WHERE id='main'").get().materialized_seq,0);
});
test('materializer preserves fail-loud edge conflicts and rolls back the event',t=>{
  const {db,ledger}=setup();t.after(()=>db.close());
  const event=ledger.append(EDGE_EVENT);
  db.prepare("INSERT INTO edges(id,src,dst,edge_type,origin,method,confidence,provenance) VALUES (?,'node_a','node_b','wikilink','user','ASSERTED',1,'{}')").run(`edge_${event.id}`);
  const original=db.prepare('SELECT * FROM edges').all();
  assert.throws(()=>materialize(db,[event]),/UNIQUE constraint failed: edges.id/);
  assert.deepEqual(db.prepare('SELECT * FROM edges').all(),original);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM events').get().n,0);
  assert.equal(db.prepare("SELECT materialized_seq FROM ledger_state WHERE id='main'").get().materialized_seq,0);
});
