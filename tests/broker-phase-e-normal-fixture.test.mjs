import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync,lstatSync,mkdirSync,writeFileSync } from 'node:fs';
import {createRequire} from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createNormalAppBrokerFixture, closeNormalAppBrokerFixture, normalAppBrokerFixtureBinding, validateNormalAppBrokerSeed } from '../scripts/broker-phase-e-normal-fixture.mjs';
import {runNativeReleaseReference} from '../scripts/broker-phase-e-native-run.mjs';
import { m2ReferenceTopics } from '../scripts/broker-phase-e-m2-content.mjs';
import {createFullStartupFixture} from '../scripts/broker-phase-e-full-startup.mjs';
import {prepareNormalAppMeasurementFixture,runNormalAppNativeOnce} from '../scripts/broker-phase-e-normal-run.mjs';

test('owned loopback fixture supplies the exact 1000 topics through Admin REST, drains on close',async()=>{
  const root=mkdtempSync(join(tmpdir(),'penguin-phase-e-full-startup-fixture-'));let handle;
  try{
    handle=await createNormalAppBrokerFixture({fixtureRoot:root,artifactRoot:root});
    const binding=normalAppBrokerFixtureBinding(handle);const seed=validateNormalAppBrokerSeed(binding,{fixtureRoot:root});
    assert.deepEqual(seed.topics,m2ReferenceTopics());assert.equal(seed.connections.length,1);
    assert.equal(lstatSync(binding.content.path).mode&0o777,0o600);
    const tenants=await fetch(binding.adminUrl+'/admin/v2/tenants');assert.deepEqual(await tenants.json(),['public']);
    const namespaces=await fetch(binding.adminUrl+'/admin/v2/namespaces/public');assert.deepEqual(await namespaces.json(),['public/default']);
    const topics=await fetch(binding.adminUrl+'/admin/v2/persistent/public/default');const all=await topics.json();
    assert.ok(all.includes('persistent://public/default/orders-partition-0'));assert.equal(all.includes('non-persistent://public/default/heartbeats'),false);assert.equal(seed.topics.filter(topic=>topic.persistent).length,1000);assert.deepEqual(await (await fetch(binding.adminUrl+'/admin/v2/non-persistent/public/default')).json(),['non-persistent://public/default/heartbeats']);
    const unknown=await fetch(binding.adminUrl+'/admin/v2/unknown');assert.equal(unknown.status,404);
    const denied=await fetch(binding.adminUrl+'/admin/v2/tenants',{method:'POST'});assert.equal(denied.status,405);
    for(const adminUrl of ['https://example.com','http://localhost:80','http://127.0.0.1:80/path'])assert.throws(()=>validateNormalAppBrokerSeed({...binding,adminUrl},{fixtureRoot:root}));
    const receipt=await closeNormalAppBrokerFixture(handle);
    assert.equal(receipt.closed,true);assert.equal(receipt.activeRequests,0);assert.ok(receipt.requests.length>=5);
    await assert.rejects(fetch(binding.adminUrl+'/admin/v2/tenants'));
    assert.throws(()=>normalAppBrokerFixtureBinding(handle),/live/);
  }finally{if(handle)await closeNormalAppBrokerFixture(handle);rmSync(root,{recursive:true,force:true});}
});

