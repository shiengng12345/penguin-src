// Used by the owned normal-entry observer and its independent readers.
// The subtree harness has a separate diagnostic protocol and cannot certify normal App.
export function normalAppMeasurementDescriptor(mode='diagnostic') {
  if(!['diagnostic','reference'].includes(mode))throw new TypeError('unsupported normal App measurement mode');
  return Object.freeze({schemaVersion:'phase-e-normal-App-measurement-v2',mode,surface:'normal-App',dispatch:'real-tauri',
    uiIterations:5,concurrentActions:1,idleWindowMs:2000,predicatePollIntervalMs:16,
    timerInterception:false,domTextSnapshots:false,callbackStacks:false,
    workspaceLifecycle:'retained-state-v2',pageSwitchEnd:'second-animation-frame-after-current-query-result',
    searchStart:'input-action-start',searchEnd:'second-animation-frame-after-current-filtered-query-result',completeM2Pass:false});
}

export function normalAppResourceBoundary(run) {
  const startup=run.fullStartup,warmup=startup?.warmup;
  if(!Number.isFinite(run.readyAtMs)||!Number.isFinite(startup?.completedObservedAtMs)||
    !Number.isFinite(startup?.idleReadyAtMs)||startup.completedObservedAtMs>startup.idleReadyAtMs||
    run.readyAtMs>startup.idleReadyAtMs||warmup?.idleReadyAtMs!==startup.idleReadyAtMs||
    !Number.isSafeInteger(warmup?.expectedLedgerSeq)||warmup.expectedLedgerSeq<=0||!Number.isSafeInteger(warmup.replayedLedgerSeq)||warmup.replayedLedgerSeq<warmup.expectedLedgerSeq||
    !/^\d+$/.test(startup.idleReadyAtMonotonicNs??'')||warmup.idleReadyAtMonotonicNs!==startup.idleReadyAtMonotonicNs||
    !/^\d+$/.test(run.readyAtMonotonicNs??'')||BigInt(startup.idleReadyAtMonotonicNs)<BigInt(run.readyAtMonotonicNs))
    throw new TypeError('normal App resource boundary requires independent UI-ready and original completed warmup/readback');
  return {uiReadyAtMs:run.readyAtMs,idleReadyAtMs:startup.idleReadyAtMs,idleReadyAtMonotonicNs:startup.idleReadyAtMonotonicNs,idleWindowMs:2000};
}

/** No remount, selected-color, or row-text-only endpoint is eligible. These
 * fields describe the actual paged query; identity is checked against both the
 * current controller and the identity captured when preparation completed. */
export function normalAppQuery(search='') {
  return {connectionId:'e2e-connection',tenant:'public',namespace:'default',persistent:true,search,offset:0,limit:25,total:search?1:1000};
}
export function normalAppActionSpecs(){return [
  {id:'cachedPageSwitch',input:{fromDestination:'connections',toDestination:'explorer'},expected:{destination:'explorer',query:normalAppQuery(),currentConfigurationMatched:true,paintCompleted:true}},
  {id:'cachedTopicSearch',input:{value:'persistent://public/default/orders'},expected:{inputValue:'persistent://public/default/orders',query:normalAppQuery('persistent://public/default/orders'),currentConfigurationMatched:true,visibleTopicNames:['persistent://public/default/orders'],paintCompleted:true}},
];}
export function completedNormalExplorerQuery(snapshot,expected,capturedIdentity){
  if(!snapshot||!snapshot.active||!['ready','stale','empty'].includes(snapshot.state)||!snapshot.observedAt||!snapshot.completed||!snapshot.requested||!snapshot.page)return false;
  let identity;try{identity=JSON.parse(capturedIdentity);}catch{return false;}
  if(!Array.isArray(identity)||identity.length!==3||identity[0]!==expected.connectionId||!Number.isSafeInteger(identity[1])||identity[1]<1||typeof identity[2]!=='string'||!identity[2])return false;
  const wanted={identity:capturedIdentity,tenant:expected.tenant,namespace:expected.namespace,persistent:expected.persistent,search:expected.search,offset:expected.offset,limit:expected.limit};
  const matches=value=>Object.keys(wanted).every(key=>value[key]===wanted[key])&&Object.keys(value).length===Object.keys(wanted).length;
  return snapshot.currentIdentity===capturedIdentity&&matches(snapshot.completed)&&matches(snapshot.requested)&&snapshot.page.total===expected.total&&snapshot.page.offset===expected.offset&&snapshot.page.limit===expected.limit&&
    Array.isArray(snapshot.names)&&snapshot.names.length===Math.min(expected.limit,Math.max(0,expected.total-expected.offset))&&snapshot.names.every(name=>typeof name==='string'&&name.startsWith('persistent://public/default/')&&(!expected.search||name==='persistent://public/default/orders'));
}
const actions=normalAppActionSpecs();

export async function runNormalAppActions(adapter,{uiIterations=5}={}) {
  if(uiIterations!==5)throw new TypeError('normal App requires exactly five UI iterations');
  for(const name of ['now','prepare','perform','complete','paint','frameWindow'])if(typeof adapter[name]!=='function')throw new TypeError('actual action adapter missing '+name);
  const result={actions:[],uiRuns:[]};
  for(let iteration=0;iteration<5;iteration++){
    await adapter.prepare(iteration);
    const current=[];
    for(const spec of actions){
      if(adapter.prepareAction)await adapter.prepareAction(spec);
      const startedAtMs=adapter.now();
      const measured=await adapter.frameWindow(async()=>{
        await adapter.perform(spec);
        const completed=await adapter.complete(spec);
        await adapter.paint();
        // Check the selected state after paint as well, not only a pre-paint
        // predicate whose content may have been replaced by a later request.
        const painted=await adapter.complete(spec);
        if(JSON.stringify(completed)!==JSON.stringify(spec.expected)||JSON.stringify(painted)!==JSON.stringify(spec.expected))throw new Error('normal App action completed state differs');
        return painted;
      });
      const finishedAtMs=adapter.now();
      if(!Number.isFinite(startedAtMs)||!Number.isFinite(finishedAtMs)||finishedAtMs<startedAtMs)throw new TypeError('ordered actual action timestamps required');
      const row={...structuredClone(spec),iteration,startedAtMs,finishedAtMs,result:measured.value,
        durationMs:finishedAtMs-startedAtMs,frameGapsMs:measured.frameGapsMs,longTasksMs:measured.longTasksMs};
      result.actions.push(row);current.push(row);
    }
    result.uiRuns.push({cachedPageSwitchMs:current[0].durationMs,cachedTopicSearchMs:current[1].durationMs,
      pageSwitchFrameGapsMs:current[0].frameGapsMs,topicSearchFrameGapsMs:current[1].frameGapsMs,
      frameGapsMs:current.flatMap(a=>a.frameGapsMs),longTasksMs:current.flatMap(a=>a.longTasksMs)});
  }
  return result;
}
