import { useEffect, useRef, useState } from "react";
import type { UseBrokerWorkspaceResult } from "@/hooks/useBrokerWorkspace";
import { brokerTargetKey, type BrokerTopicRef } from "@/lib/broker-workspace";
export interface BrokerTopicMenuProps { workspace: UseBrokerWorkspaceResult; target: BrokerTopicRef; position: {x:number;y:number}; onClose():void; }
export function BrokerTopicMenu({workspace,target,position,onClose}:BrokerTopicMenuProps) {
  const ref=useRef<HTMLDivElement>(null);const [error,setError]=useState<string|null>(null);
  const key=brokerTargetKey(target);const favorite=workspace.favorites.some(t=>brokerTargetKey(t)===key);
  const isOpen=workspace.tabs.some(tab=>brokerTargetKey(tab.target)===key);
  const actions=[
    {label:"Copy full topic name",run:async()=>{await navigator.clipboard.writeText(target.fullName);}},
    {label:favorite?"Remove favorite":"Add favorite",run:()=>workspace.toggleFavorite(target)},
    {label:"Open in Playground",run:()=>workspace.openPlayground(target)},
    ...(!isOpen?[{label:"Open topic",run:()=>workspace.openTopic(target)}]:[]),
    ...(isOpen?[{label:"Close topic",run:()=>workspace.closeTabs("current",key)}]:[]),
    ...(isOpen&&workspace.tabs.length>1?[
      {label:"Close other topics",run:()=>workspace.closeTabs("others",key)},
      {label:"Close all topics",run:()=>workspace.closeTabs("all")},
    ]:[]),
  ];
  useEffect(()=>{ref.current?.querySelector<HTMLButtonElement>('button')?.focus();const dismiss=(event:PointerEvent)=>{if(event.target instanceof Node&&!ref.current?.contains(event.target))onClose();};window.addEventListener("pointerdown",dismiss);return()=>window.removeEventListener("pointerdown",dismiss);},[onClose]);
  return <div ref={ref} role="menu" aria-label={`Topic actions for ${target.fullName}`} className="broker-topic-menu" style={{left:Math.max(8,Math.min(position.x,window.innerWidth-220)),top:Math.max(8,Math.min(position.y,window.innerHeight-240))}}
    onKeyDown={event=>{const items=Array.from(ref.current?.querySelectorAll<HTMLButtonElement>('button')??[]);const i=items.indexOf(document.activeElement as HTMLButtonElement);let next:number|null=null;
      if(event.key==="Escape"){event.preventDefault();event.stopPropagation();onClose();return;}
      if(event.key==="ArrowDown")next=(i+1)%items.length;if(event.key==="ArrowUp")next=(i+items.length-1)%items.length;if(event.key==="Home")next=0;if(event.key==="End")next=items.length-1;
      if(next!==null){event.preventDefault();items[next]?.focus();}
      if(event.key==="Tab")onClose();
    }}>
    {actions.map(action=><button role="menuitem" key={action.label} onClick={()=>{void Promise.resolve().then(action.run).then(onClose).catch(e=>setError(e instanceof Error?e.message:String(e)));}}>{action.label}</button>)}
    {error&&<p role="alert">{error}</p>}
  </div>;
}
