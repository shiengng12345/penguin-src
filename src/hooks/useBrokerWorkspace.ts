import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { BrokerConnection, ResultEnvelope, TopicDetail, TopicSummary } from "@penguin/broker-contracts";
import { getPersistedValue, setPersistedValue } from "@/lib/app-persistence";
import {
  BROKER_WORKSPACE_KEY, BrokerRuntimeCache, brokerTargetKey, clampBrokerExplorerWidth,
  parseBrokerTopicRef, parseBrokerWorkspace, reconcileBrokerWorkspace, serializeBrokerWorkspace,
  type BrokerDestination, type BrokerTopicRef, type BrokerWorkspaceMetadata, type TopicInspectorSection,
} from "@/lib/broker-workspace";
import type { UseBrokerConnectionsResult } from "./useBrokerConnections";
import { useBrokerExplorer } from "./useBrokerExplorer";
import { PHASE_D_DIAGNOSTIC_EXPORT_VERSION } from "@/lib/broker-diagnostics";
import { useTopicDetail } from "./useTopicDetail";

export interface BrokerTopicDiagnosticCapture {
  target: BrokerTopicRef;
  envelope: ResultEnvelope<TopicDetail>;
  exportVersion: typeof PHASE_D_DIAGNOSTIC_EXPORT_VERSION;
  connection: BrokerConnection;
  state: "ready" | "stale" | "partial" | "error";
}

/** A single BrokerPage owns connections and this workspace. Persisted state
 * contains only bounded UI metadata; runtime observations live in this ref. */
