import { invoke } from '@tauri-apps/api/core';
import { normalAppMeasurementDescriptor, runNormalAppActions, normalAppQuery, completedNormalExplorerQuery, type NormalAction } from '../../e2e/phase-e-normal-protocol.mjs';
import { createPhaseEFrameWindow } from '../../e2e/phase-e-frame-window.mjs';

type Request={id:string;operation:'actions'|'idle-start'|'idle-end'|'active-start'|'active-run'|'active-end'|'final';requestedAtMs:number};
type Control={schemaVersion:string;reportNonce:string;fixtureNonce:string;surface:'product'|'reference';mode:'diagnostic'|'reference';uiIterations:5;idleWindowMs:2000;rootPid:number|null;request:Request|null};
const now=()=>performance.timeOrigin+performance.now();
const longTaskAvailable=typeof PerformanceObserver!=='undefined'&&PerformanceObserver.supportedEntryTypes?.includes('longtask')===true;
const pause=(ms:number)=>new Promise<void>(resolve=>window.setTimeout(resolve,ms));
const frame=()=>new Promise<void>(resolve=>requestAnimationFrame(()=>resolve()));
const paint=async()=>{await frame();await frame();};
async function waitFor<T>(predicate:()=>T|null|false,timeoutMs=10000):Promise<T>{
  const deadline=now()+timeoutMs;
  do{const value=predicate();if(value)return value;await pause(16);}while(now()<deadline);
  throw new Error('selected normal App endpoint did not complete');
}
const destination=(name:string)=>document.querySelector<HTMLButtonElement>(`.broker-local-navigation button[title="${name}"]`);
const tree=(name:string)=>document.querySelector<HTMLElement>(`[role="treeitem"][aria-label="${name}"]`);
const search=()=>document.querySelector<HTMLInputElement>('input[aria-label="Search topics"]');
const topicsState=()=>document.querySelector<HTMLElement>('[data-broker-query-result]');
let capturedIdentity='';
const readyTopics=(total:number)=>{
  try { return destination('Explorer')?.getAttribute('aria-current')==='page' && completedNormalExplorerQuery(JSON.parse(topicsState()?.dataset.brokerQueryResult??'null'),normalAppQuery(total===1?'persistent://public/default/orders':''),capturedIdentity); } catch { return false; }
};
function input(value:string){const el=search();if(!el)throw new Error('selected topic search input missing');
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(el,value);el.dispatchEvent(new Event('input',{bubbles:true}));}
async function hydrateTopics(){
  const explorer=destination('Explorer');if(!explorer)throw new Error('normal Broker Explorer missing');explorer.click();
  const tenant=await waitFor(()=>tree('public'));if(tenant.getAttribute('aria-expanded')!=='true')tenant.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true}));
  const namespace=await waitFor(()=>tree('default'));namespace.click();if(namespace.getAttribute('aria-expanded')!=='true')namespace.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true}));
  capturedIdentity=(await waitFor(()=>document.querySelector<HTMLElement>('[data-broker-current-identity]'))).dataset.brokerCurrentIdentity??'';
  await waitFor(()=>readyTopics(1000));await paint();
}
async function prepareWorkflow(){
  // Wait for genuine product authentication and permission; never manufacture it.
  let broker:HTMLButtonElement|null=null;
  while(!broker){broker=document.querySelector<HTMLButtonElement>('aside[aria-label="Module navigation"] button[aria-label="Broker"]');if(!broker)await pause(50);}
  broker.click();await waitFor(()=>destination('Dashboard'));await hydrateTopics();
}
async function measureActions(){
  const frameWindow=createPhaseEFrameWindow({requestFrame:requestAnimationFrame.bind(window),cancelFrame:cancelAnimationFrame.bind(window),now:()=>performance.now()});
  return runNormalAppActions({now,paint,
    prepare:async()=>{
      input('');await waitFor(()=>readyTopics(1000)&&search()?.value==='');await paint();
      destination('Connections')!.click();await waitFor(()=>destination('Connections')?.getAttribute('aria-current')==='page');await paint();
    },
    perform:async action=>{if(action.id==='cachedPageSwitch')destination('Explorer')!.click();else input(String(action.input.value));},
    complete:async action=>{
      if(action.id==='cachedPageSwitch'){
        await waitFor(()=>readyTopics(1000));
        return {destination:'explorer',query:normalAppQuery(),currentConfigurationMatched:true,paintCompleted:true};
      }
      await waitFor(()=>search()?.value==='persistent://public/default/orders'&&readyTopics(1));
      return {inputValue:search()!.value,query:normalAppQuery('persistent://public/default/orders'),currentConfigurationMatched:true,visibleTopicNames:JSON.parse(topicsState()!.dataset.brokerQueryResult!).names,paintCompleted:true};
    },
    frameWindow:async task=>{
      const entries:PerformanceEntry[]=[];
      const observer=longTaskAvailable?new PerformanceObserver(list=>entries.push(...list.getEntries())):null;
      observer?.observe({entryTypes:['longtask']});const began=performance.now();frameWindow.start();
      try{const value=await task(),ended=performance.now();entries.push(...(observer?.takeRecords()??[]));
        return {value,frameGapsMs:frameWindow.stop(),longTasksMs:entries.filter(entry=>entry.startTime>=began&&entry.startTime+entry.duration<=ended).map(entry=>entry.duration)};
      }catch(error){frameWindow.stop();throw error;}finally{observer?.disconnect();}
    },
  });
}

