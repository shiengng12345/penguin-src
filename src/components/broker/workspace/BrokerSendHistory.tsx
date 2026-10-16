import type { SendHistoryEntry, SendTopic } from "@penguin/broker-contracts";
import { BrokerButton as Button } from "./BrokerControls";
export function BrokerSendHistory({ history, onView }: {
    history: SendHistoryEntry[];
    onView: (entry: SendHistoryEntry) => void;
}) {
    return (<section aria-label="Send history" className="broker-send-history">
      <h3 className="text-sm font-semibold">Recent local send audit</h3>
      {history.length === 0 ? <p className="mt-2 text-xs text-muted-foreground">No send attempts recorded.</p> : <div className="mt-2 flex flex-col gap-2">
        {history.map((entry) => (<div key={entry.requestId} className="rounded border border-border/70 px-2 py-1.5 text-xs">
            <div className="flex flex-wrap justify-between gap-2"><span className="font-medium">{entry.status}</span><span>{new Date(entry.createdAt).toLocaleString()}</span></div>
            <div className="break-all font-mono text-muted-foreground">{entry.topic.persistent ? "persistent" : "non-persistent"}://{entry.topic.tenant}/{entry.topic.namespace}/{entry.topic.topic}</div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span>{entry.payloadLength} bytes · {entry.payloadSha256.slice(0, 16)}…{entry.error ? ` · ${entry.error.code}` : ""}</span>
              <Button type="button" size="sm" variant="ghost" onClick={() => onView(entry)}>View history entry</Button>
            </div>
          </div>))}
      </div>}
    </section>);
}
export function BrokerSendHistoryDetail({ entry }: {
    entry: SendHistoryEntry;
}) {
    return (<section aria-label="Read-only send history view" className="broker-history-detail">
      <h3 className="text-sm font-semibold">Read-only send history view</h3>
      <p className="mt-1 text-xs text-muted-foreground">
        Local audit metadata only. Accepted means broker acceptance, not consumer completion. closeConfirmed describes Producer cleanup. This is an observation of a previous attempt. It never calls send.execute, creates a Producer, or resends the message.
      </p>
      <dl className="broker-history-metadata">
        <dt className="text-muted-foreground">Request ID</dt><dd className="break-all font-mono">{entry.requestId}</dd>
        <dt className="text-muted-foreground">Status</dt><dd>{entry.status}</dd>
          <dt className="text-muted-foreground">Connection config</dt><dd>{entry.configVersion}</dd>
          <dt className="text-muted-foreground">Environment fingerprint</dt><dd className="break-all font-mono">{entry.environmentFingerprint}</dd>
        <dt className="text-muted-foreground">Topic</dt><dd className="break-all font-mono">{formatTopic(entry.topic)}</dd>
        <dt className="text-muted-foreground">Payload bytes</dt><dd>{entry.payloadLength}</dd>
        <dt className="text-muted-foreground">Payload SHA-256</dt><dd className="break-all font-mono">{entry.payloadSha256}</dd>
        <dt className="text-muted-foreground">Properties</dt><dd>{entry.propertyCount}</dd><dt>Producer close confirmed</dt><dd>{entry.closeConfirmed === null ? "Unknown" : String(entry.closeConfirmed)}</dd>
        <dt className="text-muted-foreground">Message ID</dt><dd>{entry.messageId ?? "Unknown"}</dd>
      </dl>
    </section>);
}
function formatTopic(topic: SendTopic): string {
    return `${topic.persistent ? "persistent" : "non-persistent"}://${topic.tenant}/${topic.namespace}/${topic.topic}`;
}
