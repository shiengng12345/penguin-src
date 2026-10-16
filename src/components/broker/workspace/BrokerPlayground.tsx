import { useEffect, useRef, useState } from "react";
import { LockKeyhole } from "lucide-react";
import type { BrokerConnection, Page, SendHistoryEntry, TopicSummary } from "@penguin/broker-contracts";
import { validateSendPayload } from "@penguin/broker-contracts";
import type { BrokerPlaygroundController } from "@/hooks/useBrokerPlayground";
import { brokerReadKey, withBrokerRead } from "@/lib/broker-read-coordinator";
import { getTopicDetailObserve, listNamespaces, listTenants, listTopics } from "@/lib/broker-client";
import { brokerTargetKey, parseBrokerFullTopicName, type BrokerTopicRef } from "@/lib/broker-workspace";
import { formatBrokerJson } from "@/lib/broker-message-format";
import { BrokerMessageEditor } from "./BrokerMessageEditor";
import { BrokerMessageOptions } from "./BrokerMessageOptions";
import { BrokerTemplateMenu } from "./BrokerTemplateMenu";
import { BrokerPreparedPreview } from "./BrokerPreparedPreview";
import { BrokerSendReceipt } from "./BrokerSendReceipt";
import { BrokerSendHistory, BrokerSendHistoryDetail } from "./BrokerSendHistory";
import { BrokerSplitView } from "./BrokerSplitView";
import { BrokerButton as Button } from "./BrokerControls";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";

