import { useEffect } from "react";
import { RefreshCw, ArrowUpRight, Layers } from "lucide-react";
import type { BrokerConnection } from "@penguin/broker-contracts";
import { useBrokerOverview } from "@/hooks/useBrokerOverview";
import { parseBrokerFullTopicName, type BrokerTopicRef } from "@/lib/broker-workspace";
import { AnomalyPanel } from "../AnomalyPanel";
import { EvidenceTime, evidenceAge, useEvidenceClock } from "./BrokerConnectionEvidence";
import { BrokerButton } from "./BrokerControls";
import { BrokerEmptyState } from "./BrokerEmptyState";
import { RawEvidence } from "./BrokerRawEvidence";
export interface BrokerDashboardProps {
 connectionId:string|null; configVersion?:number; environmentFingerprint?:string|null; connection?:BrokerConnection|null;
 onOpenTopic?:(target:BrokerTopicRef)=>void; onConnections?:()=>void; onDiagnostics?:()=>void; onExplorer?:()=>void;
}
export function BrokerDashboard({connectionId,configVersion,environmentFingerprint,connection,onOpenTopic,onConnections,onDiagnostics,onExplorer}:BrokerDashboardProps) {
 const {report,envelope,state,errorMessage,warnings,refresh}=useBrokerOverview(connectionId,{configVersion,environmentFingerprint});
 const now=useEvidenceClock();
 useEffect(()=>{window.addEventListener("broker:refresh",refresh);return()=>window.removeEventListener("broker:refresh",refresh);},[refresh]);
 if(!connectionId)return <div className="broker-dashboard broker-evidence-page"><header className="broker-page-heading"><h1>Dashboard</h1></header><BrokerEmptyState title="Choose a connection" actions={onConnections&&<BrokerButton onClick={onConnections}>Open Connections</BrokerButton>}><p role="status">No active connection. Choose a saved connection to observe its default namespace.</p></BrokerEmptyState></div>;
 const at=envelope?Date.parse(envelope.observedAt):null;
 const age=evidenceAge(at,now),freshness=envelope?.cacheObservation?.freshness;
 const skew=freshness==="skewed"||age==="Skew";
 const cacheUnknown=envelope?.source==="cache"&&!freshness;
 const old=age==="Stale"||freshness==="stale"||cacheUnknown;
 const partial=Boolean(report&&(report.truncated||report.topicsUnavailable>0||report.indeterminate.length>0))||state==="partial";
 const uncertain=old||skew||age==="Not measured"||partial||state==="stale"||state==="loading";
 const label=skew?"Clock skew":cacheUnknown?"Cache freshness unknown":old?"Needs refresh":state==="loading"?"Updating observation":age==="Not measured"?"Time not observed":partial||state==="stale"?"Partial observation":"Observed";
 const empty=report?.topicsTotal===0&&report.topicsSampled===0;
 const failure=envelope?.error?`${envelope.error.code}: ${envelope.error.message}`:errorMessage;
 const notes=envelope?.warnings??warnings;
 const openTopic=onOpenTopic&&connection?(topic:string)=>{
  const fullName=/^(persistent|non-persistent):\/\//.test(topic)?topic:`persistent://${report?.tenant}/${report?.namespace}/${topic}`;
  const target=parseBrokerFullTopicName(connection,fullName);
  return target&&report&&target.tenant===report.tenant&&target.namespace===report.namespace?()=>onOpenTopic(target):undefined;
 }:undefined;
 return <div className="broker-dashboard broker-evidence-page">
  <header className="broker-page-heading"><div><p>Default namespace</p><h1>Dashboard</h1></div><div className="broker-page-actions"><BrokerButton onClick={refresh} disabled={state==="loading"}><RefreshCw size={14}/>{state==="loading"?"Refreshing…":"Refresh"}</BrokerButton>{onExplorer&&(!report||report.topicsSampled>0)&&<BrokerButton onClick={onExplorer}><ArrowUpRight size={14}/>Browse resources</BrokerButton>}</div></header>
  <section aria-label="Namespace coverage" className="broker-coverage">
   <div className="broker-scope-title"><Layers size={18}/><div><span>{report?"Observed namespace":"Configured namespace"}</span><h2>{report?`${report.tenant}/${report.namespace}`:connection?`${connection.defaultTenant}/${connection.defaultNamespace}`:"Not observed"}</h2></div></div>
   <div className="broker-scope-observation"><strong>{envelope?label:"Not measured"}</strong><EvidenceTime at={at} now={now} compact/></div>
   {report?<p className="broker-sample-summary">{report.topicsTotal} topics reported · {report.topicsSampled} sampled{report.topicsUnavailable>0?` · ${report.topicsUnavailable} unavailable`:""}{partial?" · Partial coverage":""}</p>:<p className="broker-sample-summary">Topic count and sample coverage: Unavailable</p>}
  </section>
  {!report?<BrokerEmptyState title={state==="loading"?"Observing namespace…":envelope?.error?.code==="FORBIDDEN"?"Namespace access denied":state==="error"?"Namespace observation failed":"No namespace observation"} actions={onDiagnostics&&<BrokerButton onClick={onDiagnostics}>Open Diagnostics</BrokerButton>}><p role={state==="error"?"alert":"status"}>{failure??"The default namespace has not been measured yet."}</p></BrokerEmptyState>:report.topicsSampled===0?<BrokerEmptyState title={empty?(old||skew?"No topics in the saved observation":uncertain?"No topics in this observation":"No topics observed"):"No topic sample available"} actions={onExplorer&&<BrokerButton onClick={onExplorer}>Browse resources</BrokerButton>}><p>{empty?(uncertain?"Refresh to check the current namespace.":"The returned namespace observation contains no topics."):"The namespace reports topics, but their checks are unavailable."} No topic checks ran.{Boolean(report.anomalies.length||report.indeterminate.length)&&" Namespace findings are reported separately below."}</p></BrokerEmptyState>:null}
  {report&&(report.topicsSampled>0||report.anomalies.length>0||report.indeterminate.length>0)&&<section className="broker-dashboard-findings" aria-label="Namespace findings"><header><h2>Findings & checks</h2><span>{report.anomalies.length} findings · {report.indeterminate.length} unevaluated</span></header><AnomalyPanel compact anomalies={report.anomalies} indeterminate={report.indeterminate} topicsSampled={report.topicsSampled} topicsTotal={report.topicsTotal} topicsUnavailable={report.topicsUnavailable} truncated={report.truncated} state={uncertain?"stale":state} evidenceUncertain={uncertain} onRefresh={refresh} topicAction={openTopic}/></section>}
  {notes.length>0&&<details className="broker-observation-notes"><summary>Observation notes ({notes.length})</summary><ul>{notes.map((note,i)=><li key={i}>{note}</li>)}</ul></details>}
  <details className="broker-observation-details"><summary>Scope & observation details</summary><dl><dt>Source</dt><dd>{envelope?.source??"Not measured"}</dd><dt>Observed</dt><dd><EvidenceTime at={at} now={now}/></dd><dt>Reported freshness</dt><dd>{envelope?`${envelope.freshnessMs} ms`:"Not measured"}</dd><dt>Sampling</dt><dd>Default namespace only; at most 100 topics. {report?.truncated?"Partial namespace sample.":""} This is not a complete cluster inventory.</dd></dl><section aria-label="Cluster aggregate availability"><p>A complete cluster aggregate has not been observed. Subscriptions, consumers, backlog and traffic totals are unavailable.</p></section></details>
  {envelope&&<RawEvidence label="Namespace raw evidence" value={envelope}/>}
  <footer>{onConnections&&<BrokerButton variant="ghost" onClick={onConnections}>Manage connection</BrokerButton>}{onDiagnostics&&<BrokerButton variant="ghost" onClick={onDiagnostics}>Open Diagnostics</BrokerButton>}</footer>
 </div>;
}
