import { useCallback, useEffect, useRef, useState } from "react";
import type { BrokerConnection, NamespaceSummary, ObserveValue, Page, ResultEnvelope, TenantSummary, TopicSummary } from "@penguin/broker-contracts";
import { getTopicDetailObserve, listNamespaces, listNonPersistentTopics, listTenants, listTopics } from "@/lib/broker-client";
import { brokerReadKey, BrokerReadSupersededError, withBrokerRead } from "@/lib/broker-read-coordinator";
import { BrokerRuntimeCache, emptyBrokerExplorer, parseBrokerExplorer, parseBrokerFullTopicName, type BrokerExplorerUiState, type BrokerTopicRef } from "@/lib/broker-workspace";
import { BROKER_POLLING_ACTIVITY_NOTICE, BROKER_POLLING_AUTH_STOP_NOTICE, pollingDelayMs, pollingDirective } from "@/lib/broker-polling";
import { buildTopicObserveRequest, primeVerifiedBrokerTopic } from "./useTopicDetail";
import { isPageActive, usePageActivity } from "./usePageActivity";

export type BrokerBranchState = "unloaded" | "loading" | "empty" | "ready" | "stale" | "error" | "notMeasured" | "unsupported" | "forbidden" | "unauthorized" | "unknown" | "notRequested";
export interface BrokerExplorerBranch<T> {
  completedQuery?: {identity: string; tenant: string; namespace: string; persistent: boolean; search: string; offset: number; limit: number};
  activityNotice?: string;
  state: BrokerBranchState; envelope?: ResultEnvelope<T>; error?: string;
  /** The failed refresh stays separate from the original usable envelope. */
  failure?: ResultEnvelope<T>; blocked?: boolean; attempt?: number;
  nonPersistentObservation?: ObserveValue<string[]>; observedTotal?: number;
  pagination?: "server" | "local-unpaged-observation";
  upstreamEnvelope?: ResultEnvelope<Page<TopicSummary>>;
  parentWindow?:{offset:number;limit:number;total:number};
}
export interface BrokerExplorerOptions {
  enabled: boolean; autoRefreshMs?: number; initialStates?: BrokerExplorerUiState[];
  onStateChange?(state: BrokerExplorerUiState): void;
}
const unloaded = <T,>(): BrokerExplorerBranch<T> => ({ state: "unloaded" });
const namespaceKey = (tenant: string) => JSON.stringify(["namespaces",tenant]);
const topicKey = (tenant: string, namespace: string, persistent = true) => JSON.stringify(["topics",tenant,namespace,persistent]);
const queryKey = (tenant: string, namespace: string, persistent: boolean) => JSON.stringify([tenant,namespace,persistent]);
type ExplorerEnvelope = ResultEnvelope<BranchData> & {nonPersistentObservation?: ObserveValue<string[]>; observedTotal?:number; pagination?:"server"|"local-unpaged-observation"; upstreamEnvelope?:ResultEnvelope<Page<TopicSummary>>;parentWindow?:{offset:number;limit:number;total:number}};
type BranchData = TenantSummary[] | NamespaceSummary[] | Page<TopicSummary>;
const PAGE_SIZE=25, PAGE_WINDOW=4, BRANCH_LIMIT=64, PARENT_WINDOW=250;
const nonPersistentCapabilityFailure=(connection:BrokerConnection|null)=>{
  const probe=connection?.capabilities?.observeOperations?.find(p=>p.operationId==="listNonPersistentTopics");
  return probe?.supported?null:{state:probe?"unsupported" as const:"notMeasured" as const,error:probe?.reason??"Non-persistent topic-list capability is Not measured. Test this connection and review operation evidence."};
};

/** Workspace-lifetime controller. Every request owns one coordinator lease;
 * visual rows advertise eligibility, so restored expansions never bulk scan.
 * UI maps cap at 12 identities / 64 descriptors; observations cap at 64
 * branch entries and runtime pages. Only four 25-topic pages form one window. */
