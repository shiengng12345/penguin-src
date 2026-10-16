import { useState } from "react";
import type { BrokerPlaygroundController } from "@/hooks/useBrokerPlayground";
export function BrokerTemplateMenu({ controller: c }: {
    controller: BrokerPlaygroundController;
}) {
    const [id, setId] = useState(''), [name, setName] = useState('Message template');
    return <details className="broker-template-menu"><summary>Templates</summary><fieldset disabled={c.frozen || c.auxBusy}>
 <label>Template name<input aria-label="Template name" value={name} maxLength={256} onChange={e => setName(e.target.value)}/></label>
 <label>Saved template<select aria-label="Saved template" value={id} onChange={e => setId(e.target.value)}><option value="">Select…</option>{c.templates.map(t => <option value={t.id} key={t.id}>{t.name}</option>)}</select></label>
 <button disabled={!c.target} onClick={() => void c.saveTemplate(name)}>Save as template</button><button disabled={!id} onClick={() => void c.applyTemplate(id)}>Apply template</button><button disabled={!id} onClick={() => void c.deleteTemplate(id)}>Delete</button>
 </fieldset><p>50 templates per environment · 256 KiB payload each · sensitive-content acknowledgement required.</p></details>;
}