function sendLock(connection: BrokerConnection | null, target: BrokerTopicRef | null): string {
    if (!connection) return 'Select an active connection.';
    if (!target) return 'Choose an observed topic before preparing a message.';
    if (connection.readOnly) return 'This connection is read-only.';
    if (!['none', 'jwt'].includes(connection.authType)) return 'This authentication type does not support Produce.';
    if (connection.authType === 'jwt' && !connection.produceSecretHandleId) return 'A separate Produce credential is required.';
    if (!(connection.produceNamespaceAllowlist ?? []).some(value => value.trim() === `${target.tenant}/${target.namespace}`) &&
        !(connection.produceTopicAllowlist ?? []).some(value => value.trim() === target.fullName)) return 'This topic is outside the approved Produce scope.';
    return 'Prepare is unavailable for the current target.';
}
export function BrokerPlayground({ connection, controller: c, onTarget, onConnections }: {
    connection: BrokerConnection | null; controller: BrokerPlaygroundController; onTarget(target: BrokerTopicRef): void; onConnections?(): void;
}) {
    const [compactPane, setCompactPane] = useState<'editor' | 'results'>('editor');
    const [panel, setPanel] = useState<'result' | 'history'>('result');
    const [validation, setValidation] = useState('');
    const [historyEntry, setHistoryEntry] = useState<SendHistoryEntry | null>(null);
    const [editorWidth, setEditorWidth] = useState<number | null>(null);
    const [resultsCollapsed, setResultsCollapsed] = useState(false);
    const [requirementsOpen, setRequirementsOpen] = useState(false);
    const targetKey = c.target ? brokerTargetKey(c.target) : null;
    useEffect(() => { setValidation(''); setHistoryEntry(null); setCompactPane('editor'); }, [targetKey]);
    useEffect(() => {
        if (c.operation?.phase === 'awaiting' || c.operation?.phase === 'sending') {
            setResultsCollapsed(false); setCompactPane('results');
            if (window.matchMedia?.('(max-width:1050px)').matches) requestAnimationFrame(() => document.getElementById(`broker-result-${panel}`)?.focus());
        }
    }, [c.operation?.id, c.operation?.phase]);
    function format() { try { c.edit({ payload: formatBrokerJson(c.draft.payload) }); setValidation('JSON formatted explicitly; token lexemes retained.'); } catch (e) { setValidation(String(e)); } }
    function validate() { try { const bytes = validateSendPayload(c.draft.payload, c.draft.payloadEncoding); setValidation(`Valid ${c.draft.payloadEncoding} · ${bytes.length} bytes. Native validation applies at Prepare.`); } catch (e) { setValidation(String(e)); } }
    const draft = <section aria-label="Message draft" className="broker-playground-draft">
        <div className="broker-editor-toolbar"><label>Encoding<select aria-label="Payload encoding" disabled={c.frozen} value={c.draft.payloadEncoding} onChange={e => c.edit({ payloadEncoding: e.target.value as typeof c.draft.payloadEncoding })}><option>utf8</option><option>json</option><option>base64</option></select></label>
            <Button disabled={c.frozen || !c.target || c.draft.payloadEncoding === 'base64'} onClick={format}>Format JSON</Button><Button onClick={validate}>Validate</Button>
            <Button disabled={c.frozen || !c.canUndo} onClick={c.undo}>Undo</Button><Button disabled={c.frozen || !c.canRedo} onClick={c.redo}>Redo</Button>
        </div>
        <BrokerMessageEditor value={c.draft.payload} onChange={(payload, group) => c.edit({ payload }, group)} onUndo={c.undo} onRedo={c.redo} encoding={c.draft.payloadEncoding} readonly={c.frozen || !c.target} onPrepare={() => void c.prepare()}/>
        {validation && <p role="status" className="broker-validation">{validation}</p>}
        <div className="broker-draft-secondary"><BrokerMessageOptions controller={c}/><BrokerTemplateMenu controller={c}/></div>
        <div className="broker-playground-actions"><Button variant="default" disabled={c.frozen || !c.writeConfigured} onClick={() => void c.prepare()}>{c.operation?.phase === 'preparing' ? 'Preparing…' : 'Prepare preview'}</Button><span>⌘ / Ctrl + Enter prepares</span></div>
    </section>;
    const results = <section aria-label="Playground results" className="broker-playground-results">
        <div className="broker-results-toolbar"><div role="tablist" aria-label="Result view">{(['result', 'history'] as const).map((name, index) => <button key={name} role="tab" id={`broker-result-${name}`} aria-selected={panel === name} aria-controls={`broker-panel-${name}`} tabIndex={panel === name ? 0 : -1} onClick={() => setPanel(name)} onKeyDown={e => {
            if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) { e.preventDefault(); const next = e.key === 'Home' ? 'result' : e.key === 'End' ? 'history' : index === 0 ? 'history' : 'result'; setPanel(next); document.getElementById(`broker-result-${next}`)?.focus(); }
        }}>{name === 'result' ? `Results (${c.operations.length + c.receipts.length})` : 'Local history'}</button>)}</div>
            <Button className="broker-collapse-results" onClick={() => setResultsCollapsed(true)} aria-label="Collapse results">Hide</Button>
        </div>
        <div role="tabpanel" id={`broker-panel-${panel}`} aria-labelledby={`broker-result-${panel}`} className="broker-results-body">
            {c.operations.map(op => <BrokerPreparedPreview key={op.id} operation={op} controller={c}/>)}
            {panel === 'result' ? <>{c.receipts.map(receipt => <BrokerSendReceipt key={receipt.id} receipt={receipt}/>)}{!c.operations.length && !c.receipts.length && <div className="broker-result-empty"><h3>Your preview appears here</h3><p>Prepare a draft to review its frozen target and exact bytes before sending.</p></div>}</> : <><BrokerSendHistory history={c.history} onView={setHistoryEntry}/>{historyEntry && <BrokerSendHistoryDetail entry={historyEntry}/>}</>}
        </div>
    </section>;
    return <div className="broker-playground">
        <header className="broker-page-header"><div><h2>Message Playground</h2><p>Prepare a message, then confirm its frozen preview.</p></div><Button onClick={() => void c.refreshHistory()}>Refresh history</Button></header>
        {connection ? <BrokerPlaygroundTarget connection={connection} target={c.target} draftRevision={c.draft.revision} onTarget={onTarget}/> : <p role="status">Select an active connection. Original operation receipts remain available.</p>}
        {!c.writeConfigured && <div className="broker-send-lock"><LockKeyhole size={14} aria-hidden="true"/><p role="status">{sendLock(connection, c.target)}</p><Button variant="ghost" onClick={() => setRequirementsOpen(true)}>Send requirements</Button></div>}
        {c.error && <p role="alert">{c.error}</p>}{c.notice && <p role="status">{c.notice}</p>}
        <div className="broker-pane-controls"><div className="broker-compact-pane-switch" aria-label="Playground pane"><Button aria-pressed={compactPane === 'editor'} onClick={() => setCompactPane('editor')}>Editor</Button><Button aria-pressed={compactPane === 'results'} onClick={() => setCompactPane('results')}>Results{c.operations.length ? ` · ${c.operations.length} pending` : ''}</Button></div>{resultsCollapsed && <Button onClick={() => setResultsCollapsed(false)}>Show results</Button>}</div>
        <BrokerSplitView width={editorWidth} onWidthChange={setEditorWidth} defaultRatio={0.58} minWidth={300} maxWidth={1600} secondaryMinWidth={280} ariaLabel="Resize message editor and results" resizeKey={targetKey ?? 'no-topic'} className={`broker-playground-split broker-compact-${compactPane}${resultsCollapsed ? ' broker-results-collapsed' : ''}`} primary={draft} secondary={results}/>
        <Dialog open={requirementsOpen} onOpenChange={setRequirementsOpen}><DialogContent className="broker-topic-chooser" aria-label="Send requirements" onClose={() => setRequirementsOpen(false)}><DialogHeader><DialogTitle>Send requirements</DialogTitle></DialogHeader><p>{sendLock(connection, c.target)}</p><ul><li>An observed topic on this exact connection revision</li><li>A writable connection with an approved namespace or exact topic scope</li><li>A separate Produce credential for JWT connections</li><li>Native authorization checked again at Prepare and confirmation</li></ul><p>Writable configuration and Binary reachability alone do not grant Produce permission.</p><div className="broker-chooser-footer">{onConnections && <Button onClick={() => { setRequirementsOpen(false); onConnections(); }}>Connection settings</Button>}<Button onClick={() => setRequirementsOpen(false)}>Close requirements</Button></div></DialogContent></Dialog>
    </div>;
}
function BrokerPlaygroundTarget({ connection, target, draftRevision, onTarget }: {
    connection: BrokerConnection;
    target: BrokerTopicRef | null;
    draftRevision: number;
    onTarget(target: BrokerTopicRef): void;
}) {
    const [open, setOpen] = useState(false);
    const mounted = useRef(true);
    useEffect(() => { mounted.current=true; return () => { mounted.current=false; }; }, []);
    const identity = JSON.stringify([connection.id, connection.configVersion, connection.environmentFingerprint]);
    const [tenant, setTenant] = useState(target?.tenant ?? connection.defaultTenant ?? ''), [namespace, setNamespace] = useState(target?.namespace ?? connection.defaultNamespace ?? '');
    const [tenants, setTenants] = useState<string[]>([]), [namespaces, setNamespaces] = useState<string[]>([]), [page, setPage] = useState<Page<TopicSummary>>({ items: [], total: 0, offset: 0, limit: 25 });
    const [search, setSearch] = useState(''), [offset, setOffset] = useState(0), [uri, setUri] = useState(''), [error, setError] = useState(''), [verifying, setVerifying] = useState(false);
    const scope = JSON.stringify([identity, target ? brokerTargetKey(target) : null, draftRevision, open]);
    const latest = useRef({ identity, scope, revision: 0 });
    if (latest.current.scope !== scope)
        latest.current = { identity, scope, revision: latest.current.revision + 1 };
    useEffect(() => { setTenant(target?.tenant ?? connection.defaultTenant ?? ''); setNamespace(target?.namespace ?? connection.defaultNamespace ?? ''); setOffset(0); setPage({ items: [], total: 0, offset: 0, limit: 25 }); setError(''); setVerifying(false); }, [identity]);
    useEffect(() => { if (!open) return; let active = true; void withBrokerRead(brokerReadKey('broker_list_tenants', { connectionId: connection.id, configVersion: connection.configVersion, environmentFingerprint: connection.environmentFingerprint }, { refresh: false }), () => listTenants(connection.id), { eligible: () => active && latest.current.identity === identity }).then(e => { if (active) {
        if (!e.data)
            throw new Error(e.error?.message ?? 'Could not load tenants');
        setTenants(e.data.map(t => t.name));
    } }).catch(e => { if (active)
        setError(String(e)); }); return () => { active = false; }; }, [identity, open]);
    useEffect(() => { if (!open) return; let active = true; setNamespaces([]); if (tenant)
        void withBrokerRead(brokerReadKey('broker_list_namespaces', { connectionId: connection.id, configVersion: connection.configVersion, environmentFingerprint: connection.environmentFingerprint }, { tenant, refresh: false }), () => listNamespaces(connection.id, tenant), { eligible: () => active && latest.current.identity === identity }).then(e => { if (active) {
            if (!e.data)
                throw new Error(e.error?.message ?? 'Could not load namespaces');
            setNamespaces(e.data.map(n => n.name));
        } }).catch(e => { if (active)
            setError(String(e)); }); return () => { active = false; }; }, [identity, tenant, open]);
    useEffect(() => { if (!open) return; let active = true; setPage({ items: [], total: 0, offset, limit: 25 }); if (tenant && namespace) {
        const query = { offset, limit: 25, search, sortBy: 'fullName', sortDir: 'asc' as const };
        void withBrokerRead(brokerReadKey('broker_list_topics', { connectionId: connection.id, configVersion: connection.configVersion, environmentFingerprint: connection.environmentFingerprint }, { tenant, namespace, query, refresh: true }), () => listTopics(connection.id, tenant, namespace, query, true), { eligible: () => active && latest.current.identity === identity }).then(e => { if (active) {
            if (!e.data)
                throw new Error(e.error?.message ?? 'Could not load topics');
            setPage(e.data);
        } }).catch(e => { if (active)
            setError(String(e)); });
    } return () => { active = false; }; }, [identity, tenant, namespace, search, offset, open]);
    function close() { latest.current.revision++; setOpen(false); setVerifying(false); }
    function choose(fullName: string) { const row = page.items.find(t => t.fullName === fullName); if (!row)
        return; const ref = parseBrokerFullTopicName(connection, row.fullName); if (ref) { onTarget(ref); close(); } }
    async function verify() { const captured = { ...latest.current }; const ref = parseBrokerFullTopicName(connection, uri); if (!ref) {
        setError('Enter a complete persistent:// or non-persistent:// topic URI.');
        return;
    } setVerifying(true); setError(''); try {
        const request = {};
            const e = await withBrokerRead(brokerReadKey('broker_get_topic_detail_observe', ref, {tenant:ref.tenant,namespace:ref.namespace,topic:ref.shortName,persistent:ref.persistent,request,force:true}), () => getTopicDetailObserve(connection.id, ref.tenant, ref.namespace, ref.shortName, ref.persistent, request), {eligible:()=>mounted.current&&captured.identity===latest.current.identity&&captured.revision===latest.current.revision});
        if (!mounted.current || captured.identity !== latest.current.identity || captured.revision !== latest.current.revision)
            return;
        if (!e.data || e.source === 'cache' || (e.data.topic !== ref.fullName && e.data.topic !== ref.shortName))
            throw new Error(e.error?.message ?? 'Topic could not be verified with fresh read-only evidence.');
        onTarget(ref); close();
    }
    catch (e) {
        if (mounted.current && captured.identity === latest.current.identity && captured.revision === latest.current.revision)
            setError(String(e));
    }
    finally {
        if (mounted.current && captured.identity === latest.current.identity)
            setVerifying(false);
    } }
    return <><div className="broker-target-context"><div><span>Topic</span><strong title={target?.fullName}>{target?.fullName ?? 'No topic selected'}</strong></div><Button onClick={() => setOpen(true)} aria-haspopup="dialog">Choose topic</Button></div>
 <Dialog open={open} onOpenChange={value => { if (!value) close(); }}><DialogContent className="broker-topic-chooser" aria-label="Choose an observed topic" onClose={close}><DialogHeader><DialogTitle>Choose an observed topic</DialogTitle></DialogHeader>
 <p>Namespace pages contain actual observed resources. Full URI verification reaches topics outside the loaded window.</p><div className="broker-target-fields">
 <label>Observed tenant<select aria-label="Observed tenant" value={tenant} onChange={e => { setTenant(e.target.value); setNamespace(''); setOffset(0); }}><option value="">Select…</option>{tenants.map(t => <option key={t}>{t}</option>)}</select></label>
 <label>Observed namespace<select aria-label="Observed namespace" value={namespace} onChange={e => { setNamespace(e.target.value); setOffset(0); }}><option value="">Select…</option>{namespaces.map(t => <option key={t}>{t}</option>)}</select></label>
 <label>Search namespace<input aria-label="Search namespace" value={search} onChange={e => { setSearch(e.target.value); setOffset(0); }}/></label>
 <label>Observed topic<select aria-label="Observed topic" value={target?.fullName ?? ''} onChange={e => choose(e.target.value)}><option value="">Select…</option>{target && !page.items.some(t => t.fullName === target.fullName) && <option>{target.fullName}</option>}{page.items.map(t => <option key={t.fullName}>{t.fullName}</option>)}</select></label>
 <div><button disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - 25))}>Previous topics</button><button disabled={offset + 25 >= page.total} onClick={() => setOffset(offset + 25)}>Next topics</button><span>{offset + 1}–{offset + page.items.length} / {page.total} observed</span></div>
 <label>Full topic URI<input aria-label="Full topic URI" value={uri} onChange={e => { latest.current.revision++; setUri(e.target.value); }}/></label><button disabled={verifying} onClick={() => void verify()}>{verifying ? 'Verifying…' : 'Verify full topic'}</button></div>{error && <p role="alert">{error}</p>}<div className="broker-chooser-footer"><Button onClick={close}>Close topic chooser</Button></div></DialogContent></Dialog></>;
}
