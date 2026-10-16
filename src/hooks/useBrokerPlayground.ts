import { BrokerMessageHistory, type BrokerEditGroup } from "@/lib/broker-message-history";
import { useEffect, useReducer, useRef } from "react";
import type { BrokerConnection, SendExecuteResponse, SendHistoryEntry, SendKeyEncoding, SendPayloadEncoding, SendPrepareRequest, SendPrepareResponse } from "@penguin/broker-contracts";
import { validateSendPayload } from "@penguin/broker-contracts";
import { cancelSend, executeSend, getTopicDetailObserve, listSendHistory, prepareSend } from "@/lib/broker-client";
import { brokerReadKey, withBrokerRead } from "@/lib/broker-read-coordinator";
import { brokerTargetKey, type BrokerTopicRef } from "@/lib/broker-workspace";
import { buildEnvironmentIdentity, validateTemplateUse, type BrokerPayloadTemplate } from "@/lib/broker-phase-d";
import { deleteBrokerTemplate, listBrokerTemplates, saveBrokerTemplate } from "@/lib/broker-template-store";
// 24 MiB raw draft budget accommodates the native 16 MiB decoded payload in
// Base64 (22,369,624 bytes), 64 KiB key and 1 MiB properties without truncation.
export const PLAYGROUND_LIMITS = { drafts: 12, draftBytes: 24 * 1024 * 1024, operations: 4, receipts: 50, retainedTextBytes: 128 * 1024 * 1024 } as const;
export interface BrokerDraft {
    payload: string;
    payloadEncoding: SendPayloadEncoding;
    keyEnabled: boolean;
    key: string;
    keyEncoding: SendKeyEncoding;
    propertiesText: string;
    eventTimeMs: string;
    revision: number;
}
const emptyDraft = (): BrokerDraft => ({ payload: "", payloadEncoding: "utf8", keyEnabled: false, key: "", keyEncoding: "utf8", propertiesText: "", eventTimeMs: "", revision: 0 });
export interface BrokerSendOperation {
    id: string;
    target: BrokerTopicRef;
    connectionName: string;
    phase: "preparing" | "awaiting" | "sending" | "cancelling";
    request: SendPrepareRequest;
    prepared: SendPrepareResponse | null;
    error: string | null;
}
export interface BrokerReceipt {
    id: string;
    target: BrokerTopicRef;
    connectionName: string;
    result: SendExecuteResponse;
    payloadLength: number | null;
    payloadSha256: string | null;
}
function message(error: unknown) { return error instanceof Error ? error.message : String(error); }
function matches(connection: BrokerConnection | null, target: BrokerTopicRef | null): boolean { return !!connection && !!target && connection.id === target.connectionId && connection.configVersion === target.configVersion && connection.environmentFingerprint === target.environmentFingerprint; }
export function canProduce(connection: BrokerConnection | null, target: BrokerTopicRef | null): boolean {
    return matches(connection, target) && !!connection && !connection.readOnly && ["none", "jwt"].includes(connection.authType) && (connection.authType !== "jwt" || !!connection.produceSecretHandleId) && !!target && ((connection.produceNamespaceAllowlist ?? []).some(v => v.trim() === `${target.tenant}/${target.namespace}`) || (connection.produceTopicAllowlist ?? []).some(v => v.trim() === target.fullName));
}
export function buildBrokerRequest(target: BrokerTopicRef, draft: BrokerDraft): SendPrepareRequest {
    validateSendPayload(draft.payload, draft.payloadEncoding);
    if (draft.keyEnabled)
        validateSendPayload(draft.key, draft.keyEncoding);
    const properties: SendPrepareRequest["properties"] = [], keys = new Set<string>();
    for (const [index, line] of draft.propertiesText.split(/\r?\n/).entries()) {
        if (!line.trim())
            continue;
        const at = line.indexOf('=');
        if (at <= 0)
            throw new Error(`Property line ${index + 1} must use key=value.`);
        const key = line.slice(0, at);
        if (keys.has(key))
            throw new Error(`Property ${key} is duplicated.`);
        keys.add(key);
        properties.push({ key, value: line.slice(at + 1) });
    }
    const eventTimeMs = draft.eventTimeMs.trim() === "" ? null : Number(draft.eventTimeMs);
    if (eventTimeMs !== null && (!Number.isSafeInteger(eventTimeMs) || eventTimeMs < 0))
        throw new Error("Event time must be a non-negative Unix millisecond value.");
    return { connectionId: target.connectionId, topic: { tenant: target.tenant, namespace: target.namespace, topic: target.shortName, persistent: target.persistent }, payload: draft.payload, payloadEncoding: draft.payloadEncoding, key: draft.keyEnabled ? draft.key : null, keyEncoding: draft.keyEncoding, properties, eventTimeMs };
}
/** Must be called unconditionally by the workspace owner, never a destination body.
 * Mutable refs claim operations synchronously before IPC; rendering is a snapshot.
 * Terminal records contain metadata only; requests/tokens are removed at settlement. */
