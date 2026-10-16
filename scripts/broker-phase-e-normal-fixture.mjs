import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { lstatSync,readFileSync,realpathSync,writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkedStartupFile } from './broker-phase-e-full-startup.mjs';
import { m2ReferenceTopics } from './broker-phase-e-m2-content.mjs';

const handles=new WeakMap();
const check=(value,message)=>{if(!value)throw new TypeError(message);};
function privateDirectory(path){const s=lstatSync(path);check(s.isDirectory()&&!s.isSymbolicLink()&&s.uid===process.getuid()&&(s.mode&0o777)===0o700&&realpathSync(path)===path,'canonical private fixture directory required');return {dev:s.dev,ino:s.ino,uid:s.uid};}

export async function createNormalAppBrokerFixture({fixtureRoot,artifactRoot}) {
  const rootIdentity=privateDirectory(fixtureRoot);privateDirectory(artifactRoot);
  const content={schemaVersion:'phase-e-normal-broker-fixture-v2',topics:m2ReferenceTopics(),connections:[{id:'e2e-connection',environmentKind:'fixture',defaultTenant:'public',defaultNamespace:'default'}]};
  const path=join(artifactRoot,'normal-broker-fixture-'+randomUUID()+'.json');writeFileSync(path,JSON.stringify(content,null,2)+'\n',{flag:'wx',mode:0o600});
  const state={fixtureRoot,rootIdentity,content:checkedStartupFile(path,{privateFile:true}),requests:[],activeRequests:0,sockets:new Set(),closed:false};
  const all=content.topics.filter(topic=>topic.persistent).flatMap(topic=>topic.partitions>0?topic.partitionNames:[topic.fullName]);
  const routes=new Map([
    ['/admin/v2/tenants',['public']],['/admin/v2/namespaces/public',['public/default']],
    ['/admin/v2/persistent/public/default',all],
    ['/admin/v2/persistent/public/default/partitioned',content.topics.filter(topic=>topic.partitions>0).map(topic=>topic.fullName)],
    ['/admin/v2/non-persistent/public/default',['non-persistent://public/default/heartbeats']],
    ['/admin/v2/clusters',['owned-fixture']],['/admin/v2/brokers/version','4.2.4'],
  ]);
  const server=createServer((request,response)=>{
    state.activeRequests++;const row={method:request.method,path:request.url,startedAtMs:Date.now(),finishedAtMs:null,status:null};state.requests.push(row);
    // No credential/header/body capture. This fixture has no external routes.
    const value=routes.get(request.url),status=request.method!=='GET'?405:value===undefined?404:200;row.status=status;
    response.setHeader('Content-Type',typeof value==='string'?'text/plain':'application/json');response.setHeader('Connection','close');
    response.statusCode=status;response.end(status===200?(typeof value==='string'?value:JSON.stringify(value)):'{}');
    response.once('close',()=>{row.finishedAtMs=Date.now();state.activeRequests--;});
  });
  state.server=server;server.requestTimeout=3000;server.headersTimeout=3000;
  server.on('connection',socket=>{state.sockets.add(socket);socket.once('close',()=>state.sockets.delete(socket));});
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',()=>{server.removeListener('error',reject);resolve();});});
  state.adminUrl='http://127.0.0.1:'+server.address().port;
  const handle=Object.freeze({scope:'creator-owned-loopback-admin-fixture'});handles.set(handle,state);return handle;
}

export function normalAppBrokerFixtureBinding(handle){const state=handles.get(handle);check(state&&!state.closed,'live original loopback fixture handle required');check(JSON.stringify(privateDirectory(state.fixtureRoot))===JSON.stringify(state.rootIdentity),'original fixture root changed');return {schemaVersion:'phase-e-normal-broker-seed-v1',fixtureRoot:state.fixtureRoot,rootIdentity:state.rootIdentity,adminUrl:state.adminUrl,content:state.content};}

export function validateNormalAppBrokerSeed(binding,{fixtureRoot}) {
  check(binding?.schemaVersion==='phase-e-normal-broker-seed-v1'&&binding.fixtureRoot===fixtureRoot&&JSON.stringify(privateDirectory(fixtureRoot))===JSON.stringify(binding.rootIdentity),'broker seed creator root differs');
  check(/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(binding.adminUrl)&&Number(new URL(binding.adminUrl).port)<=65535,'owned loopback origin required');
  const ref=checkedStartupFile(binding.content.path,{privateFile:true,maxBytes:1024*1024});check(ref.bytes===binding.content.bytes&&ref.sha256===binding.content.sha256,'original fixture content changed');
  const content=JSON.parse(readFileSync(ref.path,'utf8'));
  check(content.schemaVersion==='phase-e-normal-broker-fixture-v2'&&JSON.stringify(content.topics)===JSON.stringify(m2ReferenceTopics())&&JSON.stringify(content.connections)===JSON.stringify([{id:'e2e-connection',environmentKind:'fixture',defaultTenant:'public',defaultNamespace:'default'}]),'exact 1000-topic fixture required');
  return content;
}

export async function closeNormalAppBrokerFixture(handle){const state=handles.get(handle);check(state,'original loopback fixture handle required');if(state.receipt)return state.receipt;
  await new Promise((resolve,reject)=>state.server.close(error=>error?reject(error):resolve()));
  // server.close drains all active HTTP work; await original socket close too.
  await Promise.all([...state.sockets].map(socket=>new Promise(resolve=>socket.once('close',resolve))));
  check(state.activeRequests===0&&state.sockets.size===0,'loopback fixture did not drain');state.closed=true;
  state.receipt={closed:true,fixtureRoot:state.fixtureRoot,adminUrl:state.adminUrl,content:state.content,activeRequests:0,requests:state.requests};return state.receipt;
}