export function useBrokerExplorer(connection: BrokerConnection | null, runtime: BrokerRuntimeCache, options: BrokerExplorerOptions) {
  const activity=usePageActivity();
  const identity = connection ? JSON.stringify([connection.id,connection.configVersion,connection.environmentFingerprint]) : "null";
  const states=useRef(new Map<string,BrokerExplorerUiState>((options.initialStates??[]).slice(0,12).map(ui=>[JSON.stringify(ui.identity),ui])));
  const branches=useRef(new Map<string,BrokerExplorerBranch<BranchData>>());
  const sequences=useRef(new Map<string,number>());const sequenceCounter=useRef(0);
  const nextSequence=(key:string)=>{
    const value=++sequenceCounter.current;sequences.current.delete(key);sequences.current.set(key,value);
    while(sequences.current.size>64)sequences.current.delete(sequences.current.keys().next().value!);
    return value;
  };
  const visible=useRef<string[]>([]);
  const generation=useRef(0);
  const alive=useRef(true);
  const jumpSequence=useRef(0);
  const searchTimers=useRef(new Map<string,number>());
  const [version,redraw]=useState(0);
  const callbacks=useRef(options);callbacks.current=options;
  const live=useRef({identity,enabled:options.enabled && activity,connection});
  if(live.current.identity!==identity){generation.current++; visible.current=[];branches.current.clear();sequences.current.clear();}
  if(live.current.enabled!== (options.enabled && activity)) {
    generation.current++;
    for(const [key,value]of branches.current) {
      if(value.state==="loading")branches.current.delete(key);
      else if(!options.enabled || !activity)branches.current.set(key,{...value,state:value.envelope?.data?"stale":value.state,activityNotice:activity?"Explorer hidden; showing the original observation.":BROKER_POLLING_ACTIVITY_NOTICE});
    }
  }
  live.current={identity,enabled:options.enabled && activity,connection};
  if(connection && !states.current.has(identity)) {
    states.current.set(identity,emptyBrokerExplorer([connection.id,connection.configVersion,connection.environmentFingerprint]));
    while(states.current.size>12)states.current.delete(states.current.keys().next().value!);
  }
  const ui=states.current.get(identity)??emptyBrokerExplorer(["none",1,"none"]);
  const edit=useCallback((update:(ui:BrokerExplorerUiState)=>BrokerExplorerUiState)=>{
    const key=live.current.identity;const current=states.current.get(key);if(!current)return;
    const next=parseBrokerExplorer(update(current));if(!next || JSON.stringify(next)===JSON.stringify(current))return;
    states.current.set(key,next); callbacks.current.onStateChange?.(next);redraw(v=>v+1);
  },[]);
  const descriptor=(key:string): [string,string?,string?,boolean?]=>{if(key==="tenants")return ["tenants"];try{return JSON.parse(key) as [string,string?,string?,boolean?];}catch{return ["invalid"];}};
  const eligible=(key:string)=>{
    if(!alive.current || !live.current.enabled || !isPageActive() || !visible.current.includes(key))return false;
    const current=states.current.get(live.current.identity);if(!current)return false;
    const [kind,tenant,ns]=descriptor(key);
    if(kind==="tenants")return true;
    if(!tenant || !current.expandedTenants.includes(tenant))return false;
    return kind==="namespaces" || !!ns && current.expandedNamespaces.some(v=>v[0]===tenant && v[1]===ns);
  };
  const getQuery=(tenant:string,ns:string,persistent=true)=>{
    const current=states.current.get(live.current.identity);
    return current?.queries.find(q=>queryKey(q.tenant,q.namespace,q.persistent)===queryKey(tenant,ns,persistent))??{tenant,namespace:ns,persistent,search:"",offset:0};
  };
  const put=(key:string,branch:BrokerExplorerBranch<BranchData>)=>{
    branches.current.delete(key);branches.current.set(key,branch);
    while(branches.current.size>BRANCH_LIMIT) {const oldest=branches.current.keys().next().value!;branches.current.delete(oldest); sequences.current.delete(oldest);}
    redraw(v=>v+1);
  };
  const parentOffset=(key:string)=>states.current.get(live.current.identity)?.parentOffsets.find(v=>v.branch===key)?.offset??0;
  const load=useCallback(async(key:string,force=false)=>{
    const conn=live.current.connection;if(!conn || !eligible(key) || searchTimers.current.has(key))return;
    const [kind,tenant,ns,persistent=true]=descriptor(key);
    const query=kind==="topics"?getQuery(tenant!,ns!,persistent):null;
    const parentStart=parentOffset(key);
    const request={ ...(kind!=="topics"?{uiWindow:{offset:parentStart,limit:PARENT_WINDOW}}:{}),...(tenant?{tenant}:{}),...(ns?{namespace:ns}:{}),...(query?{query:{offset:query.offset,limit:PAGE_SIZE,...(query.search?{search:query.search}:{})}}:{}),refresh:force };
    const command=kind==="tenants"?"broker_list_tenants":kind==="namespaces"?"broker_list_namespaces":persistent?"broker_list_topics":"broker_list_non_persistent_topics";
    const readIdentity={connectionId:conn.id,configVersion:conn.configVersion,environmentFingerprint:conn.environmentFingerprint};
    const cacheKey=brokerReadKey(command,readIdentity,{...request,refresh:false});
    const before=branches.current.get(key);
    if(before?.state==="loading" && !force)return;
    if(kind==="topics" && !persistent) {
      const unavailable=nonPersistentCapabilityFailure(conn);
      if(unavailable){put(key,{...before,...unavailable,error:unavailable.error+(before?.envelope?.data?" Prior snapshot retained; current capability is unavailable.":"")});return;}
    }
    if(!force) {
      const cached=runtime.getBranch<BrokerExplorerBranch<BranchData>>(cacheKey);
      if(cached){put(key,cached);return;}
    }
    const capturedIdentity=live.current.identity,capturedGeneration=generation.current;
    const sequence=nextSequence(key);
    const capturedQuery=query?JSON.stringify(query):null;
    const lease=()=>live.current.identity===capturedIdentity && generation.current===capturedGeneration && sequences.current.get(key)===sequence && eligible(key) && (kind!=="topics" || persistent || !nonPersistentCapabilityFailure(live.current.connection)) && (kind==="topics" || parentOffset(key)===parentStart) && (!query || JSON.stringify(getQuery(tenant!,ns!,persistent))===capturedQuery);
    put(key,{...before,state:before?.envelope?.data?"stale":"loading",error:before?.envelope?.data?"Refreshing this branch…":undefined});
    try {
      const envelope:ExplorerEnvelope=await withBrokerRead(brokerReadKey(command,readIdentity,kind==="topics"&&!persistent?{tenant,namespace:ns,capabilityKnown:true,brokerVersion:conn.capabilities?.brokerVersion??null,query:request.query,refresh:force}:request),async()=>{
        if(kind==="tenants" || kind==="namespaces") {
          const original=kind==="tenants"?await listTenants(conn.id,force):await listNamespaces(conn.id,tenant!,force);
          if(!original.data)return original;
          // Both native parent endpoints are unpaged. Their full arrays exist
          // only in this request; cache a finite local navigation window.
          const selected=original.data.slice(parentStart,parentStart+PARENT_WINDOW);
          const data=selected.filter(row=>typeof row.name==="string"&&row.name.length>0&&row.name.length<=1024 && (kind==="tenants" || ("tenant" in row && "full" in row && row.tenant===tenant && row.full===`${tenant}/${row.name}`)));
          return {...original,data,parentWindow:{offset:parentStart,limit:PARENT_WINDOW,total:original.data.length},warnings:[...original.warnings,...(data.length!==selected.length?["Malformed or oversized parent names were excluded; original reported total is unchanged."]:[])]};
        }
        if(persistent){
          const upstream=await listTopics(conn.id,tenant!,ns!,request.query!,force);
          if(!upstream.data)return upstream;
          const items=upstream.data.items.slice(0,PAGE_SIZE).filter(item=>{
            const ref=parseBrokerFullTopicName(conn,item.fullName);
            return !!ref && ref.persistent && item.persistent && ref.tenant===tenant && ref.namespace===ns && item.tenant===tenant && item.namespace===ns && item.shortName===ref.shortName;
          });
          return items.length===upstream.data.items.length?upstream:{...upstream,upstreamEnvelope:{...upstream,data:{...upstream.data,items:upstream.data.items.slice(0,PAGE_SIZE)}},data:{...upstream.data,items},warnings:[...upstream.warnings,`${upstream.data.items.length-items.length} topic row(s) excluded because domain, namespace, opaque identity or the 25-row bound mismatched the persistent list target; backend total is unchanged.`]};
        }
        const observed=await listNonPersistentTopics(conn.id,tenant!,ns!,true,conn.capabilities?.brokerVersion??null);
        const value=observed.data;
        if(!value || value.status!=="known") {
          return {...observed,data:undefined,nonPersistentObservation:value, pagination:"local-unpaged-observation" as const,warnings:[...observed.warnings,...(value?[`${value.status}: ${value.reason}`]:[])]} as ResultEnvelope<BranchData>;
        }
        // Backend has no paging/folding contract for this domain. Retain only
        // this bounded local page, with original time/source/freshness/reason.
        const names=value.value.filter(full=>!query!.search || full.toLowerCase().includes(query!.search.toLowerCase()));
        const items=names.slice(query!.offset,query!.offset+PAGE_SIZE).flatMap(full=>{
          const ref=parseBrokerFullTopicName(conn,full);return ref && !ref.persistent && ref.tenant===tenant && ref.namespace===ns?[{...ref,partitions:0,partitionNames:[]}]:[];
        });
        return {...observed,data:{items,total:names.length,offset:query!.offset,limit:PAGE_SIZE},nonPersistentObservation:{...value,value:items.map(item=>item.fullName)},observedTotal:names.length,pagination:"local-unpaged-observation" as const,warnings:[...observed.warnings,...(items.length!==Math.min(PAGE_SIZE,Math.max(0,names.length-query!.offset))?["Malformed or cross-namespace non-persistent names were excluded from this local page."]:[]),...(value.freshness!=="live"?[value.reason]:[])]};
      },{eligible:lease});
      if(!lease())return;
      const directive=pollingDirective(envelope.error?.code);
      const warnings=[...envelope.warnings,...(envelope.error?[envelope.error.message]:[]),...(directive==="stop"?[BROKER_POLLING_AUTH_STOP_NOTICE]:[])];
      const data=envelope.data;
      let next:BrokerExplorerBranch<BranchData>;
      if(data!==undefined){
        const length=Array.isArray(data)?data.length:data.items.length;
        next={state:warnings.length?"stale":length?"ready":"empty",envelope,error:warnings.join(" ")||undefined,blocked:directive==="stop",attempt:directive==="backoff"?(before?.attempt??0)+1:0};
      } else if(before?.envelope?.data && force){next={...before,state:"stale",failure:envelope,error:warnings.join(" ")||"Refresh failed; showing the original observation.",blocked:directive==="stop",attempt:(before.attempt??0)+1};}
      else { next={state:envelope.nonPersistentObservation && envelope.nonPersistentObservation.status!=="known"?envelope.nonPersistentObservation.status:"error",envelope,error:warnings.join(" ")||"Branch read failed.",blocked:directive==="stop",attempt:(before?.attempt??0)+1}; }
      next={...next,...(data!==undefined && query ? {completedQuery:{identity:capturedIdentity,tenant:tenant!,namespace:ns!,persistent,search:query.search,offset:query.offset,limit:PAGE_SIZE}}:{}),nonPersistentObservation:envelope.nonPersistentObservation,observedTotal:envelope.observedTotal,pagination:envelope.pagination??(kind==="topics"?"server":undefined),upstreamEnvelope:envelope.upstreamEnvelope,parentWindow:envelope.parentWindow};
      put(key,next);runtime.setBranch(cacheKey,next);
    }catch(error){
      if(error instanceof BrokerReadSupersededError || !lease())return;
      const next={...before,state:before?.envelope?.data?"stale" as const:"error" as const,error:error instanceof Error?error.message:String(error),attempt:(before?.attempt??0)+1};put(key,next);runtime.setBranch(cacheKey,next);
    }finally{
      if(live.current.identity===capturedIdentity && sequences.current.get(key)===sequence && branches.current.get(key)?.state==="loading"){
        branches.current.delete(key);redraw(v=>v+1);
      }
    }
  },[runtime]);
  useEffect(()=>{alive.current=true;return()=>{alive.current=false;generation.current++;jumpSequence.current++;for(const timer of searchTimers.current.values())window.clearTimeout(timer);searchTimers.current.clear();};},[]);
  useEffect(()=>{
    if(!options.enabled || !activity)return;
    for(const key of visible.current){
      const branch=branches.current.get(key);
      if(eligible(key) && !branch)void load(key);
    }
  },[identity,activity,options.enabled,version,load]);
  useEffect(()=>{
    if(!options.enabled || !activity || (options.autoRefreshMs??60_000)<=0)return;
    let cancelled=false;let timer:number;
    const schedule=()=>{const attempt=Math.max(0,...visible.current.filter(key=>!branches.current.get(key)?.blocked).map(key=>branches.current.get(key)?.attempt??0));timer=window.setTimeout(async()=>{
      for(const key of visible.current.slice(0,64)){if(cancelled)break;if(eligible(key)&& !branches.current.get(key)?.blocked && (options.autoRefreshMs===undefined || options.autoRefreshMs===60_000 || descriptor(key)[0]==="topics"))await load(key,true);}
      if(!cancelled)schedule();
    },pollingDelayMs(options.autoRefreshMs??60_000,attempt));};schedule();
    return()=>{cancelled=true;window.clearTimeout(timer);};
  },[identity,activity,options.enabled,options.autoRefreshMs,load]);
  const setVisibleBranches=useCallback((keys:string[])=>{const next=[...new Set(keys)].slice(0,64);if(JSON.stringify(next)!==JSON.stringify(visible.current)){visible.current=next;redraw(v=>v+1);}},[]);
  const toggleTenant=useCallback((tenant:string)=>edit(current=>({...current,expandedTenants:current.expandedTenants.includes(tenant)?current.expandedTenants.filter(t=>t!==tenant):[...current.expandedTenants.slice(-63),tenant]})),[edit]);
  const selectNamespace=useCallback((tenant:string,namespace:string)=>edit(current=>({...current,selectedNamespace:[tenant,namespace]})),[edit]);
  const toggleNamespace=useCallback((tenant:string,namespace:string)=>edit(current=>({...current,selectedNamespace:[tenant,namespace],expandedNamespaces:current.expandedNamespaces.some(v=>v[0]===tenant&&v[1]===namespace)?current.expandedNamespaces.filter(v=>v[0]!==tenant||v[1]!==namespace):[...current.expandedNamespaces.slice(-63),[tenant,namespace]]})),[edit]);
  const changeQuery=useCallback((tenant:string,namespace:string,persistent:boolean,patch:Partial<{search:string;offset:number}>)=>{
    const key=topicKey(tenant,namespace,persistent);nextSequence(key);branches.current.delete(key);
    edit(current=>{const q=getQuery(tenant,namespace,persistent);return {...current,queries:[...current.queries.filter(v=>queryKey(v.tenant,v.namespace,v.persistent)!==queryKey(tenant,namespace,persistent)).slice(-63),{...q,...patch}]};});
  },[edit]);
  const setSearch=useCallback((tenant:string,namespace:string,search:string,persistent=true)=>{
    const key=topicKey(tenant,namespace,persistent);const old=searchTimers.current.get(key);if(old!==undefined)window.clearTimeout(old);
    while(searchTimers.current.size>=64){const oldest=searchTimers.current.keys().next().value!;window.clearTimeout(searchTimers.current.get(oldest));searchTimers.current.delete(oldest);}
    searchTimers.current.set(key,window.setTimeout(()=>{searchTimers.current.delete(key);redraw(v=>v+1);},50));
    // Search is also the controlled editor value. Opaque names can contain
    // spaces, so keep the raw text and use these same bytes in request keys.
    changeQuery(tenant,namespace,persistent,{search,offset:0});
  },[changeQuery]);
  const loadMore=useCallback((tenant:string,namespace:string,persistent=true)=>changeQuery(tenant,namespace,persistent,{offset:getQuery(tenant,namespace,persistent).offset+PAGE_SIZE}),[changeQuery]);
  const setDomain=useCallback((tenant:string,namespace:string,persistent:boolean)=>edit(current=>({...current,queries:[...current.queries.filter(q=>q.tenant!==tenant||q.namespace!==namespace).slice(-63),getQuery(tenant,namespace,persistent)]})),[edit]);
  const domain=(tenant:string,namespace:string)=>ui.queries.find(q=>q.tenant===tenant&&q.namespace===namespace)?.persistent??true;
  const readBranch=<T,>(key:string):BrokerExplorerBranch<T>=>{
    const branch=branches.current.get(key) as BrokerExplorerBranch<T>|undefined;
    const [kind,,,persistent]=descriptor(key);
    const unavailable=kind==="topics"&&persistent===false?nonPersistentCapabilityFailure(live.current.connection):null;
    if(unavailable)return {...branch,...unavailable,error:unavailable.error+(branch?.envelope?.data?" Prior snapshot retained; current capability is unavailable.":"")};
    return !live.current.enabled && eligible(key)===false && branch?.envelope?.data ? {...branch,state:"stale",activityNotice:branch.activityNotice??BROKER_POLLING_ACTIVITY_NOTICE} : branch??unloaded<T>();
  };
  const topicBranch=(tenant:string,namespace:string,persistent=true)=>readBranch<Page<TopicSummary>>(topicKey(tenant,namespace,persistent));
  const topicPages=(tenant:string,namespace:string,persistent=true)=>{
    const q=getQuery(tenant,namespace,persistent);const result:BrokerExplorerBranch<Page<TopicSummary>>[]=[];
    for(let offset=Math.max(0,q.offset-(PAGE_WINDOW-1)*PAGE_SIZE);offset<=q.offset;offset+=PAGE_SIZE){
      if(offset===q.offset){result.push(topicBranch(tenant,namespace,persistent));continue;}
      const key=brokerReadKey(persistent?"broker_list_topics":"broker_list_non_persistent_topics",{connectionId:connection?.id??"",configVersion:connection?.configVersion,environmentFingerprint:connection?.environmentFingerprint},{tenant,namespace,query:{offset,limit:PAGE_SIZE,...(q.search?{search:q.search}:{})},refresh:false});
      const page=runtime.getBranch<BrokerExplorerBranch<Page<TopicSummary>>>(key);if(page)result.push(page);
    }return result;
  };
  const observedTopics:BrokerTopicRef[]=[];
  for(const branch of branches.current.values()){const data=branch.envelope?.data;if(data&&!Array.isArray(data)&&connection)for(const t of data.items){const ref=parseBrokerFullTopicName(connection,t.fullName);if(ref)observedTopics.push(ref);}}
  const verifyFullName=useCallback(async(fullName:string):Promise<BrokerTopicRef>=>{
    const conn=live.current.connection;const ref=conn?parseBrokerFullTopicName(conn,fullName):null;
    if(!conn || !ref)throw new Error("Use a full persistent://tenant/namespace/name or non-persistent://tenant/namespace/name topic URI.");
    const key=live.current.identity;const sequence=++jumpSequence.current;const gen=generation.current;
    const lease=()=>alive.current&&live.current.enabled&&isPageActive()&&key===live.current.identity&&sequence===jumpSequence.current&&generation.current===gen;
    const request=buildTopicObserveRequest(conn.capabilities,{includeSlowObserve:true,includePartitions:false});
    const envelope=await withBrokerRead(brokerReadKey("broker_get_topic_detail_observe",{connectionId:conn.id,configVersion:conn.configVersion,environmentFingerprint:conn.environmentFingerprint},{tenant:ref.tenant,namespace:ref.namespace,topic:ref.shortName,persistent:ref.persistent,request,force:false}),()=>getTopicDetailObserve(conn.id,ref.tenant,ref.namespace,ref.shortName,ref.persistent,request),{eligible:lease});
    if(envelope.error || !envelope.data)throw new Error(envelope.error?`${envelope.error.code}: ${envelope.error.message}`:"Topic not found.");
    if(envelope.data.topic!==ref.fullName && envelope.data.topic!==ref.shortName)throw new Error("Topic response identity does not match the requested full name.");
    primeVerifiedBrokerTopic(runtime,ref,envelope,request);
    return ref;
  },[runtime]);
  return {ui,tenants:readBranch<TenantSummary[]>("tenants"),namespaceBranch:(tenant:string)=>readBranch<NamespaceSummary[]>(namespaceKey(tenant)),topicBranch,topicPages,
    namespaceKey,topicKey,query:getQuery, toggleTopic:(fullName:string)=>edit(current=>({...current,expandedTopics:current.expandedTopics.includes(fullName)?current.expandedTopics.filter(v=>v!==fullName):[...current.expandedTopics.slice(-63),fullName]})),domain,toggleTenant,toggleNamespace,selectNamespace,setDomain,setSearch,loadMore,previousPage:(tenant:string,namespace:string,persistent=true)=>changeQuery(tenant,namespace,persistent,{offset:Math.max(0,getQuery(tenant,namespace,persistent).offset-PAGE_SIZE)}),setVisibleBranches,
    setScrollTop:(scrollTop:number)=>edit(current=>({...current,scrollTop})),refresh:(key?:string)=>{for(const branch of key?[key]:visible.current)void load(branch,true);},
    pageParent:(branch:string,offset:number)=>{
      nextSequence(branch);branches.current.delete(branch);edit(current=>({...current,parentOffsets:[...current.parentOffsets.filter(v=>v.branch!==branch).slice(-63),{branch,offset}]}));
    },observedTopics,verifyFullName,activityPaused:!activity,enabled:options.enabled,branchCount:branches.current.size};
}
export type UseBrokerExplorerResult=ReturnType<typeof useBrokerExplorer>;
