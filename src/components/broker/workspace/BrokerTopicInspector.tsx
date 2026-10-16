import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { BrokerConnection } from "@penguin/broker-contracts";
import type { UseBrokerWorkspaceResult } from "@/hooks/useBrokerWorkspace";
import { BROKER_INSPECTOR_SECTIONS, type TopicInspectorSection } from "@/lib/broker-workspace";
import { PHASE_D_DIAGNOSTIC_EXPORT_VERSION } from "@/lib/broker-diagnostics";
import { BrokerButton as Button } from "./BrokerControls";
import { StatsSection, AnomaliesSection, IndeterminateSection, InternalStatsSection } from "../TopicDetailPanel";
import { ProducersSection, PartitionsSection, SchemaSection, PoliciesSection } from "../TopicObserveSections";
import { SubscriptionTable } from "../SubscriptionTable";
import { ConsumerTable } from "../ConsumerTable";
import { BrokerTopicMetrics } from "./BrokerTopicMetrics";
import { BrokerMessageAvailability } from "./BrokerMessageAvailability";
import { BrokerTopicDiagnostic } from "./BrokerTopicDiagnostic";

const labels:Record<TopicInspectorSection,string>={overview:"Overview",messages:"Messages",subscriptions:"Subscriptions",consumers:"Consumers",metrics:"Metrics",configuration:"Configuration"};
export function BrokerTopicInspector({workspace,environmentConnection=workspace.connection,environmentFingerprint=workspace.connection?.environmentFingerprint??null}:{workspace:UseBrokerWorkspaceResult;environmentConnection?:BrokerConnection|null;environmentFingerprint?:string|null}) {
  const panelId=useId(),scroll=useRef<HTMLDivElement>(null),tabs=useRef<Partial<Record<TopicInspectorSection,HTMLButtonElement|null>>>({});
  const [rawOpen,setRawOpen]=useState(false);
  const [versionInput,setVersionInput]=useState(workspace.schemaVersion??""),[versionError,setVersionError]=useState<string|null>(null);
  const {activeTopic:target,section,inspector:observation}=workspace;
  const detail=observation.state==="loading"?null:observation.detail;
  useLayoutEffect(()=>{if(scroll.current)scroll.current.scrollTop=workspace.activeTab?.scrollTop??0;},[workspace.activeTopicKey]);
  useEffect(()=>{setVersionInput(workspace.schemaVersion??"");setVersionError(null);setRawOpen(false);},[workspace.activeTopicKey,workspace.schemaVersion]);
  if(!target)return <div className="broker-explorer-empty" role="status">Select a tenant and namespace, then open a topic to inspect its actual observations.</div>;
  const observedDate=observation.lastObservedAt?new Date(observation.lastObservedAt):null;
  const observedLabel=observedDate&&Number.isFinite(observedDate.getTime())?observedDate.toLocaleString():observation.lastObservedAt??"Not observed";
  const select=(value:TopicInspectorSection)=>{workspace.setSection(value);tabs.current[value]?.focus();};
  return <div ref={scroll} id={workspace.inspectorId} role="tabpanel" aria-label={target.fullName} data-broker-inspector-topic={target.fullName} className="broker-topic-inspector" onScroll={event=>workspace.setScrollTop(event.currentTarget.scrollTop)}>
    <header className="broker-inspector-frame">
      <div className="broker-inspector-breadcrumb" title={target.fullName}>{target.tenant} / {target.namespace} / <strong>{target.shortName}</strong></div>
      <details className="broker-inspector-observation"><summary>Observation details · {observation.state}</summary><div className="broker-inspector-provenance"><span>{target.persistent?"persistent":"non-persistent"}</span><span>Source: {observation.lastSource??"Not observed"}</span><time dateTime={observation.lastObservedAt} title={observation.lastObservedAt}>Observed: {observedLabel}</time><span>{observation.state} · {observation.envelope ? `${observation.envelope.freshnessMs} ms reported freshness` : "Freshness not observed"}</span></div></details>
      <div className="broker-inspector-context-actions">{section!=="messages"&&<Button size="sm" variant="default" onClick={()=>workspace.openPlayground(target)}>Open in Playground</Button>}<Button size="sm" variant="outline" onClick={observation.refresh}>Refresh</Button><Button size="sm" variant="outline" aria-pressed={workspace.inspectorPaused} onClick={()=>workspace.setInspectorPaused(value=>!value)}>{workspace.inspectorPaused?"Resume auto-refresh":"Pause auto-refresh"}</Button>
        <details className="broker-inspector-extra"><summary>Topic actions</summary><div className="broker-inspector-secondary-actions">
        <BrokerTopicDiagnostic workspace={workspace} environmentConnection={environmentConnection} environmentFingerprint={environmentFingerprint}/>
        <Button size="sm" variant="outline" disabled={!observation.envelope?.data} onClick={()=>{if(observation.envelope)workspace.captureDiagnostic(target,observation.envelope,PHASE_D_DIAGNOSTIC_EXPORT_VERSION);}}>Open in Diagnostics</Button>
        <Button size="sm" variant="ghost" onClick={()=>workspace.toggleFavorite(target)}>{workspace.favorites.some(row=>row.fullName===target.fullName&&row.connectionId===target.connectionId)?"Remove favorite":"Favorite"}</Button>
        <Button size="sm" variant="ghost" onClick={()=>void navigator.clipboard?.writeText(target.fullName)}>Copy topic name</Button>
        </div></details>
      </div>
      {(observation.paused||observation.activityPaused||observation.refreshing)&&<div role="status" data-testid="topic-refresh-status">{observation.activityPaused?"Auto-refresh is paused because the app is hidden or offline; showing the last observed topic snapshot.":observation.paused?"Auto-refresh is paused; showing the last observed topic snapshot.":"Refreshing; showing the last observed topic snapshot until the response arrives."}</div>}
      {observation.errorMessage&&<div role="alert">{observation.errorMessage}</div>}
      {observation.warnings.length>0&&<ul role="status" className="broker-inspector-warnings">{observation.warnings.map((warning,index)=><li key={`${warning}-${index}`}>{warning}</li>)}</ul>}
    </header>
    <div role="tablist" aria-label="Topic inspector sections" className="broker-inspector-sections">{BROKER_INSPECTOR_SECTIONS.map(value=><button type="button" key={value} ref={element=>{tabs.current[value]=element;}} role="tab" id={`${panelId}-tab-${value}`} aria-controls={`${panelId}-section`} aria-selected={section===value} tabIndex={section===value?0:-1} onClick={()=>workspace.setSection(value)} onKeyDown={event=>{let next:TopicInspectorSection|undefined;const index=BROKER_INSPECTOR_SECTIONS.indexOf(value);if(event.key==="ArrowRight")next=BROKER_INSPECTOR_SECTIONS[(index+1)%6];if(event.key==="ArrowLeft")next=BROKER_INSPECTOR_SECTIONS[(index+5)%6];if(event.key==="Home")next="overview";if(event.key==="End")next="configuration";if(next){event.preventDefault();select(next);}}}>{labels[value]}</button>)}</div>
    <div id={`${panelId}-section`} role="tabpanel" aria-labelledby={`${panelId}-tab-${section}`} className="broker-inspector-section">
      {section==="messages"?<BrokerMessageAvailability onPlayground={()=>workspace.openPlayground(target)} onSubscriptions={()=>workspace.setSection("subscriptions")}/>:!detail?<div role="status">{observation.activityPaused?"Auto-refresh is paused; no topic snapshot is available yet.":observation.state==="loading"?"Loading topic detail…":"No topic observation is available."}</div>:<>
        {section==="overview"&&<><StatsSection detail={detail}/><AnomaliesSection anomalies={detail.anomalies}/><IndeterminateSection checks={detail.indeterminate}/>
          <details key={`${workspace.activeTopicKey}-producers`}><summary>Producer detail</summary><ProducersSection detail={detail}/></details>
          <details key={`${workspace.activeTopicKey}-partitions`} onToggle={event=>{if(event.currentTarget.open&&!workspace.partitionsOpen)workspace.setPartitionsOpen(true);}}><summary>Partition detail</summary><PartitionsSection detail={detail} partitionsOpen={workspace.partitionsOpen} onOpenPartitions={()=>workspace.setPartitionsOpen(true)}/></details>
          <details key={`${workspace.activeTopicKey}-cursors`}><summary>Ledger and cursors detail</summary><InternalStatsSection detail={detail}/></details></>}
        {section==="subscriptions"&&<><h2>Subscriptions</h2><SubscriptionTable showHeader={false} subscriptions={detail.stats.subscriptions} scope={detail.stats.statsRequestScope} state={detail.stats.subscriptions.length?"ready":"empty"} onRefresh={observation.refresh}/></>}
        {section==="consumers"&&<><h2>Consumers</h2><p>Subscription-scoped observations from this Topic stats snapshot; no global consumer list was requested.</p>{detail.stats.subscriptions.length===0?<div role="status">No subscriptions reported; consumer coverage is limited to reported subscriptions.</div>:detail.stats.subscriptions.map((subscription,index)=><section key={`${subscription.name}-${index}`} aria-label={`Consumers for subscription ${subscription.name}`}><h3>Subscription: {subscription.name}</h3><ConsumerTable consumers={subscription.consumers} scope={detail.stats.statsRequestScope}/></section>)}</>}
        {section==="metrics"&&<BrokerTopicMetrics detail={detail} samples={observation.samples}/>}
        {section==="configuration"&&<><h2>Configuration · read-only observations</h2><form className="broker-schema-version" onSubmit={event=>{event.preventDefault();if(!/^\d+$/.test(versionInput)||versionInput.length>128){setVersionError("Enter a nonnegative decimal string (up to 128 digits).");return;}setVersionError(null);workspace.setSchemaVersion(versionInput);}}><label htmlFor={`${panelId}-version`}>Specific schema version</label><input id={`${panelId}-version`} value={versionInput} inputMode="numeric" onChange={event=>setVersionInput(event.target.value)} autoComplete="off"/><Button size="sm" variant="outline" type="submit">Observe version</Button></form>{versionError&&<p role="alert">{versionError}</p>}<p>Explicit version lookup only. Version enumeration is not observed; comparison is local.</p><SchemaSection detail={detail}/><PoliciesSection detail={detail}/></>}
      </>}
    </div>
    {observation.envelope&&<details className="broker-inspector-raw" onToggle={event=>setRawOpen(event.currentTarget.open)}><summary>Raw observation evidence</summary><p>Captured local evidence · {target.connectionId} · configuration {target.configVersion} · {target.environmentFingerprint}. Native export uses the restricted redacted preview.</p>{rawOpen&&<pre>{JSON.stringify(observation.envelope,null,2)}</pre>}</details>}
  </div>;
}
