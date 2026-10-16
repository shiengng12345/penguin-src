import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { BrokerConnection, BrokerConnectionDraft } from "@penguin/broker-contracts";
import type { UseBrokerConnectionsResult } from "@/hooks/useBrokerConnections";
import { ConnectionTable } from "../ConnectionTable";
import { ConnectionForm } from "../ConnectionForm";
import { BrokerConnectionEvidence } from "./BrokerConnectionEvidence";
import { BrokerSidebarContent } from "./BrokerSidebarContent";
import { BrokerButton as Button } from "./BrokerControls";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";

/** Presentation-only continuation. No field or credential text crosses this interface. */
export type BrokerNavigationGuard = (continuation: () => void) => void;
export type BrokerConnectionsProps = Pick<UseBrokerConnectionsResult, "connections" | "activeId" | "setActive" | "save" | "remove" | "test" | "state" | "error"> & {
    onRegisterNavigationGuard?: (guard: BrokerNavigationGuard | null) => void;
};
function toDraft(c: BrokerConnection): BrokerConnectionDraft {
    const { id: _id, configVersion: _version, environmentFingerprint: _fingerprint, lastStatus: _status, lastCheckedAt: _checked, brokerVersion: _broker, capabilities: _capabilities, createdAt: _created, updatedAt: _updated, ...draft } = c;
    return draft;
}
export function BrokerConnections({ connections, activeId, setActive, save, remove, test, state, error, onRegisterNavigationGuard }: BrokerConnectionsProps) {
    const [selectedId, setSelectedId] = useState<string | null>(activeId);
    const [editor, setEditor] = useState<{ id?: string; initial?: BrokerConnectionDraft } | null>(null);
    const [editorSession, setEditorSession] = useState(0);
    const [pending, setPending] = useState(false);
    const lock = useRef(false), dirty = useRef(false);
    const [isDirty, setIsDirty] = useState(false);
    const editorCurrent = useRef(editor); editorCurrent.current = editor;
    const detail = useRef<HTMLElement>(null);
    const lastEditorFocus = useRef<HTMLElement | null>(null);
    const continuation = useRef<(() => void) | null>(null);
    const [discardOpen, setDiscardOpen] = useState(false);
    const [actionError, setActionError] = useState<string | null>(null);
    const [deleteTarget, setDeleteTarget] = useState<BrokerConnection | null>(null);
    const selected = connections.find(c => c.id === selectedId) ?? connections.find(c => c.id === activeId) ?? connections[0] ?? null;
    const onDirtyChange = useCallback((value: boolean) => { dirty.current = value; setIsDirty(value); }, []);
    const requestNavigation = useCallback<BrokerNavigationGuard>((next) => {
        if (lock.current) { setActionError("Wait for the current connection operation to finish."); return; }
        if (continuation.current) return;
        if (editorCurrent.current && dirty.current) { continuation.current = next; setDiscardOpen(true); }
        else { setEditor(null); next(); }
    }, []);
    useLayoutEffect(() => {
        onRegisterNavigationGuard?.(requestNavigation);
        return () => onRegisterNavigationGuard?.(null);
    }, [onRegisterNavigationGuard, requestNavigation]);
    function keepEditing() {
        continuation.current = null; setDiscardOpen(false);
        requestAnimationFrame(() => {
            const previous = lastEditorFocus.current;
            if (previous?.isConnected) previous.focus();
            else detail.current?.querySelector<HTMLElement>("#conn-name")?.focus();
        });
    }
    function discard() {
        const next = continuation.current; continuation.current = null;
        dirty.current = false; setIsDirty(false); setDiscardOpen(false); setEditor(null); next?.();
    }
    async function run(action: () => Promise<void>, success?: () => void) {
        if (lock.current) return;
        lock.current = true; setPending(true); setActionError(null);
        try { await action(); success?.(); }
        catch (err) { setActionError(err instanceof Error ? err.message : String(err)); }
        finally { lock.current = false; setPending(false); }
    }
    async function handleSave(draft: BrokerConnectionDraft) {
        if (lock.current) throw new Error("A connection operation is already pending.");
        lock.current = true; setPending(true); setActionError(null);
        try { await save(draft, editorCurrent.current?.id); dirty.current = false; setIsDirty(false); setEditor(null); }
        finally { lock.current = false; setPending(false); }
    }
    function select(id: string) {
        if (id === selected?.id && !editor) return;
        requestNavigation(() => { setSelectedId(id); setActionError(null); });
    }
    return <div className="broker-connections">
        <header className="broker-page-header"><div><h2>Connections</h2><p>Saved targets and secure access</p></div>
            <Button disabled={pending} onClick={() => requestNavigation(() => { setEditorSession(value => value + 1); setEditor({}); setActionError(null); })}>Add connection</Button>
        </header>
        <BrokerSidebarContent><div className="broker-connection-sidebar"><h3>Saved connections</h3>
            <ConnectionTable connections={connections} activeId={activeId} selectedId={selected?.id} state={state} errorMessage={error} disabled={pending}
                onSelect={select} onEdit={select} onSetActive={setActive} onTest={id => void run(() => test(id))}
                onDelete={id => setDeleteTarget(connections.find(c => c.id === id) ?? null)} />
        </div></BrokerSidebarContent>
        <section ref={detail} className={`broker-connection-detail${editor ? " is-editing" : ""}`} aria-label="Connection details"
            onFocusCapture={event => { if ((event.target as HTMLElement).closest("form")) lastEditorFocus.current = event.target as HTMLElement; }}>
            {editor ? <><div className="broker-connection-detail-heading"><h3>{editor.id ? "Edit connection" : "New connection"}</h3><span>{isDirty ? "Unsaved changes" : "No changes"}</span></div>
                {/* A confirmed New → New continuation is batched with discard.
                    Its fresh session must clear all form-local fields and tokens. */}
                <ConnectionForm key={`${editor.id ?? "new"}:${editorSession}`} initial={editor.initial} onSave={handleSave} onDirtyChange={onDirtyChange} onCancel={() => requestNavigation(() => setEditor(null))} />
            </> : selected ? <>
                <div className="broker-connection-detail-heading"><h3>{selected.name}</h3>{selected.id === activeId && <span className="broker-active-badge">Active</span>}</div>
                <div className="broker-connection-actions">
                    {selected.id !== activeId && <Button variant="default" disabled={pending} onClick={() => setActive(selected.id)}>Set active</Button>}
                    <Button variant={selected.id === activeId ? "default" : "outline"} disabled={pending} onClick={() => void run(() => test(selected.id))}>{pending ? "Working…" : "Test"}</Button>
                    <Button disabled={pending} onClick={() => { setActionError(null); setEditor({ id: selected.id, initial: toDraft(selected) }); }}>Edit</Button>
                </div>
                <div className="broker-connection-info"><h4>General</h4><dl className="broker-endpoint-grid"><dt>Environment</dt><dd>{selected.environmentKind === "unknown" ? "Not set" : selected.environmentKind}</dd><dt>Admin URL</dt><dd className="broker-technical-value" title={selected.adminUrl}>{selected.adminUrl}</dd><dt>Broker URL</dt><dd className="broker-technical-value" title={selected.brokerUrl}>{selected.brokerUrl}</dd><dt>Default scope</dt><dd>{selected.defaultTenant}/{selected.defaultNamespace}</dd></dl></div>
                <div className="broker-connection-info"><h4>Security and access</h4><dl className="broker-endpoint-grid"><dt>Authentication</dt><dd>{selected.authType} · configured</dd><dt>TLS verification</dt><dd>{selected.tlsVerify ? "Enabled" : "Disabled"}</dd><dt>Produce access</dt><dd>{selected.readOnly ? "Read-only" : "Requires approved scope and native authorization"}</dd><dt>Produce credential</dt><dd>{selected.produceSecretHandleId ? "Separate credential stored" : "Not configured"}</dd></dl></div>
                <details className="broker-connection-advanced"><summary>Observed status and configuration details</summary><BrokerConnectionEvidence connection={selected}/><dl className="broker-endpoint-grid"><dt>Configuration revision</dt><dd>{selected.configVersion}</dd><dt>Environment fingerprint</dt><dd>{selected.environmentFingerprint}</dd></dl><p>Selection does not test or activate a connection. Test reads the saved target; setting it active performs the existing connection test.</p></details>
                <div className="broker-connection-delete"><Button disabled={pending} variant="ghost" onClick={() => { setActionError(null); setDeleteTarget(selected); }}>Delete</Button></div>
            </> : <div className="broker-connection-empty"><h3>No saved connection</h3><p>Add a target to configure its endpoints and secure access.</p></div>}
            {actionError && <p role="alert" className="broker-connection-error">{actionError}</p>}
        </section>
        <Dialog open={discardOpen} onOpenChange={open => { if (!open) keepEditing(); }}><DialogContent className="broker-dirty-dialog" aria-label="Discard connection changes?" onClose={keepEditing}><DialogHeader><DialogTitle>Discard connection changes?</DialogTitle></DialogHeader><p>Your unsaved connection fields and credentials will be discarded. Nothing has been saved.</p><div className="broker-connection-actions"><Button onClick={keepEditing}>Keep editing</Button><Button variant="default" onClick={discard}>Discard changes</Button></div></DialogContent></Dialog>
        <Dialog open={deleteTarget !== null} onOpenChange={open => { if (!open && !pending) setDeleteTarget(null); }}><DialogContent className="broker-dirty-dialog" aria-label="Delete connection" onClose={() => { if (!pending) setDeleteTarget(null); }}><DialogHeader><DialogTitle>Delete connection</DialogTitle></DialogHeader><p>Delete {deleteTarget?.name}? Its keychain entries are removed too. This cannot be undone.</p>{actionError && <p role="alert">{actionError}</p>}<div className="broker-connection-actions"><Button disabled={pending} onClick={() => setDeleteTarget(null)}>Cancel</Button><Button disabled={pending} variant="destructive" onClick={() => { if (deleteTarget) void run(() => remove(deleteTarget.id), () => setDeleteTarget(null)); }}>{pending ? "Deleting…" : "Delete"}</Button></div></DialogContent></Dialog>
    </div>;
}
