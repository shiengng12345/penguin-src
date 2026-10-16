import type { BrokerPlaygroundController } from "@/hooks/useBrokerPlayground";
export function BrokerMessageOptions({ controller: c }: {
    controller: BrokerPlaygroundController;
}) {
    const d = c.draft;
    return <details className="broker-message-options"><summary>Message options</summary><fieldset disabled={c.frozen}>
 <label><input type="checkbox" checked={d.keyEnabled} onChange={e => c.edit({ keyEnabled: e.target.checked })}/> Set message key</label>
 <label>Message key<input aria-label="Message key" disabled={!d.keyEnabled} value={d.key} onChange={e => c.edit({ key: e.target.value })}/></label>
 <label>Key encoding<select aria-label="Key encoding" disabled={!d.keyEnabled} value={d.keyEncoding} onChange={e => c.edit({ keyEncoding: e.target.value as typeof d.keyEncoding })}><option>utf8</option><option>base64</option></select></label>
 <label>Event time (Unix ms, optional)<input aria-label="Event time (Unix ms, optional)" value={d.eventTimeMs} onChange={e => c.edit({ eventTimeMs: e.target.value })}/></label>
 <label className="broker-option-properties">Properties (one key=value per line)<textarea aria-label="Properties (one key=value per line)" value={d.propertiesText} onChange={e => c.edit({ propertiesText: e.target.value })}/></label>
 </fieldset></details>;
}
