import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { BrokerConnection, TopicSummary } from "@penguin/broker-contracts";
import type { BrokerTopicDiagnosticCapture, UseBrokerWorkspaceResult } from "@/hooks/useBrokerWorkspace";
import { exportDiagnostics, previewDiagnostics, type DiagnosticExportFormat } from "@/lib/broker-client";
import { buildPhaseDDiagnosticExport, buildPhaseDDiagnosticSummary, buildTopicDiagnosticSnapshot, isCurrentPhaseDDiagnosticPreviewVersion, PHASE_D_DIAGNOSTIC_EXPORT_VERSION, type PhaseDDiagnosticExport } from "@/lib/broker-diagnostics";
import { buildCapabilityMatrix, buildEnvironmentIdentity, compareSchemaVersions, policyEvidenceFromObserve } from "@/lib/broker-phase-d";
import type { DataTableState } from "@/components/ui/data-table-types";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
type DiagnosticPreviewFormat = DiagnosticExportFormat;

interface PreparedTopicDiagnostic {
  defaultName: string;
  document: PhaseDDiagnosticExport;
  identity: {
    connectionId: string;
    environmentFingerprint: string;
    configVersion: number;
    fullTopicName: string;
    diagnosticExportVersion: typeof PHASE_D_DIAGNOSTIC_EXPORT_VERSION;
  };
}