export async function observeNormalApp():Promise<void>{
  const report=(payload:Record<string,unknown>)=>invoke<void>('phase_e_native_report',{payload:{phase:'E',stage:'E1',environment:'native-macos',claimClass:'diagnostic',...payload}});
  const control=()=>invoke<Control>('phase_e_normal_control');
  let latest:Awaited<ReturnType<typeof measureActions>>|undefined;
  let idle:{id:string;startedAtMs:number}|undefined;
  let active:{id:string;startedAtMs:number;actions?:NormalAction[]}|undefined;
  try{
    const initial=await control();normalAppMeasurementDescriptor(initial.mode);
    await waitFor(()=>document.querySelector('.penguin-app-shell aside[aria-label="Module navigation"]'));
    await paint();
    // First selected, painted NORMAL shell. Broker workflow readiness is a
    // separate event after genuine auth and real 1000-topic dispatch.
    await report({kind:'ready',status:'ready',result:{measurement:normalAppMeasurementDescriptor(initial.mode),surface:initial.surface,
      endpoint:'normal-App-module-navigation-second-paint',buildProfile:import.meta.env.PROD?'release':'development',webviewReadyAtEpochMs:now(),documentVisibility:document.visibilityState}});
    if(!document.querySelector('aside[aria-label="Module navigation"] button[aria-label="Broker"]'))await report({kind:'normal-auth-required',result:{endpoint:'normal-Broker-super-admin-gate',authentication:'existing-supported-user-input'}});
    const preparation=prepareWorkflow().then(()=>report({kind:'normal-workflow-prepared',result:{endpoint:'normal-Broker-1000-persistent-query-second-paint-v2',workspaceLifecycle:'retained-state-v2',query:normalAppQuery(),configurationIdentity:capturedIdentity,connectionId:'e2e-connection',topicCount:1000,dispatch:'real-tauri',completedAtMs:now()}}));
    preparation.catch(()=>{});
    let prior='';
    while(true){
      const current=await control(),request=current.request;
      if(!request||request.id===prior){await pause(50);continue;}
      prior=request.id;
      if(request.operation==='actions'){
        await preparation;
        const startedAtMs=now();latest=await measureActions();
        await report({kind:'normal-actions',result:{requestId:request.id,surface:current.surface,startedAtMs,finishedAtMs:latest.actions.at(-1)!.finishedAtMs,completedEndpoint:'normal-actions-final-second-paint',...latest}});
      }else if(request.operation==='idle-start'){
        if(!readyTopics(1)||search()?.value!=='persistent://public/default/orders'||destination('Explorer')?.getAttribute('aria-current')!=='page')throw new Error('actual idle workload state differs');
        if(idle)throw new Error('normal idle activity already open');idle={id:request.id,startedAtMs:now()};
        await report({kind:'normal-idle-start',result:{requestId:request.id,startedAtMs:idle.startedAtMs,actions:[]}});
      }else if(request.operation==='idle-end'){
        if(!idle)throw new Error('normal idle activity missing');
        if(!readyTopics(1)||search()?.value!=='persistent://public/default/orders')throw new Error('actual idle workload state changed');
        await report({kind:'normal-idle-end',result:{requestId:request.id,startRequestId:idle.id,startedAtMs:idle.startedAtMs,finishedAtMs:now(),actions:[]}});idle=undefined;
      }else if(request.operation==='active-start'){
        if(idle||active||!latest||!readyTopics(1)||search()?.value!=='persistent://public/default/orders')throw new Error('actual active phase preparation differs');
        active={id:request.id,startedAtMs:now()};await report({kind:'normal-active-start',result:{requestId:request.id,startedAtMs:active.startedAtMs}});
      }else if(request.operation==='active-run'){
        if(!active||active.actions)throw new Error('original active phase missing or already run');
        await report({kind:'normal-active-running',result:{requestId:request.id,startRequestId:active.id}});
        const measured=await measureActions();active.actions=measured.actions;
        await report({kind:'normal-active-actions',result:{requestId:request.id,startRequestId:active.id,actions:active.actions,uiRuns:measured.uiRuns,finishedAtMs:now()}});
      }else if(request.operation==='active-end'){
        if(!active?.actions)throw new Error('original active work has not completed');
        await report({kind:'normal-active-end',result:{requestId:request.id,startRequestId:active.id,startedAtMs:active.startedAtMs,finishedAtMs:now(),actions:active.actions}});active=undefined;
      }else if(request.operation==='final'){
        if(idle||active||!latest)throw new Error('normal final requires drained activity and completed real actions');
        await report({kind:'final',status:'pass',result:{requestId:request.id,measurement:normalAppMeasurementDescriptor(current.mode),surface:current.surface,uiRuns:latest.uiRuns,
          actions:latest.actions as NormalAction[],longTaskApi:longTaskAvailable?'available':'unavailable',mainThreadStallApi:longTaskAvailable?'unavailable':'request-animation-frame-gap',fixtureDispatch:'real-tauri-owned-loopback-admin',uiIterations:5}});return;
      }
    }
  }catch{
    // Errors can contain unrelated form state via dependency exceptions. Keep
    // this channel scoped and credential-free; never stringify DOM or errors.
    await report({kind:'normal-observer-blocked',status:'blocked',error:'normal App selected endpoint/control/action failed'});
  }
}
