import type { BrokerConnection, CapabilitySnapshot, Page, ResultEnvelope, TopicSummary } from "@penguin/broker-contracts";
import type { UseBrokerWorkspaceResult } from "@/hooks/useBrokerWorkspace";
import { useBrokerWorkspace } from "@/hooks/useBrokerWorkspace";
import type { DataTableState } from "@/components/ui/data-table-types";
import { BrokerExplorer } from "./workspace/BrokerExplorer";
export interface TopicFetchResult { state: DataTableState; error?: string; }
export function deriveTopicResult(envelope:ResultEnvelope<Page<TopicSummary>>):TopicFetchResult {
 if(!envelope.data)return {state:"error",error:envelope.error?.message};
 if(envelope.warnings.length)return {state:"stale",error:envelope.warnings.join(" ")};
 return {state:envelope.data.items.length?"ready":"empty"};
}
export interface BrokerTopicsTabProps {
 workspace?:UseBrokerWorkspaceResult; connectionId:string|null;environmentConnection?:BrokerConnection|null;
 capabilities?:CapabilitySnapshot|null;environmentFingerprint?:string|null;topicListAutoRefreshMs?:number;
}
/** Integration entry only. Production supplies the single workspace owner.
 * Standalone observation harnesses retain one equivalent workspace owner. */
export function BrokerTopicsTab(props:BrokerTopicsTabProps) {
 return props.workspace?<BrokerExplorer workspace={props.workspace} diagnosticConnection={props.environmentConnection} diagnosticFingerprint={props.environmentFingerprint}/>:<StandaloneExplorer {...props}/>;
}
function StandaloneExplorer(props:BrokerTopicsTabProps) {
 const connection=props.connectionId?{...props.environmentConnection,id:props.connectionId,configVersion:props.environmentConnection?.configVersion??1,environmentFingerprint:props.environmentFingerprint??props.environmentConnection?.environmentFingerprint??"standalone-observation",capabilities:props.capabilities??props.environmentConnection?.capabilities??null} as BrokerConnection:null;
 const workspace=useBrokerWorkspace({connections:connection?[connection]:[],activeId:props.connectionId,state:"ready",setActive:()=>{},save:async()=>{throw new Error("Observation harness has no connection writer.");},remove:async()=>{},test:async()=>{throw new Error("Observation harness has no connection tester.");}}, {initialDestination:"explorer",explorerAutoRefreshMs:props.topicListAutoRefreshMs,persist:false});
 return <BrokerExplorer workspace={workspace} diagnosticConnection={props.environmentConnection} diagnosticFingerprint={props.environmentFingerprint}/>;
}
