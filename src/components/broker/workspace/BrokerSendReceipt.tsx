import type { BrokerReceipt } from "@/hooks/useBrokerPlayground";
export function BrokerSendReceipt({ receipt: r }: { receipt: BrokerReceipt }) {
    const unknown = r.result.status === 'unknownOutcome' || r.result.error?.mayHavePublished;
    return <section role="status" className="broker-send-receipt" data-send-status={r.result.status}>
        <h3>Result: {r.result.status}</h3><p>{r.connectionName} · revision {r.target.configVersion}</p><p className="broker-frozen-topic">{r.target.fullName}</p>
        {r.result.error && <p>{r.result.error.message}</p>}
        {unknown && <p className="broker-unknown-outcome">No automatic retry is available because the broker may already have published the message.</p>}
        {r.result.status === 'accepted' && <p>Accepted by the broker. Consumer completion is not measured.</p>}
        <p>Producer close confirmed: {r.result.closeConfirmed === null ? 'Unknown' : String(r.result.closeConfirmed)}</p>
        <details><summary>Receipt details</summary><dl className="broker-receipt-metadata"><dt>Request</dt><dd>{r.result.requestId}</dd><dt>Connection ID</dt><dd>{r.target.connectionId}</dd><dt>Environment</dt><dd>{r.target.environmentFingerprint}</dd><dt>Message ID</dt><dd>{r.result.messageId ?? 'Unknown'}</dd>{r.payloadSha256 && <><dt>Payload bytes</dt><dd>{r.payloadLength}</dd><dt>SHA-256</dt><dd>{r.payloadSha256}</dd></>}</dl></details>
    </section>;
}