export function useBrokerPlayground(connection: BrokerConnection | null, target: BrokerTopicRef | null, protectSendTarget: (key: string, protect: boolean) => void = () => { }) {
    const [, render] = useReducer(n => n + 1, 0);
    const store = useRef({ historyText: new BrokerMessageHistory(), drafts: new Map<string, BrokerDraft>(), operations: new Map<string, BrokerSendOperation>(), receipts: [] as BrokerReceipt[], templates: [] as Pick<BrokerPayloadTemplate, "id" | "name">[], history: [] as SendHistoryEntry[], error: null as string | null, notice: null as string | null, auxBusy: false, auxSnapshot: null as Pick<SendPrepareRequest, "payload" | "key" | "properties"> | null, sequence: 0, historyRequest: 0 }).current;
    const draftTextBytes = (d: BrokerDraft) => 2 * (d.payload.length + d.key.length + d.propertiesText.length + d.eventTimeMs.length);
    const requestTextBytes = (r: Pick<SendPrepareRequest, "payload" | "key" | "properties">) => 2 * (r.payload.length + (r.key?.length ?? 0) + r.properties.reduce((n, p) => n + p.key.length + p.value.length, 0));
    const retainedBytes = () => [...store.drafts.values()].reduce((n, d) => n + draftTextBytes(d), 0) + [...store.operations.values()].reduce((n, o) => n + requestTextBytes(o.request), 0) + (store.auxSnapshot ? requestTextBytes(store.auxSnapshot) : 0) + store.historyText.bytes;
    function reserve(bytes: number, keep: string | null) {
        while (retainedBytes() + bytes > PLAYGROUND_LIMITS.retainedTextBytes) {
            if (store.historyText.evictOldest()) {
                store.notice = "Oldest Undo/Redo history was evicted to stay within the 128 MiB retained text budget.";
                continue;
            }
            const victim = [...store.drafts.keys()].find(k => k !== keep && ![...store.operations.values()].some(o => brokerTargetKey(o.target) === k));
            if (!victim)
                return false;
            store.drafts.delete(victim);
            store.historyText.discard(victim);
            store.notice = "An inactive draft was removed from memory to stay within the 128 MiB retained text budget.";
        }
        return true;
    }
    const key = matches(connection, target) ? brokerTargetKey(target!) : null;
    const identity = JSON.stringify([connection?.id, connection?.configVersion, connection?.environmentFingerprint]);
    const current = useRef({ key, connection, target, identity, epoch: 0 });
    const epoch = current.current.epoch + (current.current.key !== key || current.current.identity !== identity ? 1 : 0);
    current.current = { key, connection, target, identity, epoch };
    const alive = useRef(true);
    useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
    const notify = () => {
        if (alive.current)
            render();
    };
    if (key && !store.drafts.has(key)) {
        if (store.drafts.size >= PLAYGROUND_LIMITS.drafts) {
            const victim = [...store.drafts.keys()].find(k => ![...store.operations.values()].some(o => brokerTargetKey(o.target) === k));
            if (victim) {
                store.drafts.delete(victim);
                store.historyText.discard(victim);
                store.notice = "The oldest inactive draft was removed from memory (12 draft limit).";
            }
        }
        if (store.drafts.size < PLAYGROUND_LIMITS.drafts)
            store.drafts.set(key, emptyDraft());
    }
    const draft = key ? store.drafts.get(key) ?? emptyDraft() : emptyDraft();
    const operation = key ? [...store.operations.values()].find(o => brokerTargetKey(o.target) === key) ?? null : null;
    const capture = () => ({ key, identity, revision: draft.revision, epoch: current.current.epoch });
    const valid = (c: ReturnType<typeof capture>) => alive.current && current.current.epoch === c.epoch && current.current.key === c.key && current.current.identity === c.identity && (c.key ? store.drafts.get(c.key)?.revision === c.revision : c.revision === 0);
    function edit(patch: Partial<Omit<BrokerDraft, "revision">>, group?: BrokerEditGroup) {
        if (!key || current.current.key !== key || [...store.operations.values()].some(o => brokerTargetKey(o.target) === key))
            return;
        const before = store.drafts.get(key)!;
        const next = { ...before, ...patch };
        if (Object.entries(patch).every(([field, value]) => before[field as keyof BrokerDraft] === value))
            return;
        const texts = [next.payload, next.key, next.propertiesText, next.eventTimeMs];
        const codeUnits = texts.reduce((n, value) => n + value.length, 0);
        const bytes = codeUnits > PLAYGROUND_LIMITS.draftBytes ? codeUnits : texts.reduce((n, v) => n + new TextEncoder().encode(v).length, 0);
        if (bytes > PLAYGROUND_LIMITS.draftBytes) {
            store.error = "Draft exceeds the 24 MiB memory limit; the edit was rejected without truncation.";
            notify();
            return;
        }
        if (!reserve(draftTextBytes(next) - draftTextBytes(before), key)) {
            store.error = "Memory is occupied by protected operations. Complete or cancel a confirmation before enlarging this draft; the edit was not applied.";
            notify();
            return;
        }
        if (next.payload !== before.payload && store.historyText.record(key, before.payload, group, current.current.epoch))
            store.notice = "Oldest Undo/Redo history was evicted (64 MiB / 100 event limit).";
        store.drafts.delete(key);
        store.drafts.set(key, { ...next, revision: before.revision + 1 });
        reserve(0, key);
        store.error = null;
        notify();
    }
    function restoreHistory(direction: 'undo' | 'redo') {
        if (!key || current.current.key !== key || [...store.operations.values()].some(op => brokerTargetKey(op.target) === key))
            return;
        const before = store.drafts.get(key);
        if (!before)
            return;
        const payload = store.historyText.peek(key, direction);
        if (payload === undefined)
            return;
        // History exchanges payload only. Metadata may have grown since this
        // snapshot, so enforce the same complete draft bound without consuming it.
        if ([payload, before.key, before.propertiesText, before.eventTimeMs].reduce((n, text) => n + new TextEncoder().encode(text).length, 0) > PLAYGROUND_LIMITS.draftBytes) {
            store.error = "Undo/Redo would exceed the 24 MiB draft limit with the current metadata; history and draft were preserved.";
            notify();
            return;
        }
        const restored = store.historyText.take(key, direction, before.payload);
        if (!restored)
            return;
        store.drafts.set(key, { ...before, payload: restored.payload, revision: before.revision + 1 });
        if (restored.evicted)
            store.notice = "Oldest Undo/Redo history was evicted (64 MiB / 100 event limit).";
        store.error = null;
        notify();
    }
    function finish(op: BrokerSendOperation, result: SendExecuteResponse) {
        store.operations.delete(op.id);
        protectSendTarget(brokerTargetKey(op.target), false);
        store.receipts = [{ id: op.id, target: op.target, connectionName: op.connectionName, result, payloadLength: op.prepared?.preview?.payloadLength ?? null, payloadSha256: op.prepared?.preview?.payloadSha256 ?? null }, ...store.receipts].slice(0, PLAYGROUND_LIMITS.receipts);
        notify();
        void refreshHistory();
    }
    async function prepare() {
        if (operation || !key || !connection || !target) {
            store.error = "Select an observed topic first.";
            notify();
            return;
        }
        if (!canProduce(connection, target)) {
            store.error = "Send requires a writable connection, an exact Produce allowlist rule and a separate JWT Produce credential.";
            notify();
            return;
        }
        if ([...store.operations.values()].some(o => brokerTargetKey(o.target) === key))
            return;
        if (store.operations.size >= PLAYGROUND_LIMITS.operations) {
            store.error = "Four operations are pending. Complete or cancel a confirmation before preparing another.";
            notify();
            return;
        }
        const c = capture();
        let op: BrokerSendOperation;
        try {
            const request = buildBrokerRequest(target, draft);
            op = { id: `operation-${++store.sequence}`, target: { ...target }, connectionName: connection.name, phase: "preparing", request, prepared: null, error: null };
        }
        catch (e) {
            store.error = message(e);
            notify();
            return;
        }
        if (!reserve(requestTextBytes(op.request), key)) {
            store.error = "The 128 MiB retained text budget is occupied by protected operations. Complete or cancel a confirmation first.";
            notify();
            return;
        }
        store.error = null;
        store.operations.set(op.id, op);
        notify();
        try {
            const response = await prepareSend(op.request);
            if (!valid(c)) {
                store.operations.delete(op.id);
                store.notice = "An obsolete prepare response was discarded. No message was sent.";
                notify();
                return;
            }
            if (response.status === 'rejected') {
                op.prepared = response;
                finish(op, { requestId: response.requestId, status: 'rejected', startedAt: null, endedAt: null, messageId: null, partition: null, producerName: null, closeConfirmed: null, error: response.error });
                return;
            }
            if (!response.preview)
                throw new Error(response.error?.message ?? "Prepare did not return a verifiable preview.");
            if (response.preview && (response.preview.connectionId !== target.connectionId || response.preview.configVersion !== target.configVersion || JSON.stringify(response.preview.topic) !== JSON.stringify(op.request.topic)))
                throw new Error("Prepare preview identity changed; prepare again for the current target.");
            if (JSON.stringify(response.preview.properties) !== JSON.stringify(op.request.properties))
                throw new Error("Prepare preview metadata changed; prepare again.");
            response.preview.properties = op.request.properties;
            if (response.status === 'awaitingConfirmation' && response.confirmationToken) {
                op.prepared = response;
                op.phase = 'awaiting';
                op.error = response.error?.message ?? null;
            }
            else {
                store.operations.delete(op.id);
                store.error = response.error?.message ?? `Prepare returned ${response.status}.`;
            }
        }
        catch (e) {
            store.operations.delete(op.id);
            if (valid(c))
                store.error = message(e);
        }
        notify();
    }
    async function settle(id: string, cancel: boolean) {
        const op = store.operations.get(id);
        if (!op || op.phase !== 'awaiting' || !op.prepared?.confirmationToken)
            return;
        if (!cancel && (!matches(current.current.connection, op.target) || !canProduce(current.current.connection, op.target))) {
            op.error = "The original connection configuration is no longer active or writable. Return to that exact revision or cancel.";
            notify();
            return;
        }
        op.phase = cancel ? 'cancelling' : 'sending';
        op.error = null;
        if (!cancel)
            protectSendTarget(brokerTargetKey(op.target), true);
        notify();
        try {
            const response = await (cancel ? cancelSend : executeSend)({ requestId: op.prepared.requestId, confirmationToken: op.prepared.confirmationToken });
            if (response.status === 'awaitingConfirmation' && response.error?.code === 'rateLimited') {
                op.phase = 'awaiting';
                op.error = response.error.message;
                protectSendTarget(brokerTargetKey(op.target), false);
                notify();
                return;
            }
            finish(op, response);
        }
        catch (e) {
            if (cancel) {
                op.phase = 'awaiting';
                op.error = message(e);
                notify();
            }
            else
                finish(op, { requestId: op.prepared.requestId, status: 'unknownOutcome', startedAt: null, endedAt: null, messageId: null, partition: null, producerName: null, closeConfirmed: null, error: { code: 'unknownSendOutcome', message: message(e), retryable: false, mayHavePublished: true } });
        }
    }
    async function readSchema(c: ReturnType<typeof capture>) {
        if (!target || !connection)
            throw new Error("Select an observed topic before requesting schema evidence.");
        const request = { schemaCapabilityKnown: true, latestSchema: true };
        const envelope = await withBrokerRead(brokerReadKey('broker_get_topic_detail_observe', target, { tenant: target.tenant, namespace: target.namespace, topic: target.shortName, persistent: target.persistent, request, force: true }), () => getTopicDetailObserve(connection.id, target.tenant, target.namespace, target.shortName, target.persistent, request), { eligible: () => valid(c) });
        if (!valid(c))
            throw new Error("Draft or target changed; repeat the template action.");
        if (!envelope.data)
            throw new Error(envelope.error?.message ?? "Schema observation unavailable.");
        const observation = envelope.data.observe.latestSchema;
        if (observation.status !== 'known' || observation.freshness !== 'live')
            throw new Error("Fresh schema evidence is unavailable.");
        return observation.value.reportedVersion ?? observation.value.requestedVersion;
    }
    async function templateAction(action: () => Promise<void>) {
        if (store.auxBusy)
            return;
        const scope = capture();
        store.auxBusy = true;
        store.error = null;
        notify();
        try {
            await action();
        }
        catch (e) {
            if (valid(scope))
                store.error = message(e);
        }
        finally {
            store.auxBusy = false;
            store.auxSnapshot = null;
            notify();
        }
    }
    async function saveTemplate(name: string) {
        return templateAction(async () => {
            if (!key || !target || !connection || operation)
                return;
            const c = capture();
            const request = buildBrokerRequest(target, draft);
            if (!reserve(requestTextBytes(request), key))
                throw new Error("Memory is occupied by protected operations. Complete or cancel a confirmation before saving this template.");
            store.auxSnapshot = request;
            notify();
            const environment = buildEnvironmentIdentity(connection);
            const schemaVersion = await readSchema(c);
            if (!valid(c) || !window.confirm("This stores the payload and message properties locally as a template. It may contain sensitive data. Continue?"))
                return;
            const now = Date.now(), template: BrokerPayloadTemplate = { ...request, id: crypto.randomUUID(), name: name.trim() || `${target.shortName} template`, environment, schemaVersion, createdAt: now, updatedAt: now };
            await saveBrokerTemplate(template);
            if (valid(c)) {
                const summaries = (await listBrokerTemplates(environment)).map(({ id, name }) => ({ id, name }));
                if (valid(c))
                    store.templates = summaries;
                if (valid(c))
                    store.notice = `Saved template “${template.name}”.`;
            }
        });
    }
    async function applyTemplate(id: string) {
        return templateAction(async () => {
            if (!target || !connection || operation)
                return;
            const c = capture(), environment = buildEnvironmentIdentity(connection);
            const template = (await listBrokerTemplates(environment)).find(t => t.id === id);
            if (!valid(c) || !template)
                return;
            if (!reserve(requestTextBytes(template), key))
                throw new Error("Memory is occupied by protected operations. Complete or cancel a confirmation before applying this template.");
            store.auxSnapshot = template;
            notify();
            const topic = { tenant: target.tenant, namespace: target.namespace, topic: target.shortName, persistent: target.persistent };
            const local = validateTemplateUse(template, environment, topic, template.schemaVersion, draft.payloadEncoding);
            if (!local.ok)
                throw new Error(`Template cannot be applied: ${local.reason}.`);
            const schemaVersion = await readSchema(c);
            if (!valid(c))
                return;
            if ([...store.operations.values()].some(op => brokerTargetKey(op.target) === c.key))
                throw new Error("Prepare has frozen this draft. Cancel its confirmation before applying the template.");
            const check = validateTemplateUse(template, environment, topic, schemaVersion, draft.payloadEncoding);
            if (!check.ok)
                throw new Error(`Template cannot be applied: ${check.reason}.`);
            const incoming = { payload: template.payload, payloadEncoding: template.payloadEncoding, keyEnabled: template.key !== null, key: template.key ?? '', keyEncoding: template.keyEncoding, propertiesText: template.properties.map(p => `${p.key}=${p.value}`).join('\n'), eventTimeMs: template.eventTimeMs === null ? '' : String(template.eventTimeMs) };
            buildBrokerRequest(target, { ...incoming, revision: draft.revision });
            edit(incoming);
            store.notice = `Applied template “${template.name}” to the draft only. Nothing was sent.`;
        });
    }
    async function deleteTemplate(id: string) {
        return templateAction(async () => {
            if (!connection)
                return;
            const c = capture(), template = store.templates.find(t => t.id === id);
            if (!template || !window.confirm(`Delete template “${template.name}”?`))
                return;
            await deleteBrokerTemplate(buildEnvironmentIdentity(connection), id);
            if (valid(c))
                store.templates = store.templates.filter(t => t.id !== id);
        });
    }
    async function refreshHistory() {
        const requestNumber = ++store.historyRequest;
        const c = capture();
        if (!connection)
            return;
        try {
            const items = await listSendHistory(connection.id, 50);
            if (valid(c) && requestNumber === store.historyRequest) {
                store.history = items.slice(0, 50);
                notify();
            }
        }
        catch (e) {
            if (valid(c) && requestNumber === store.historyRequest) {
                store.error = message(e);
                notify();
            }
        }
    }
    useEffect(() => {
        const c = capture();
        let active = true;
        store.templates = [];
        store.history = [];
        store.error = null;
        notify();
        if (connection) {
            const environment = buildEnvironmentIdentity(connection);
            void listBrokerTemplates(environment).then(items => {
                if (active && valid(c)) {
                    store.templates = items.map(({ id, name }) => ({ id, name }));
                    notify();
                }
            }).catch(e => {
                if (active && valid(c)) {
                    store.error = message(e);
                    notify();
                }
            });
            void refreshHistory();
        }
        return () => { active = false; };
    }, [identity, key]);
    return { historyTextBytes: store.historyText.bytes, canUndo: !!key && store.historyText.has(key, "undo"), canRedo: !!key && store.historyText.has(key, "redo"), undo: () => restoreHistory("undo"), redo: () => restoreHistory("redo"), retainedTextBytes: retainedBytes(), draft, target: key ? target : null, operation, operations: [...store.operations.values()], receipts: store.receipts, templates: store.templates, history: store.history, error: store.error, notice: store.notice, auxBusy: store.auxBusy, frozen: !!operation, writeConfigured: canProduce(connection, target), canConfirm: (original: BrokerTopicRef) => canProduce(connection, original), edit, prepare, execute: (id: string) => settle(id, false), cancel: (id: string) => settle(id, true), saveTemplate, applyTemplate, deleteTemplate, refreshHistory };
}
export type BrokerPlaygroundController = ReturnType<typeof useBrokerPlayground>;
