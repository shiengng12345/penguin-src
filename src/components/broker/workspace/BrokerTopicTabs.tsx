import { useCallback, useRef, useState } from "react";
import { MoreHorizontal, X } from "lucide-react";
import type { UseBrokerWorkspaceResult } from "@/hooks/useBrokerWorkspace";
import { brokerTargetKey, type BrokerTopicRef } from "@/lib/broker-workspace";
import { BrokerTopicMenu } from "./BrokerTopicMenu";
export function BrokerTopicTabs({workspace,onActivate,namespaceActive=false}:{workspace:UseBrokerWorkspaceResult;namespaceActive?:boolean;onActivate?():void}) {
 const refs=useRef(new Map<string,HTMLButtonElement>());const [menu,setMenu]=useState<{target:BrokerTopicRef;x:number;y:number;trigger:HTMLElement}|null>(null);
 const focusActive=useCallback(()=>window.requestAnimationFrame(()=>{const active=[...refs.current.values()].find(button=>button.getAttribute("aria-selected")==="true");(active??document.getElementById("broker-open-topic-trigger"))?.focus();}),[]);
 const closeTab=(key:string)=>{workspace.closeTabs("current",key);focusActive();};
 const closeMenu=useCallback(()=>setMenu(current=>{const trigger=current?.trigger;if(trigger?.isConnected)trigger.focus();window.requestAnimationFrame(()=>{if(!trigger?.isConnected){const active=[...refs.current.values()].find(button=>button.getAttribute("aria-selected")==="true");(active??document.getElementById("broker-open-topic-trigger"))?.focus();}});return null;}),[]);
 return <div className="broker-topic-tab-frame">
 <div role="tablist" aria-label="Open topics" className="broker-topic-tabs">
 {workspace.tabs.map(tab=>{const key=brokerTargetKey(tab.target);const active=workspace.activeTopicKey===key;return <div key={key} className="broker-topic-tab" data-active={active&&!namespaceActive} onContextMenu={event=>{event.preventDefault();setMenu({target:tab.target,x:event.clientX,y:event.clientY,trigger:refs.current.get(key)!});}}>
  <button ref={el=>{if(el)refs.current.set(key,el);else refs.current.delete(key);}} role="tab" aria-selected={active&&!namespaceActive} aria-label={tab.target.fullName} aria-controls={namespaceActive?undefined:workspace.inspectorId} tabIndex={active?0:-1}
   onClick={()=>{workspace.activateTab(key);onActivate?.();}} onAuxClick={e=>{if(e.button===1){e.preventDefault();closeTab(key);}}}
   onKeyDown={event=>{const i=workspace.tabs.findIndex(t=>brokerTargetKey(t.target)===key);const next=event.key==="ArrowRight"?(i+1)%workspace.tabs.length:event.key==="ArrowLeft"?(i+workspace.tabs.length-1)%workspace.tabs.length:event.key==="Home"?0:event.key==="End"?workspace.tabs.length-1:null;if(next!==null){event.preventDefault();const nextKey=brokerTargetKey(workspace.tabs[next].target);workspace.activateTab(nextKey);onActivate?.();refs.current.get(nextKey)?.focus();}}} title={tab.target.fullName}><span>{tab.target.shortName}</span><small>{tab.target.persistent?"P":"NP"}</small></button>
  <button aria-label={`Actions for ${tab.target.fullName}`} onClick={e=>{const r=e.currentTarget.getBoundingClientRect();setMenu({target:tab.target,x:r.left,y:r.bottom,trigger:e.currentTarget});}}><MoreHorizontal size={13}/></button>
  <button aria-label={`Close ${tab.target.fullName}`} onClick={()=>closeTab(key)}><X size={13}/></button>
 </div>;})}
 </div>{menu&&<BrokerTopicMenu workspace={workspace} target={menu.target} position={menu} onClose={closeMenu}/>}</div>;
}
