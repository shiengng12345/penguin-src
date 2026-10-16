import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import type { BrokerConnection, TopicSummary, TopicDetail, SendPrepareResponse, SendExecuteResponse, ResultEnvelope } from "@penguin/broker-contracts";
import type { BrokerPayloadTemplate } from "@/lib/broker-phase-d";
import { useBrokerPlayground } from "../useBrokerPlayground";
const mocks = vi.hoisted(() => ({ prepare: vi.fn(), execute: vi.fn(), cancel: vi.fn(), schema: vi.fn(), history: vi.fn(), templates: vi.fn(), save: vi.fn(), remove: vi.fn() }));
vi.mock("@/lib/broker-client", () => ({ prepareSend: mocks.prepare, executeSend: mocks.execute, cancelSend: mocks.cancel, getTopicDetailObserve: mocks.schema, listSendHistory: mocks.history }));
vi.mock("@/lib/broker-template-store", () => ({ listBrokerTemplates: mocks.templates, saveBrokerTemplate: mocks.save, deleteBrokerTemplate: mocks.remove }));
const CONNECTION: BrokerConnection = {
    id: "conn-1",
    kind: "pulsar",
    environmentKind: "fixture",
    environmentFingerprint: "fixture-fingerprint",
    configVersion: 1,
    name: "Local",
    color: "blue",
    adminUrl: "http://localhost:8080",
    brokerUrl: "pulsar://localhost:6650",
    authType: "none",
    secretHandleId: null,
    produceSecretHandleId: null,
    produceNamespaceAllowlist: ["public/default"],
    produceTopicAllowlist: [],
    defaultTenant: "public",
    defaultNamespace: "default",
    readOnly: false,
    tlsVerify: true,
    tlsCaPath: null,
    timeoutMs: 5000,
    lastStatus: "ok",
    lastCheckedAt: 1,
    brokerVersion: "3.0.0",
    capabilities: null,
    createdAt: 1,
    updatedAt: 1,
};
const TOPIC: TopicSummary = {
    fullName: "persistent://public/default/orders",
    shortName: "orders",
    tenant: "public",
    namespace: "default",
    persistent: true,
    partitions: 0,
    partitionNames: [],
};
function envelope<T>(data: T): ResultEnvelope<T> {
    return {
        data,
        source: "pulsar-admin-rest",
        observedAt: "2026-09-19T00:00:00.000Z",
        freshnessMs: 0,
        warnings: [],
    };
}
const PREPARED: SendPrepareResponse = {
    requestId: "req-1",
    status: "awaitingConfirmation",
    expiresAt: 1000000,
    confirmationToken: "one-time-confirmation-token",
    preview: {
        connectionId: "conn-1",
        configVersion: 1,
        topic: { tenant: "public", namespace: "default", topic: "orders", persistent: true },
        payloadEncoding: "utf8",
        payloadLength: 5,
        payloadSha256: "a".repeat(64),
        keyPresent: false,
        keyLength: 0,
        properties: [],
        eventTimeMs: null,
        producerName: "penguin-panel-session-req-1",
        allowRule: "namespace:public/default",
    },
    error: null,
};
const TEMPLATE: BrokerPayloadTemplate = {
    id: "template-1",
    name: "Order JSON probe",
    environment: {
        connectionId: "conn-1",
        configVersion: 1,
        environmentKind: "fixture",
        displayName: "Local",
        fingerprint: "fixture-fingerprint",
    },
    topic: { tenant: "public", namespace: "default", topic: "orders", persistent: true },
    schemaVersion: "7",
    payloadEncoding: "json",
    payload: '{"id":1}',
    key: null,
    keyEncoding: "utf8",
    properties: [],
    eventTimeMs: null,
    createdAt: 1,
    updatedAt: 1,
};
const SCHEMA_DETAIL = {
    observe: {
        latestSchema: {
            status: "known",
            value: { requestedVersion: null, reportedVersion: "7", raw: { type: "JSON" } },
            observedAt: "2026-09-19T00:00:00.000Z",
            freshness: "live",
        },
    },
} as unknown as TopicDetail;
const target = { ...TOPIC, connectionId: CONNECTION.id, configVersion: 1, environmentFingerprint: CONNECTION.environmentFingerprint };
const other = { ...target, shortName: "other", fullName: "persistent://public/default/other" };
function deferred<T>() { let resolve!: (v: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; }
beforeEach(() => { vi.clearAllMocks(); mocks.history.mockResolvedValue([]); mocks.templates.mockResolvedValue([]); mocks.schema.mockResolvedValue(envelope(SCHEMA_DETAIL)); mocks.prepare.mockResolvedValue(PREPARED); });
it("discards late prepare across target and same-id configuration changes", async () => {
    const d = deferred<SendPrepareResponse>();
    mocks.prepare.mockReturnValueOnce(d.promise);
    const { result, rerender } = renderHook(({ t, c }) => useBrokerPlayground(c, t), { initialProps: { t: target, c: CONNECTION } });
    act(() => result.current.edit({ payload: " A\n你好 " }));
    let pending!: Promise<void>;
    act(() => { pending = result.current.prepare(); });
    rerender({ t: other, c: CONNECTION });
    await act(async () => { d.resolve(PREPARED); await pending; });
    expect(result.current.operation).toBeNull();
    expect(mocks.execute).not.toHaveBeenCalled();
    rerender({ t: target, c: CONNECTION });
    expect(result.current.draft.payload).toBe(" A\n你好 ");
    const d2 = deferred<SendPrepareResponse>();
    mocks.prepare.mockReturnValueOnce(d2.promise);
    act(() => { pending = result.current.prepare(); });
    rerender({ t: { ...target, configVersion: 2 }, c: { ...CONNECTION, configVersion: 2 } });
    await act(async () => { d2.resolve(PREPARED); await pending; });
    expect(result.current.operation).toBeNull();
});
it("retains original receipt on navigation/deletion, protects sending, executes once and never retries unknown", async () => {
    const protect = vi.fn();
    const d = deferred<SendExecuteResponse>();
    mocks.execute.mockReturnValueOnce(d.promise);
    const { result, rerender } = renderHook(({ c, t }: {
        c: BrokerConnection | null;
        t: typeof target | null;
    }) => useBrokerPlayground(c, t, protect), { initialProps: { c: CONNECTION as BrokerConnection | null, t: target as typeof target | null } });
    act(() => result.current.edit({ payload: "plain text" }));
    await act(() => result.current.prepare());
    let pending!: Promise<void>;
    act(() => { pending = result.current.execute(result.current.operation!.id); void result.current.execute(result.current.operation!.id); });
    expect(mocks.execute).toHaveBeenCalledTimes(1);
    expect(protect).toHaveBeenCalledWith(expect.any(String), true);
    rerender({ c: null, t: null });
    await act(async () => { d.resolve({ requestId: "req-1", status: "unknownOutcome", startedAt: 1, endedAt: 2, messageId: null, partition: null, producerName: null, closeConfirmed: false, error: null }); await pending; });
    expect(result.current.receipts[0].target).toEqual(target);
    expect(result.current.receipts[0].result.status).toBe("unknownOutcome");
    expect(result.current.receipts[0]).not.toHaveProperty("request");
    expect(mocks.execute).toHaveBeenCalledTimes(1);
});
it("guards schema template promises against draft edits and retains save failures", async () => {
    mocks.templates.mockResolvedValue([TEMPLATE]);
    const d = deferred<ResultEnvelope<TopicDetail>>();
    mocks.schema.mockReturnValueOnce(d.promise);
    const { result } = renderHook(() => useBrokerPlayground(CONNECTION, target));
    await waitFor(() => expect(result.current.templates).toHaveLength(1));
    act(() => result.current.edit({ payloadEncoding: "json", payload: '{"fresh":true}' }));
    let p!: Promise<void>;
    act(() => { p = result.current.applyTemplate(TEMPLATE.id); });
    act(() => result.current.edit({ payload: '{"newer":true}' }));
    await act(async () => { d.resolve(envelope(SCHEMA_DETAIL)); await p; });
    expect(result.current.draft.payload).toBe('{"newer":true}');
    vi.spyOn(window, "confirm").mockReturnValue(true);
    mocks.schema.mockResolvedValue(envelope(SCHEMA_DETAIL));
    mocks.save.mockRejectedValueOnce(new Error("disk full"));
    await act(() => result.current.saveTemplate("probe"));
    expect(result.current.error).toContain("disk full");
    expect(result.current.draft.payload).toBe('{"newer":true}');
    vi.restoreAllMocks();
});
it("denies readonly, missing separate JWT credential and targets outside exact allowlist", async () => {
    for (const c of [{ ...CONNECTION, readOnly: true }, { ...CONNECTION, authType: "jwt" as const, produceSecretHandleId: null }, { ...CONNECTION, produceNamespaceAllowlist: [], produceTopicAllowlist: ["persistent://public/default/different"] }]) {
        const { result, unmount } = renderHook(() => useBrokerPlayground(c, target));
        await act(() => result.current.prepare());
        expect(result.current.error).toBeTruthy();
        unmount();
    }
    expect(mocks.prepare).not.toHaveBeenCalled();
});
it("rateLimited keeps the same confirmation token for an explicit later confirm; cancel only awaiting", async () => {
    mocks.execute.mockResolvedValueOnce({ requestId: "req-1", status: "awaitingConfirmation", error: { code: "rateLimited", message: "wait", retryable: true, mayHavePublished: false } });
    const { result } = renderHook(() => useBrokerPlayground(CONNECTION, target));
    await act(() => result.current.prepare());
    const id = result.current.operation!.id;
    await act(() => result.current.execute(id));
    expect(result.current.operation?.phase).toBe("awaiting");
    expect(result.current.operation?.prepared?.confirmationToken).toBe(PREPARED.confirmationToken);
    expect(mocks.execute).toHaveBeenCalledTimes(1);
});
it('bounds aggregate UTF16 draft retention, preserves a supported maximum Base64 draft and reports eviction', () => {
    const { result, rerender } = renderHook(({ t }) => useBrokerPlayground(CONNECTION, t), { initialProps: { t: target } });
    const maxBase64 = 'A'.repeat(22369624);
    act(() => result.current.edit({ payload: maxBase64, payloadEncoding: 'base64' }));
    expect(result.current.draft.payload).toBe(maxBase64);
    for (let n = 0; n < 4; n++) {
        rerender({ t: { ...target, shortName: `large-${n}`, fullName: `persistent://public/default/large-${n}` } });
        act(() => result.current.edit({ payload: maxBase64 }));
    }
    expect(result.current.retainedTextBytes).toBeLessThanOrEqual(128 * 1024 * 1024);
    expect(result.current.notice).toMatch(/removed|evict/i);
    rerender({ t: target });
    expect(result.current.draft.payload).toBe('');
});
it('keeps unset versus empty key, duplicate property and event time validation exact', async () => {
    const { result } = renderHook(() => useBrokerPlayground(CONNECTION, target));
    act(() => result.current.edit({ payload: 'ordinary plaintext', keyEnabled: true, key: '', propertiesText: 'a=1\na=2' }));
    await act(() => result.current.prepare());
    expect(result.current.error).toMatch(/duplicated/);
    expect(mocks.prepare).not.toHaveBeenCalled();
    act(() => result.current.edit({ propertiesText: 'a=1', eventTimeMs: '9007199254740992' }));
    await act(() => result.current.prepare());
    expect(result.current.error).toMatch(/Event time/);
    act(() => result.current.edit({ eventTimeMs: '0', keyEncoding: 'base64', key: 'bad!' }));
    await act(() => result.current.prepare());
    expect(result.current.error).toMatch(/base64/);
    act(() => result.current.edit({ key: '' }));
    await act(() => result.current.prepare());
    expect(mocks.prepare.mock.calls[0][0]).toMatchObject({ payload: 'ordinary plaintext', key: '', keyEncoding: 'base64', eventTimeMs: 0 });
});
it('cancel claims only an awaiting confirmation and uses its frozen request token once', async () => {
    const d = deferred<SendExecuteResponse>();
    mocks.cancel.mockReturnValueOnce(d.promise);
    const { result } = renderHook(() => useBrokerPlayground(CONNECTION, target));
    await act(() => result.current.prepare());
    const id = result.current.operation!.id;
    let p!: Promise<void>;
    act(() => { p = result.current.cancel(id); void result.current.cancel(id); void result.current.execute(id); });
    expect(mocks.cancel).toHaveBeenCalledTimes(1);
    expect(mocks.cancel).toHaveBeenCalledWith({ requestId: PREPARED.requestId, confirmationToken: PREPARED.confirmationToken });
    expect(mocks.execute).not.toHaveBeenCalled();
    await act(async () => { d.resolve({ requestId: 'req-1', status: 'cancelledBeforeSend', startedAt: null, endedAt: 1, messageId: null, partition: null, producerName: null, closeConfirmed: null, error: null }); await p; });
    await act(() => result.current.cancel(id));
    expect(mocks.cancel).toHaveBeenCalledTimes(1);
});
it('blocks a saved confirmation after same-ID config rotation and ignores history after draft edit', async () => {
    const history = deferred<import('@penguin/broker-contracts').SendHistoryEntry[]>();
    const { result, rerender } = renderHook(({ c, t }) => useBrokerPlayground(c, t), { initialProps: { c: CONNECTION, t: target } });
    await act(() => result.current.prepare());
    const id = result.current.operation!.id;
    rerender({ c: { ...CONNECTION, configVersion: 2 }, t: { ...target, configVersion: 2 } });
    await act(() => result.current.execute(id));
    expect(mocks.execute).not.toHaveBeenCalled();
    expect(result.current.operations[0].error).toMatch(/configuration/);
    mocks.history.mockReturnValueOnce(history.promise);
    let p!: Promise<void>;
    act(() => { p = result.current.refreshHistory(); });
    act(() => result.current.edit({ payload: 'new' }));
    await act(async () => { history.resolve([{ requestId: 'obsolete' }] as never); await p; });
    expect(result.current.history).toEqual([]);
});
it('does not revive an obsolete prepare across A to B to A navigation', async () => {
    const d = deferred<SendPrepareResponse>();
    mocks.prepare.mockReturnValueOnce(d.promise);
    const { result, rerender } = renderHook(({ t }) => useBrokerPlayground(CONNECTION, t), { initialProps: { t: target } });
    let p!: Promise<void>;
    act(() => { p = result.current.prepare(); });
    rerender({ t: other });
    rerender({ t: target });
    await act(async () => { d.resolve(PREPARED); await p; });
    expect(result.current.operation).toBeNull();
    expect(mocks.execute).not.toHaveBeenCalled();
});
it('caps live operations without evicting pending sends and retains only fifty metadata receipts', async () => {
    mocks.execute.mockResolvedValue({ requestId: 'req-1', status: 'accepted', startedAt: 1, endedAt: 2, messageId: 'id', partition: null, producerName: 'p', closeConfirmed: true, error: null });
    const { result } = renderHook(() => useBrokerPlayground(CONNECTION, target));
    for (let n = 0; n < 52; n++) {
        await act(() => result.current.prepare());
        await act(() => result.current.execute(result.current.operation!.id));
    }
    expect(result.current.receipts).toHaveLength(50);
    expect(result.current.operations).toHaveLength(0);
    expect(result.current.receipts.every(r => !('request' in r) && !('confirmationToken' in r))).toBe(true);
});
it('actual workspace tab thirteen preserves the pending Sending target and original terminal receipt', async () => {
    const { useBrokerWorkspace } = await import('../useBrokerWorkspace');
    const d = deferred<SendExecuteResponse>();
    mocks.execute.mockReturnValueOnce(d.promise);
    const { result } = renderHook(() => {
        const workspace = useBrokerWorkspace({ connections: [CONNECTION], activeId: CONNECTION.id, state: 'ready', setActive: vi.fn(), save: vi.fn(), remove: vi.fn(), test: vi.fn() }, { persist: false });
        const playground = useBrokerPlayground(workspace.connection, workspace.playgroundTarget, workspace.protectSendTarget);
        return { workspace, playground };
    });
    act(() => { result.current.workspace.openTopic(target); result.current.workspace.openPlayground(target); });
    await act(() => result.current.playground.prepare());
    let pending!: Promise<void>;
    act(() => { pending = result.current.playground.execute(result.current.playground.operation!.id); });
    act(() => {
        for (let n = 0; n < 12; n++)
            result.current.workspace.openTopic({ ...target, shortName: `next-${n}`, fullName: `persistent://public/default/next-${n}` });
        result.current.workspace.setDestination('playground');
    });
    expect(result.current.workspace.tabs).toHaveLength(12);
    expect(result.current.workspace.tabs.some(t => t.target.fullName === target.fullName)).toBe(true);
    await act(async () => { d.resolve({ requestId: 'req-1', status: 'accepted', startedAt: 1, endedAt: 2, messageId: 'original', partition: null, producerName: 'p', closeConfirmed: true, error: null }); await pending; });
    expect(result.current.playground.receipts[0].target).toMatchObject({ connectionId: target.connectionId, configVersion: target.configVersion, environmentFingerprint: target.environmentFingerprint, fullName: target.fullName, persistent: true });
    expect(mocks.execute).toHaveBeenCalledTimes(1);
});
it('refuses operation five while retaining four exact pending request identities', async () => {
    const d = deferred<SendPrepareResponse>();
    mocks.prepare.mockReturnValue(d.promise);
    const { result, rerender } = renderHook(({ t }) => useBrokerPlayground(CONNECTION, t), { initialProps: { t: target } });
    const pending: Promise<void>[] = [];
    for (let n = 0; n < 5; n++) {
        rerender({ t: { ...target, shortName: `pending-${n}`, fullName: `persistent://public/default/pending-${n}` } });
        act(() => { pending.push(result.current.prepare()); });
    }
    expect(mocks.prepare).toHaveBeenCalledTimes(4);
    expect(result.current.operations).toHaveLength(4);
    expect(result.current.error).toMatch(/Four operations/);
    await act(async () => { d.resolve(PREPARED); await Promise.all(pending); });
    expect(result.current.operations).toHaveLength(0);
});
it('fails closed on a missing or mismatched native confirmation preview', async () => {
    const { result } = renderHook(() => useBrokerPlayground(CONNECTION, target));
    mocks.prepare.mockResolvedValueOnce({ ...PREPARED, preview: null });
    await act(() => result.current.prepare());
    expect(result.current.operation).toBeNull();
    expect(result.current.error).toMatch(/preview/);
    mocks.prepare.mockResolvedValueOnce({ ...PREPARED, preview: { ...PREPARED.preview!, configVersion: 88 } });
    await act(() => result.current.prepare());
    expect(result.current.operation).toBeNull();
    expect(result.current.error).toMatch(/identity/);
    expect(mocks.execute).not.toHaveBeenCalled();
});
it('retains native prepare rejection metadata under its original target after navigation', async () => {
    mocks.prepare.mockResolvedValueOnce({ ...PREPARED, status: 'rejected', confirmationToken: null, preview: null, error: { code: 'targetNotAllowed', message: 'Denied by native policy', retryable: false, mayHavePublished: false } });
    const { result, rerender } = renderHook(({ t }) => useBrokerPlayground(CONNECTION, t), { initialProps: { t: target } });
    await act(() => result.current.prepare());
    rerender({ t: other });
    expect(result.current.receipts[0].target).toEqual(target);
    expect(result.current.receipts[0].result.error?.code).toBe('targetNotAllowed');
    expect(mocks.execute).not.toHaveBeenCalled();
});
it('counts an in-flight template request in the aggregate retention budget', async () => {
    const d = deferred<ResultEnvelope<TopicDetail>>();
    mocks.schema.mockReturnValueOnce(d.promise);
    const { result } = renderHook(() => useBrokerPlayground(CONNECTION, target));
    act(() => result.current.edit({ payload: 'x'.repeat(1024 * 1024) }));
    const before = result.current.retainedTextBytes;
    let pending!: Promise<void>;
    act(() => { pending = result.current.saveTemplate('pending'); });
    expect(result.current.retainedTextBytes).toBeGreaterThan(before);
    act(() => result.current.edit({ payload: 'new draft' }));
    await act(async () => { d.resolve(envelope(SCHEMA_DETAIL)); await pending; });
    expect(result.current.retainedTextBytes - result.current.historyTextBytes).toBe(18);
    expect(mocks.save).not.toHaveBeenCalled();
});
it.each([
    { propertiesText: 'unfinished-property' },
    { keyEnabled: true, keyEncoding: 'base64' as const, key: 'not base64!' },
    { eventTimeMs: '-1' },
])('valid template replaces invalid discarded draft metadata: %j', async (invalid) => {
    mocks.templates.mockResolvedValue([TEMPLATE]);
    const { result } = renderHook(() => useBrokerPlayground(CONNECTION, target));
    await waitFor(() => expect(result.current.templates).toHaveLength(1));
    act(() => result.current.edit({ payloadEncoding: 'json', payload: '{}', ...invalid }));
    await act(() => result.current.applyTemplate(TEMPLATE.id));
    expect(result.current.draft).toMatchObject({ payload: '{"id":1}', propertiesText: '', keyEnabled: false, key: '', keyEncoding: 'utf8', eventTimeMs: '' });
    expect(mocks.schema).toHaveBeenCalledTimes(1);
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(mocks.execute).not.toHaveBeenCalled();
});
it('keeps exact payload history across target remounts, isolates configuration and freezes Undo during Prepare', async () => {
    const { result, rerender } = renderHook(({ c, t }) => useBrokerPlayground(c, t), { initialProps: { c: CONNECTION, t: target } });
    const original = ' {"n":9007199254740993123,"s":"\\u4f60"}\r\n';
    act(() => result.current.edit({ payload: original }));
    act(() => result.current.edit({ payload: 'changed' }));
    rerender({ c: CONNECTION, t: other });
    act(() => result.current.undo());
    expect(result.current.draft.payload).toBe('');
    rerender({ c: CONNECTION, t: target });
    act(() => result.current.undo());
    expect(result.current.draft.payload).toBe(original);
    act(() => result.current.redo());
    expect(result.current.draft.payload).toBe('changed');
    rerender({ c: { ...CONNECTION, configVersion: 2 }, t: { ...target, configVersion: 2 } });
    act(() => result.current.undo());
    expect(result.current.draft.payload).toBe('');
    rerender({ c: CONNECTION, t: target });
    const pending = deferred<SendPrepareResponse>();
    mocks.prepare.mockReturnValueOnce(pending.promise);
    let request!: Promise<void>;
    act(() => { request = result.current.prepare(); });
    act(() => result.current.undo());
    act(() => result.current.redo());
    expect(result.current.draft.payload).toBe('changed');
    await act(async () => { pending.resolve(PREPARED); await request; });
    act(() => result.current.undo());
    expect(result.current.draft.payload).toBe('changed');
    expect(mocks.execute).not.toHaveBeenCalled();
});
it('evicts historical snapshots before drafts within the shared budget while maximum Base64 Prepare remains possible', async () => {
    const { result } = renderHook(() => useBrokerPlayground(CONNECTION, target));
    const maximum = 'A'.repeat(22369622) + '=='; // Exactly 16 MiB decoded.
    act(() => result.current.edit({ payload: maximum, payloadEncoding: 'base64' }));
    act(() => result.current.edit({ payload: 'small' }));
    expect(result.current.historyTextBytes).toBe(maximum.length * 2);
    act(() => result.current.edit({ payload: maximum }));
    expect(result.current.retainedTextBytes).toBeLessThanOrEqual(128 * 1024 * 1024);
    await act(() => result.current.prepare());
    expect(mocks.prepare.mock.calls[0][0].payload).toBe(maximum);
    expect(result.current.draft.payload).toBe(maximum);
    expect(result.current.retainedTextBytes).toBeLessThanOrEqual(128 * 1024 * 1024);
    expect(result.current.notice).toMatch(/Undo\/Redo history was evicted/);
    expect(mocks.execute).not.toHaveBeenCalled();
});
it('refuses an Undo that would overflow the draft with newer metadata without consuming history', () => {
    const { result } = renderHook(() => useBrokerPlayground(CONNECTION, target));
    const large = 'x'.repeat(24 * 1024 * 1024);
    act(() => result.current.edit({ payload: large }));
    act(() => result.current.edit({ payload: 'small', propertiesText: 'x=y' }));
    act(() => result.current.undo());
    expect(result.current.draft.payload).toBe('small');
    expect(result.current.canUndo).toBe(true);
    expect(result.current.error).toMatch(/history and draft were preserved/);
    act(() => result.current.edit({ propertiesText: '' }));
    act(() => result.current.undo());
    expect(result.current.draft.payload).toBe(large);
});
it('does not apply a template after Prepare freezes the draft during the fresh-schema request', async () => {
    mocks.templates.mockResolvedValue([TEMPLATE]);
    const schema = deferred<ResultEnvelope<TopicDetail>>();
    mocks.schema.mockReturnValueOnce(schema.promise);
    const { result } = renderHook(() => useBrokerPlayground(CONNECTION, target));
    await waitFor(() => expect(result.current.templates).toHaveLength(1));
    act(() => result.current.edit({ payloadEncoding: 'json', payload: '{"current":true}' }));
    let applying!: Promise<void>;
    act(() => { applying = result.current.applyTemplate(TEMPLATE.id); });
    await waitFor(() => expect(mocks.schema).toHaveBeenCalledTimes(1));
    await act(() => result.current.prepare());
    await act(async () => { schema.resolve(envelope(SCHEMA_DETAIL)); await applying; });
    expect(result.current.draft.payload).toBe('{"current":true}');
    expect(result.current.error).toMatch(/frozen/);
    expect(mocks.prepare.mock.calls[0][0].payload).toBe('{"current":true}');
    expect(mocks.execute).not.toHaveBeenCalled();
});
it('validates incoming template fields even when replacing invalid old metadata', async () => {
    mocks.templates.mockResolvedValue([{ ...TEMPLATE, key: 'bad!', keyEncoding: 'base64' }]);
    const { result } = renderHook(() => useBrokerPlayground(CONNECTION, target));
    await waitFor(() => expect(result.current.templates).toHaveLength(1));
    act(() => result.current.edit({ payloadEncoding: 'json', payload: '{}', propertiesText: 'unfinished-property' }));
    await act(() => result.current.applyTemplate(TEMPLATE.id));
    expect(result.current.draft.payload).toBe('{}');
    expect(result.current.error).toMatch(/base64/);
    expect(mocks.schema).toHaveBeenCalledTimes(1);
    expect(mocks.prepare).not.toHaveBeenCalled();
});
