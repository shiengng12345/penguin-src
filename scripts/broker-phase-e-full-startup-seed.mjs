// Owned synthetic databases only. This helper is executed in a short-lived
// private child so current KnowledgeStore APIs never inherit user storage.
import { createRequire } from 'node:module';
import { lstatSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkedStartupFile, fullStartupEnvironment, validateFullStartupFixture } from './broker-phase-e-full-startup.mjs';

process.umask(0o077);
const input=process.argv[2];checkedStartupFile(input,{privateFile:true,maxBytes:1024*1024});
const fixture=JSON.parse(readFileSync(input,'utf8'));validateFullStartupFixture(fixture);
const environment=fullStartupEnvironment(fixture,{reportFile:join(fixture.root,'unused-seed-report'),reportNonce:fixture.nonce});
for(const key of Object.keys(process.env))delete process.env[key];
Object.assign(process.env,environment,{PENGUIN_KNOWLEDGE_OWNED_MODE:'1',PENGUIN_KNOWLEDGE_OWNED_CONTEXT:JSON.stringify({version:1,root:fixture.root,home:fixture.home,rootIdentity:fixture.rootIdentity,homeIdentity:fixture.homeIdentity,repositoryRoots:[join(fixture.home,'repos/collector')]})});
const destination=join(fixture.home,'.penguin'),legacy=join(fixture.home,'.pengvi');
if(fixture.caseKind==='migration-positive')renameSync(legacy,destination);
let product,store;
try {
  const {KnowledgeStore,Ledger}=await import('../packages/knowledge-core/dist/index.js');
  const Database=createRequire(new URL('../packages/knowledge-core/package.json',import.meta.url))('better-sqlite3');
  const source=join(import.meta.dirname,'../src-tauri/src/db.rs');checkedStartupFile(source);
  const schema=readFileSync(source,'utf8').match(/const SCHEMA: &str = r#"([\s\S]*?)"#;/)?.[1];
  if(!schema)throw new Error('current product schema source unavailable');
  const productPath=join(fixture.root,'penguin.sqlite3');writeFileSync(productPath,'',{flag:'wx',mode:0o600});
  product=new Database(productPath);product.exec(schema);
  product.prepare('INSERT INTO app_kv(key,value,updated_at) VALUES(?,?,?)').run('fixture','owned',1);
  let brokerSeed=null;
  if(fixture.brokerFixture){
    const {validateNormalAppBrokerSeed}=await import('./broker-phase-e-normal-fixture.mjs');
    const content=validateNormalAppBrokerSeed(fixture.brokerFixture,{fixtureRoot:fixture.root});
    product.prepare(`INSERT INTO broker_connections
      (id,kind,environment_kind,config_version,name,color,admin_url,broker_url,auth_type,secret_handle_id,default_tenant,default_namespace,read_only,tls_verify,tls_ca_path,timeout_ms,last_status,last_checked_at,broker_version,capabilities_json,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run('e2e-connection','pulsar','fixture',1,'Owned Phase E fixture','#60a5fa',fixture.brokerFixture.adminUrl,'pulsar://127.0.0.1:6650','none',null,'public','default',1,1,null,3000,'unknown',null,null,null,1,1);
    // Selecting this harmless fixture connection is a supported UI preference;
    // no dev-mode, role, token, password/hash or validation state is seeded.
    product.prepare('INSERT INTO app_kv(key,value,updated_at) VALUES(?,?,?)').run('broker.activeConnectionId','e2e-connection',1);
    brokerSeed={fixture:fixture.brokerFixture,topicCount:content.topics.filter(topic=>topic.persistent).length,nonPersistentTopicCount:content.topics.filter(topic=>!topic.persistent).length,connectionRows:product.prepare('SELECT COUNT(*) n FROM broker_connections WHERE id=?').get('e2e-connection').n,cacheSeeded:false,authenticationSeeded:false};
  }
  const productRows=product.prepare("SELECT COUNT(*) n FROM app_kv WHERE key='fixture' AND value='owned'").get().n;
  product.pragma('wal_checkpoint(TRUNCATE)');product.close();product=null;
  const paths={dbPath:join(destination,'knowledge/knowledge.db'),ledgerPath:join(destination,'knowledge/ledger.jsonl')};
  store=KnowledgeStore.open(paths);
  const schemaVersion=Number(store.db.prepare("SELECT value FROM meta WHERE key='schema_version'").get().value);
  const materializedSeq=Number(store.db.prepare("SELECT materialized_seq FROM ledger_state WHERE id='main'").get().materialized_seq);
  store.close();store=null;
  const event=Ledger.open(paths.ledgerPath).ledger.append({type:'node_alias_added',origin:'system',method:'EXTRACTED',actor:{type:'system',id:'collector-synthetic'},target:{node_id:'collector-node'},payload:{alias_key:'collector:startup',alias_type:'qualified_name',reason:'owned startup replay fixture'}});
  if(!(event.seq>materializedSeq))throw new Error('ledger must remain ahead of materialized DB');
  if(fixture.caseKind==='migration-positive')renameSync(destination,legacy);
  process.stdout.write(JSON.stringify({nonce:fixture.nonce,productRows,schemaVersion,materializedSeq,ledgerSeq:event.seq,connectionsClosed:true,syntheticOnly:true,...(brokerSeed?{brokerSeed}:{})})+'\n');
} finally {product?.close();store?.close();}
