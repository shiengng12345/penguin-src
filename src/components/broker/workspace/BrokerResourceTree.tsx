import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { observeElementRect, useVirtualizer } from "@tanstack/react-virtual";
import { ChevronDown, ChevronRight, Folder, Layers, Radio, RefreshCw, Info } from "lucide-react";
import type { UseBrokerWorkspaceResult } from "@/hooks/useBrokerWorkspace";
import type { BrokerExplorerBranch } from "@/hooks/useBrokerExplorer";
import { brokerTargetKey, parseBrokerFullTopicName, type BrokerTopicRef } from "@/lib/broker-workspace";
import type { BrokerTopicRuntimeSnapshot } from "@/hooks/useTopicDetail";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { resourceEvidence } from "./BrokerResourceEvidence";
import { useEvidenceClock } from "./BrokerConnectionEvidence";
import { BrokerButton } from "./BrokerControls";
import { BrokerTopicMenu } from "./BrokerTopicMenu";
interface Row {key:string;label:string;level:number;parent?:string;branch?:string;expanded?:boolean;selected?:boolean;target?:BrokerTopicRef;onSelect?():void;onToggle?():void;status?:string;evidence?:BrokerExplorerBranch<unknown>;}
const HEIGHT=32;
export function BrokerResourceTree({workspace,onNamespaceSelect,onTopicSelect,namespaceActive=false}:{workspace:UseBrokerWorkspaceResult;namespaceActive?:boolean;onNamespaceSelect?():void;onTopicSelect?():void}) {
 const now=useEvidenceClock();
 const {explorer:e,connection}=workspace;const rows:Row[]=[];
 const parentNavigation=(branch:BrokerExplorerBranch<unknown>,owner:string,level:number,parent?:string)=>{
   const window=branch.parentWindow;if(!window)return;
   if(window.offset>0)rows.push({key:`previous-parent:${owner}`,label:`Previous resources (${window.offset} of ${window.total})`,level,parent,branch:owner,onSelect:()=>e.pageParent(owner,Math.max(0,window.offset-window.limit))});
   if(window.offset+window.limit<window.total)rows.push({key:`more-parent:${owner}`,label:`Load more resources (${Math.min(window.offset+window.limit,window.total)} of ${window.total}; local window)`,level,parent,branch:owner,onSelect:()=>e.pageParent(owner,window.offset+window.limit)});
 };
 const [details,setDetails]=useState<{label:string;owner:string;branch:BrokerExplorerBranch<unknown>}|null>(null);
 const statusLabel=(branch:BrokerExplorerBranch<unknown>)=>resourceEvidence(branch,now).label;
 for(const tenant of e.tenants.envelope?.data??[]){const t=JSON.stringify(["tenant",tenant.name]);const expanded=e.ui.expandedTenants.includes(tenant.name);const owner=e.namespaceKey(tenant.name);
  rows.push({key:t,label:tenant.name,level:1,expanded,branch:expanded?owner:"tenants",evidence:expanded?e.namespaceBranch(tenant.name):undefined,onToggle:()=>e.toggleTenant(tenant.name)});
  if(!expanded)continue;const namespaces=e.namespaceBranch(tenant.name);
  for(const ns of namespaces.envelope?.data??[]){const key=JSON.stringify(["namespace",tenant.name,ns.name]);const open=e.ui.expandedNamespaces.some(v=>v[0]===tenant.name&&v[1]===ns.name);const domain=e.domain(tenant.name,ns.name);const topicsOwner=e.topicKey(tenant.name,ns.name,domain);const branch=e.topicBranch(tenant.name,ns.name,domain);
   rows.push({key,label:ns.name,level:2,parent:t,expanded:open,selected:(namespaceActive||!workspace.activeTopic)&&e.ui.selectedNamespace?.[0]===tenant.name&&e.ui.selectedNamespace?.[1]===ns.name,branch:open?topicsOwner:owner,evidence:open?branch:undefined,onSelect:()=>{e.selectNamespace(tenant.name,ns.name);onNamespaceSelect?.();},onToggle:()=>e.toggleNamespace(tenant.name,ns.name)});
   if(!open)continue;
   const pages=e.topicPages(tenant.name,ns.name,domain);const unique=new Set<string>();
   for(const page of pages)for(const topic of page.envelope?.data?.items??[]){if(unique.has(topic.fullName))continue;unique.add(topic.fullName);const ref=connection?parseBrokerFullTopicName(connection,topic.fullName):null;if(!ref)continue;const topicId=brokerTargetKey(ref);const expandedTopic=e.ui.expandedTopics.includes(topic.fullName);
    rows.push({key:topicId,label:topic.shortName,level:3,parent:key,branch:topicsOwner,expanded:expandedTopic,selected:!namespaceActive&&workspace.activeTopicKey===topicId,target:ref,onSelect:()=>{workspace.openTopic(ref);onTopicSelect?.();},onToggle:()=>e.toggleTopic(topic.fullName)});
    if(!expandedTopic)continue;const snapshot=workspace.activeTopicKey===topicId?workspace.inspector.detail:workspace.runtime.getTopic<BrokerTopicRuntimeSnapshot>(ref)?.detail;
    if(!snapshot)rows.push({key:`unmeasured:${topicId}`,label:"Subscriptions: Not measured — open this topic",level:4,parent:topicId,branch:topicsOwner,status:"notMeasured",onSelect:()=>workspace.openTopic(ref)});
    else if(snapshot.stats.subscriptions.length===0)rows.push({key:`empty-subscriptions:${topicId}`,label:"Subscriptions: Empty (observed)",level:4,parent:topicId,branch:topicsOwner,status:"empty"});
    else for(const [i,sub]of snapshot.stats.subscriptions.entries())rows.push({key:JSON.stringify([topicId,"subscription",sub.name,i]),label:sub.name,level:4,parent:topicId,branch:topicsOwner,onSelect:()=>{workspace.openTopic(ref);workspace.setSection("subscriptions");}});
   }
   const data=branch.envelope?.data;const q=e.query(tenant.name,ns.name,domain);
   if(data && q.offset>0)rows.push({key:`previous:${topicsOwner}`,label:"Previous topic page",level:3,parent:key,branch:topicsOwner,onSelect:()=>e.previousPage(tenant.name,ns.name,domain)});
   if(data && data.offset+data.items.length<data.total)rows.push({key:`more:${topicsOwner}`,label:`Load more topics (${Math.min(data.offset+data.limit,data.total)} of ${data.total})`,level:3,parent:key,branch:topicsOwner,onSelect:()=>e.loadMore(tenant.name,ns.name,domain)});
  }
  parentNavigation(namespaces,owner,2,t);
 }
 parentNavigation(e.tenants,"tenants",1);
 const host=useRef<HTMLDivElement>(null);const elements=useRef(new Map<string,HTMLDivElement>());const [focus,setFocus]=useState<string|null>(null);
 const focusOwned=useRef(false);
 const focusAnchor=useRef<{key:string;parent?:string;index:number}|null>(null);
 const pendingFocus=useRef<string|null>(null);
 const [menu,setMenu]=useState<{target:BrokerTopicRef;x:number;y:number;trigger:HTMLElement}|null>(null);
 const closeMenu=useCallback(()=>setMenu(current=>{current?.trigger.focus();return null;}),[]);
 const virtual=useVirtualizer({count:rows.length,getItemKey:index=>rows[index].key,getScrollElement:()=>host.current,estimateSize:()=>HEIGHT,overscan:5,initialRect:{width:280,height:400},initialOffset:e.ui.scrollTop,
   observeElementRect:(instance,callback)=>observeElementRect(instance,rect=>callback(rect.height>0?rect:{width:280,height:400}))});
 // When a smaller result clamps the scroll range, keep a complete row at
 // the leading edge instead of leaving a clipped ancestor. Ordinary scrolling
 // and width changes preserve their exact position.
 const previousRowCount=useRef(rows.length);
 useLayoutEffect(()=>{
   const shrinking=rows.length<previousRowCount.current;previousRowCount.current=rows.length;
   const element=host.current;if(!element||!shrinking)return;
   const maximum=Math.max(0,virtual.getTotalSize()-element.clientHeight);
   const aligned=Math.floor(Math.min(element.scrollTop,maximum)/HEIGHT)*HEIGHT;
   if(element.scrollTop!==aligned){element.scrollTop=aligned;e.setScrollTop(aligned);}
 },[rows.length,virtual,e.setScrollTop]);
 const items=virtual.getVirtualItems();const visibleBranches=["tenants",...items.flatMap(item=>rows[item.index].branch?[rows[item.index].branch!]:[])];const visibleSignature=JSON.stringify(visibleBranches);
 const rowSignature=JSON.stringify(rows.map(row=>row.key));
 const virtualSignature=JSON.stringify(items.map(item=>item.key));
 useEffect(()=>{
   const cancel=()=>{focusOwned.current=false;pendingFocus.current=null;};
   const focusIn=(event:FocusEvent)=>{if(event.target instanceof Node&&host.current?.contains(event.target))focusOwned.current=true;else cancel();};
   const focusOut=(event:FocusEvent)=>{
     if(!(event.target instanceof Node)||!host.current?.contains(event.target))return;
     if(event.relatedTarget instanceof Node&&!host.current.contains(event.relatedTarget)){cancel();return;}
     const target=event.target;
     queueMicrotask(()=>{if(target.isConnected&&!host.current?.contains(document.activeElement))cancel();});
   };
   const pointer=(event:PointerEvent)=>{if(event.target instanceof Node&&!host.current?.contains(event.target))cancel();};
   const key=(event:KeyboardEvent)=>{if(event.key==="Tab")cancel();};
   document.addEventListener("focusin",focusIn);document.addEventListener("focusout",focusOut);
   document.addEventListener("pointerdown",pointer);document.addEventListener("keydown",key);window.addEventListener("blur",cancel);
   return()=>{document.removeEventListener("focusin",focusIn);document.removeEventListener("focusout",focusOut);document.removeEventListener("pointerdown",pointer);document.removeEventListener("keydown",key);window.removeEventListener("blur",cancel);};
 },[]);
 // Recover only a removed logical row. Ordinary virtual scrolling must not
 // jump back to an offscreen but still-present focused row. User focus/pointer
 // movement outside cancels recovery before any asynchronous mount/reply.
 useLayoutEffect(()=>{
   const anchor=focusAnchor.current;
   if(!focusOwned.current||!anchor||host.current?.contains(document.activeElement))return;
   if(!pendingFocus.current&&rows.some(row=>row.key===anchor.key))return;
   let index=pendingFocus.current?rows.findIndex(row=>row.key===pendingFocus.current):-1;
   if(index<0){index=anchor.parent?rows.findIndex(row=>row.key===anchor.parent):-1;if(index<0)index=Math.min(anchor.index,rows.length-1);}
   const row=rows[index];if(!row)return;
   pendingFocus.current=row.key;
   const element=elements.current.get(row.key);
   if(element?.isConnected){pendingFocus.current=null;element.focus({preventScroll:true});}
   else {
     const frame=window.requestAnimationFrame(()=>{if(focusOwned.current&&pendingFocus.current===row.key&&host.current?.isConnected)virtual.scrollToIndex(index,{align:"auto"});});
     return()=>window.cancelAnimationFrame(frame);
   }
 },[rowSignature,virtualSignature,virtual]);
 useEffect(()=>{e.setVisibleBranches(visibleBranches);return()=>e.setVisibleBranches([]);},[visibleSignature,e.setVisibleBranches]);
 const restoredIdentity=useRef<string|null>(null);
 useLayoutEffect(()=>{if(host.current&&e.tenants.envelope?.data&&restoredIdentity.current!==workspace.connectionKey){host.current.scrollTop=e.ui.scrollTop;restoredIdentity.current=workspace.connectionKey;}},[workspace.connectionKey,!!e.tenants.envelope?.data]);
 const focused=focus&&rows.some(row=>row.key===focus)?focus:rows[0]?.key;
 const moveFocus=(index:number)=>{const row=rows[index];if(!row)return;setFocus(row.key);virtual.scrollToIndex(index);window.requestAnimationFrame(()=>elements.current.get(row.key)?.focus());};
 return <>{e.tenants.state!=="ready"&&<div className="broker-root-state"><span>{statusLabel(e.tenants)}</span><button type="button" aria-label="Details for resources" onClick={()=>setDetails({label:"Resources",owner:"tenants",branch:e.tenants})}><Info size={14}/>Details</button></div>}<div ref={host} role="tree" aria-label="Broker resources" className="broker-resource-tree" data-broker-tree-count={rows.length} onScroll={event=>e.setScrollTop(event.currentTarget.scrollTop)}>
 <div style={{height:virtual.getTotalSize(),position:"relative"}}>
 {items.map(item=>{const row=rows[item.index];return <div key={row.key} ref={el=>{if(el)elements.current.set(row.key,el);else elements.current.delete(row.key);}} role="treeitem" aria-label={row.label} aria-level={row.level} aria-expanded={row.expanded} aria-selected={!!row.selected} tabIndex={focused===row.key?0:-1} className="broker-tree-row" data-state={row.status} data-broker-tree-key={row.key} data-broker-topic-name={row.target?.fullName} style={{position:"absolute",top:item.start,height:HEIGHT,width:"100%",paddingLeft:8+(row.level-1)*16}}
  onFocus={()=>{focusOwned.current=true;focusAnchor.current={key:row.key,parent:row.parent,index:item.index};setFocus(row.key);}} onClick={()=>row.onSelect?.()} onKeyDown={event=>{
   if(event.target!==event.currentTarget)return;
   if(event.key==="ArrowDown"){event.preventDefault();moveFocus(Math.min(rows.length-1,item.index+1));}if(event.key==="ArrowUp"){event.preventDefault();moveFocus(Math.max(0,item.index-1));}if(event.key==="Home"){event.preventDefault();moveFocus(0);}if(event.key==="End"){event.preventDefault();moveFocus(rows.length-1);}
   if(event.key==="ArrowRight"&&row.onToggle){event.preventDefault();if(!row.expanded)row.onToggle();else moveFocus(Math.min(rows.length-1,item.index+1));}
   if(event.key==="ArrowLeft"){event.preventDefault();if(row.expanded)row.onToggle?.();else if(row.parent)moveFocus(rows.findIndex(r=>r.key===row.parent));}
   if(event.key==="Enter"||event.key===" "){event.preventDefault();row.onSelect?.();}
   if((event.key==="F10"&&event.shiftKey||event.key==="ContextMenu")&&row.target){event.preventDefault();const r=event.currentTarget.getBoundingClientRect();setMenu({target:row.target,x:r.left,y:r.bottom,trigger:event.currentTarget});}
  }} onContextMenu={event=>{if(row.target){event.preventDefault();setMenu({target:row.target,x:event.clientX,y:event.clientY,trigger:event.currentTarget});}}} title={row.target?.fullName??row.label}>
  {row.onToggle?<button aria-label={`${row.expanded?"Collapse":"Expand"} ${row.label}`} tabIndex={-1} onClick={event=>{event.stopPropagation();setFocus(row.key);row.onToggle?.();}}>{row.expanded?<ChevronDown size={12}/>:<ChevronRight size={12}/>}</button>:<span className="broker-tree-spacer"/>}
  {row.status?<RefreshCw size={12}/>:row.level===1?<Folder size={13}/>:row.level===2?<Layers size={13}/>:<Radio size={12}/>}
  <span className="broker-tree-label">{row.label}</span>{row.evidence&&(row.evidence.state!=="ready"||resourceEvidence(row.evidence,now).saved)&&<button type="button" className="broker-resource-state" aria-label={`Details for ${row.label}`} title={statusLabel(row.evidence)} onClick={event=>{event.stopPropagation();setDetails({label:row.label,owner:row.branch!,branch:row.evidence!});}}><span>{statusLabel(row.evidence)}</span><Info size={13}/></button>}{row.target&&!row.target.persistent&&<small>NP</small>}
 </div>;})}
 </div></div>{details&&<Dialog open onOpenChange={open=>{if(!open)setDetails(null);}}><DialogContent aria-label={`${details.label} resource details`} className="broker-detail-dialog" onClose={()=>setDetails(null)}><header><h2>{details.label}</h2><BrokerButton onClick={()=>setDetails(null)}>Close</BrokerButton></header><p className="broker-resource-summary">{statusLabel(details.branch)}</p>{details.branch.error&&<p>{details.branch.error}</p>}{details.branch.activityNotice&&<p>{details.branch.activityNotice}</p>}<dl><dt>Source</dt><dd>{details.branch.envelope?.source??"Not observed"}</dd><dt>Observed</dt><dd>{details.branch.envelope?.observedAt??"Not observed"}</dd></dl><BrokerButton onClick={()=>{e.refresh(details.owner);setDetails(null);}}>Retry resource</BrokerButton><details><summary>Raw resource evidence</summary><pre>{JSON.stringify(details.branch,null,2)}</pre></details></DialogContent></Dialog>}{menu&&<BrokerTopicMenu workspace={workspace} target={menu.target} position={menu} onClose={closeMenu}/>}</>;
}
