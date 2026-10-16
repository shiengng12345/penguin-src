import { BrokerButton } from "./BrokerControls";
import { RawEvidence } from "./BrokerRawEvidence";
import { EvidenceTime, useEvidenceClock } from "./BrokerConnectionEvidence";
import type { UseBrokerWorkspaceResult } from "@/hooks/useBrokerWorkspace";
import { BrokerTopicDiagnostic } from "./BrokerTopicDiagnostic";
/** Retains the original capture identity and the guarded native export contract. */
export function BrokerCapturedDiagnostic({ workspace }: {
    workspace: UseBrokerWorkspaceResult;
}) {
    const now = useEvidenceClock();
    const capture = workspace.diagnosticCapture;
    if (!capture)
        return null;
    const { target, envelope } = capture;
    const current = workspace.connection?.id === target.connectionId && workspace.connection.configVersion === target.configVersion && workspace.connection.environmentFingerprint === target.environmentFingerprint;
    return <section className="broker-captured-diagnostic" aria-label="Captured topic diagnostic">
    <header><h2>Captured topic diagnostic</h2><span>{capture.state}</span></header><p className="broker-captured-topic">{target.fullName}</p><details><summary>Original capture identity & observation</summary><p>Original connection: {target.connectionId} · configuration {target.configVersion} · {target.environmentFingerprint}</p>
    <p>Source: {envelope.source} · Observed: <EvidenceTime at={Date.parse(envelope.observedAt)} now={now}/> · Export version: {capture.exportVersion}</p></details>
    {!current && <p role="status">This capture belongs to an earlier connection configuration. Export is blocked until a valid fresh capture.</p>}
    <BrokerTopicDiagnostic workspace={workspace} capture={capture}/>
    <p>Cache: {envelope.cacheObservation?.freshness ?? "No cache metadata"} · Snapshot state: {capture.state}</p><RawEvidence label="Captured raw observation evidence" value={envelope}/>
    <BrokerButton type="button" onClick={workspace.clearDiagnosticCapture}>Dismiss captured diagnostic</BrokerButton>
  </section>;
}