export function useBrokerWorkspace(connectionController: UseBrokerConnectionsResult, options: {initialDestination?: BrokerDestination; explorerAutoRefreshMs?: number; persist?: boolean} = {}) {
  const inspectorId=useId();
  const sendingTargets=useRef(new Set<string>());
  const protectSendTarget=useCallback((key:string,protect:boolean)=>{if(protect)sendingTargets.current.add(key);else sendingTargets.current.delete(key);},[]);
  const [metadata, setMetadata] = useState(() => ({...parseBrokerWorkspace(options.persist===false?null:getPersistedValue(BROKER_WORKSPACE_KEY)),...(options.initialDestination?{destination:options.initialDestination}:{})}));
  const runtime = useRef(new BrokerRuntimeCache()).current;
  // Presentation belongs to the workspace owner: retained tabs are not proof
  // that their Inspector is visible or eligible for reads. Never persisted.
  const [namespaceView, setNamespaceView] = useState(false);
  const showNamespace = useCallback(() => setNamespaceView(true), []);
  const [inspectorPaused, setInspectorPaused] = useState(false);
  const [partitionSelection,setPartitionSelection] = useState<{key:string;open:boolean}|null>(null);
  const [handoffEpoch,setHandoffEpoch]=useState(0);
  const [schemaSelection,setSchemaSelection]=useState<{key:string;version:string}|null>(null);
  const [diagnosticCapture,setDiagnosticCapture]=useState<BrokerTopicDiagnosticCapture|null>(null);
  const connection = connectionController.connections.find((row) => row.id === connectionController.activeId) ?? null;
  const connectionKey = connection ? JSON.stringify([connection.id, connection.configVersion, connection.environmentFingerprint]) : null;
  const scopedTabs = metadata.tabs.filter((tab) => tab.target.connectionId === connection?.id && tab.target.configVersion === connection?.configVersion && tab.target.environmentFingerprint === connection?.environmentFingerprint);
  const activeTab = scopedTabs.find((tab) => brokerTargetKey(tab.target) === metadata.activeTabKey) ?? scopedTabs[0] ?? null;
  const activeTopic = activeTab?.target ?? null;
  const activeTopicKey = activeTopic ? brokerTargetKey(activeTopic) : null;
  const partitionsOpen = partitionSelection?.key === activeTopicKey && partitionSelection.open;
  const setPartitionsOpen = useCallback((open:boolean)=>{if(activeTopicKey)setPartitionSelection({key:activeTopicKey,open});},[activeTopicKey]);
  const schemaVersion = schemaSelection?.key === activeTopicKey ? schemaSelection.version : undefined;
  const setSchemaVersion = useCallback((version:string) => {
    if (activeTopicKey && /^\d+$/.test(version) && version.length <= 128) setSchemaSelection({key:activeTopicKey,version});
  },[activeTopicKey]);
  const summary = useMemo<TopicSummary | null>(() => activeTopic ? { ...activeTopic, partitions: 0, partitionNames: [] } : null, [activeTopicKey]);
  const inspector = useTopicDetail(connection?.id, summary, connection?.capabilities, {
    enabled: metadata.destination === "explorer" && !namespaceView && !!activeTopic,
    configVersion: connection?.configVersion, environmentFingerprint: connection?.environmentFingerprint,
    paused: inspectorPaused, partitionsOpen, schemaVersion, runtimeCache: runtime, handoffEpoch,
  });

  const saveExplorer = useCallback((ui: import("@/lib/broker-workspace").BrokerExplorerUiState) => setMetadata(current => {
    const key=JSON.stringify(ui.identity);
    if(JSON.stringify(current.explorers.find(v=>JSON.stringify(v.identity)===key))===JSON.stringify(ui))return current;
    return {...current,explorers:[...current.explorers.filter(v=>JSON.stringify(v.identity)!==key).slice(-11),ui]};
  }),[]);
  const explorer=useBrokerExplorer(connection,runtime,{enabled:metadata.destination==="explorer",initialStates:metadata.explorers,onStateChange:saveExplorer,autoRefreshMs:options.explorerAutoRefreshMs});

  useEffect(() => { if(options.persist!==false)setPersistedValue(BROKER_WORKSPACE_KEY, serializeBrokerWorkspace(metadata)); }, [metadata,options.persist]);
  useEffect(() => {
    if (connectionController.state !== "ready" && connectionController.state !== "empty") return;
    setMetadata((current) => {
      const next = reconcileBrokerWorkspace(current, connectionController.connections);
      if (!connection && next.destination !== "connections") next.destination = "connections";
      return serializeBrokerWorkspace(next) === serializeBrokerWorkspace(current) ? current : next;
    });
  }, [connectionController.connections, connectionController.state, connectionKey]);
  useEffect(() => { runtime.prune(metadata.tabs.map((tab) => tab.target)); }, [metadata.tabs, runtime]);
  useEffect(() => { runtime.clearBranches(); }, [connectionKey, runtime]);
  useEffect(() => { setInspectorPaused(false); setPartitionsOpen(false); }, [activeTopicKey]);

  const accepts = useCallback((topic: BrokerTopicRef) => parseBrokerTopicRef(topic) !== null && !!connection
    && topic.connectionId === connection.id && topic.configVersion === connection.configVersion
    && topic.environmentFingerprint === connection.environmentFingerprint, [connectionKey]);
  const captureDiagnostic = useCallback((target: BrokerTopicRef, envelope: ResultEnvelope<TopicDetail>, exportVersion: typeof PHASE_D_DIAGNOSTIC_EXPORT_VERSION) => {
    if (!accepts(target) || brokerTargetKey(target) !== activeTopicKey || envelope !== inspector.envelope || !connection || !envelope.data || exportVersion !== PHASE_D_DIAGNOSTIC_EXPORT_VERSION
      || (envelope.data.topic !== target.fullName && envelope.data.topic !== target.shortName)) return;
    setDiagnosticCapture(structuredClone({target,envelope,exportVersion,connection,state:inspector.state === "ready" || inspector.state === "partial" || inspector.state === "stale" ? inspector.state : "error"}));
    setMetadata(current=>({...current,destination:"diagnostics"}));
  },[accepts,activeTopicKey,connection,inspector.envelope,inspector.state]);
  const clearDiagnosticCapture = useCallback(()=>setDiagnosticCapture(null),[]);
  const setDestination = useCallback((destination: BrokerDestination) => setMetadata((current) => ({ ...current, destination })), []);
  const openTopic = useCallback((topic: BrokerTopicRef) => {
    const target = parseBrokerTopicRef(topic);
    if (!target || !accepts(target)) return;
    const key = brokerTargetKey(target);
    setNamespaceView(false);
    if(runtime.getTopic<{verifiedHandoff?:boolean}>(target)?.verifiedHandoff)setHandoffEpoch(current=>current+1);
    setMetadata((current) => {
      const exists = current.tabs.some((tab) => brokerTargetKey(tab.target) === key);
      let tabs = current.tabs;
      if (!exists) {
        if (tabs.length >= 12) {
          const victim=tabs.findIndex(tab=>brokerTargetKey(tab.target)!==current.activeTabKey && !sendingTargets.current.has(brokerTargetKey(tab.target)));
          if(victim<0)return current;
          tabs=tabs.filter((_,index)=>index!==victim);
        }
        tabs=[...tabs,{ target, section: "overview" as const, scrollTop: 0 }];
      }
      return { ...current, destination: "explorer", tabs, activeTabKey: key,
        recents: [{ target, lastOpenedAt: Date.now() }, ...current.recents.filter((row) => brokerTargetKey(row.target) !== key)].slice(0, 50) };
    });
  }, [accepts,runtime]);
  const openPlayground = useCallback((topic: BrokerTopicRef) => {
    const target = parseBrokerTopicRef(topic);
    if (target && accepts(target)) setMetadata((current) => ({ ...current, destination: "playground", playgroundTarget: target }));
  }, [accepts]);
  const activateTab = useCallback((key: string) => {
    if (!scopedTabs.some(tab => brokerTargetKey(tab.target) === key)) return;
    setNamespaceView(false);
    setMetadata(current => ({...current, activeTabKey: key, destination: "explorer"}));
  }, [scopedTabs]);
  const closeTabs = useCallback((mode: "current" | "others" | "all", key: string | null = activeTopicKey) => {
    setMetadata((current) => {
      const scoped = (ref: BrokerTopicRef) => ref.connectionId === connection?.id;
      const removed = current.tabs.filter((tab) => !sendingTargets.current.has(brokerTargetKey(tab.target)) && scoped(tab.target) && (mode === "all" || (mode === "current" ? brokerTargetKey(tab.target) === key : brokerTargetKey(tab.target) !== key)));
      removed.forEach((tab) => runtime.deleteTopic(tab.target));
      const removedKeys = new Set(removed.map((tab) => brokerTargetKey(tab.target)));
      const tabs = current.tabs.filter((tab) => !removedKeys.has(brokerTargetKey(tab.target)));
      return { ...current, tabs, activeTabKey: current.activeTabKey && removedKeys.has(current.activeTabKey) ? null : current.activeTabKey };
    });
  }, [connection?.id, activeTopicKey, runtime]);
  const updateActiveTab = useCallback((patch: Partial<Pick<BrokerWorkspaceMetadata["tabs"][number], "section" | "scrollTop">>) => {
    setMetadata((current) => parseBrokerWorkspace(JSON.stringify({ ...current, tabs: current.tabs.map((tab) => brokerTargetKey(tab.target) === activeTopicKey ? { ...tab, ...patch } : tab) })));
  }, [activeTopicKey]);
  const setSection = useCallback((section: TopicInspectorSection) => updateActiveTab({ section }), [updateActiveTab]);
  const setScrollTop = useCallback((scrollTop: number) => updateActiveTab({ scrollTop }), [updateActiveTab]);
  const toggleFavorite = useCallback((topic: BrokerTopicRef) => {
    if (!accepts(topic)) return;
    const target = parseBrokerTopicRef(topic)!; const key = brokerTargetKey(target);
    setMetadata((current) => ({ ...current, favorites: current.favorites.some((ref) => brokerTargetKey(ref) === key) ? current.favorites.filter((ref) => brokerTargetKey(ref) !== key) : [...current.favorites, target].slice(-100) }));
  }, [accepts]);
  const setExplorerWidth = useCallback((width: number) => setMetadata((current) => ({ ...current, explorerWidth: clampBrokerExplorerWidth(width) })), []);
  return {
    namespaceView, showNamespace,
    destination: metadata.destination, setDestination, openTopic, openPlayground, protectSendTarget,
    connectionController, connection, connectionKey,
    metadata, tabs: scopedTabs, activeTab, activeTopic, activeTopicKey, activateTab, closeTabs,
    section: activeTab?.section ?? "overview", setSection, setScrollTop,
    favorites: metadata.favorites, recents: metadata.recents, toggleFavorite,
    explorerWidth: metadata.explorerWidth, setExplorerWidth,
    playgroundTarget: metadata.playgroundTarget && accepts(metadata.playgroundTarget) ? metadata.playgroundTarget : null,
    inspectorId, schemaVersion, setSchemaVersion, diagnosticCapture, captureDiagnostic, clearDiagnosticCapture,
    runtime, explorer, inspector, inspectorPaused, setInspectorPaused, partitionsOpen, setPartitionsOpen,
  };
}
export type UseBrokerWorkspaceResult = ReturnType<typeof useBrokerWorkspace>;