export function BrokerTopicDiagnostic({workspace,capture,environmentConnection=workspace.connection,environmentFingerprint=workspace.connection?.environmentFingerprint??null}:{workspace:UseBrokerWorkspaceResult;capture?:BrokerTopicDiagnosticCapture|null;environmentConnection?:BrokerConnection|null;environmentFingerprint?:string|null}) {
  const panelId=useId();
  const connectionId=workspace.connection?.id??null;
  const selectedTopic:TopicSummary|null=(capture?.target??workspace.activeTopic)?{...(capture?.target??workspace.activeTopic!),partitions:0,partitionNames:[]}:null;
  const topicDetail=capture ? {detail:capture.envelope.data??null,envelope:capture.envelope,lastObservedAt:capture.envelope.observedAt,lastSource:capture.envelope.source,lastFreshnessMs:capture.envelope.freshnessMs,warnings:capture.envelope.warnings,state:capture.state} : workspace.inspector;
  const capturedConnection=capture?.connection??environmentConnection;
  const [diagnosticExporting,setDiagnosticExporting]=useState(false);
  const [diagnosticExportMessage,setDiagnosticExportMessage]=useState<string|null>(null);
  const [diagnosticPreview,setDiagnosticPreview]=useState<PreparedTopicDiagnostic|null>(null);
  const [diagnosticPreviewFormat,setDiagnosticPreviewFormat]=useState<DiagnosticPreviewFormat>("markdown");
  const [diagnosticPreviewContent,setDiagnosticPreviewContent]=useState<string|null>(null);
  const [diagnosticPreviewLoading,setDiagnosticPreviewLoading]=useState(false);
  const diagnosticPreviewSequence=useRef(0);
  useEffect(()=>{diagnosticPreviewSequence.current++;setDiagnosticPreview(null);setDiagnosticPreviewContent(null);setDiagnosticPreviewLoading(false);setDiagnosticExportMessage(null);return()=>{diagnosticPreviewSequence.current++;};},[workspace.activeTopicKey,workspace.connectionKey,capture]);
  const prepareTopicDiagnostic = useCallback((): PreparedTopicDiagnostic | null => {
    if (
      !connectionId
      || !environmentConnection
      || environmentConnection.id !== connectionId
      || !selectedTopic
      || !topicDetail.detail
      || !topicDetail.lastObservedAt
      || !topicDetail.lastSource
      || !topicDetail.envelope?.data
      || (capture && capture.exportVersion !== PHASE_D_DIAGNOSTIC_EXPORT_VERSION)
    ) return null;

    if (
      environmentFingerprint !== null
      && environmentConnection.environmentFingerprint !== environmentFingerprint
    ) return null;

    const detailTopic = topicDetail.detail.topic;
    if (detailTopic !== selectedTopic.fullName && detailTopic !== selectedTopic.shortName) return null;

    const defaultName = `pulsar-${selectedTopic.shortName.replace(/[^a-zA-Z0-9._-]+/g, "-")}-diagnostic`;
    const snapshot = buildTopicDiagnosticSnapshot({
      connectionId: capture?.target.connectionId ?? connectionId,
      topic: selectedTopic,
      envelope: topicDetail.envelope,
      detail: topicDetail.detail,
      state: diagnosticState(topicDetail.state),
    });
    if (!capturedConnection) return null;
    const environment = buildEnvironmentIdentity(capturedConnection);
    const summary = buildPhaseDDiagnosticSummary({
      snapshot,
      detail: topicDetail.detail,
      fullTopicName: selectedTopic.fullName,
      environment,
    });
    const latest = topicDetail.detail.observe.latestSchema;
    const version = topicDetail.detail.observe.schemaVersion;
    const schemaDiff = latest.status === "known" && version.status === "known"
      ? compareSchemaVersions(latest.value, version.value)
      : [];
    const document = buildPhaseDDiagnosticExport({
      snapshot,
      environment,
      summary,
      capabilityMatrix: capturedConnection.capabilities
        ? buildCapabilityMatrix(capturedConnection.capabilities)
        : [],
      schemaDiff,
      policyEvidence: [
        policyEvidenceFromObserve(topicDetail.detail.observe.namespaceRetention),
        policyEvidenceFromObserve(topicDetail.detail.observe.namespaceMessageTtl),
        policyEvidenceFromObserve(topicDetail.detail.observe.namespaceBacklogQuotaMap),
      ],
    });
    return {
      defaultName,
      document,
      identity: {
        connectionId: environment.connectionId,
        environmentFingerprint: environment.fingerprint,
        configVersion: environment.configVersion,
        fullTopicName: selectedTopic.fullName,
        diagnosticExportVersion: document.exportVersion,
      },
    };
  }, [connectionId, environmentConnection, environmentFingerprint, selectedTopic, topicDetail, capture, capturedConnection]);

  const openDiagnosticPreview = useCallback(async () => {
    const prepared = prepareTopicDiagnostic();
    if (!prepared) {
      setDiagnosticExportMessage("Diagnostic preview is unavailable because the connection, environment, or topic detail identity is not aligned.");
      return;
    }
    const sequence = ++diagnosticPreviewSequence.current;
    setDiagnosticExportMessage(null);
    setDiagnosticPreviewFormat("markdown");
    setDiagnosticPreview(prepared);
    setDiagnosticPreviewContent(null);
    setDiagnosticPreviewLoading(true);
    try {
      const content = await previewDiagnostics(prepared.document, "markdown");
      if (sequence !== diagnosticPreviewSequence.current) return;
      setDiagnosticPreviewContent(content);
    } catch (error) {
      if (sequence !== diagnosticPreviewSequence.current) return;
      setDiagnosticExportMessage(error instanceof Error ? error.message : String(error));
    } finally {
      if (sequence === diagnosticPreviewSequence.current) setDiagnosticPreviewLoading(false);
    }
  }, [prepareTopicDiagnostic]);

  const changeDiagnosticPreviewFormat = useCallback(async (format: DiagnosticPreviewFormat) => {
    if (!diagnosticPreview) return;
    const sequence = ++diagnosticPreviewSequence.current;
    setDiagnosticPreviewFormat(format);
    setDiagnosticPreviewContent(null);
    setDiagnosticPreviewLoading(true);
    setDiagnosticExportMessage(null);
    try {
      const content = await previewDiagnostics(diagnosticPreview.document, format);
      if (sequence !== diagnosticPreviewSequence.current) return;
      setDiagnosticPreviewContent(content);
    } catch (error) {
      if (sequence !== diagnosticPreviewSequence.current) return;
      setDiagnosticExportMessage(error instanceof Error ? error.message : String(error));
    } finally {
      if (sequence === diagnosticPreviewSequence.current) setDiagnosticPreviewLoading(false);
    }
  }, [diagnosticPreview]);

  const preparedDiagnosticIsCurrent = useCallback((prepared: PreparedTopicDiagnostic) => {
    const currentDetailTopic = topicDetail.detail?.topic;
    return prepared.identity.connectionId === connectionId
      && prepared.identity.environmentFingerprint === environmentConnection?.environmentFingerprint
      && prepared.identity.configVersion === environmentConnection?.configVersion
      && prepared.identity.fullTopicName === selectedTopic?.fullName
      && isCurrentPhaseDDiagnosticPreviewVersion(
        prepared.identity.diagnosticExportVersion,
        prepared.document.exportVersion,
      )
      && environmentConnection?.id === connectionId
      && (environmentFingerprint === null || environmentFingerprint === prepared.identity.environmentFingerprint)
      && (currentDetailTopic === prepared.identity.fullTopicName || currentDetailTopic === selectedTopic?.shortName);
  }, [connectionId, environmentConnection, environmentFingerprint, selectedTopic, topicDetail.detail]);

  const exportTopicDiagnostic = useCallback(async (format: DiagnosticPreviewFormat) => {
    if (!diagnosticPreview || diagnosticPreviewLoading || !diagnosticPreviewContent) return;
    if (format !== diagnosticPreviewFormat) {
      setDiagnosticExportMessage(`Switch the preview to ${format === "markdown" ? "Markdown" : "JSON"} before saving.`);
      return;
    }
    if (!preparedDiagnosticIsCurrent(diagnosticPreview)) {
      diagnosticPreviewSequence.current += 1;
      setDiagnosticPreview(null);
      setDiagnosticPreviewContent(null);
      setDiagnosticPreviewLoading(false);
      setDiagnosticExportMessage("Diagnostic preview expired because the connection or topic identity changed. Open a new preview.");
      return;
    }
    setDiagnosticExporting(true);
    setDiagnosticExportMessage(null);
    try {
      const extension = format === "markdown" ? "md" : "json";
      const result = await exportDiagnostics(
        `${diagnosticPreview.defaultName}.${extension}`,
        diagnosticPreview.document,
        format,
      );
      setDiagnosticExportMessage(result.cancelled
        ? "Diagnostic export cancelled."
        : `Diagnostic exported to ${result.path ?? "the selected file"} (${result.bytes} bytes).`);
      if (!result.cancelled) {
        setDiagnosticPreview(null);
        setDiagnosticPreviewContent(null);
      }
    } catch (error) {
      setDiagnosticExportMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setDiagnosticExporting(false);
    }
  }, [diagnosticPreview, diagnosticPreviewContent, diagnosticPreviewFormat, diagnosticPreviewLoading, preparedDiagnosticIsCurrent]);

  const closeDiagnosticPreview = useCallback(() => {
    diagnosticPreviewSequence.current += 1;
    setDiagnosticPreview(null);
    setDiagnosticPreviewContent(null);
    setDiagnosticPreviewLoading(false);
  }, []);

  if(!selectedTopic)return null;
  return (<div className="broker-topic-diagnostic">
    <Button type="button" size="sm" variant="outline" disabled={diagnosticExporting||!environmentConnection||!topicDetail.detail} onClick={openDiagnosticPreview}>{diagnosticExporting?"Exporting…":"Preview diagnostic"}</Button>
    {diagnosticExportMessage&&<div role="status" className="mt-2 break-words text-xs">{diagnosticExportMessage}</div>}
      {diagnosticPreview && (
        <Dialog open onOpenChange={(open) => {
          if (!open && !diagnosticExporting) closeDiagnosticPreview();
        }}>
          <DialogContent
            className="max-w-4xl"
            aria-labelledby={`${panelId}-title`}
            onClose={() => {
              if (!diagnosticExporting) closeDiagnosticPreview();
            }}
          >
            <DialogHeader>
              <DialogTitle id={`${panelId}-title`}>Preview redacted diagnostic</DialogTitle>
            </DialogHeader>
            <div className="flex items-center justify-between gap-3 pb-3">
              <div className="text-xs text-muted-foreground">
                This preview is redacted. Raw payloads, credentials, tokens, and message contents are excluded.
              </div>
              <div role="tablist" aria-label="Diagnostic preview format" className="flex shrink-0 gap-1">
                <Button
                  type="button"
                  size="sm"
                  variant={diagnosticPreviewFormat === "markdown" ? "secondary" : "ghost"}
                  role="tab"
                  id={`${panelId}-tab-markdown`}
                  aria-controls={`${panelId}-content`}
                  aria-selected={diagnosticPreviewFormat === "markdown"}
                  disabled={diagnosticPreviewLoading || diagnosticExporting}
                  onClick={() => void changeDiagnosticPreviewFormat("markdown")}
                >
                  Markdown
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={diagnosticPreviewFormat === "json" ? "secondary" : "ghost"}
                  role="tab"
                  id={`${panelId}-tab-json`}
                  aria-controls={`${panelId}-content`}
                  aria-selected={diagnosticPreviewFormat === "json"}
                  disabled={diagnosticPreviewLoading || diagnosticExporting}
                  onClick={() => void changeDiagnosticPreviewFormat("json")}
                >
                  JSON
                </Button>
              </div>
            </div>
            <pre
              id={`${panelId}-content`}
              role="tabpanel"
              aria-labelledby={`${panelId}-tab-${diagnosticPreviewFormat}`}
              aria-label="Diagnostic preview"
              tabIndex={0}
              className="max-h-[55vh] overflow-auto rounded-md border border-border bg-muted/30 p-3 text-xs leading-5"
            >
              {diagnosticPreviewContent ?? (diagnosticPreviewLoading ? "Preparing the native redacted preview…" : "Preview unavailable.")}
            </pre>
            {diagnosticExporting && (
              <div role="status" aria-live="polite" className="mt-3 rounded-md border border-border bg-muted/30 px-3 py-2 text-xs">
                Opening the native save dialog…
              </div>
            )}
            {diagnosticExportMessage && (
              <div role="status" aria-live="polite" className="mt-3 break-words rounded-md border border-border bg-muted/30 px-3 py-2 text-xs">
                {diagnosticExportMessage}
              </div>
            )}
            <div className="flex items-center justify-end gap-2 pt-4">
              <Button
                type="button"
                variant="ghost"
                disabled={diagnosticExporting}
                onClick={closeDiagnosticPreview}
              >
                Cancel
              </Button>
              <Button
                type="button"
                variant="outline"
                disabled={diagnosticExporting || diagnosticPreviewLoading || !diagnosticPreviewContent || diagnosticPreviewFormat !== "markdown"}
                onClick={() => void exportTopicDiagnostic("markdown")}
              >
                Save Markdown
              </Button>
              <Button
                type="button"
                disabled={diagnosticExporting || diagnosticPreviewLoading || !diagnosticPreviewContent || diagnosticPreviewFormat !== "json"}
                onClick={() => void exportTopicDiagnostic("json")}
              >
                Save JSON
              </Button>
            </div>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
function diagnosticState(state: DataTableState): "ready" | "stale" | "partial" | "error" {
  if (state === "ready") return "ready";
  if (state === "stale") return "stale";
  if (state === "partial") return "partial";
  return "error";
}