test('real current owned SQLite seed selects fixture connection without auth state or fake cache',async()=>{
  const root=mkdtempSync(join(tmpdir(),'penguin-phase-e-full-startup-broker-seed-'));let handle,database;
  try{
    const cli=join(root,'cli'),mcp=join(root,'mcp');mkdirSync(cli);mkdirSync(join(mcp,'dist'),{recursive:true});
    for(const path of [join(cli,'node'),join(cli,'penguin.mjs'),join(mcp,'dist/index.js')])writeFileSync(path,'never executed fixture source',{mode:0o600});
    const fixture=createFullStartupFixture({parent:root,cliBundle:cli,mcpBundle:mcp});handle=await prepareNormalAppMeasurementFixture(fixture,{artifactRoot:root});
    const Database=createRequire(new URL('../packages/knowledge-core/package.json',import.meta.url))('better-sqlite3');database=new Database(join(fixture.root,'penguin.sqlite3'),{readonly:true,fileMustExist:true});
    const rows=database.prepare('SELECT key,value FROM app_kv ORDER BY key').all();assert.deepEqual(rows,[{key:'broker.activeConnectionId',value:'e2e-connection'},{key:'fixture',value:'owned'}]);
    const connection=database.prepare('SELECT * FROM broker_connections').get();assert.equal(connection.id,'e2e-connection');assert.equal(connection.environment_kind,'fixture');assert.equal(connection.auth_type,'none');assert.equal(connection.secret_handle_id,null);
    assert.equal(connection.admin_url,normalAppBrokerFixtureBinding(handle).adminUrl);assert.equal(database.prepare('SELECT COUNT(*) n FROM broker_topology_snapshots').get().n,0);
    assert.equal(fixture.databaseSeed.brokerSeed.authenticationSeeded,false);assert.equal(fixture.databaseSeed.brokerSeed.topicCount,1000);assert.equal(fixture.databaseSeed.ledgerSeq>fixture.databaseSeed.materializedSeq,true);
    database.close();database=null;
  }finally{database?.close();if(handle)await closeNormalAppBrokerFixture(handle);rmSync(root,{recursive:true,force:true});}
});

test('normal native validation failure retains fixture provenance and drains the original broker before any launch',async()=>{
  const root=mkdtempSync(join(tmpdir(),'penguin-phase-e-full-startup-failure-'));let handle;
  try{
    const cli=join(root,'cli'),mcp=join(root,'mcp');mkdirSync(cli);mkdirSync(join(mcp,'dist'),{recursive:true});
    for(const path of [join(cli,'node'),join(cli,'penguin.mjs'),join(mcp,'dist/index.js')])writeFileSync(path,'never executed fixture source',{mode:0o600});
    const fixture=createFullStartupFixture({parent:root,cliBundle:cli,mcpBundle:mcp});handle=await prepareNormalAppMeasurementFixture(fixture,{artifactRoot:root});fixture.databaseSeed.brokerSeed.topicCount=999;
    await assert.rejects(runNormalAppNativeOnce({appPath:join(root,'never-launched.app'),binary:join(root,'never-launched.app/Contents/MacOS/penguin-app'),fullStartupFixture:fixture,brokerFixtureHandle:handle,ownershipObservation:{artifactRoot:root,probePath:'never executed'}}),error=>{
      assert.match(error.message,/original broker seed/);assert.equal(error.nativeObservation.processRootPid,null);assert.equal(error.nativeObservation.fixtureCleanup.removed,false);assert.equal(error.nativeObservation.fixtureCleanup.root,fixture.root);assert.equal(error.nativeObservation.brokerFixtureCleanup.bytes>0,true);return true;});
    assert.throws(()=>normalAppBrokerFixtureBinding(handle),/live/);
  }finally{if(handle)await closeNormalAppBrokerFixture(handle);rmSync(root,{recursive:true,force:true});}
});
test('batch GUI preflight rejection drains even an unconsumed ORIGINAL loopback handle',async()=>{
  const root=mkdtempSync(join(tmpdir(),'penguin-phase-e-full-startup-batch-'));let handle;
  try{handle=await createNormalAppBrokerFixture({fixtureRoot:root,artifactRoot:root});const output=join(root,'blocked.json');
    const record=await runNativeReleaseReference({app:join(root,'never-launched.app'),output,fullStartupFixtureHandles:[handle],readSession:()=>({status:'blocked',reason:'fixture console unavailable'})});
    assert.equal(record.status,'blocked');assert.equal(record.result.brokerFixtureCleanup[0].closed,true);assert.throws(()=>normalAppBrokerFixtureBinding(handle),/live/);
  }finally{if(handle)await closeNormalAppBrokerFixture(handle);rmSync(root,{recursive:true,force:true});}
});
