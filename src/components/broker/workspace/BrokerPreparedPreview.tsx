import { useState } from "react";
import type { BrokerPlaygroundController, BrokerSendOperation } from "@/hooks/useBrokerPlayground";
import { BrokerButton as Button } from "./BrokerControls";
export function BrokerPreparedPreview({ operation: op, controller: c }: { operation: BrokerSendOperation; controller: BrokerPlaygroundController }) {
    const [showPayload, setShowPayload] = useState(false);
    const p = op.prepared?.preview;
    return <section aria-label="Immutable send preview" className="broker-prepared-preview">
        <h3>Immutable confirmation preview</h3>
        <p>{op.connectionName} · revision {op.target.configVersion}</p><p className="broker-frozen-topic">{op.target.fullName}</p>
        <p>The editor is locked. {op.phase === 'sending' ? 'Sending to the original target…' : 'Review the frozen target and exact bytes before confirmation.'}</p>
        {p && <dl><dt>Bytes / encoding</dt><dd>{p.payloadLength} / {p.payloadEncoding}</dd><dt>Payload SHA-256</dt><dd className="broker-technical-value">{p.payloadSha256}</dd></dl>}
        <details><summary>Frozen target and message metadata</summary><dl>
            <dt>Connection ID</dt><dd>{op.target.connectionId}</dd><dt>Environment</dt><dd>{op.target.environmentFingerprint}</dd>
            {p && <><dt>Allow rule</dt><dd>{p.allowRule}</dd><dt>Key</dt><dd>{p.keyPresent ? `${p.keyLength} bytes (${op.request.keyEncoding})` : 'unset'}</dd><dt>Event time</dt><dd>{p.eventTimeMs ?? 'unset'}</dd><dt>Producer</dt><dd>{p.producerName}</dd></>}
        </dl></details>
        <details onToggle={e => setShowPayload(e.currentTarget.open)}><summary>Exact frozen payload and metadata</summary>{showPayload && <pre>{op.request.payload}</pre>}<p>Key: {op.request.key === null ? 'unset' : JSON.stringify(op.request.key)}</p><pre>{JSON.stringify(op.request.properties, null, 2)}</pre></details>
        <p>{c.canConfirm(op.target) ? 'Native authorization is checked again at confirmation.' : 'The original connection revision or writable policy is not eligible. Return to its exact configuration to confirm.'}</p>
        {op.error && <p role="alert">{op.error}</p>}
        {op.phase === 'awaiting' && <div className="broker-playground-actions"><Button variant="default" disabled={!c.canConfirm(op.target)} onClick={() => void c.execute(op.id)}>Confirm and send once</Button><Button onClick={() => void c.cancel(op.id)}>Cancel before send</Button><span>Expires {op.prepared?.expiresAt ? new Date(op.prepared.expiresAt).toLocaleTimeString() : 'soon'}</span></div>}
    </section>;
}
