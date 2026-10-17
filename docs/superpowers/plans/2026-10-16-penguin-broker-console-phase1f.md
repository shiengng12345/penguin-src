# Penguin Broker Console Phase 1f — Send Drawer, Create Topic, Connections and Cutover Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Finish Phase 1: the Send drawer (§4.3, drafts kept per connection revision for the app session — ruling P4) on top of the unchanged prepare → frozen preview → execute state machine, Create Topic (§4.6), Connections with full diagnostics (§4.7), and the cutover that makes the console the only Broker UI — old destinations, their components and the legacy loading IPC commands are removed, the Playwright suite and the Phase E measurements are retargeted to the console, and the five core flows are walked natively on local Pulsar.

**Architecture:** `BrokerConsolePage` (Plan 1e) becomes the single owner of `useBrokerPlayground` (so drafts survive closing the drawer), the single drawer slot, the create dialog and the Connections page; `BrokerPage` mounts it. The playground hook keeps its state machine byte for byte and gains two additive options: an injected schema reader (the console routes it through the opened-topic workspace query, so a template action can never load an unopened topic) and an `unsentTargets` view for the connection-switch guard. The cutover deletes every component reachable only from the five-destination UI, unregisters `broker_get_overview`, `broker_get_topic_detail`, `broker_get_topic_detail_observe`, `broker_list_topics` and `broker_list_non_persistent_topics` from the invoke handler (their Rust functions stay for the existing integration tests), and pins the result with the IPC load-class test: the only registered loading command is `broker_get_topic_workspace`.

**Tech Stack:** React 19, TypeScript, CodeMirror 6 (existing `BrokerMessageEditor`), Vitest + Testing Library, Playwright (Chromium, isolated IPC fixtures), Node `node:test`, Tauri 2 / Rust for the command registry.

**Spec:** `docs/superpowers/specs/2026-10-16-penguin-broker-console-redesign-design.md` (§3, §3.1, §4.3, §4.6, §4.7, §5 responsiveness, §6.2, §7, §8, §9 Invariants 1, 2, 5, 6, 7, 9, §11 browser and native) and `docs/broker/console-redesign-phase0-report.md` (V6, V6b, V6c). Depends on Plans 1a–1e.

## Phase 1 plan set

Phase 1 is too large for one plan. It is split into six plans; each one ends with working, tested software and is executed in order.

| Plan | File | Delivers |
|---|---|---|
| 1a | `2026-10-16-penguin-broker-console-phase1a.md` | Non-loading backend reads, Admin pool, settings, policy model, snapshot, summaries, existence/name commands, contracts |
| 1b | `2026-10-16-penguin-broker-console-phase1b.md` | Age-scoped stats, single write verb, session gate (Invariant 9 in Rust), open rule, workspace query, create topic, live Pulsar tests |
| 1c | `2026-10-16-penguin-broker-console-phase1c.md` | Console client, pure presentation libs, visual tokens, primitives, top bar status, workspace state v2 + session hook, shell, browser harness |
| 1d | `2026-10-16-penguin-broker-console-phase1d.md` | Topics home (KPI row, virtualised table, filters), Subscriptions ranking page, ⌘K |
| 1e | `2026-10-16-penguin-broker-console-phase1e.md` | Topic workspace: open confirm, Overview/Messages shell/Subscriptions/Producers/Config, charts, gone states |
| 1f | `2026-10-16-penguin-broker-console-phase1f.md` (this file) | Send drawer, Create Topic, Connections, cutover + retirement of old destinations/commands, browser and native verification, docs |


## Global Constraints

These apply to every task in every Phase 1 plan (1a–1f).

- **Invariant 9 (spec §9):** "A background read never loads a topic the user has not opened in this session." Table, summary row, Subscriptions page, ⌘K, Send target chooser and every periodic refresh outside an opened topic's workspace use only the namespace topic lists and `broker-stats/topics`. Loading reads (`/stats`, `partitioned-stats`, `internalStats`, `examinemessage`, `messageid`, `ledger/…`, `inactiveTopicPolicies?applied=true`, and any read not proven non-loading by Phase 0 V6c) are issued only for a topic opened in this session through the §4.2 rule. The one named exception (Ruling F6, spec §7) is the Send prepare step's `latestSchema` read: it is part of the explicit send action, issued only when the user asks for the preview after the drawer has shown the §4.6 consequence sentence.
- **A read not proven non-loading by V6c is treated as loading** (spec §6.1). In this plan set that classifies `topicPartitions`, `latestSchema` and `schemaVersion` as loading too.
- **Invariant 7:** the admin allowlist contains exactly one write verb (`PUT`, create topic). Tests assert the full allowlist. **Invariant 8:** no `subscription/*/position/*` route is ever registered.
- **Invariant 6:** unknown is never rendered as zero; partial coverage is never presented as complete. A measured `0` renders `0`; unavailable renders `—` plus an ⓘ reason.
- **Backlog wording (spec §3.2, §6.1):** the broker's `msgBacklog` is labelled "Backlog" with an ⓘ tooltip saying it counts entries for batched topics; never "messages". A non-zero backlog renders with `≈`; a broker-reported `0` renders `0` without `≈`.
- **Rates (spec §6.1, Phase 0 V1b):** rates are periodic broker averages over `statsUpdateFrequencyInSecs` (60 s locally, 60 s assumed and shown as assumed when unreadable); the rate series is never sampled faster than that.
- **Runtime configuration (spec §6.1):** `GET /admin/v2/brokers/configuration/runtime` is reduced in Rust to exactly `statsUpdateFrequencyInSecs`, `brokerDeleteInactiveTopicsEnabled`, `brokerDeleteInactiveTopicsMode`, `brokerDeleteInactiveTopicsFrequencySeconds`, `brokerDeleteInactiveTopicsMaxInactiveDurationSeconds`, `brokerDeleteInactivePartitionedTopicMetadataEnabled`, `topicLevelPoliciesEnabled` (seven keys; the seventh is Ruling F5, spec §4.2); the full response is never logged, cached or exported.
- **Concurrency:** at most **4** in-flight Admin requests per connection, enforced in Rust (`ADMIN_MAX_IN_FLIGHT_PER_CONNECTION = 4`).
- **Redirects:** the adapter never follows a 3xx (existing allowlist policy); a 307 is `READ_ONLY_BLOCKED`.
- **Source-scan rule (existing test `tests/broker-phase-b-docs.test.mjs`):** `observe.rs`, `adapters/pulsar/admin_rest.rs`, `ports.rs`, `commands/topic_detail.rs`, `commands/cache_read.rs` and `capability.rs` must contain no `.post(`/`.put(`/`.delete(`/`.patch(` call and no standalone `consumer` token (so no identifier such as `consumer_count` in those six files; `consumers` is allowed). New write code lives only in `adapters/pulsar/admin_write.rs` (Plan 1b).
- **File size:** every new source file stays at or under 400 lines (convention stated in `src-tauri/src/broker/commands/mod.rs`); split by responsibility when a file would grow past it.
- **Live tests** run only inside a run-scoped scratch namespace `public/penguin-p1-rs-<tag>-<pid>-<ms>` on local Pulsar 4.2.4 (container `broker-pulsar-local`, admin `http://localhost:8080`, which holds real business topics), guarded exactly like `scratch_guard` in `src-tauri/tests/broker_console_p0.rs`, with panic-safe cleanup; they are `#[ignore]` and run with `rtk proxy cargo test …`.
- **Working tree:** ~400 pre-existing uncommitted changes exist from earlier work. Treat them as current reality. **Stage only the files your task lists, by explicit path. Never `git add -A`, `git add .` or `git commit -a`.** Commit messages end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- **Commands:** Rust unit tests `cd src-tauri && rtk proxy cargo test --lib <filter>`; Rust integration tests `cd src-tauri && rtk proxy cargo test --test <file>`; contracts `pnpm -F @penguin/broker-contracts build` before any `node --test` or `pnpm test:ui` run that imports `@penguin/broker-contracts` (both resolve its `dist/`); Vitest `pnpm test:ui -- <path>`.
- **UI copy (spec §3.2):** primary UI has no explanatory sentences; errors, partial coverage and consequences keep exactly one short sentence; raw evidence lives behind ⓘ or an "Evidence" disclosure.


## Review Focus

1. **Changing the Send target while a frozen preview is waiting** (the chooser in another namespace, or a pasted URI): the chooser may use only namespace topic lists and `broker_find_topic`, the waiting preview must be cancelled through `broker_cancel_send` before the new target is shown, and Confirm can never send the old bytes to the new target. Pinned by `the_target_chooser_uses_only_lists_and_discards_a_frozen_preview` (Task 3).
2. **A send whose outcome is unknown** (connection dropped after execute): the drawer shows one sentence, no Confirm button returns and nothing is retried; the receipt stays with its topic when the drawer is closed and reopened. Pinned by `unknown_outcome_is_terminal_in_the_drawer` (Task 3) and `drafts_and_receipts_survive_closing_the_drawer` (Task 4).
3. **Creating a partitioned topic under a deleting or unknown inactive-topic policy:** success must not open the topic (opening would load its partitions and GC would delete them while the name stays taken); it shows the created state with an Open button that goes through the open rule and its confirm. Pinned by `a_partitioned_create_under_a_deleting_policy_does_not_auto_open` (Task 5).
4. **After the cutover no loading read is reachable outside an opened workspace:** the only registered loading command is `broker_get_topic_workspace`, and a schema-bound template on a topic that is not open fails closed with one sentence instead of reading its schema. Pinned by `only_the_workspace_query_is_a_registered_loading_command` (Task 7) and `schema_reads_go_through_the_opened_workspace_only` (Task 4).
5. **Switching connection with unsent drafts or a pending confirmation, or leaving the module:** the console asks exactly once, keeps the drafts with their connection revision (also across Home and back, ruling P4), and a Connections editor with unsaved fields still gets its own discard prompt first. Pinned by `switching_connection_with_unsent_drafts_asks_once` (Task 4), `the_editor_guard_runs_before_the_draft_guard` (Task 6) and `drafts_survive_leaving_the_module_and_returning` (Task 8).

## File Structure

| Path | Action | Responsibility |
|---|---|---|
| `src/hooks/useBrokerPlayground.ts` | Modify | Injected schema reader; `unsentTargets`; accepted-revision tracking; store factory + `store` option (P4). State machine unchanged |
| `src/lib/broker-console/send-session-store.ts` | Create | App-session send store so drafts survive leaving the module (ruling P4) |
| `src/lib/broker-console/send.ts` | Create | Send lock reason, target load state, receipt sentence |
| `src/components/broker/console/send/*.tsx` | Create | `SendDrawer`, `SendTargetChooser`, `SendEditTab`, `SendPreviewCard`, `SendResultCard` |
| `src/components/broker/console/BrokerConsolePage.tsx` | Modify | Owns the playground, drawer, create dialog, Connections page, connection-switch guard |
| `src/components/broker/console/SwitchConnectionDialog.tsx` | Create | One prompt for unsent drafts on connection switch |
| `src/lib/broker-console/create-topic.ts` | Create | Name/partition validation mirroring Rust, URI preview, auto-open decision |
| `src/components/broker/console/create/CreateTopicDialog.tsx` | Create | §4.6 dialog |
| `src/lib/broker-console/diagnostic-export.ts` | Create | Phase D export document from an opened topic's workspace observation |
| `src/components/broker/console/connections/*.tsx` | Create | `ConnectionsPage`, `ConnectionList`, `ConnectionDetail`, `ConnectionDiagnostics`, `DiagnosticExportDialog` |
| `src/components/broker/BrokerPage.tsx` | Rewrite | Mounts `BrokerConsolePage`; exports `BrokerNavigationGuard` |
| `src/App.tsx` | Modify | Guard type import path |
| Legacy UI (59 source files, 27 tests, 6 browser files; listed in Task 7) | Delete | Five-destination UI, its hooks, styles and tests |
| `src-tauri/src/lib.rs` | Modify | Unregister five legacy commands |
| `src/lib/broker-console/ipc-classes.ts` (+ test) | Modify | Drop legacy commands; one loading command |
| `e2e/broker-panel-harness.tsx`, `tests/e2e/*` | Modify / Create / Delete | Console flows on the existing fixture; screens × states × viewports × palettes on the console harness |
| `e2e/phase-e-normal-protocol.mjs` (+ `.d.mts`), `e2e/phase-e-measurement-mode.mjs` (+ `.d.mts`), `src/diagnostics/phase-e-normal-observer.ts`, `scripts/broker-phase-e-normal-fixture.mjs`, `tests/broker-phase-e-*.test.mjs`, `e2e/phase-e-workspace-protocol.md` | Modify | Phase E measures Connections → Topics and the Topics filter |
| `src/components/broker/console/topics/TopicsPage.tsx` | Modify | `data-console-topics-result` completed-view attribute |
| `docs/pulsar-panel-progress.md`, `docs/broker/console-phase1-native-walkthrough.md` | Modify / Create | Checkpoint and native evidence |

---
### Task 1: Playground hook — injected schema reader and unsent-draft view

**Files:**
- Modify: `src/hooks/useBrokerPlayground.ts`
- Modify: `src/hooks/__tests__/useBrokerPlayground.test.tsx`

**Interfaces:**
- Consumes: existing `useBrokerPlayground` internals; `ObserveValue`, `SchemaObservationDto` (contracts).
- Produces:
  - `export interface BrokerPlaygroundOptions { readLatestSchema?(target: BrokerTopicRef): Promise<ObserveValue<SchemaObservationDto>> }`.
  - `useBrokerPlayground(connection, target, protectSendTarget?, options?: BrokerPlaygroundOptions)` — fourth parameter added; without a reader, schema-bound template actions fail with `"Open this topic to check its schema."`.
  - `BrokerSendOperation.draftRevision: number` (the draft revision that was frozen).
  - `BrokerPlaygroundController.unsentTargets: string[]` — full names, on the current connection revision, whose draft has content not yet accepted by the broker, plus every target with a pending operation.
  - The prepare → frozen preview → execute / cancel state machine, its error texts and its retention limits are unchanged (Invariant 2).

- [ ] **Step 1: Write the failing tests**

In `src/hooks/__tests__/useBrokerPlayground.test.tsx`:

Replace

```ts
import { useBrokerPlayground } from "../useBrokerPlayground";
const mocks = vi.hoisted(() => ({ prepare: vi.fn(), execute: vi.fn(), cancel: vi.fn(), schema: vi.fn(), history: vi.fn(), templates: vi.fn(), save: vi.fn(), remove: vi.fn() }));
vi.mock("@/lib/broker-client", () => ({ prepareSend: mocks.prepare, executeSend: mocks.execute, cancelSend: mocks.cancel, getTopicDetailObserve: mocks.schema, listSendHistory: mocks.history }));
```

with

```ts
import type { BrokerTopicRef } from "@/lib/broker-workspace";
import { useBrokerPlayground as useBrokerPlaygroundHook } from "../useBrokerPlayground";
const mocks = vi.hoisted(() => ({ prepare: vi.fn(), execute: vi.fn(), cancel: vi.fn(), schema: vi.fn(), history: vi.fn(), templates: vi.fn(), save: vi.fn(), remove: vi.fn() }));
vi.mock("@/lib/broker-client", () => ({ prepareSend: mocks.prepare, executeSend: mocks.execute, cancelSend: mocks.cancel, listSendHistory: mocks.history }));
// The console injects a reader that goes through the opened-topic workspace
// query; these tests inject the same shape over the `schema` mock.
async function readLatestSchema() {
    const envelope = await mocks.schema() as ResultEnvelope<TopicDetail>;
    if (!envelope.data) throw new Error(envelope.error?.message ?? "Schema observation unavailable.");
    return envelope.data.observe.latestSchema;
}
const useBrokerPlayground = (c: BrokerConnection | null, t: BrokerTopicRef | null, protect?: (key: string, protect: boolean) => void) =>
    useBrokerPlaygroundHook(c, t, protect, { readLatestSchema });
```

Delete the whole test `it('actual workspace tab thirteen preserves the pending Sending target and original terminal receipt', …)` (it drives `useBrokerWorkspace`, which Task 7 deletes; the console equivalent is `drafts_and_receipts_survive_closing_the_drawer` in Task 4).

Append at the end of the file:

```ts
it('schema_reads_fail_closed_without_an_opened_topic_reader', async () => {
    mocks.templates.mockResolvedValue([TEMPLATE]);
    const { result } = renderHook(() => useBrokerPlaygroundHook(CONNECTION, target));
    await waitFor(() => expect(result.current.templates).toHaveLength(1));
    act(() => result.current.edit({ payloadEncoding: 'json', payload: '{}' }));
    await act(() => result.current.applyTemplate(TEMPLATE.id));
    expect(result.current.error).toBe('Open this topic to check its schema.');
    expect(result.current.draft.payload).toBe('{}');
    expect(mocks.schema).not.toHaveBeenCalled();
});
it('reports unsent drafts on the current connection until the broker accepts them', async () => {
    mocks.execute.mockResolvedValue({ requestId: 'req-1', status: 'accepted', startedAt: 1, endedAt: 2, messageId: 'id', partition: null, producerName: 'p', closeConfirmed: true, error: null });
    const { result, rerender } = renderHook(({ c, t }) => useBrokerPlayground(c, t), { initialProps: { c: CONNECTION, t: target as BrokerTopicRef } });
    expect(result.current.unsentTargets).toEqual([]);
    act(() => result.current.edit({ payload: 'first' }));
    expect(result.current.unsentTargets).toEqual([target.fullName]);
    rerender({ c: CONNECTION, t: other });
    act(() => result.current.edit({ payload: 'second' }));
    expect(result.current.unsentTargets.sort()).toEqual([other.fullName, target.fullName].sort());
    rerender({ c: CONNECTION, t: target });
    await act(() => result.current.prepare());
    expect(result.current.operation?.draftRevision).toBe(result.current.draft.revision);
    expect(result.current.unsentTargets.sort()).toEqual([other.fullName, target.fullName].sort());
    await act(() => result.current.execute(result.current.operation!.id));
    expect(result.current.unsentTargets).toEqual([other.fullName]);
    act(() => result.current.edit({ payload: 'first, edited after send' }));
    expect(result.current.unsentTargets.sort()).toEqual([other.fullName, target.fullName].sort());
    rerender({ c: { ...CONNECTION, id: 'conn-2' }, t: null as unknown as BrokerTopicRef });
    expect(result.current.unsentTargets).toEqual([]);
});
it('counts a rejected send as still unsent', async () => {
    mocks.execute.mockResolvedValue({ requestId: 'req-1', status: 'rejected', startedAt: 1, endedAt: 2, messageId: null, partition: null, producerName: 'p', closeConfirmed: true, error: { code: 'producerConflict', message: 'busy', retryable: false, mayHavePublished: false } });
    const { result } = renderHook(() => useBrokerPlayground(CONNECTION, target));
    act(() => result.current.edit({ payload: 'kept' }));
    await act(() => result.current.prepare());
    await act(() => result.current.execute(result.current.operation!.id));
    expect(result.current.unsentTargets).toEqual([target.fullName]);
});
```

Run: `pnpm -F @penguin/broker-contracts build && pnpm test:ui -- src/hooks/__tests__/useBrokerPlayground.test.tsx`
Expected: FAIL — the existing schema tests fail (`getTopicDetailObserve` is no longer mocked, so the hook calls an undefined function), `unsentTargets` is `undefined`, and `operation.draftRevision` is `undefined`.

- [ ] **Step 2: Implement**

In `src/hooks/useBrokerPlayground.ts`:

Replace

```ts
import { cancelSend, executeSend, getTopicDetailObserve, listSendHistory, prepareSend } from "@/lib/broker-client";
import { brokerReadKey, withBrokerRead } from "@/lib/broker-read-coordinator";
```

with

```ts
import type { ObserveValue, SchemaObservationDto } from "@penguin/broker-contracts";
import { cancelSend, executeSend, listSendHistory, prepareSend } from "@/lib/broker-client";
```

Replace

```ts
    request: SendPrepareRequest;
    prepared: SendPrepareResponse | null;
    error: string | null;
}
```

with

```ts
    request: SendPrepareRequest;
    prepared: SendPrepareResponse | null;
    error: string | null;
    /** The draft revision this operation froze; an accepted send marks it sent. */
    draftRevision: number;
}
/** Additive console hooks. The send state machine does not depend on them. */
export interface BrokerPlaygroundOptions {
    /** Reads the target's latest schema for schema-bound templates. The console
     *  supplies a reader that goes through the opened-topic workspace query, so
     *  a template action never loads a topic outside the open rule (Invariant 9). */
    readLatestSchema?(target: BrokerTopicRef): Promise<ObserveValue<SchemaObservationDto>>;
}
```

Replace

```ts
export function useBrokerPlayground(connection: BrokerConnection | null, target: BrokerTopicRef | null, protectSendTarget: (key: string, protect: boolean) => void = () => { }) {
```

with

```ts
export function useBrokerPlayground(connection: BrokerConnection | null, target: BrokerTopicRef | null, protectSendTarget: (key: string, protect: boolean) => void = () => { }, options: BrokerPlaygroundOptions = {}) {
```

Replace `sequence: 0, historyRequest: 0 }).current;` with `sequence: 0, historyRequest: 0, sentRevisions: new Map<string, number>() }).current;`.

Replace

```ts
            op = { id: `operation-${++store.sequence}`, target: { ...target }, connectionName: connection.name, phase: "preparing", request, prepared: null, error: null };
```

with

```ts
            op = { id: `operation-${++store.sequence}`, target: { ...target }, connectionName: connection.name, phase: "preparing", request, prepared: null, error: null, draftRevision: draft.revision };
```

Replace

```ts
    function finish(op: BrokerSendOperation, result: SendExecuteResponse) {
        store.operations.delete(op.id);
```

with

```ts
    function finish(op: BrokerSendOperation, result: SendExecuteResponse) {
        store.operations.delete(op.id);
        if (result.status === 'accepted')
            store.sentRevisions.set(brokerTargetKey(op.target), op.draftRevision);
```

Replace

```ts
        const request = { schemaCapabilityKnown: true, latestSchema: true };
        const envelope = await withBrokerRead(brokerReadKey('broker_get_topic_detail_observe', target, { tenant: target.tenant, namespace: target.namespace, topic: target.shortName, persistent: target.persistent, request, force: true }), () => getTopicDetailObserve(connection.id, target.tenant, target.namespace, target.shortName, target.persistent, request), { eligible: () => valid(c) });
        if (!valid(c))
            throw new Error("Draft or target changed; repeat the template action.");
        if (!envelope.data)
            throw new Error(envelope.error?.message ?? "Schema observation unavailable.");
        const observation = envelope.data.observe.latestSchema;
```

with

```ts
        if (!options.readLatestSchema)
            throw new Error("Open this topic to check its schema.");
        const observation = await options.readLatestSchema(target);
        if (!valid(c))
            throw new Error("Draft or target changed; repeat the template action.");
```

Replace `    return { historyTextBytes: store.historyText.bytes, ` with

```ts
    function unsentTargets(): string[] {
        if (!connection)
            return [];
        const names = new Set<string>();
        for (const [draftKey, d] of store.drafts) {
            const [id, version, fingerprint, fullName] = JSON.parse(draftKey) as [string, number, string, string];
            if (id !== connection.id || version !== connection.configVersion || fingerprint !== connection.environmentFingerprint)
                continue;
            const content = d.payload !== "" || d.key !== "" || d.propertiesText !== "" || d.eventTimeMs !== "";
            if (content && store.sentRevisions.get(draftKey) !== d.revision)
                names.add(fullName);
        }
        for (const op of store.operations.values())
            if (matches(connection, op.target))
                names.add(op.target.fullName);
        return [...names];
    }
    return { historyTextBytes: store.historyText.bytes, 
```

Replace `deleteTemplate, refreshHistory };` with `deleteTemplate, refreshHistory, unsentTargets: unsentTargets() };`.

(`brokerTargetKey` serialises `[connectionId, configVersion, environmentFingerprint, fullName, …]`, which is what `unsentTargets` decodes.)

- [ ] **Step 3: Run to verify pass**

Run: `pnpm test:ui -- src/hooks/__tests__/useBrokerPlayground.test.tsx`
Expected: PASS — every pre-existing test (minus the deleted workspace test) and the three new ones.

Run: `rtk proxy grep -n "getTopicDetailObserve\|withBrokerRead" src/hooks/useBrokerPlayground.ts`
Expected: no output.

- [ ] **Step 4: Commit**

```bash
git add src/hooks/useBrokerPlayground.ts src/hooks/__tests__/useBrokerPlayground.test.tsx
git commit -m "feat(broker-ui): injectable schema reader and unsent-draft view on the send controller

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 2: Send helpers — lock reason, target load state, result sentence

**Files:**
- Create: `src/lib/broker-console/send.ts`
- Create: `src/lib/broker-console/__tests__/send.test.ts`

**Interfaces:**
- Consumes: `canProduce`, `BrokerReceipt` (`@/hooks/useBrokerPlayground`); `BrokerTopicRef`; `TopicSummaries`, `TopicLoadState`, `BrokerConnection` (contracts); `effectiveLoadState` (1c Task 3).
- Produces:
  - `sendLockReason(connection: BrokerConnection | null, target: BrokerTopicRef | null): string | null` — `null` exactly when `canProduce` is true; otherwise one sentence (§4.3 "the actual lock reason").
  - `targetLoadState(summaries: TopicSummaries | null, fullName: string, nowMs: number): TopicLoadState | null` — the row's **effective** load state: a snapshot older than one stats interval makes it `unknown`, so the Send drawer's consequence sentence reappears exactly as the open confirm does (spec §4.1, review 1f I2).
  - `type ResultTone = "green" | "amber" | "red" | "grey"`; `receiptSentence(receipt: BrokerReceipt): { tone: ResultTone; text: string }`.

- [ ] **Step 1: Write the failing tests**

Create `src/lib/broker-console/__tests__/send.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import type { BrokerConnection, SendExecuteResponse } from "@penguin/broker-contracts";
import { canProduce, type BrokerReceipt } from "@/hooks/useBrokerPlayground";
import type { BrokerTopicRef } from "@/lib/broker-workspace";
import { CONNECTION, SUMMARIES } from "@/test/console-fixtures";
import { receiptSentence, sendLockReason, targetLoadState } from "../send";

const target: BrokerTopicRef = { connectionId: "c1", configVersion: 1, environmentFingerprint: "fp-1", fullName: "persistent://public/p1/orders", tenant: "public", namespace: "p1", shortName: "orders", persistent: true };

describe("sendLockReason", () => {
  const cases: Array<[string, BrokerConnection | null, BrokerTopicRef | null, string | null]> = [
    ["writable, in scope", CONNECTION, target, null],
    ["no connection", null, target, "Select an active connection."],
    ["no target", CONNECTION, null, "Choose a topic."],
    ["older revision", { ...CONNECTION, configVersion: 2 }, target, "This topic belongs to an earlier connection configuration."],
    ["read-only", { ...CONNECTION, readOnly: true }, target, "This connection is read-only."],
    ["oauth2", { ...CONNECTION, authType: "oauth2" }, target, "This authentication type cannot produce."],
    ["jwt without produce credential", { ...CONNECTION, authType: "jwt", produceSecretHandleId: null }, target, "A separate Produce credential is required."],
    ["outside scope", { ...CONNECTION, produceNamespaceAllowlist: [] }, target, "This topic is outside the connection's Produce scope."],
    ["exact topic rule", { ...CONNECTION, produceNamespaceAllowlist: [], produceTopicAllowlist: [" persistent://public/p1/orders "] }, target, null],
  ];
  it.each(cases)("%s", (_name, connection, ref, expected) => {
    expect(sendLockReason(connection, ref)).toBe(expected);
    expect(sendLockReason(connection, ref) === null).toBe(canProduce(connection, ref));
  });
});

describe("targetLoadState", () => {
  const observedAt = Date.parse((SUMMARIES.snapshot as { observedAt: string }).observedAt);
  it("reads the row's effective load state and treats an unlisted topic as unknown to the table", () => {
    expect(targetLoadState(SUMMARIES, "persistent://public/p1/idle", observedAt + 1_000)).toBe("idle");
    expect(targetLoadState(SUMMARIES, "persistent://public/p1/orders", observedAt + 1_000)).toBe("loaded");
    expect(targetLoadState(SUMMARIES, "persistent://public/elsewhere/x", observedAt + 1_000)).toBeNull();
    expect(targetLoadState(null, "persistent://public/p1/orders", observedAt + 1_000)).toBeNull();
  });

  it("a snapshot older than one stats interval makes a loaded row unknown", () => {
    expect(targetLoadState(SUMMARIES, "persistent://public/p1/orders", observedAt + 61_000)).toBe("unknown");
  });
});

describe("receiptSentence", () => {
  const receipt = (result: Partial<SendExecuteResponse>): BrokerReceipt => ({
    id: "operation-1", target, connectionName: "Local", payloadLength: 5, payloadSha256: "a".repeat(64),
    result: { requestId: "req-1", status: "accepted", startedAt: 1, endedAt: 2, messageId: "7:9:-1", partition: null, producerName: "p", closeConfirmed: true, error: null, ...result },
  });
  it("gives one sentence per terminal outcome", () => {
    expect(receiptSentence(receipt({}))).toEqual({ tone: "green", text: "Sent · message ID 7:9:-1" });
    expect(receiptSentence(receipt({ messageId: null }))).toEqual({ tone: "green", text: "Sent · message ID not reported" });
    expect(receiptSentence(receipt({ status: "unknownOutcome", messageId: null }))).toEqual({ tone: "amber", text: "Outcome unknown: the broker may have published it. It is never retried." });
    expect(receiptSentence(receipt({ status: "rejected", error: { code: "x", message: "the timeout elapsed", retryable: false, mayHavePublished: true } })).tone).toBe("amber");
    expect(receiptSentence(receipt({ status: "rejected", error: { code: "producerConflict", message: "busy", retryable: false, mayHavePublished: false } }))).toEqual({ tone: "red", text: "Rejected: busy" });
    expect(receiptSentence(receipt({ status: "cancelledBeforeSend" }))).toEqual({ tone: "grey", text: "Cancelled before sending." });
  });
});
```

Run: `pnpm test:ui -- src/lib/broker-console/__tests__/send.test.ts`
Expected: FAIL — `Failed to resolve import "../send"`.

- [ ] **Step 2: Implement**

Create `src/lib/broker-console/send.ts`:

```ts
// Spec §4.3: the drawer shows the actual lock reason, the target's load state
// drives the inactive-topic consequence, and every terminal send outcome is
// one sentence. The unknown outcome is terminal and never retried (Invariant 2).
import type { BrokerConnection, TopicLoadState, TopicSummaries } from "@penguin/broker-contracts";
import type { BrokerReceipt } from "@/hooks/useBrokerPlayground";
import type { BrokerTopicRef } from "@/lib/broker-workspace";
import { effectiveLoadState } from "./values";

export function sendLockReason(connection: BrokerConnection | null, target: BrokerTopicRef | null): string | null {
  if (!connection) return "Select an active connection.";
  if (!target) return "Choose a topic.";
  if (target.connectionId !== connection.id || target.configVersion !== connection.configVersion || target.environmentFingerprint !== connection.environmentFingerprint) {
    return "This topic belongs to an earlier connection configuration.";
  }
  if (connection.readOnly) return "This connection is read-only.";
  if (connection.authType !== "none" && connection.authType !== "jwt") return "This authentication type cannot produce.";
  if (connection.authType === "jwt" && !connection.produceSecretHandleId) return "A separate Produce credential is required.";
  const scope = `${target.tenant}/${target.namespace}`;
  const allowed = (connection.produceNamespaceAllowlist ?? []).some((value) => value.trim() === scope)
    || (connection.produceTopicAllowlist ?? []).some((value) => value.trim() === target.fullName);
  return allowed ? null : "This topic is outside the connection's Produce scope.";
}

export function targetLoadState(summaries: TopicSummaries | null, fullName: string, nowMs: number): TopicLoadState | null {
  const row = summaries?.rows.find((candidate) => candidate.fullName === fullName);
  return summaries && row ? effectiveLoadState(row, summaries.snapshot, summaries.statsUpdateFrequency, nowMs) : null;
}

export type ResultTone = "green" | "amber" | "red" | "grey";

export function receiptSentence(receipt: BrokerReceipt): { tone: ResultTone; text: string } {
  const result = receipt.result;
  if (result.status === "unknownOutcome" || result.error?.mayHavePublished) {
    return { tone: "amber", text: "Outcome unknown: the broker may have published it. It is never retried." };
  }
  if (result.status === "accepted") return { tone: "green", text: `Sent · message ID ${result.messageId ?? "not reported"}` };
  if (result.status === "rejected") return { tone: "red", text: `Rejected: ${result.error?.message ?? "the broker refused the message"}` };
  if (result.status === "cancelledBeforeSend") return { tone: "grey", text: "Cancelled before sending." };
  return { tone: "grey", text: `Status: ${result.status}` };
}
```

- [ ] **Step 3: Run to verify pass**

Run: `pnpm test:ui -- src/lib/broker-console/__tests__/send.test.ts`
Expected: PASS (12 tests).

- [ ] **Step 4: Commit**

```bash
git add src/lib/broker-console/send.ts src/lib/broker-console/__tests__/send.test.ts
git commit -m "feat(broker-ui): send lock reasons, target load state and result sentences

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 3: The Send drawer — target chooser, Edit / History, frozen preview, result

**Files:**
- Create: `src/components/broker/console/send/SendTargetChooser.tsx`, `SendEditTab.tsx`, `SendPreviewCard.tsx`, `SendResultCard.tsx`, `SendDrawer.tsx`
- Create: `src/components/broker/console/__tests__/send-drawer.test.tsx`
- Modify: `src/components/broker/console/console.css` (append)

**Interfaces:**
- Consumes: `BrokerPlaygroundController`, `BrokerSendOperation`, `BrokerReceipt` (Task 1); `sendLockReason`, `receiptSentence` (Task 2); `sendConsequence` (1c Task 2); `ConsoleDrawer`, `ConsoleSelect`, `InfoTip` (1c Task 5); `listTopicNames`, `findTopic` (1c Task 1); `useTopologyOptions` (1d Task 4); `BrokerMessageEditor`, `BrokerMessageOptions`, `BrokerTemplateMenu`, `BrokerSendHistory`, `BrokerSendHistoryDetail` (existing, kept); `formatBrokerJson` (`@/lib/broker-message-format`); `parseBrokerFullTopicName`, `brokerTargetKey`.
- Produces:
  - `SendTargetChooser({ connection: BrokerConnection | null; target: BrokerTopicRef; disabled: boolean; onChoose(target: BrokerTopicRef, partitioned: boolean): void | Promise<void> })` — button `Change target`; group `Choose a target topic` with selects `Tenant` / `Namespace`, input `Find or paste a topic URI`, list `Topics`; uses only `broker_list_tenants`, `broker_list_namespaces`, `broker_list_topic_names`, `broker_find_topic`.
  - `SendEditTab({ controller: BrokerPlaygroundController })`.
  - `SendPreviewCard({ operation: BrokerSendOperation; controller: BrokerPlaygroundController })` — region `Frozen preview`.
  - `SendResultCard({ receipt: BrokerReceipt })` — region `Send result`.
  - `SendDrawer({ connection: BrokerConnection | null; controller: BrokerPlaygroundController; target: BrokerTopicRef; loadState: TopicLoadState | null; policy: ObserveValue<EffectiveInactivePolicy> | null; policyPending: boolean; partitioned: boolean; expanded: boolean; onExpandedChange(next: boolean): void; onChangeTarget(target: BrokerTopicRef, partitioned: boolean): void; onConnectionSettings(): void; onClose(): void })` — `ConsoleDrawer` titled `Send to <short name>`; tabs `Edit` / `History` (tablist `Send sections`); one primary action per stage in the footer: `Preview ⌘↵` → `Confirm send` (+ `Cancel`).

- [ ] **Step 1: Write the failing tests**

Create `src/components/broker/console/__tests__/send-drawer.test.tsx`:

```tsx
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BrokerConnection, EffectiveInactivePolicy, ObserveValue, SendPrepareRequest, TopicLoadState } from "@penguin/broker-contracts";
import { useBrokerPlayground, type BrokerPlaygroundController } from "@/hooks/useBrokerPlayground";
import { ipcLoadClass } from "@/lib/broker-console/ipc-classes";
import type { BrokerTopicRef } from "@/lib/broker-workspace";
import { CONNECTION, READ_ONLY_CONNECTION, V6B_POLICY, defaultHandlers } from "@/test/console-fixtures";

const ipc = vi.hoisted(() => ({ calls: [] as Array<{ command: string; args: Record<string, unknown> }>, handlers: {} as Record<string, (args: Record<string, unknown>) => unknown> }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: async (command: string, args: Record<string, unknown> = {}) => { ipc.calls.push({ command, args }); return ipc.handlers[command](args); } }));
const { SendDrawer } = await import("../send/SendDrawer");

const ref = (shortName: string, connection: BrokerConnection = CONNECTION): BrokerTopicRef => ({
  connectionId: connection.id, configVersion: connection.configVersion, environmentFingerprint: connection.environmentFingerprint,
  fullName: `persistent://public/p1/${shortName}`, tenant: "public", namespace: "p1", shortName, persistent: true,
});
let executeStatus: "accepted" | "unknownOutcome" = "accepted";
let controller!: BrokerPlaygroundController;

function sendHandlers() {
  return {
    broker_send_prepare: (args: Record<string, unknown>) => {
      const request = args.request as SendPrepareRequest;
      return { requestId: "req-1", status: "awaitingConfirmation", expiresAt: Date.now() + 300_000, confirmationToken: "token-1", error: null, preview: {
        connectionId: request.connectionId, configVersion: 1, topic: request.topic, payloadEncoding: request.payloadEncoding, payloadLength: 5,
        payloadSha256: "a".repeat(64), keyPresent: false, keyLength: 0, properties: request.properties, eventTimeMs: null, producerName: "penguin-console-req-1", allowRule: "namespace:public/p1" } };
    },
    broker_send_execute: () => executeStatus === "accepted"
      ? { requestId: "req-1", status: "accepted", startedAt: 1, endedAt: 2, messageId: "7:9:-1", partition: null, producerName: "p", closeConfirmed: true, error: null }
      : { requestId: "req-1", status: "unknownOutcome", startedAt: 1, endedAt: null, messageId: null, partition: null, producerName: "p", closeConfirmed: false, error: { code: "unknownSendOutcome", message: "The broker receipt was not confirmed.", retryable: false, mayHavePublished: true } },
    broker_cancel_send: () => ({ requestId: "req-1", status: "cancelledBeforeSend", startedAt: null, endedAt: 3, messageId: null, partition: null, producerName: "p", closeConfirmed: null, error: null }),
  };
}

function Harness({ connection = CONNECTION, initial = ref("orders"), loadState = "loaded", policy = V6B_POLICY, onConnectionSettings = () => undefined }: {
  connection?: BrokerConnection; initial?: BrokerTopicRef; loadState?: TopicLoadState | null; policy?: ObserveValue<EffectiveInactivePolicy> | null; onConnectionSettings?(): void;
}) {
  const [target, setTarget] = useState(initial);
  const [expanded, setExpanded] = useState(false);
  controller = useBrokerPlayground(connection, target);
  return <SendDrawer connection={connection} controller={controller} target={target} loadState={loadState} policy={policy} policyPending={false} partitioned={false}
    expanded={expanded} onExpandedChange={setExpanded} onChangeTarget={(next) => setTarget(next)} onConnectionSettings={onConnectionSettings} onClose={() => undefined} />;
}

beforeEach(() => {
  ipc.calls.length = 0;
  executeStatus = "accepted";
  ipc.handlers = defaultHandlers(sendHandlers());
});

describe("SendDrawer (spec §4.3)", () => {
  it("the_drawer_shows_the_consequence_for_an_idle_or_unknown_target", async () => {
    const { unmount } = render(<Harness initial={ref("idle")} loadState="idle" />);
    expect(screen.getByRole("complementary", { name: "Send to idle" })).toHaveTextContent(
      "The broker deletes this topic, and the message you send, about 1–2 min after it has no subscriptions and no producers.");
    unmount();
    render(<Harness loadState="loaded" />);
    expect(screen.queryByText(/The broker deletes/)).toBeNull();
    expect(screen.queryByText(/may delete/)).toBeNull();
  });

  it("an unknown load state and an unreadable policy still state the consequence", () => {
    render(<Harness initial={ref("elsewhere")} loadState={null} policy={{ status: "forbidden", reason: "Namespace inactive-topic policy unreadable (Forbidden: denied)" }} />);
    // Ruling H2: an unread policy names no condition, the open confirm's neutral wording (1c sendConsequence).
    expect(screen.getByText(/The broker may delete this topic, and the message you send, if its inactive-topic policy deletes inactive topics \(policy unknown\)\./)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Policy: details" })).toBeInTheDocument();
  });

  it("preview freezes the draft, then Confirm sends exactly once", async () => {
    render(<Harness />);
    act(() => controller.edit({ payload: "hello" }));
    fireEvent.click(screen.getByRole("button", { name: "Preview ⌘↵" }));
    const preview = await screen.findByRole("region", { name: "Frozen preview" });
    expect(preview).toHaveTextContent("persistent://public/p1/orders");
    expect(preview).toHaveTextContent("5");
    expect(screen.getByRole("textbox", { name: "Payload" })).toHaveAttribute("contenteditable", "false");
    expect(screen.queryByRole("button", { name: "Preview ⌘↵" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Confirm send" }));
    expect(await screen.findByRole("region", { name: "Send result" })).toHaveTextContent("Sent · message ID 7:9:-1");
    expect(ipc.calls.filter((call) => call.command === "broker_send_prepare")).toHaveLength(1);
    expect(ipc.calls.filter((call) => call.command === "broker_send_execute")).toHaveLength(1);
  });

  it("unknown_outcome_is_terminal_in_the_drawer", async () => {
    executeStatus = "unknownOutcome";
    render(<Harness />);
    act(() => controller.edit({ payload: "maybe" }));
    fireEvent.click(screen.getByRole("button", { name: "Preview ⌘↵" }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirm send" }));
    expect(await screen.findByRole("region", { name: "Send result" })).toHaveTextContent("Outcome unknown: the broker may have published it. It is never retried.");
    expect(screen.queryByRole("button", { name: "Confirm send" })).toBeNull();
    expect(screen.queryByRole("button", { name: /retry/i })).toBeNull();
    expect(ipc.calls.filter((call) => call.command === "broker_send_execute")).toHaveLength(1);
  });

  it("the_target_chooser_uses_only_lists_and_discards_a_frozen_preview", async () => {
    render(<Harness />);
    act(() => controller.edit({ payload: "frozen for orders" }));
    fireEvent.click(screen.getByRole("button", { name: "Preview ⌘↵" }));
    await screen.findByRole("button", { name: "Confirm send" });
    const before = ipc.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Change target" }));
    const chooser = screen.getByRole("group", { name: "Choose a target topic" });
    fireEvent.click(await within(chooser).findByRole("button", { name: "idle" }));
    await waitFor(() => expect(screen.getByRole("complementary", { name: "Send to idle" })).toBeInTheDocument());
    const chooserCalls = ipc.calls.slice(before).filter((call) => call.command.startsWith("broker_"));
    expect(chooserCalls.map((call) => call.command)).toContain("broker_cancel_send");
    expect(chooserCalls.every((call) => ["local", "nonLoading"].includes(ipcLoadClass(call.command)))).toBe(true);
    expect(chooserCalls.some((call) => call.command === "broker_send_execute")).toBe(false);
    expect(controller.operations).toHaveLength(0);
    expect(screen.queryByRole("region", { name: "Frozen preview" })).toBeNull();
  });

  it("a pasted URI in another namespace is verified from the lists before it becomes the target", async () => {
    ipc.handlers.broker_find_topic = (args) => ({ data: { fullName: `persistent://${args.tenant}/${args.namespace}/${args.topic}`, exists: args.topic === "payments", partitioned: true, partitionsListed: 4 }, source: "pulsar-admin-rest", observedAt: "x", freshnessMs: 0, warnings: [] });
    render(<Harness />);
    // Only the chooser's own broker calls are judged; app_kv persistence
    // (db_*) is not a broker command and has no load class (review M8).
    const before = ipc.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Change target" }));
    const input = screen.getByRole("textbox", { name: "Find or paste a topic URI" });
    fireEvent.change(input, { target: { value: "persistent://public/default/missing" } });
    fireEvent.click(screen.getByRole("button", { name: "Use persistent://public/default/missing" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("No topic named persistent://public/default/missing exists.");
    fireEvent.change(input, { target: { value: "persistent://public/default/payments" } });
    fireEvent.click(screen.getByRole("button", { name: "Use persistent://public/default/payments" }));
    await waitFor(() => expect(screen.getByRole("complementary", { name: "Send to payments" })).toBeInTheDocument());
    const brokerCalls = ipc.calls.slice(before).filter((call) => call.command.startsWith("broker_"));
    expect(brokerCalls.every((call) => ["local", "nonLoading"].includes(ipcLoadClass(call.command)))).toBe(true);
  });

  it("a_read_only_connection_shows_the_lock_reason_and_a_settings_link", () => {
    const onConnectionSettings = vi.fn();
    render(<Harness connection={READ_ONLY_CONNECTION} initial={ref("orders", READ_ONLY_CONNECTION)} onConnectionSettings={onConnectionSettings} />);
    expect(screen.getByText("This connection is read-only.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Preview ⌘↵" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Connection settings" }));
    expect(onConnectionSettings).toHaveBeenCalledTimes(1);
  });

  it("History lists the existing local send audit", async () => {
    ipc.handlers.broker_list_send_history = () => [{ requestId: "old-1", status: "accepted", connectionId: "c1", configVersion: 1, environmentFingerprint: "fp-1",
      topic: { tenant: "public", namespace: "p1", topic: "orders", persistent: true }, payloadEncoding: "utf8", payloadLength: 3, payloadSha256: "b".repeat(64),
      keyPresent: false, keyLength: 0, propertyCount: 0, eventTimeMs: null, producerName: "p", allowRule: "namespace:public/p1", createdAt: 1, startedAt: 1, endedAt: 2, messageId: "1:2:-1", partition: null, closeConfirmed: true, error: null }];
    render(<Harness />);
    fireEvent.click(screen.getByRole("tab", { name: "History" }));
    const history = await screen.findByRole("region", { name: "Send history" });
    await waitFor(() => expect(history).toHaveTextContent("persistent://public/p1/orders"));
  });
});
```

Run: `pnpm test:ui -- src/components/broker/console/__tests__/send-drawer.test.tsx`
Expected: FAIL — module `../send/SendDrawer` not found.

- [ ] **Step 2: Implement**

Create `src/components/broker/console/send/SendTargetChooser.tsx`:

```tsx
// Spec §3 (c), §4.3, Invariant 9: the Send target chooser checks existence
// from the namespace topic lists only. It never reads a topic's stats.
import { useEffect, useState } from "react";
import type { BrokerConnection, TopicName } from "@penguin/broker-contracts";
import { useTopologyOptions } from "@/hooks/useTopologyOptions";
import { findTopic, listTopicNames } from "@/lib/broker-console-client";
import { parseBrokerFullTopicName, type BrokerTopicRef } from "@/lib/broker-workspace";
import { ConsoleSelect } from "../primitives/ConsoleSelect";

const VISIBLE = 50;
const options = (values: string[], current: string) => [...new Set([current, ...values].filter(Boolean))].map((value) => ({ value, label: value }));

export function SendTargetChooser({ connection, target, disabled, onChoose }: {
  connection: BrokerConnection | null; target: BrokerTopicRef; disabled: boolean; onChoose(target: BrokerTopicRef, partitioned: boolean): void | Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [tenant, setTenant] = useState(target.tenant);
  const [namespace, setNamespace] = useState(target.namespace);
  const [text, setText] = useState("");
  const [names, setNames] = useState<TopicName[] | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [coverage, setCoverage] = useState<string | null>(null);
  const [verifying, setVerifying] = useState(false);
  const { tenants, namespaces } = useTopologyOptions(open ? connection : null, tenant);
  const connectionId = connection?.id ?? null;

  useEffect(() => {
    if (!open || !connectionId || !tenant || !namespace) return;
    let live = true;
    setNames(null);
    setMessage(null);
    setCoverage(null);
    listTopicNames(connectionId, tenant, namespace, true).then((result) => {
      if (!live) return;
      // A partial list (e.g. non-persistent topics not listable) keeps one sentence (Invariant 6).
      setCoverage(result.warnings[0] ?? null);
      if (result.data) setNames(result.data);
      else setMessage(result.error?.message ?? "Topics are unavailable.");
    }, (cause) => { if (live) setMessage(cause instanceof Error ? cause.message : String(cause)); });
    return () => { live = false; };
  }, [open, connectionId, tenant, namespace]);

  const needle = text.trim();
  const uri = connection && needle.includes("://") ? parseBrokerFullTopicName(connection, needle) : null;
  const visible = (names ?? []).filter((row) => row.fullName.toLowerCase().includes(needle.toLowerCase())).slice(0, VISIBLE);

  async function choose(fullName: string, partitioned: boolean) {
    const next = connection ? parseBrokerFullTopicName(connection, fullName) : null;
    if (!next) return;
    setOpen(false);
    setText("");
    await onChoose(next, partitioned);
  }
  async function verify() {
    if (!uri || !connection) return;
    setVerifying(true);
    setMessage(null);
    try {
      const result = await findTopic(connection.id, { tenant: uri.tenant, namespace: uri.namespace, topic: uri.shortName, persistent: uri.persistent });
      if (result.data?.exists) await choose(uri.fullName, result.data.partitioned);
      else setMessage(result.error ? `Could not verify ${uri.fullName}: ${result.error.message}` : `No topic named ${uri.fullName} exists.`);
    } catch (cause) {
      setMessage(`Could not verify ${uri.fullName}: ${cause instanceof Error ? cause.message : String(cause)}`);
    } finally {
      setVerifying(false);
    }
  }

  return (
    <div className="bc-send-target">
      <button type="button" className="bc-button" disabled={disabled || !connection} aria-expanded={open} onClick={() => setOpen(!open)}>Change target</button>
      {open && (
        <div className="bc-send-chooser" role="group" aria-label="Choose a target topic">
          <div className="bc-send-chooser-scope">
            <ConsoleSelect label="Tenant" value={tenant} options={options(tenants, tenant)} onChange={(value) => { setTenant(value); setNamespace(""); }} />
            <ConsoleSelect label="Namespace" value={namespace} options={options(namespaces, namespace)} onChange={setNamespace} />
          </div>
          <input className="bc-input" aria-label="Find or paste a topic URI" placeholder="Filter or paste persistent://…" value={text} onChange={(event) => setText(event.target.value)} />
          {uri && !visible.some((row) => row.fullName === uri.fullName) && (
            <button type="button" className="bc-button" disabled={verifying} onClick={() => void verify()}>Use {uri.fullName}</button>
          )}
          <ul className="bc-send-chooser-list" aria-label="Topic choices">
            {visible.map((row) => (
              <li key={row.fullName}>
                <button type="button" className="bc-mono" aria-current={row.fullName === target.fullName ? "true" : undefined} title={row.fullName}
                  onClick={() => void choose(row.fullName, row.partitioned)}>{row.shortName}</button>
              </li>
            ))}
          </ul>
          {coverage && <p className="bc-sentence" data-tone="amber">{coverage}</p>}
          {names && visible.length === 0 && !uri && <p className="bc-sentence" data-tone="grey">No matching topics.</p>}
          {message && <p className="bc-sentence" data-tone="red" role="alert">{message}</p>}
        </div>
      )}
    </div>
  );
}
```

Create `src/components/broker/console/send/SendEditTab.tsx`:

```tsx
import { Redo2, Undo2 } from "lucide-react";
import { useEffect, useState } from "react";
import type { SendPayloadEncoding } from "@penguin/broker-contracts";
import type { BrokerPlaygroundController } from "@/hooks/useBrokerPlayground";
import { formatBrokerJson } from "@/lib/broker-message-format";
import { brokerTargetKey } from "@/lib/broker-workspace";
import { BrokerMessageEditor } from "../../workspace/BrokerMessageEditor";
import { BrokerMessageOptions } from "../../workspace/BrokerMessageOptions";
import { BrokerTemplateMenu } from "../../workspace/BrokerTemplateMenu";
import { ConsoleSelect } from "../primitives/ConsoleSelect";

const ENCODINGS = [{ value: "utf8", label: "utf8" }, { value: "json", label: "json" }, { value: "base64", label: "base64" }];

export function SendEditTab({ controller: c }: { controller: BrokerPlaygroundController }) {
  const [problem, setProblem] = useState<string | null>(null);
  const key = c.target ? brokerTargetKey(c.target) : null;
  useEffect(() => setProblem(null), [key]);
  function format() {
    try { c.edit({ payload: formatBrokerJson(c.draft.payload) }); setProblem(null); }
    catch (cause) { setProblem(cause instanceof Error ? cause.message : String(cause)); }
  }
  return (
    <div className="bc-send-edit">
      <div className="bc-send-toolbar">
        <ConsoleSelect label="Encoding" value={c.draft.payloadEncoding} options={ENCODINGS} disabled={c.frozen || !c.target}
          onChange={(value) => c.edit({ payloadEncoding: value as SendPayloadEncoding })} />
        <button type="button" className="bc-button" data-variant="ghost" disabled={c.frozen || !c.target || c.draft.payloadEncoding === "base64"} onClick={format}>Format JSON</button>
        <button type="button" className="bc-button" data-variant="ghost" aria-label="Undo" disabled={c.frozen || !c.canUndo} onClick={c.undo}><Undo2 size={14} aria-hidden="true" /></button>
        <button type="button" className="bc-button" data-variant="ghost" aria-label="Redo" disabled={c.frozen || !c.canRedo} onClick={c.redo}><Redo2 size={14} aria-hidden="true" /></button>
      </div>
      <BrokerMessageEditor value={c.draft.payload} onChange={(payload, group) => c.edit({ payload }, group)} onUndo={c.undo} onRedo={c.redo}
        encoding={c.draft.payloadEncoding} readonly={c.frozen || !c.target} onPrepare={() => void c.prepare()} />
      {problem && <p className="bc-sentence" data-tone="red" role="alert">{problem}</p>}
      <div className="bc-send-secondary">
        <BrokerMessageOptions controller={c} />
        <BrokerTemplateMenu controller={c} />
      </div>
    </div>
  );
}
```

Create `src/components/broker/console/send/SendPreviewCard.tsx`:

```tsx
import { useState } from "react";
import type { BrokerPlaygroundController, BrokerSendOperation } from "@/hooks/useBrokerPlayground";

/** The frozen preview of the unchanged prepare → execute state machine
 *  (Invariant 2): exact bytes and target, raw evidence behind a disclosure. */
export function SendPreviewCard({ operation: op, controller }: { operation: BrokerSendOperation; controller: BrokerPlaygroundController }) {
  const [showPayload, setShowPayload] = useState(false);
  const p = op.prepared?.preview;
  return (
    <section aria-label="Frozen preview" className="bc-send-card">
      <div className="bc-section-label">Frozen preview</div>
      <p className="bc-mono bc-send-uri" title={op.target.fullName}>{op.target.fullName}</p>
      {p ? (
        <dl className="bc-kv">
          <dt>Bytes</dt><dd className="bc-num">{p.payloadLength}</dd>
          <dt>Encoding</dt><dd>{p.payloadEncoding}</dd>
          <dt>Key</dt><dd>{p.keyPresent ? `${p.keyLength} B` : "—"}</dd>
          <dt>Properties</dt><dd className="bc-num">{p.properties.length}</dd>
        </dl>
      ) : <p className="bc-sentence" data-tone="grey">Preparing…</p>}
      {op.error && <p className="bc-sentence" data-tone="red" role="alert">{op.error}</p>}
      {!controller.canConfirm(op.target) && <p className="bc-sentence" data-tone="amber">This connection revision can no longer confirm this send.</p>}
      <details className="bc-ws-details" onToggle={(event) => setShowPayload((event.currentTarget as HTMLDetailsElement).open)}>
        <summary>Evidence</summary>
        <pre className="bc-evidence">{JSON.stringify({
          connection: `${op.connectionName} · revision ${op.target.configVersion}`, environment: op.target.environmentFingerprint,
          sha256: p?.payloadSha256 ?? null, allowRule: p?.allowRule ?? null, producer: p?.producerName ?? null, eventTimeMs: p?.eventTimeMs ?? null,
          expiresAt: op.prepared?.expiresAt ?? null, key: op.request.key, properties: op.request.properties,
        }, null, 2)}</pre>
        {showPayload && <pre className="bc-evidence">{op.request.payload}</pre>}
      </details>
    </section>
  );
}
```

Create `src/components/broker/console/send/SendResultCard.tsx`:

```tsx
import type { BrokerReceipt } from "@/hooks/useBrokerPlayground";
import { receiptSentence } from "@/lib/broker-console/send";

export function SendResultCard({ receipt }: { receipt: BrokerReceipt }) {
  const sentence = receiptSentence(receipt);
  const r = receipt.result;
  return (
    <section aria-label="Send result" className="bc-send-card" data-status={r.status}>
      <p className="bc-sentence" data-tone={sentence.tone} role="status">{sentence.text}</p>
      <details className="bc-ws-details">
        <summary>Evidence</summary>
        <pre className="bc-evidence">{JSON.stringify({
          request: r.requestId, status: r.status, messageId: r.messageId, partition: r.partition, producer: r.producerName,
          closeConfirmed: r.closeConfirmed, payloadBytes: receipt.payloadLength, sha256: receipt.payloadSha256,
          connection: `${receipt.connectionName} · revision ${receipt.target.configVersion}`, error: r.error,
        }, null, 2)}</pre>
      </details>
    </section>
  );
}
```

Create `src/components/broker/console/send/SendDrawer.tsx`:

```tsx
// Spec §4.3. The drawer is a view over the unchanged send controller: one
// primary action per stage, the inactive-topic consequence for an idle or
// unknown target, the actual lock reason, and Edit / History tabs.
import { Lock } from "lucide-react";
import { useId, useState } from "react";
import type { BrokerConnection, EffectiveInactivePolicy, ObserveValue, SendHistoryEntry, TopicLoadState } from "@penguin/broker-contracts";
import type { BrokerPlaygroundController } from "@/hooks/useBrokerPlayground";
import { sendConsequence } from "@/lib/broker-console/inactive-policy-copy";
import { sendLockReason } from "@/lib/broker-console/send";
import { brokerTargetKey, type BrokerTopicRef } from "@/lib/broker-workspace";
import { BrokerSendHistory, BrokerSendHistoryDetail } from "../../workspace/BrokerSendHistory";
import { ConsoleDrawer } from "../primitives/ConsoleDrawer";
import { InfoTip } from "../primitives/InfoTip";
import { SendEditTab } from "./SendEditTab";
import { SendPreviewCard } from "./SendPreviewCard";
import { SendResultCard } from "./SendResultCard";
import { SendTargetChooser } from "./SendTargetChooser";

export interface SendDrawerProps {
  connection: BrokerConnection | null; controller: BrokerPlaygroundController; target: BrokerTopicRef;
  loadState: TopicLoadState | null; policy: ObserveValue<EffectiveInactivePolicy> | null; policyPending: boolean; partitioned: boolean;
  expanded: boolean; onExpandedChange(next: boolean): void; onChangeTarget(target: BrokerTopicRef, partitioned: boolean): void;
  onConnectionSettings(): void; onClose(): void;
}

export function SendDrawer({ connection, controller: c, target, loadState, policy, policyPending, partitioned, expanded, onExpandedChange, onChangeTarget, onConnectionSettings, onClose }: SendDrawerProps) {
  const [tab, setTab] = useState<"edit" | "history">("edit");
  const [entry, setEntry] = useState<SendHistoryEntry | null>(null);
  const id = useId();
  const lock = sendLockReason(connection, target);
  const consequence = policyPending ? null : sendConsequence({ loadState, policy, partitioned });
  const op = c.operation;
  const key = brokerTargetKey(target);
  const receipt = op ? null : c.receipts.find((row) => brokerTargetKey(row.target) === key) ?? null;
  const busy = !!op && op.phase !== "awaiting";

  async function changeTarget(next: BrokerTopicRef, nextPartitioned: boolean) {
    // §3 (c): changing the target discards any frozen preview before the new
    // target is shown, so Confirm can never send old bytes to a new topic.
    if (op && op.phase === "awaiting") await c.cancel(op.id);
    onChangeTarget(next, nextPartitioned);
  }

  const footer = !op
    ? <button type="button" className="bc-button" data-variant="primary" disabled={!!lock || !c.target} onClick={() => void c.prepare()}>Preview ⌘↵</button>
    : op.phase === "awaiting"
      ? <>
          <button type="button" className="bc-button" onClick={() => void c.cancel(op.id)}>Cancel</button>
          <button type="button" className="bc-button" data-variant="primary" disabled={!c.canConfirm(op.target)} onClick={() => void c.execute(op.id)}>Confirm send</button>
        </>
      : <button type="button" className="bc-button" data-variant="primary" disabled>{op.phase === "preparing" ? "Preparing…" : op.phase === "sending" ? "Sending…" : "Cancelling…"}</button>;

  return (
    <ConsoleDrawer open title={`Send to ${target.shortName}`} subtitle={target.fullName} expanded={expanded} onExpandedChange={onExpandedChange} onClose={onClose} footer={footer}>
      <div className="bc-send">
        <SendTargetChooser connection={connection} target={target} disabled={busy} onChoose={changeTarget} />
        {consequence && (
          <p className="bc-sentence" data-tone="amber">{consequence}{policy && policy.status !== "known" && <InfoTip label="Policy">{policy.reason}</InfoTip>}</p>
        )}
        {lock && (
          <p className="bc-sentence" data-tone="amber" role="status">
            <Lock size={13} aria-hidden="true" />{lock}
            <button type="button" className="bc-link" onClick={onConnectionSettings}>Connection settings</button>
          </p>
        )}
        {c.error && <p className="bc-sentence" data-tone="red" role="alert">{c.error}</p>}
        {c.notice && <p className="bc-sentence" data-tone="grey">{c.notice}</p>}
        <div role="tablist" aria-label="Send sections" className="bc-ws-tabs">
          {(["edit", "history"] as const).map((name) => (
            <button key={name} type="button" role="tab" id={`${id}-${name}`} aria-selected={tab === name} aria-controls={`${id}-panel`} onClick={() => setTab(name)}>
              {name === "edit" ? "Edit" : "History"}
            </button>
          ))}
        </div>
        <div role="tabpanel" id={`${id}-panel`} aria-labelledby={`${id}-${tab}`} className="bc-send-panel">
          {tab === "edit" ? (
            <>
              <SendEditTab controller={c} />
              {op && <SendPreviewCard operation={op} controller={c} />}
              {receipt && <SendResultCard receipt={receipt} />}
            </>
          ) : (
            <>
              <button type="button" className="bc-button" data-variant="ghost" onClick={() => void c.refreshHistory()}>Refresh</button>
              <BrokerSendHistory history={c.history} onView={setEntry} />
              {entry && <BrokerSendHistoryDetail entry={entry} />}
            </>
          )}
        </div>
      </div>
    </ConsoleDrawer>
  );
}
```

Append to `console.css`:

```css
/* Send drawer (spec §4.3). The kept CodeMirror editor reads the legacy
   --broker-* variables; map them onto the console tokens. */
.broker-console {
  --broker-text: var(--bc-text); --broker-secondary: var(--bc-raised); --broker-support: var(--bc-muted);
  --broker-accent: var(--bc-brand); --broker-success: var(--bc-green); --broker-warning: var(--bc-amber);
}
.bc-send { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.bc-send-target { display: flex; flex-direction: column; gap: 8px; }
.bc-send-chooser { display: flex; flex-direction: column; gap: 8px; padding: var(--bc-card-pad); border: 1px solid var(--bc-line); border-radius: 8px; background: var(--bc-raised); }
.bc-send-chooser-scope { display: flex; gap: 8px; flex-wrap: wrap; }
.bc-send-chooser-list { list-style: none; margin: 0; padding: 0; max-height: 240px; overflow: auto; }
.bc-send-chooser-list button { width: 100%; text-align: left; border: 0; background: transparent; padding: 4px 6px; border-radius: 4px; font-size: 13px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.bc-send-chooser-list button:hover, .bc-send-chooser-list button[aria-current="true"] { background: var(--bc-selected); }
.bc-send-panel { display: flex; flex-direction: column; gap: 10px; padding-top: 8px; min-width: 0; }
.bc-send-toolbar { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.bc-send-edit .broker-message-editor { min-height: 220px; border: 1px solid var(--bc-line); border-radius: 6px; overflow: hidden; }
.bc-send-secondary { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; font-size: 12px; }
.bc-send-secondary details { border: 1px solid var(--bc-line); border-radius: 6px; padding: 6px 8px; }
.bc-send-secondary label { display: flex; flex-direction: column; gap: 2px; margin-top: 6px; }
.bc-send-secondary input, .bc-send-secondary select, .bc-send-secondary textarea { background: var(--bc-bg); border: 1px solid var(--bc-line); border-radius: 4px; color: var(--bc-text); padding: 2px 6px; }
.bc-send-card { display: flex; flex-direction: column; gap: 6px; padding: var(--bc-card-pad); border: 1px solid var(--bc-line); border-radius: 8px; background: var(--bc-panel); }
.bc-send-uri { overflow-wrap: anywhere; font-size: 12px; }
.bc-kv { display: grid; grid-template-columns: max-content 1fr; gap: 2px 12px; margin: 0; font-size: 12px; }
.bc-kv dt { color: var(--bc-muted); }
.bc-kv dd { margin: 0; }
.bc-link { border: 0; background: transparent; color: var(--bc-brand); text-decoration: underline; padding: 0 0 0 6px; font-size: 12px; }
.bc-drawer-footer { display: flex; justify-content: flex-end; gap: 8px; }
@media (max-width: 900px) { .bc-send-secondary { grid-template-columns: minmax(0, 1fr); } }
```

- [ ] **Step 3: Run to verify pass**

Run: `pnpm test:ui -- src/components/broker/console/__tests__/send-drawer.test.tsx`
Expected: PASS (8 tests).

- [ ] **Step 4: Commit**

```bash
git add src/components/broker/console/send/SendTargetChooser.tsx src/components/broker/console/send/SendEditTab.tsx \
  src/components/broker/console/send/SendPreviewCard.tsx src/components/broker/console/send/SendResultCard.tsx \
  src/components/broker/console/send/SendDrawer.tsx src/components/broker/console/__tests__/send-drawer.test.tsx src/components/broker/console/console.css
git commit -m "feat(broker-ui): send drawer over the unchanged prepare/preview/execute controller

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 4: The console owns the send controller — drawer host, schema reader, connection-switch guard

**Files:**
- Create: `src/lib/broker-console/schema-reader.ts`, `src/lib/broker-console/__tests__/schema-reader.test.ts`
- Create: `src/components/broker/console/SwitchConnectionDialog.tsx`
- Modify: `src/components/broker/console/console.css` (append `.bc-modal`)
- Modify (replace contents): `src/components/broker/console/BrokerConsolePage.tsx`
- Modify: `src/components/broker/console/__tests__/broker-console-page.test.tsx` (persistence mock)
- Create: `src/components/broker/console/__tests__/console-send-host.test.tsx`

**Interfaces:**
- Consumes: `useBrokerPlayground`, `BrokerPlaygroundOptions` (Task 1); `SendDrawer` (Task 3); `targetLoadState` (Task 2); `getTopicWorkspace`, `getCreateTopicPolicy` (1c Task 1); everything `BrokerConsolePage` consumed in Plan 1e.
- Produces:
  - `workspaceSchemaReader(read: () => { tabs: ConsoleTabView[]; sessionId: string | null }): (target: BrokerTopicRef) => Promise<ObserveValue<SchemaObservationDto>>` — reads only through `broker_get_topic_workspace` with `{ ageScope: "notMeasured", internalStats: false, inactivePolicy: false, observe: { schemaCapabilityKnown: true, latestSchema: true } }` for a tab opened in this session; otherwise rejects with `"Open this topic to check its schema."` and issues nothing.
  - `SwitchConnectionDialog({ from: string; to: string; count: number; onStay(): void; onSwitch(): void })` — dialog `Switch to <to>?`, `Stay` first; its `DialogContent` uses `.bc-modal`, never 1c's `.bc-confirm` (the non-modal open confirm's absolutely positioned, amber-bordered class, which would override the dialog's layout — final review M12).
  - CSS `.bc-modal`, `.bc-modal-sentence` — the console's small modal dialogs (Switch connection here; Discard changes and Delete connection in Task 6).
  - `export type BrokerNavigationGuard = (continuation: () => void) => void` from `BrokerConsolePage.tsx`.
  - `BrokerConsolePage({ onClose(): void; onRegisterExitGuard?(guard: BrokerNavigationGuard | null): void })` — the Plan 1e `render*` slots are removed; the console renders its own drawer (Task 3), create dialog (Task 5) and Connections page (Task 6).
  - Rules: the send controller lives for the console's lifetime, so a draft survives closing the drawer (Task 8 extends this to the app session, so it also survives leaving the module — ruling P4); the drawer target persists until the connection identity changes; the consequence uses the opened tab's open-rule policy, otherwise the non-loading before-open policy (`broker_get_create_topic_policy`); switching connection with unsent drafts or a pending confirmation asks once.

- [ ] **Step 1: Write the failing tests**

Create `src/lib/broker-console/__tests__/schema-reader.test.ts`:

```ts
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConsoleTabView } from "@/hooks/useConsoleWorkspace";
import type { BrokerTopicRef } from "@/lib/broker-workspace";
import { brokerTargetKey } from "@/lib/broker-workspace";
import { OBSERVED_WORKSPACE, OPEN_CONFIRM, envelope } from "@/test/console-fixtures";

const invokeMock = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...args: unknown[]) => invokeMock(...args) }));
const { workspaceSchemaReader } = await import("../schema-reader");

const ref = (shortName: string): BrokerTopicRef => ({ connectionId: "c1", configVersion: 1, environmentFingerprint: "fp-1", fullName: `persistent://public/p1/${shortName}`, tenant: "public", namespace: "p1", shortName, persistent: true });
const opened = (target: BrokerTopicRef): ConsoleTabView => ({ key: brokerTargetKey(target), target, tab: "overview", scrollTop: 0,
  status: { state: "opened", result: { ...OPEN_CONFIRM, state: "opened", fullName: target.fullName, loadState: "loaded" } as Extract<ConsoleTabView["status"], { state: "opened" }>["result"] } });
const restored = (target: BrokerTopicRef): ConsoleTabView => ({ key: brokerTargetKey(target), target, tab: "overview", scrollTop: 0, status: { state: "restored" } });

beforeEach(() => invokeMock.mockReset());

describe("workspaceSchemaReader (Invariant 9)", () => {
  it("schema_reads_go_through_the_opened_workspace_only", async () => {
    const tabs = [opened(ref("orders")), restored(ref("idle"))];
    const read = workspaceSchemaReader(() => ({ tabs, sessionId: "session-1" }));
    await expect(read(ref("idle"))).rejects.toThrow("Open this topic to check its schema.");
    await expect(read(ref("nowhere"))).rejects.toThrow("Open this topic to check its schema.");
    expect(invokeMock).not.toHaveBeenCalled();
    invokeMock.mockResolvedValueOnce(envelope(structuredClone(OBSERVED_WORKSPACE)));
    const observation = await read(ref("orders"));
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock).toHaveBeenCalledWith("broker_get_topic_workspace", {
      connectionId: "c1", sessionId: "session-1", tenant: "public", namespace: "p1", topic: "orders", persistent: true, partitioned: false,
      request: { ageScope: "notMeasured", internalStats: false, inactivePolicy: false, observe: { schemaCapabilityKnown: true, latestSchema: true } },
    });
    expect(observation).toEqual((OBSERVED_WORKSPACE as Extract<typeof OBSERVED_WORKSPACE, { state: "observed" }>).observe.latestSchema);
  });

  it("refuses without a session and reports a topic that disappeared", async () => {
    const tabs = [opened(ref("orders"))];
    await expect(workspaceSchemaReader(() => ({ tabs, sessionId: null }))(ref("orders"))).rejects.toThrow("Open this topic to check its schema.");
    invokeMock.mockResolvedValueOnce(envelope({ state: "gone", fullName: "persistent://public/p1/orders", deletedByInactivePolicy: true }));
    await expect(workspaceSchemaReader(() => ({ tabs, sessionId: "s" }))(ref("orders"))).rejects.toThrow("This topic no longer exists on the broker.");
  });
});
```

Create `src/components/broker/console/__tests__/console-send-host.test.tsx`:

```tsx
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SendPrepareRequest } from "@penguin/broker-contracts";
import { resetBrokerPollingBudgetForTests } from "@/lib/broker-polling";
import { ipcLoadClass } from "@/lib/broker-console/ipc-classes";
import { emptyConsoleWorkspace, serializeConsoleWorkspace } from "@/lib/broker-console/workspace-state";
import type { BrokerTopicRef } from "@/lib/broker-workspace";
import { defaultHandlers } from "@/test/console-fixtures";

const ipc = vi.hoisted(() => ({ calls: [] as Array<{ command: string; args: Record<string, unknown> }>, handlers: {} as Record<string, (args: Record<string, unknown>) => unknown>, persisted: {} as Record<string, string> }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: async (command: string, args: Record<string, unknown> = {}) => { ipc.calls.push({ command, args }); return ipc.handlers[command](args); } }));
vi.mock("@/lib/app-persistence", () => ({
  getPersistedValue: (key: string) => ipc.persisted[key] ?? null,
  setPersistedValue: (key: string, value: string) => { ipc.persisted[key] = value; },
  deletePersistedValue: (key: string) => { delete ipc.persisted[key]; },
  hydratePersistedValues: async () => undefined,
  setPersistedValueConfirmed: async (key: string, value: string) => { ipc.persisted[key] = value; },
}));
const { BrokerConsolePage } = await import("../BrokerConsolePage");

const ref = (shortName: string): BrokerTopicRef => ({ connectionId: "c1", configVersion: 1, environmentFingerprint: "fp-1", fullName: `persistent://public/p1/${shortName}`, tenant: "public", namespace: "p1", shortName, persistent: true });
async function flush(ms = 0) { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); }

async function openOrdersDrawer() {
  render(<BrokerConsolePage onClose={vi.fn()} />);
  await flush();
  fireEvent.click(screen.getByRole("tab", { name: "persistent://public/p1/orders" }));
  await flush();
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await flush();
  return screen.getByRole("complementary", { name: "Send to orders" });
}
async function typeKey(value: string) {
  fireEvent.click(screen.getByLabelText("Set message key"));
  fireEvent.change(screen.getByLabelText("Message key"), { target: { value } });
  await flush();
}
async function chooseConnection(name: string) {
  fireEvent.click(screen.getByRole("combobox", { name: "Active Broker connection" }));
  fireEvent.click(within(screen.getByRole("listbox", { name: "Active Broker connection" })).getByRole("option", { name: new RegExp(`^${name}`) }));
  await flush();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse("2026-10-16T08:00:05Z"));
  resetBrokerPollingBudgetForTests();
  ipc.calls.length = 0;
  ipc.persisted = {
    "broker.activeConnectionId": "c1",
    "broker.console.v2": serializeConsoleWorkspace({ ...emptyConsoleWorkspace(), tabs: [{ target: ref("orders"), tab: "overview", scrollTop: 0 }] }),
  };
  ipc.handlers = defaultHandlers({
    broker_send_prepare: (args) => {
      const request = args.request as SendPrepareRequest;
      return { requestId: "req-1", status: "awaitingConfirmation", expiresAt: Date.now() + 300_000, confirmationToken: "token-1", error: null, preview: {
        connectionId: "c1", configVersion: 1, topic: request.topic, payloadEncoding: request.payloadEncoding, payloadLength: 0, payloadSha256: "a".repeat(64),
        keyPresent: true, keyLength: 8, properties: request.properties, eventTimeMs: null, producerName: "p", allowRule: "namespace:public/p1" } };
    },
    broker_send_execute: () => ({ requestId: "req-1", status: "accepted", startedAt: 1, endedAt: 2, messageId: "7:9:-1", partition: null, producerName: "p", closeConfirmed: true, error: null }),
  });
});
afterEach(() => { vi.useRealTimers(); });

describe("BrokerConsolePage send host (spec §4.3)", () => {
  it("drafts_and_receipts_survive_closing_the_drawer", async () => {
    await openOrdersDrawer();
    await typeKey("order-42");
    fireEvent.click(screen.getByRole("button", { name: "Close drawer" }));
    expect(screen.queryByRole("complementary", { name: "Send to orders" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(screen.getByLabelText("Message key")).toHaveValue("order-42");
    fireEvent.click(screen.getByRole("button", { name: "Preview ⌘↵" }));
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Confirm send" }));
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Close drawer" }));
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(screen.getByRole("region", { name: "Send result" })).toHaveTextContent("Sent · message ID 7:9:-1");
    expect(ipc.calls.filter((call) => call.command === "broker_send_execute")).toHaveLength(1);
  });

  it("switching_connection_with_unsent_drafts_asks_once", async () => {
    await openOrdersDrawer();
    await typeKey("unsent");
    await chooseConnection("QAT");
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(screen.getByRole("dialog", { name: "Switch to QAT?" })).toHaveTextContent("An unsent draft stays with Local.");
    fireEvent.click(screen.getByRole("button", { name: "Stay" }));
    await flush();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(ipc.persisted["broker.activeConnectionId"]).toBe("c1");
    await chooseConnection("QAT");
    fireEvent.click(screen.getByRole("button", { name: "Switch" }));
    await flush();
    expect(ipc.persisted["broker.activeConnectionId"]).toBe("c2");
    expect(screen.queryByRole("complementary", { name: "Send to orders" })).toBeNull();
    await chooseConnection("Local");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(ipc.persisted["broker.activeConnectionId"]).toBe("c1");
  });

  it("a target that is not open gets the before-open policy and no loading read", async () => {
    await openOrdersDrawer();
    const before = ipc.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Change target" }));
    await flush();
    fireEvent.click(within(screen.getByRole("group", { name: "Choose a target topic" })).getByRole("button", { name: "idle" }));
    await flush();
    const drawer = screen.getByRole("complementary", { name: "Send to idle" });
    expect(drawer).toHaveTextContent("The broker deletes this topic, and the message you send, about 1–2 min after it has no subscriptions and no producers.");
    const after = ipc.calls.slice(before);
    expect(after.some((call) => call.command === "broker_get_create_topic_policy" && call.args.namespace === "p1")).toBe(true);
    expect(after.filter((call) => ipcLoadClass(call.command) === "loading")).toEqual([]);
  });

  it("a stale snapshot brings the consequence sentence back for an opened, loaded target (review I2)", async () => {
    const drawer = await openOrdersDrawer();
    expect(drawer).not.toHaveTextContent(/The broker deletes this topic/);
    await flush(61_000); // the golden snapshot is now older than one 60 s stats interval
    expect(screen.getByRole("complementary", { name: "Send to orders" })).toHaveTextContent(
      "The broker deletes this topic, and the message you send, about 1–2 min after it has no subscriptions and no producers.");
  });

  it("Preview on a target that is not open issues only the explicit send command (review M9)", async () => {
    await openOrdersDrawer();
    fireEvent.click(screen.getByRole("button", { name: "Change target" }));
    await flush();
    fireEvent.click(within(screen.getByRole("group", { name: "Choose a target topic" })).getByRole("button", { name: "idle" }));
    await flush();
    const before = ipc.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Preview ⌘↵" }));
    await flush();
    const commands = ipc.calls.slice(before).map((call) => call.command);
    expect(commands).toContain("broker_send_prepare");
    // broker_send_prepare reads the target's latest schema in Rust (explicitSend:
    // the send itself loads the topic, spec §4.3/§7); nothing else may load it.
    expect(commands.filter((command) => ipcLoadClass(command) === "loading")).toEqual([]);
  });
});
```

In `src/components/broker/console/__tests__/broker-console-page.test.tsx` (Plan 1e), replace

```ts
  deletePersistedValue: (key: string) => { delete ipc.persisted[key]; },
}));
```

with

```ts
  deletePersistedValue: (key: string) => { delete ipc.persisted[key]; },
  hydratePersistedValues: async () => undefined,
  setPersistedValueConfirmed: async (key: string, value: string) => { ipc.persisted[key] = value; },
}));
```

(The console now hosts the send controller, whose template store reads persistence through these two functions.)

Run: `pnpm test:ui -- src/lib/broker-console/__tests__/schema-reader.test.ts src/components/broker/console/__tests__/console-send-host.test.tsx`
Expected: FAIL — `../schema-reader` not found; the page has no `Send message` button (it is rendered only when an `onSend` is passed).

- [ ] **Step 2: Implement**

Create `src/lib/broker-console/schema-reader.ts`:

```ts
// Schema-bound templates need the target's latest schema. A schema read is
// not proven non-loading (Phase 0 V6c), so it goes only through the opened
// topic's workspace query, which Rust gates on the session (Invariant 9).
import type { ObserveValue, SchemaObservationDto, WorkspaceRequest } from "@penguin/broker-contracts";
import type { ConsoleTabView } from "@/hooks/useConsoleWorkspace";
import { getTopicWorkspace } from "@/lib/broker-console-client";
import { brokerTargetKey, type BrokerTopicRef } from "@/lib/broker-workspace";

const NOT_OPEN = "Open this topic to check its schema.";

export function workspaceSchemaReader(read: () => { tabs: ConsoleTabView[]; sessionId: string | null }) {
  return async (target: BrokerTopicRef): Promise<ObserveValue<SchemaObservationDto>> => {
    const { tabs, sessionId } = read();
    const tab = tabs.find((row) => row.key === brokerTargetKey(target));
    if (!tab || tab.status.state !== "opened" || !sessionId) throw new Error(NOT_OPEN);
    const request: WorkspaceRequest = { ageScope: "notMeasured", internalStats: false, inactivePolicy: false, observe: { schemaCapabilityKnown: true, latestSchema: true } };
    const result = await getTopicWorkspace(target.connectionId, sessionId,
      { tenant: target.tenant, namespace: target.namespace, topic: target.shortName, persistent: target.persistent }, tab.status.result.partitioned, request);
    if (!result.data) throw new Error(result.error?.message ?? "Schema observation unavailable.");
    if (result.data.state !== "observed") throw new Error("This topic no longer exists on the broker.");
    return result.data.observe.latestSchema;
  };
}
```

Create `src/components/broker/console/SwitchConnectionDialog.tsx`:

```tsx
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";

/** Spec §4.3: switching connection with a dirty draft asks once. Drafts are
 *  keyed by connection revision, so they stay with the connection they belong to. */
export function SwitchConnectionDialog({ from, to, count, onStay, onSwitch }: { from: string; to: string; count: number; onStay(): void; onSwitch(): void }) {
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onStay(); }}>
      <DialogContent className="bc-modal" aria-label={`Switch to ${to}?`} onClose={onStay}>
        <DialogTitle>Switch to {to}?</DialogTitle>
        <p className="bc-modal-sentence">{count === 1 ? `An unsent draft stays with ${from}.` : `${count} unsent drafts stay with ${from}.`}</p>
        <div className="bc-confirm-actions">
          <button type="button" className="bc-button" onClick={onStay}>Stay</button>
          <button type="button" className="bc-button" data-variant="primary" onClick={onSwitch}>Switch</button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
```

Append to `src/components/broker/console/console.css`:

```css
/* Small modal dialogs (Switch connection, Discard changes, Delete connection). Never .bc-confirm:
   that is 1c's non-modal open confirm (absolute, amber border), final review M12. */
.bc-modal { display: flex; flex-direction: column; gap: 10px; max-width: 520px; background: var(--bc-panel); color: var(--bc-text); border-color: var(--bc-line); }
.bc-modal-sentence { font-size: 13px; line-height: 1.5; margin: 0; }
```

Replace the contents of `src/components/broker/console/BrokerConsolePage.tsx` with:

```tsx
// The Phase 1 console (spec §3). Owns connections, the console workspace, one
// topic-summary source, the per-session workspace runtime, the send
// controller (so drafts survive closing the drawer), ⌘K and the single drawer.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { EffectiveInactivePolicy, ObserveValue } from "@penguin/broker-contracts";
import { useBrokerConnections } from "@/hooks/useBrokerConnections";
import { useBrokerPlayground } from "@/hooks/useBrokerPlayground";
import { useConsoleWorkspace, type ConsoleTabView } from "@/hooks/useConsoleWorkspace";
import { useTopicSummaries } from "@/hooks/useTopicSummaries";
import { WorkspaceRuntime } from "@/hooks/useTopicWorkspace";
import { useNow } from "@/hooks/useNow";
import { getCreateTopicPolicy } from "@/lib/broker-console-client";
import { workspaceSchemaReader } from "@/lib/broker-console/schema-reader";
import { targetLoadState } from "@/lib/broker-console/send";
import type { ConsoleDestination } from "@/lib/broker-console/workspace-state";
import { brokerTargetKey, type BrokerTopicRef } from "@/lib/broker-workspace";
import { BrokerConnections } from "../workspace/BrokerConnections";
import { ConsolePalette } from "./palette/ConsolePalette";
import { SendDrawer } from "./send/SendDrawer";
import { ConsoleShell } from "./shell/ConsoleShell";
import { ConsoleTopBar } from "./shell/ConsoleTopBar";
import { SubscriptionsPage } from "./subscriptions/SubscriptionsPage";
import { SwitchConnectionDialog } from "./SwitchConnectionDialog";
import { TopicsPage } from "./topics/TopicsPage";
import { ConsoleWorkspacePanel, ConsoleWorkspaceTabs } from "./shell/ConsoleWorkspaceTabs";
import { OpenConfirmDialog } from "./shell/OpenConfirmDialog";
import { TopicWorkspace } from "./workspace/TopicWorkspace";

export type BrokerNavigationGuard = (continuation: () => void) => void;
interface SendTarget { target: BrokerTopicRef; partitioned: boolean }
type PolicyObservation = ObserveValue<EffectiveInactivePolicy>;

export function BrokerConsolePage({ onClose, onRegisterExitGuard }: { onClose(): void; onRegisterExitGuard?(guard: BrokerNavigationGuard | null): void }) {
  const connections = useBrokerConnections();
  const workspace = useConsoleWorkspace(connections);
  const scope = workspace.scope && workspace.scope.namespace ? { tenant: workspace.scope.tenant, namespace: workspace.scope.namespace } : null;
  const summaries = useTopicSummaries(workspace.connection, scope);
  const nowMs = useNow();
  const [palette, setPalette] = useState(false);
  const runtime = useRef(new WorkspaceRuntime()).current;
  const [send, setSend] = useState<SendTarget | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerExpanded, setDrawerExpanded] = useState(false);
  const [fetchedPolicy, setFetchedPolicy] = useState<{ fullName: string; value: PolicyObservation } | null>(null);
  const [pendingSwitch, setPendingSwitch] = useState<string | null>(null);

  const live = useRef({ tabs: workspace.tabs, sessionId: workspace.sessionId });
  live.current = { tabs: workspace.tabs, sessionId: workspace.sessionId };
  const playgroundOptions = useMemo(() => ({ readLatestSchema: workspaceSchemaReader(() => live.current) }), []);
  const playground = useBrokerPlayground(workspace.connection, send?.target ?? null, undefined, playgroundOptions);
  const unsent = useRef(playground.unsentTargets);
  unsent.current = playground.unsentTargets;

  const connection = workspace.connection;
  const identity = connection ? JSON.stringify([connection.id, connection.configVersion, connection.environmentFingerprint]) : null;
  useEffect(() => { runtime.clear(); }, [workspace.sessionId, runtime]);
  useEffect(() => { setSend(null); setDrawerOpen(false); setPendingSwitch(null); }, [identity]);

  const sendTab = send ? workspace.tabs.find((tab) => tab.key === brokerTargetKey(send.target)) ?? null : null;
  const openedResult = sendTab?.status.state === "opened" ? sendTab.status.result : null;
  const sendFullName = send?.target.fullName ?? null;
  useEffect(() => {
    if (!send || !connection || openedResult) return;
    let active = true;
    const fullName = send.target.fullName;
    const unknown = (reason: string): PolicyObservation => ({ status: "unknown", reason });
    getCreateTopicPolicy(connection.id, send.target.tenant, send.target.namespace).then(
      (result) => { if (active) setFetchedPolicy({ fullName, value: result.data ?? unknown(result.error?.message ?? "The inactive-topic policy could not be read.") }); },
      (cause) => { if (active) setFetchedPolicy({ fullName, value: unknown(cause instanceof Error ? cause.message : String(cause)) }); },
    );
    return () => { active = false; };
    // The policy depends on the target's namespace and on whether it is open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sendFullName, connection?.id, !!openedResult]);
  const policy = openedResult ? openedResult.policy : fetchedPolicy && fetchedPolicy.fullName === sendFullName ? fetchedPolicy.value : null;
  const loadState = send ? targetLoadState(summaries.data, send.target.fullName, nowMs) ?? openedResult?.loadState ?? null : null;

  const guard = useRef<BrokerNavigationGuard | null>(null);
  const registerGuard = useCallback((next: BrokerNavigationGuard | null) => { guard.current = next; }, []);
  const requestNavigation = useCallback<BrokerNavigationGuard>((continuation) => (guard.current ? guard.current(continuation) : continuation()), []);
  useLayoutEffect(() => { onRegisterExitGuard?.(requestNavigation); return () => onRegisterExitGuard?.(null); }, [onRegisterExitGuard, requestNavigation]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") { event.preventDefault(); setPalette(true); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const navigate = (destination: ConsoleDestination) => requestNavigation(() => workspace.setDestination(destination));
  const selectConnection = (id: string | null) => requestNavigation(() => {
    if (id === connections.activeId) return;
    if (id !== null && unsent.current.length > 0) setPendingSwitch(id);
    else connections.setActive(id);
  });
  const openSend = (tab: ConsoleTabView) => {
    setSend({ target: tab.target, partitioned: tab.status.state === "opened" ? tab.status.result.partitioned : false });
    setDrawerOpen(true);
  };

  const drawer = drawerOpen && send ? (
    <SendDrawer connection={connection} controller={playground} target={send.target} loadState={loadState} policy={policy}
      policyPending={policy === null} partitioned={send.partitioned} expanded={drawerExpanded} onExpandedChange={setDrawerExpanded}
      onChangeTarget={(target, partitioned) => setSend({ target, partitioned })}
      onConnectionSettings={() => { setDrawerOpen(false); navigate("connections"); }} onClose={() => setDrawerOpen(false)} />
  ) : null;
  const switchTarget = pendingSwitch ? connections.connections.find((row) => row.id === pendingSwitch) ?? null : null;

  return (
    <ConsoleShell density={workspace.density} destination={workspace.destination} onNavigate={navigate} drawer={drawer}
      topBar={<ConsoleTopBar controller={connections} connection={connection} nowMs={nowMs}
        onSelectConnection={selectConnection} onRetry={() => void workspace.reconnect()}
        onDiagnostics={() => navigate("connections")} onPalette={() => setPalette(true)} onHome={() => requestNavigation(onClose)} />}>
      {workspace.destination === "topics" && workspace.tabs.length > 0 && (
        <ConsoleWorkspaceTabs tabs={workspace.tabs} activeKey={workspace.workspaceVisible ? workspace.activeTab?.key ?? null : null}
          onActivate={(key) => void workspace.activateTab(key)} onClose={workspace.closeTab} onShowList={workspace.showTopicList} />
      )}
      {workspace.destination === "topics" && (workspace.workspaceVisible && workspace.activeTab
        ? <ConsoleWorkspacePanel activeKey={workspace.activeTab.key}><TopicWorkspace workspace={workspace} runtime={runtime} nowMs={nowMs} onSend={openSend} /></ConsoleWorkspacePanel>
        : <TopicsPage workspace={workspace} summaries={summaries} nowMs={nowMs} />)}
      {workspace.destination === "topics" && <OpenConfirmDialog pending={workspace.pendingConfirm} onConfirm={(key) => void workspace.confirmOpen(key)} onCancel={workspace.cancelOpen} />}
      {workspace.destination === "subscriptions" && <SubscriptionsPage workspace={workspace} summaries={summaries} nowMs={nowMs} />}
      {workspace.destination === "connections" && <BrokerConnections {...connections} setActive={selectConnection} onRegisterNavigationGuard={registerGuard} />}
      {palette && <ConsolePalette workspace={workspace} summaries={summaries} onClose={() => setPalette(false)} onRefresh={summaries.refresh} onNavigate={navigate} />}
      {pendingSwitch && connection && (
        <SwitchConnectionDialog from={connection.name} to={switchTarget?.name ?? pendingSwitch} count={playground.unsentTargets.length}
          onStay={() => setPendingSwitch(null)} onSwitch={() => { const id = pendingSwitch; setPendingSwitch(null); connections.setActive(id); }} />
      )}
    </ConsoleShell>
  );
}
```

- [ ] **Step 3: Run to verify pass**

Run: `pnpm test:ui -- src/lib/broker-console/__tests__/schema-reader.test.ts src/components/broker/console/__tests__/console-send-host.test.tsx src/components/broker/console/__tests__/broker-console-page.test.tsx`
Expected: PASS (2 + 5 + 3 tests).

- [ ] **Step 4: Commit**

```bash
git add src/lib/broker-console/schema-reader.ts src/lib/broker-console/__tests__/schema-reader.test.ts \
  src/components/broker/console/SwitchConnectionDialog.tsx src/components/broker/console/BrokerConsolePage.tsx src/components/broker/console/console.css \
  src/components/broker/console/__tests__/console-send-host.test.tsx src/components/broker/console/__tests__/broker-console-page.test.tsx
git commit -m "feat(broker-ui): console-owned send controller, drawer host and connection-switch guard

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 5: Create Topic (§4.6)

**Files:**
- Create: `src/lib/broker-console/create-topic.ts`, `src/lib/broker-console/__tests__/create-topic.test.ts`
- Create: `src/components/broker/console/create/CreateTopicDialog.tsx`, `src/components/broker/console/__tests__/create-topic-dialog.test.tsx`
- Modify: `src/components/broker/console/BrokerConsolePage.tsx`, `src/components/broker/console/console.css` (append)

**Interfaces:**
- Consumes: `createTopic`, `getCreateTopicPolicy` (1c Task 1); `createConsequence` (1c Task 2); `useTopologyOptions` (1d); `ConsoleSelect`, `InfoTip`; `parseBrokerFullTopicName`; `CreateTopicResult`, `EffectiveInactivePolicy`, `ObserveValue` (contracts).
- Produces:
  - `MAX_TOPIC_NAME_BYTES = 255`, `MAX_CREATE_PARTITIONS = 256`.
  - `validateTopicName(name: string): string | null` — the same rules, order and sentences as Rust `validate_topic_name` (1b Task 7).
  - `parsePartitions(text: string): { ok: true; partitions: number } | { ok: false; message: string }`.
  - `topicUriPreview(input: { tenant: string; namespace: string; persistent: boolean; name: string; partitions: number }): string`.
  - `afterCreate(partitioned: boolean, policy: ObserveValue<EffectiveInactivePolicy> | null): "open" | "offer"` — decided from the result's `partitioned`, never from `partitions`: after an unconfirmed PUT Plan 1b reports the *listed* layout, which can be `partitioned: true, partitions: 0` (metadata only).
  - `CreateTopicDialog({ connection: BrokerConnection; defaultTenant: string; defaultNamespace: string; onOpen(target: BrokerTopicRef, options: { confirmed: boolean }): void; onCreated(): void; onClose(): void })` — dialog `New topic`.
  - Rules (spec §4.6, R22; Rulings B19, G1): a created non-partitioned topic (`partitioned: false`) opens (`confirmed: true`, because the PUT already loaded it and the dialog already stated the consequence); a partitioned topic (`partitioned: true`, whatever `partitions` says) opens only when the policy is known not to delete, and then still unconfirmed (`confirmed: !data.partitioned`), otherwise the dialog shows `Created … · N partitions` with `Open`, which goes through the open rule unconfirmed; `alreadyExists` shows `Already exists` with `Open it`; `outcomeUnknown` shows its one sentence ("The topic may have been created; refresh the list to check.") with a **Refresh list** action (calls `onCreated()`), no Evidence-as-failure, and Create stays disabled; nothing is retried or re-sent.

- [ ] **Step 1: Write the failing tests**

Create `src/lib/broker-console/__tests__/create-topic.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import type { EffectiveInactivePolicy, ObserveValue } from "@penguin/broker-contracts";
import { V6B_POLICY } from "@/test/console-fixtures";
import { afterCreate, parsePartitions, topicUriPreview, validateTopicName } from "../create-topic";

describe("validateTopicName (mirrors Rust validate_topic_name)", () => {
  it.each([
    ["", "Enter a topic name."],
    ["x".repeat(256), "Topic names are at most 255 characters."],
    [".", "A topic name cannot be . or .."],
    ["..", "A topic name cannot be . or .."],
    ["orders/v2", "Use letters, digits, - _ . = : only."],
    ["訂單", "Use letters, digits, - _ . = : only."],
    ["orders-partition-3", "A topic name must not end in -partition-N."],
    ["orders-partition-", null],
    ["orders-partition-x", null],
    ["orders.v2=a:b_c-d", null],
    ["x".repeat(255), null],
  ])("%j → %j", (name, expected) => { expect(validateTopicName(name)).toBe(expected); });
});

describe("parsePartitions", () => {
  it("accepts 0…256 integers only", () => {
    expect(parsePartitions("0")).toEqual({ ok: true, partitions: 0 });
    expect(parsePartitions("256")).toEqual({ ok: true, partitions: 256 });
    for (const bad of ["", "-1", "257", "1.5", "four"]) expect(parsePartitions(bad)).toEqual({ ok: false, message: "Partitions must be between 0 and 256." });
  });
});

describe("topicUriPreview", () => {
  it("shows the full URI and the partition count", () => {
    expect(topicUriPreview({ tenant: "t", namespace: "ns", persistent: true, name: "name", partitions: 4 })).toBe("persistent://t/ns/name · 4 partitions");
    expect(topicUriPreview({ tenant: "t", namespace: "ns", persistent: false, name: "name", partitions: 1 })).toBe("non-persistent://t/ns/name · 1 partition");
    expect(topicUriPreview({ tenant: "t", namespace: "ns", persistent: true, name: "", partitions: 0 })).toBe("persistent://t/ns/<name>");
  });
});

describe("afterCreate (spec §4.6, ruling R22)", () => {
  const keeps: ObserveValue<EffectiveInactivePolicy> = { ...V6B_POLICY, value: { ...(V6B_POLICY as Extract<typeof V6B_POLICY, { status: "known" }>).value, deletes: false } } as ObserveValue<EffectiveInactivePolicy>;
  it("opens a plain topic, and a partitioned one only under a policy known not to delete", () => {
    expect(afterCreate(false, V6B_POLICY)).toBe("open");
    expect(afterCreate(false, null)).toBe("open");
    expect(afterCreate(true, V6B_POLICY)).toBe("offer");
    expect(afterCreate(true, { status: "forbidden", reason: "denied" })).toBe("offer");
    expect(afterCreate(true, null)).toBe("offer");
    expect(afterCreate(true, keeps)).toBe("open");
  });
});
```

Create `src/components/broker/console/__tests__/create-topic-dialog.test.tsx`:

```tsx
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BrokerConnection } from "@penguin/broker-contracts";
import { CONNECTION, READ_ONLY_CONNECTION, V6B_POLICY, defaultHandlers, envelope } from "@/test/console-fixtures";

const ipc = vi.hoisted(() => ({ calls: [] as Array<{ command: string; args: Record<string, unknown> }>, handlers: {} as Record<string, (args: Record<string, unknown>) => unknown> }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: async (command: string, args: Record<string, unknown> = {}) => { ipc.calls.push({ command, args }); return ipc.handlers[command](args); } }));
const { CreateTopicDialog } = await import("../create/CreateTopicDialog");

const onOpen = vi.fn();
const onCreated = vi.fn();
function renderDialog(connection: BrokerConnection = CONNECTION) {
  return render(<CreateTopicDialog connection={connection} defaultTenant="public" defaultNamespace="p1" onOpen={onOpen} onCreated={onCreated} onClose={() => undefined} />);
}
const nameInput = () => screen.getByRole("textbox", { name: "Topic name" });
const partitionsInput = () => screen.getByRole("spinbutton", { name: "Partitions" });

beforeEach(() => {
  ipc.calls.length = 0;
  onOpen.mockReset();
  onCreated.mockReset();
  ipc.handlers = defaultHandlers({
    broker_create_topic: (args) => {
      const request = args.request as { tenant: string; namespace: string; name: string; persistent: boolean; partitions: number };
      return envelope({ outcome: "created", fullName: `${request.persistent ? "persistent" : "non-persistent"}://${request.tenant}/${request.namespace}/${request.name}`, partitioned: request.partitions > 0, partitions: request.partitions });
    },
  });
});

describe("CreateTopicDialog (spec §4.6)", () => {
  it("validates the name and shows a live full-URI preview", async () => {
    renderDialog();
    const create = screen.getByRole("button", { name: "Create" });
    expect(create).toBeDisabled();
    fireEvent.change(nameInput(), { target: { value: "orders-partition-3" } });
    expect(screen.getByText("A topic name must not end in -partition-N.")).toBeInTheDocument();
    expect(create).toBeDisabled();
    fireEvent.change(nameInput(), { target: { value: "orders.v2" } });
    fireEvent.change(partitionsInput(), { target: { value: "4" } });
    expect(screen.getByLabelText("Topic URI preview")).toHaveTextContent("persistent://public/p1/orders.v2 · 4 partitions");
    fireEvent.click(screen.getByRole("button", { name: "Non-persistent" }));
    expect(screen.getByLabelText("Topic URI preview")).toHaveTextContent("non-persistent://public/p1/orders.v2 · 4 partitions");
    await waitFor(() => expect(create).toBeEnabled());
  });

  it("states the inactive-topic consequence from the policy and the partition count", async () => {
    renderDialog();
    expect(await screen.findByText("The broker deletes this topic about 1–2 min after it has no subscriptions and no producers.")).toBeInTheDocument();
    fireEvent.change(partitionsInput(), { target: { value: "4" } });
    expect(screen.getByText("The broker deletes this topic's partitions about 1–2 min after they have no subscriptions and no producers; the name stays taken.")).toBeInTheDocument();
    expect(ipc.calls.filter((call) => call.command === "broker_get_create_topic_policy")[0].args).toEqual({ connectionId: "c1", tenant: "public", namespace: "p1" });
  });

  it("a non-default inactivity limit and an unreadable policy", async () => {
    const known = V6B_POLICY as Extract<typeof V6B_POLICY, { status: "known" }>;
    ipc.handlers.broker_get_create_topic_policy = () => envelope({ ...known, value: { ...known.value, maxInactiveSeconds: 300 } });
    const first = renderDialog();
    expect(await screen.findByText("The broker deletes this topic about 5–6 min after it has no subscriptions and no producers.")).toBeInTheDocument();
    first.unmount();
    ipc.handlers.broker_get_create_topic_policy = () => envelope({ status: "forbidden", reason: "Namespace inactive-topic policy unreadable (Forbidden: denied)" });
    renderDialog();
    expect(await screen.findByText("Inactive-topic policy unknown")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Policy: details" })).toBeInTheDocument();
  });

  it("a plain topic opens after creation without a second confirm", async () => {
    renderDialog();
    fireEvent.change(nameInput(), { target: { value: "fresh" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "Create" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(onOpen).toHaveBeenCalledTimes(1));
    expect(onOpen.mock.calls[0][0]).toMatchObject({ fullName: "persistent://public/p1/fresh", connectionId: "c1" });
    expect(onOpen.mock.calls[0][1]).toEqual({ confirmed: true });
    expect(onCreated).toHaveBeenCalledTimes(1);
  });

  it("a_partitioned_create_under_a_deleting_policy_does_not_auto_open", async () => {
    renderDialog();
    fireEvent.change(nameInput(), { target: { value: "fresh" } });
    fireEvent.change(partitionsInput(), { target: { value: "4" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "Create" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    expect(await screen.findByText("Created persistent://public/p1/fresh · 4 partitions")).toBeInTheDocument();
    expect(onOpen).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ fullName: "persistent://public/p1/fresh" }), { confirmed: false });
    expect(ipc.calls.some((call) => call.command === "broker_open_topic" || call.command === "broker_get_topic_workspace")).toBe(false);
  });

  it("a partitioned topic listed with no partitions after an unconfirmed create is never auto-opened (Ruling G1)", async () => {
    ipc.handlers.broker_create_topic = () => envelope({ outcome: "created", fullName: "persistent://public/p1/fresh", partitioned: true, partitions: 0 });
    renderDialog();
    fireEvent.change(nameInput(), { target: { value: "fresh" } });
    fireEvent.change(partitionsInput(), { target: { value: "4" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "Create" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    expect(await screen.findByText("Created persistent://public/p1/fresh · partitioned")).toBeInTheDocument();
    expect(onOpen).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ fullName: "persistent://public/p1/fresh" }), { confirmed: false });
  });

  it("an unknown outcome offers Refresh list and never re-sends the create (Ruling B19)", async () => {
    ipc.handlers.broker_create_topic = () => envelope({ outcome: "failed", code: "outcomeUnknown", message: "The topic may have been created; refresh the list to check." });
    renderDialog();
    fireEvent.change(nameInput(), { target: { value: "maybe" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "Create" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    expect(await screen.findByRole("status")).toHaveTextContent("The topic may have been created; refresh the list to check.");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: "Evidence: details" })).toBeNull();
    expect(screen.getByRole("button", { name: "Create" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Refresh list" }));
    expect(onCreated).toHaveBeenCalledTimes(1);
    expect(onOpen).not.toHaveBeenCalled();
    expect(ipc.calls.filter((call) => call.command === "broker_create_topic")).toHaveLength(1);
  });

  it("Already exists offers Open it and never retries", async () => {
    ipc.handlers.broker_create_topic = () => envelope({ outcome: "failed", code: "alreadyExists", message: "Already exists" });
    renderDialog();
    fireEvent.change(nameInput(), { target: { value: "orders" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "Create" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    expect(await screen.findByText("Already exists")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Open it" }));
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ fullName: "persistent://public/p1/orders" }), { confirmed: false });
    expect(ipc.calls.filter((call) => call.command === "broker_create_topic")).toHaveLength(1);
  });

  it("any other failure is one sentence with evidence", async () => {
    ipc.handlers.broker_create_topic = () => envelope({ outcome: "failed", code: "forbidden", message: "The broker refused to create this topic (permission denied)." });
    renderDialog();
    fireEvent.change(nameInput(), { target: { value: "denied" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "Create" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("The broker refused to create this topic (permission denied).");
    expect(screen.getByRole("button", { name: "Evidence: details" })).toBeInTheDocument();
  });

  it("a read-only connection locks Create with the reason", async () => {
    renderDialog(READ_ONLY_CONNECTION);
    fireEvent.change(nameInput(), { target: { value: "fresh" } });
    expect(screen.getByRole("button", { name: "Create" })).toBeDisabled();
    expect(screen.getByText("This connection is read-only.")).toBeInTheDocument();
    expect(ipc.calls.some((call) => call.command === "broker_create_topic")).toBe(false);
  });
});
```

Run: `pnpm test:ui -- src/lib/broker-console/__tests__/create-topic.test.ts src/components/broker/console/__tests__/create-topic-dialog.test.tsx`
Expected: FAIL — modules not found.

- [ ] **Step 2: Implement**

Create `src/lib/broker-console/create-topic.ts`:

```ts
// Spec §4.6 / §6.2. Client-side validation mirrors Rust `validate_topic_name`
// (Plan 1b Task 7) rule for rule and sentence for sentence; Rust repeats it
// and maps a broker 412 as the backstop.
import type { EffectiveInactivePolicy, ObserveValue } from "@penguin/broker-contracts";

export const MAX_TOPIC_NAME_BYTES = 255;
export const MAX_CREATE_PARTITIONS = 256;

export function validateTopicName(name: string): string | null {
  if (name === "") return "Enter a topic name.";
  if (new TextEncoder().encode(name).length > MAX_TOPIC_NAME_BYTES) return `Topic names are at most ${MAX_TOPIC_NAME_BYTES} characters.`;
  if (name === "." || name === "..") return "A topic name cannot be . or ..";
  if (!/^[A-Za-z0-9\-_.=:]+$/.test(name)) return "Use letters, digits, - _ . = : only.";
  const at = name.lastIndexOf("-partition-");
  if (at >= 0) {
    const digits = name.slice(at + "-partition-".length);
    if (digits !== "" && /^[0-9]+$/.test(digits)) return "A topic name must not end in -partition-N.";
  }
  return null;
}

export function parsePartitions(text: string): { ok: true; partitions: number } | { ok: false; message: string } {
  const value = Number(text);
  if (text.trim() === "" || !Number.isInteger(value) || value < 0 || value > MAX_CREATE_PARTITIONS) {
    return { ok: false, message: `Partitions must be between 0 and ${MAX_CREATE_PARTITIONS}.` };
  }
  return { ok: true, partitions: value };
}

export function topicUriPreview(input: { tenant: string; namespace: string; persistent: boolean; name: string; partitions: number }): string {
  const uri = `${input.persistent ? "persistent" : "non-persistent"}://${input.tenant}/${input.namespace}/${input.name || "<name>"}`;
  if (input.partitions === 0) return uri;
  return `${uri} · ${input.partitions} ${input.partitions === 1 ? "partition" : "partitions"}`;
}

/** R22: creating a partitioned topic does not load its partitions, but
 *  opening it would, after which GC deletes them while the name stays taken.
 *  So a partitioned topic opens only under a policy known not to delete.
 *  Decided from the result's `partitioned` (Ruling G1): after an unconfirmed
 *  PUT the backend reports the listed layout, possibly partitions 0. */
export function afterCreate(partitioned: boolean, policy: ObserveValue<EffectiveInactivePolicy> | null): "open" | "offer" {
  if (!partitioned) return "open";
  return policy?.status === "known" && !policy.value.deletes ? "open" : "offer";
}
```

Create `src/components/broker/console/create/CreateTopicDialog.tsx`:

```tsx
import { Lock } from "lucide-react";
import { useEffect, useState } from "react";
import type { BrokerConnection, EffectiveInactivePolicy, ObserveValue } from "@penguin/broker-contracts";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { useTopologyOptions } from "@/hooks/useTopologyOptions";
import { createTopic, getCreateTopicPolicy } from "@/lib/broker-console-client";
import { afterCreate, parsePartitions, topicUriPreview, validateTopicName } from "@/lib/broker-console/create-topic";
import { createConsequence } from "@/lib/broker-console/inactive-policy-copy";
import { parseBrokerFullTopicName, type BrokerTopicRef } from "@/lib/broker-workspace";
import { ConsoleSelect } from "../primitives/ConsoleSelect";
import { InfoTip } from "../primitives/InfoTip";

type Outcome =
  | { kind: "offer"; target: BrokerTopicRef; label: string }
  | { kind: "exists"; target: BrokerTopicRef | null }
  | { kind: "unknown"; message: string }
  | { kind: "failed"; message: string; evidence: string };

const options = (values: string[], current: string) => [...new Set([current, ...values].filter(Boolean))].map((value) => ({ value, label: value }));

export function CreateTopicDialog({ connection, defaultTenant, defaultNamespace, onOpen, onCreated, onClose }: {
  connection: BrokerConnection; defaultTenant: string; defaultNamespace: string;
  onOpen(target: BrokerTopicRef, options: { confirmed: boolean }): void; onCreated(): void; onClose(): void;
}) {
  const [tenant, setTenant] = useState(defaultTenant);
  const [namespace, setNamespace] = useState(defaultNamespace);
  const [persistent, setPersistent] = useState(true);
  const [name, setName] = useState("");
  const [partitionsText, setPartitionsText] = useState("0");
  const [policy, setPolicy] = useState<ObserveValue<EffectiveInactivePolicy> | null>(null);
  const [creating, setCreating] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const { tenants, namespaces } = useTopologyOptions(connection, tenant);

  useEffect(() => {
    if (!tenant || !namespace) { setPolicy(null); return; }
    let live = true;
    setPolicy(null);
    getCreateTopicPolicy(connection.id, tenant, namespace).then(
      (result) => { if (live) setPolicy(result.data ?? { status: "unknown", reason: result.error?.message ?? "The inactive-topic policy could not be read." }); },
      (cause) => { if (live) setPolicy({ status: "unknown", reason: cause instanceof Error ? cause.message : String(cause) }); },
    );
    return () => { live = false; };
  }, [connection.id, tenant, namespace]);

  const nameProblem = name === "" ? null : validateTopicName(name);
  const partitions = parsePartitions(partitionsText);
  const count = partitions.ok ? partitions.partitions : 0;
  const consequence = createConsequence(policy, count);
  const valid = name !== "" && nameProblem === null && partitions.ok && !!tenant && !!namespace;
  const fullName = `${persistent ? "persistent" : "non-persistent"}://${tenant}/${namespace}/${name}`;

  async function submit() {
    if (!valid || creating || connection.readOnly || !partitions.ok) return;
    setCreating(true);
    setOutcome(null);
    try {
      const result = await createTopic(connection.id, { tenant, namespace, name, persistent, partitions: partitions.partitions });
      const data = result.data;
      if (!data) {
        setOutcome({ kind: "failed", message: result.error?.message ?? "The topic was not created.", evidence: JSON.stringify(result.error ?? {}, null, 2) });
      } else if (data.outcome === "created") {
        onCreated();
        const target = parseBrokerFullTopicName(connection, data.fullName);
        if (!target) setOutcome({ kind: "failed", message: `Created ${data.fullName}, but its name could not be opened.`, evidence: data.fullName });
        else if (afterCreate(data.partitioned, policy) === "open") onOpen(target, { confirmed: !data.partitioned });
        else setOutcome({ kind: "offer", target, label: `Created ${topicUriPreview({ tenant, namespace, persistent, name, partitions: data.partitions })}${data.partitioned && data.partitions === 0 ? " · partitioned" : ""}` });
      } else if (data.code === "alreadyExists") {
        setOutcome({ kind: "exists", target: parseBrokerFullTopicName(connection, fullName) });
      } else if (data.code === "outcomeUnknown") {
        // Ruling B19: the PUT may have reached the broker; only a list refresh can tell. Never re-sent.
        setOutcome({ kind: "unknown", message: data.message });
      } else {
        setOutcome({ kind: "failed", message: data.message, evidence: data.code });
      }
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setOutcome({ kind: "failed", message: `The topic was not created: ${message}`, evidence: message });
    } finally {
      setCreating(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="bc-create" aria-label="New topic" onClose={onClose}>
        <DialogTitle>New topic</DialogTitle>
        <div className="bc-create-grid">
          <ConsoleSelect label="Tenant" value={tenant} options={options(tenants, tenant)} onChange={(value) => { setTenant(value); setNamespace(""); }} />
          <ConsoleSelect label="Namespace" value={namespace} options={options(namespaces, namespace)} onChange={setNamespace} />
          <div className="bc-segmented" role="group" aria-label="Persistence">
            <button type="button" aria-pressed={persistent} onClick={() => setPersistent(true)}>Persistent</button>
            <button type="button" aria-pressed={!persistent} onClick={() => setPersistent(false)}>Non-persistent</button>
          </div>
          <label className="bc-field"><span className="bc-section-label">Name</span>
            <input className="bc-input bc-mono" aria-label="Topic name" value={name} onChange={(event) => setName(event.target.value)} autoFocus />
          </label>
          <label className="bc-field"><span className="bc-section-label">Partitions</span>
            <input className="bc-input bc-num" type="number" min={0} max={256} aria-label="Partitions" value={partitionsText} onChange={(event) => setPartitionsText(event.target.value)} />
          </label>
        </div>
        <p className="bc-mono bc-create-preview" aria-label="Topic URI preview">{topicUriPreview({ tenant, namespace, persistent, name, partitions: count })}</p>
        {nameProblem && <p className="bc-sentence" data-tone="red">{nameProblem}</p>}
        {!partitions.ok && <p className="bc-sentence" data-tone="red">{partitions.message}</p>}
        {consequence && (
          <p className="bc-sentence" data-tone={consequence.tone}>{consequence.sentence}{consequence.reason && <InfoTip label="Policy">{consequence.reason}</InfoTip>}</p>
        )}
        {connection.readOnly && <p className="bc-sentence" data-tone="amber"><Lock size={13} aria-hidden="true" />This connection is read-only.</p>}
        {outcome?.kind === "offer" && (
          <div className="bc-create-result"><p className="bc-sentence" data-tone="grey" role="status">{outcome.label}</p>
            <button type="button" className="bc-button" onClick={() => onOpen(outcome.target, { confirmed: false })}>Open</button></div>
        )}
        {outcome?.kind === "exists" && (
          <div className="bc-create-result"><p className="bc-sentence" data-tone="red" role="alert">Already exists</p>
            {outcome.target && <button type="button" className="bc-button" onClick={() => onOpen(outcome.target!, { confirmed: false })}>Open it</button>}</div>
        )}
        {outcome?.kind === "unknown" && (
          <div className="bc-create-result"><p className="bc-sentence" data-tone="amber" role="status">{outcome.message}</p>
            <button type="button" className="bc-button" onClick={onCreated}>Refresh list</button></div>
        )}
        {outcome?.kind === "failed" && (
          <p className="bc-sentence" data-tone="red" role="alert">{outcome.message}<InfoTip label="Evidence">{outcome.evidence}</InfoTip></p>
        )}
        <div className="bc-confirm-actions">
          <button type="button" className="bc-button" onClick={onClose}>{outcome?.kind === "offer" || outcome?.kind === "unknown" ? "Close" : "Cancel"}</button>
          <button type="button" className="bc-button" data-variant="primary" disabled={!valid || creating || connection.readOnly || outcome?.kind === "offer" || outcome?.kind === "unknown"} onClick={() => void submit()}>
            {creating ? "Creating…" : "Create"}
          </button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
```

In `src/components/broker/console/BrokerConsolePage.tsx`:

Add the import `import { CreateTopicDialog } from "./create/CreateTopicDialog";` after the `ConsolePalette` import.

Replace

```tsx
  const [pendingSwitch, setPendingSwitch] = useState<string | null>(null);
```

with

```tsx
  const [pendingSwitch, setPendingSwitch] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
```

Replace `useEffect(() => { setSend(null); setDrawerOpen(false); setPendingSwitch(null); }, [identity]);` with `useEffect(() => { setSend(null); setDrawerOpen(false); setPendingSwitch(null); setCreating(false); }, [identity]);`.

Replace

```tsx
        : <TopicsPage workspace={workspace} summaries={summaries} nowMs={nowMs} />)}
```

with

```tsx
        : <TopicsPage workspace={workspace} summaries={summaries} nowMs={nowMs} onCreateTopic={() => setCreating(true)} />)}
```

Replace

```tsx
      {palette && <ConsolePalette workspace={workspace} summaries={summaries} onClose={() => setPalette(false)} onRefresh={summaries.refresh} onNavigate={navigate} />}
```

with

```tsx
      {palette && <ConsolePalette workspace={workspace} summaries={summaries} onClose={() => setPalette(false)} onRefresh={summaries.refresh} onNavigate={navigate} />}
      {creating && connection && (
        <CreateTopicDialog connection={connection} defaultTenant={workspace.scope?.tenant || connection.defaultTenant} defaultNamespace={workspace.scope?.namespace || connection.defaultNamespace}
          onCreated={summaries.refresh} onClose={() => setCreating(false)}
          onOpen={(target, options) => { setCreating(false); void workspace.openTopic(target, options); }} />
      )}
```

Append to `console.css`:

```css
.bc-create { width: min(560px, calc(100vw - 32px)); display: flex; flex-direction: column; gap: 10px; }
.bc-create-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; align-items: end; }
.bc-field { display: flex; flex-direction: column; gap: 4px; }
.bc-field .bc-input { max-width: none; }
.bc-segmented { display: inline-flex; border: 1px solid var(--bc-line); border-radius: 6px; overflow: hidden; }
.bc-segmented button { border: 0; background: transparent; padding: 4px 10px; font-size: 13px; }
.bc-segmented button[aria-pressed="true"] { background: var(--bc-selected); font-weight: 600; }
.bc-create-preview { font-size: 12px; overflow-wrap: anywhere; margin: 0; }
.bc-create-result { display: flex; align-items: center; gap: 8px; }
@media (max-width: 900px) { .bc-create-grid { grid-template-columns: minmax(0, 1fr); } }
```

- [ ] **Step 3: Run to verify pass**

Run: `pnpm test:ui -- src/lib/broker-console/__tests__/create-topic.test.ts src/components/broker/console/__tests__/create-topic-dialog.test.tsx src/components/broker/console/__tests__/broker-console-page.test.tsx`
Expected: PASS (14 create-topic tests, 10 dialog tests, 3 page tests).

- [ ] **Step 4: Commit**

```bash
git add src/lib/broker-console/create-topic.ts src/lib/broker-console/__tests__/create-topic.test.ts \
  src/components/broker/console/create/CreateTopicDialog.tsx src/components/broker/console/__tests__/create-topic-dialog.test.tsx \
  src/components/broker/console/BrokerConsolePage.tsx src/components/broker/console/console.css
git commit -m "feat(broker-ui): create topic with the inactive-topic consequence and no auto-open for partitioned topics

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 6: Connections with full diagnostics, export and the age threshold (§4.7)

**Files:**
- Create: `src/lib/broker-console/diagnostic-export.ts`, `src/lib/broker-console/__tests__/diagnostic-export.test.ts`
- Create: `src/components/broker/console/connections/ConnectionsPage.tsx`, `ConnectionList.tsx`, `ConnectionDetail.tsx`, `ConnectionDiagnostics.tsx`, `DiagnosticExportDialog.tsx`
- Create: `src/components/broker/console/__tests__/connections-page.test.tsx`
- Modify: `src/components/broker/console/BrokerConsolePage.tsx`, `src/components/broker/console/__tests__/console-send-host.test.tsx` (append one test), `src/components/broker/console/console.css` (append)

**Interfaces:**
- Consumes: `UseBrokerConnectionsResult`; `ConnectionForm` (existing editor, already grouped General / Authentication / TLS / Access / collapsed Advanced); `deriveIndicators`, `TransportIndicator` (1c Task 6); `formatDuration` (1c Task 3); `MIN_AGE_THRESHOLD_MS`, `MAX_AGE_THRESHOLD_MS` (1c Task 7); `buildCapabilityMatrix`, `buildEnvironmentIdentity`, `compareSchemaVersions`, `policyEvidenceFromObserve`, `CapabilityMatrixRow` (`@/lib/broker-phase-d`); `buildTopicDiagnosticSnapshot`, `buildPhaseDDiagnosticSummary`, `buildPhaseDDiagnosticExport`, `PhaseDDiagnosticExport` (`@/lib/broker-diagnostics`); `previewDiagnostics`, `exportDiagnostics`, `DiagnosticExportFormat` (`@/lib/broker-client`); `WorkspaceRuntime` entries (1e Task 2).
- Produces:
  - `interface DiagnosticSource { target: BrokerTopicRef; data: ObservedTopicWorkspace; observedAtMs: number }`; `buildConsoleDiagnostic(connection: BrokerConnection, source: DiagnosticSource, nowMs: number): { defaultName: string; document: PhaseDDiagnosticExport } | null` (`null` when the source belongs to another connection revision).
  - `ConnectionsPage({ controller: UseBrokerConnectionsResult; nowMs: number; ageThresholdMs: number; onSetAgeThresholdMs(ms: number): void; density: "compact" | "comfortable"; onSetDensity(density: "compact" | "comfortable"): void; diagnosticSource: DiagnosticSource | null; onSetActive(id: string): void; onRegisterNavigationGuard(guard: BrokerNavigationGuard | null): void })` — the Console settings section holds the backlog age threshold (active connection) and the spec §4.1 comfortable-density switch `Comfortable rows (44 px)` (review 1d M3; `useConsoleWorkspace.setDensity` from 1c, applied by `ConsoleShell`'s `data-density`) — `div[aria-label="Connections"]`: list `Saved connections` with environment chip, lock and active badge, `+ New`; detail `Connection details` in two columns (Addresses / Security / Access / Advanced / Console settings | Diagnostics); `Re-run diagnostics`; `Export diagnostics…`; `Delete…` behind a confirm; the existing dirty-editor guard.
  - `DiagnosticExportDialog({ prepared: { defaultName: string; document: PhaseDDiagnosticExport }; onClose(): void })` — previews the exact redacted bytes Rust renders, saves through the native save dialog (existing export path). The export keeps the Phase D field name `backlogMessages` (a frozen export contract; documented exception to §3.2's wording rule, review M10).

- [ ] **Step 1: Write the failing tests**

Create `src/lib/broker-console/__tests__/diagnostic-export.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import type { ObservedTopicWorkspace } from "@penguin/broker-contracts";
import type { BrokerTopicRef } from "@/lib/broker-workspace";
import { CONNECTION, OBSERVED_WORKSPACE } from "@/test/console-fixtures";
import { buildConsoleDiagnostic } from "../diagnostic-export";

const data = OBSERVED_WORKSPACE as ObservedTopicWorkspace;
const target: BrokerTopicRef = { connectionId: "c1", configVersion: 1, environmentFingerprint: "fp-1", fullName: "persistent://public/p1/orders", tenant: "public", namespace: "p1", shortName: "orders", persistent: true };

describe("buildConsoleDiagnostic", () => {
  it("builds the existing Phase D document from the opened topic's observation", () => {
    const now = Date.parse(data.observedAt) + 5_000;
    const prepared = buildConsoleDiagnostic(CONNECTION, { target, data, observedAtMs: Date.parse(data.observedAt) }, now)!;
    expect(prepared.defaultName).toBe("pulsar-orders-diagnostic");
    expect(prepared.document.environment).toMatchObject({ connectionId: "c1", configVersion: 1, fingerprint: "fp-1" });
    expect(prepared.document.topicSnapshot.topic).toEqual({ tenant: "public", namespace: "p1", shortName: "orders", persistent: true });
    expect(prepared.document.topicSnapshot.freshnessMs).toBe(5_000);
    expect(prepared.document.summary.scope.fullTopic).toBe("persistent://public/p1/orders");
    expect(JSON.stringify(prepared.document)).not.toContain("localhost:8080");
  });

  it("refuses a source from another connection revision and marks an old observation stale", () => {
    expect(buildConsoleDiagnostic({ ...CONNECTION, configVersion: 2 }, { target, data, observedAtMs: 0 }, 1)).toBeNull();
    const old = buildConsoleDiagnostic(CONNECTION, { target, data, observedAtMs: 0 }, 120_000)!;
    expect(old.document.topicSnapshot.state).toBe("stale");
  });
});
```

Create `src/components/broker/console/__tests__/connections-page.test.tsx`:

```tsx
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BrokerConnection, ObservedTopicWorkspace } from "@penguin/broker-contracts";
import { useBrokerConnections } from "@/hooks/useBrokerConnections";
import type { DiagnosticSource } from "@/lib/broker-console/diagnostic-export";
import { CONNECTION, OBSERVED_WORKSPACE, READ_ONLY_CONNECTION, defaultHandlers } from "@/test/console-fixtures";

const ipc = vi.hoisted(() => ({ calls: [] as Array<{ command: string; args: Record<string, unknown> }>, handlers: {} as Record<string, (args: Record<string, unknown>) => unknown>, persisted: {} as Record<string, string> }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: async (command: string, args: Record<string, unknown> = {}) => { ipc.calls.push({ command, args }); return ipc.handlers[command](args); } }));
vi.mock("@/lib/app-persistence", () => ({
  getPersistedValue: (key: string) => ipc.persisted[key] ?? null,
  setPersistedValue: (key: string, value: string) => { ipc.persisted[key] = value; },
  deletePersistedValue: (key: string) => { delete ipc.persisted[key]; },
}));
const { ConnectionsPage } = await import("../connections/ConnectionsPage");

const NOW = Date.parse("2026-10-16T08:00:30Z");
const source: DiagnosticSource = {
  target: { connectionId: "c1", configVersion: 1, environmentFingerprint: "fp-1", fullName: "persistent://public/p1/orders", tenant: "public", namespace: "p1", shortName: "orders", persistent: true },
  data: OBSERVED_WORKSPACE as ObservedTopicWorkspace, observedAtMs: NOW - 5_000,
};
const onSetActive = vi.fn();
const onSetAge = vi.fn();
const onSetDensity = vi.fn();

function Harness({ diagnosticSource = source as DiagnosticSource | null }) {
  const controller = useBrokerConnections();
  const [, setGuard] = useState<unknown>(null);
  return <ConnectionsPage controller={controller} nowMs={NOW} ageThresholdMs={300_000} onSetAgeThresholdMs={onSetAge}
    density="compact" onSetDensity={onSetDensity}
    diagnosticSource={diagnosticSource} onSetActive={onSetActive} onRegisterNavigationGuard={(guard) => setGuard(() => guard)} />;
}

const KEYCHAIN = { ...CONNECTION, secretHandleId: "keychain-handle-secret-1", authType: "jwt" as const, produceSecretHandleId: "keychain-produce-2" };

beforeEach(() => {
  ipc.calls.length = 0;
  onSetActive.mockReset();
  onSetAge.mockReset();
  onSetDensity.mockReset();
  ipc.persisted = { "broker.activeConnectionId": "c1" };
  ipc.handlers = defaultHandlers({
    broker_list_connections: () => [KEYCHAIN, READ_ONLY_CONNECTION],
    broker_delete_connection: () => null,
    broker_upsert_connection: (args) => ({ ...KEYCHAIN, ...(args.draft as Partial<BrokerConnection>), id: "c1" }),
    broker_preview_diagnostics: (args) => `# Diagnostic (${(args.request as { format: string }).format})`,
    broker_export_diagnostics: () => ({ path: "/Users/me/pulsar-orders-diagnostic.md", format: "markdown", bytes: 21, cancelled: false }),
  });
});

describe("ConnectionsPage (spec §4.7)", () => {
  it("lists connections with environment chip, lock and active badge", async () => {
    render(<Harness />);
    const list = await screen.findByRole("navigation", { name: "Saved connections" });
    await waitFor(() => expect(within(list).getAllByRole("button", { name: /Local|QAT/ })).toHaveLength(2));
    const local = within(list).getByRole("button", { name: /Local/ });
    expect(local).toHaveTextContent("Active");
    expect(local).toHaveTextContent("local");
    expect(within(list).getByRole("button", { name: /QAT/ })).toContainElement(within(list).getByRole("img", { name: "Read-only connection" }));
    expect(within(list).getByRole("button", { name: "New connection" })).toBeInTheDocument();
  });

  it("shows three separate statuses, the broker version and the capability matrix; Re-run tests exactly once more", async () => {
    render(<Harness />);
    const diagnostics = await screen.findByRole("region", { name: "Diagnostics" });
    const status = within(diagnostics).getByRole("table", { name: "Connection status" });
    expect(within(status).getAllByRole("row").map((row) => row.querySelector("th")?.textContent)).toEqual(["Check", "Admin", "Binary", "Produce"]);
    expect(diagnostics).toHaveTextContent("4.2.4");
    expect(within(diagnostics).getByRole("table", { name: "Capability matrix" })).toBeInTheDocument();
    // useBrokerConnections already probes the active connection on mount; count from here (review I3).
    const tests = () => ipc.calls.filter((call) => call.command === "broker_test_connection").length;
    await waitFor(() => expect(tests()).toBe(1)); // the mount probe of the active connection
    const before = tests();
    fireEvent.click(within(diagnostics).getByRole("button", { name: "Re-run diagnostics" }));
    await waitFor(() => expect(tests()).toBe(before + 1));
  });

  it("never renders a secret or a keychain handle", async () => {
    render(<Harness />);
    const detail = await screen.findByRole("region", { name: "Connection details" });
    await waitFor(() => expect(detail).toHaveTextContent("Stored in keychain"));
    expect(document.body.textContent).not.toContain("keychain-handle-secret-1");
    expect(document.body.textContent).not.toContain("keychain-produce-2");
    expect(detail).toHaveTextContent("Stored separately");
  });

  it("export previews the exact redacted bytes and saves through the native path", async () => {
    render(<Harness />);
    fireEvent.click(await screen.findByRole("button", { name: "Export diagnostics…" }));
    const dialog = await screen.findByRole("dialog", { name: "Export diagnostics" });
    await waitFor(() => expect(within(dialog).getByLabelText("Export preview")).toHaveTextContent("# Diagnostic (markdown)"));
    fireEvent.click(within(dialog).getByRole("button", { name: "JSON" }));
    await waitFor(() => expect(within(dialog).getByLabelText("Export preview")).toHaveTextContent("# Diagnostic (json)"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Markdown" }));
    await waitFor(() => expect(within(dialog).getByLabelText("Export preview")).toHaveTextContent("# Diagnostic (markdown)"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Save…" }));
    expect(await within(dialog).findByText("Saved to /Users/me/pulsar-orders-diagnostic.md (21 bytes).")).toBeInTheDocument();
    const exported = ipc.calls.find((call) => call.command === "broker_export_diagnostics")!;
    expect((exported.args.request as { defaultName: string }).defaultName).toBe("pulsar-orders-diagnostic.md");
  });

  it("export is unavailable without an open topic and says why", async () => {
    render(<Harness diagnosticSource={null} />);
    expect(await screen.findByRole("button", { name: "Export diagnostics…" })).toBeDisabled();
    expect(screen.getByText("Export covers the open topic; open one to export.")).toBeInTheDocument();
  });

  it("edit uses the existing editor and keeps its discard guard", async () => {
    render(<Harness />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Local renamed" } });
    await waitFor(() => expect(screen.getByText("Unsaved changes")).toBeInTheDocument());
    fireEvent.click(within(screen.getByRole("navigation", { name: "Saved connections" })).getByRole("button", { name: /QAT/ }));
    const discard = screen.getByRole("dialog", { name: "Discard connection changes?" });
    fireEvent.click(within(discard).getByRole("button", { name: "Keep editing" }));
    expect(screen.getByLabelText("Name")).toHaveValue("Local renamed");
    fireEvent.click(within(screen.getByRole("navigation", { name: "Saved connections" })).getByRole("button", { name: /QAT/ }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "Discard connection changes?" })).getByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(screen.getByRole("region", { name: "Connection details" })).toHaveTextContent("QAT"));
  });

  it("delete is confirmed, low emphasis, and removes once", async () => {
    render(<Harness />);
    fireEvent.click(await screen.findByRole("button", { name: "Delete…" }));
    const dialog = screen.getByRole("dialog", { name: "Delete connection" });
    expect(dialog).toHaveTextContent("Delete Local? Its keychain entries are removed too.");
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(ipc.calls.filter((call) => call.command === "broker_delete_connection")).toHaveLength(1));
  });

  it("Set active goes through the console's guarded switch and the threshold saves within bounds", async () => {
    render(<Harness />);
    fireEvent.click(within(await screen.findByRole("navigation", { name: "Saved connections" })).getByRole("button", { name: /QAT/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Set active" }));
    expect(onSetActive).toHaveBeenCalledWith("c2");
    fireEvent.click(within(screen.getByRole("navigation", { name: "Saved connections" })).getByRole("button", { name: /Local/ }));
    const threshold = await screen.findByRole("spinbutton", { name: "Backlog age threshold (seconds)" });
    fireEvent.change(threshold, { target: { value: "10" } });
    expect(screen.getByText("Between 30 s and 24 h.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save threshold" })).toBeDisabled();
    fireEvent.change(threshold, { target: { value: "600" } });
    fireEvent.click(screen.getByRole("button", { name: "Save threshold" }));
    expect(onSetAge).toHaveBeenCalledWith(600_000);
  });

  it("offers the spec's 44 px comfortable density as a setting (spec §4.1)", async () => {
    render(<Harness />);
    const toggle = await screen.findByRole("switch", { name: "Comfortable rows (44 px)" });
    expect(toggle).not.toBeChecked();
    fireEvent.click(toggle);
    expect(onSetDensity).toHaveBeenCalledWith("comfortable");
  });
});
```

Append to `src/components/broker/console/__tests__/console-send-host.test.tsx`, inside the `describe` block:

```tsx
  it("the_editor_guard_runs_before_the_draft_guard", async () => {
    await openOrdersDrawer();
    await typeKey("unsent");
    fireEvent.click(screen.getByRole("button", { name: "Close drawer" }));
    fireEvent.click(within(screen.getByRole("navigation", { name: "Broker destinations" })).getByRole("button", { name: "Connections" }));
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Local renamed" } });
    await flush();
    await chooseConnection("QAT");
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(screen.getByRole("dialog", { name: "Discard connection changes?" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
    await flush();
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(screen.getByRole("dialog", { name: "Switch to QAT?" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Switch" }));
    await flush();
    expect(ipc.persisted["broker.activeConnectionId"]).toBe("c2");
  });
```

Run: `pnpm test:ui -- src/lib/broker-console/__tests__/diagnostic-export.test.ts src/components/broker/console/__tests__/connections-page.test.tsx`
Expected: FAIL — modules not found.

- [ ] **Step 2: Implement**

Create `src/lib/broker-console/diagnostic-export.ts`:

```ts
// Spec §4.7 "Export diagnostics… (existing export paths retained)". The
// existing Phase D document is topic-scoped, so the console exports the open
// topic's latest workspace observation through the same builders, preview and
// native save path. Raw values never leave the existing redaction.
//
// Retained-path exception (review M10, spec §3.2): the existing Phase D
// summary names the subscription backlog field `backlogMessages`. It is the
// broker's msgBacklog (entries for batched topics), and the redacted export
// format is a frozen Phase D contract shared with Rust's renderer, so the
// field name is kept; the console UI itself never labels a backlog as a
// message count. Renaming it is a Phase D contract change, not part of Phase 1.
import type { BrokerConnection, InternalStats, ObservedTopicWorkspace, TopicDetail } from "@penguin/broker-contracts";
import { buildPhaseDDiagnosticExport, buildPhaseDDiagnosticSummary, buildTopicDiagnosticSnapshot, type PhaseDDiagnosticExport } from "@/lib/broker-diagnostics";
import { buildCapabilityMatrix, buildEnvironmentIdentity, compareSchemaVersions, policyEvidenceFromObserve } from "@/lib/broker-phase-d";
import type { BrokerTopicRef } from "@/lib/broker-workspace";

export interface DiagnosticSource { target: BrokerTopicRef; data: ObservedTopicWorkspace; observedAtMs: number }

const STALE_AFTER_MS = 60_000;
const NOT_READ: InternalStats = { entriesAddedCounter: null, numberOfEntries: null, lastConfirmedEntry: null, cursors: [] };

export function buildConsoleDiagnostic(connection: BrokerConnection, source: DiagnosticSource, nowMs: number): { defaultName: string; document: PhaseDDiagnosticExport } | null {
  const target = source.target;
  if (target.connectionId !== connection.id || target.configVersion !== connection.configVersion || target.environmentFingerprint !== connection.environmentFingerprint) return null;
  const data = source.data;
  const detail: TopicDetail = {
    topic: data.fullName, stats: data.stats, internal: data.internal.status === "known" ? data.internal.value : NOT_READ,
    anomalies: data.anomalies, indeterminate: data.indeterminate, observe: data.observe,
  };
  const freshnessMs = Math.max(0, nowMs - source.observedAtMs);
  const snapshot = buildTopicDiagnosticSnapshot({
    connectionId: connection.id,
    topic: { tenant: target.tenant, namespace: target.namespace, shortName: target.shortName, persistent: target.persistent },
    envelope: { source: "pulsar-admin-rest", observedAt: data.observedAt, freshnessMs, warnings: [] },
    detail, state: freshnessMs > STALE_AFTER_MS ? "stale" : "ready",
  });
  const environment = buildEnvironmentIdentity(connection);
  const summary = buildPhaseDDiagnosticSummary({ snapshot, detail, fullTopicName: target.fullName, environment });
  const latest = data.observe.latestSchema;
  const version = data.observe.schemaVersion;
  const document = buildPhaseDDiagnosticExport({
    snapshot, environment, summary,
    capabilityMatrix: connection.capabilities ? buildCapabilityMatrix(connection.capabilities, nowMs) : [],
    schemaDiff: latest.status === "known" && version.status === "known" ? compareSchemaVersions(latest.value, version.value) : [],
    policyEvidence: [
      policyEvidenceFromObserve(data.observe.namespaceRetention),
      policyEvidenceFromObserve(data.observe.namespaceMessageTtl),
      policyEvidenceFromObserve(data.observe.namespaceBacklogQuotaMap),
    ],
  });
  return { defaultName: `pulsar-${target.shortName.replace(/[^a-zA-Z0-9._-]+/g, "-")}-diagnostic`, document };
}
```

Create `src/components/broker/console/connections/DiagnosticExportDialog.tsx`:

```tsx
import { useEffect, useState } from "react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { exportDiagnostics, previewDiagnostics, type DiagnosticExportFormat } from "@/lib/broker-client";
import type { PhaseDDiagnosticExport } from "@/lib/broker-diagnostics";

/** Previews the exact redacted bytes Rust will write, then saves them through
 *  the existing native save dialog. The document is frozen when the dialog opens. */
export function DiagnosticExportDialog({ prepared, onClose }: { prepared: { defaultName: string; document: PhaseDDiagnosticExport }; onClose(): void }) {
  const [format, setFormat] = useState<DiagnosticExportFormat>("markdown");
  const [content, setContent] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    let live = true;
    setContent(null);
    setMessage(null);
    previewDiagnostics(prepared.document, format).then(
      (text) => { if (live) setContent(text); },
      (cause) => { if (live) setMessage(cause instanceof Error ? cause.message : String(cause)); },
    );
    return () => { live = false; };
  }, [prepared, format]);
  async function save() {
    setSaving(true);
    setMessage(null);
    try {
      const result = await exportDiagnostics(`${prepared.defaultName}.${format === "markdown" ? "md" : "json"}`, prepared.document, format);
      setMessage(result.cancelled ? "Export cancelled." : `Saved to ${result.path ?? "the selected file"} (${result.bytes} bytes).`);
    } catch (cause) {
      setMessage(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  }
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="bc-export" aria-label="Export diagnostics" onClose={onClose}>
        <DialogTitle>Export diagnostics</DialogTitle>
        <div className="bc-segmented" role="group" aria-label="Format">
          <button type="button" aria-pressed={format === "markdown"} onClick={() => setFormat("markdown")}>Markdown</button>
          <button type="button" aria-pressed={format === "json"} onClick={() => setFormat("json")}>JSON</button>
        </div>
        <pre className="bc-evidence bc-export-preview" aria-label="Export preview">{content ?? "Rendering…"}</pre>
        {message && <p className="bc-sentence" data-tone="grey" role="status">{message}</p>}
        <div className="bc-confirm-actions">
          <button type="button" className="bc-button" onClick={onClose}>Close</button>
          <button type="button" className="bc-button" data-variant="primary" disabled={!content || saving} onClick={() => void save()}>Save…</button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
```

Create `src/components/broker/console/connections/ConnectionDiagnostics.tsx`:

```tsx
import { useState } from "react";
import type { BrokerConnection } from "@penguin/broker-contracts";
import { buildConsoleDiagnostic, type DiagnosticSource } from "@/lib/broker-console/diagnostic-export";
import { deriveIndicators, type TransportIndicator } from "@/lib/broker-console/status-indicators";
import { formatDuration } from "@/lib/broker-console/values";
import { buildCapabilityMatrix, type CapabilityMatrixRow } from "@/lib/broker-phase-d";
import { InfoTip } from "../primitives/InfoTip";
import { StateBadge } from "../primitives/StateBadge";
import { DiagnosticExportDialog } from "./DiagnosticExportDialog";

const TRANSPORT = { ok: "OK", failed: "Failed", unknown: "Unknown" } as const;
const PRODUCE = { allowed: "Allowed", locked: "Locked", unknown: "Unknown" } as const;
const STATUS: Record<CapabilityMatrixRow["status"], string> = { measured: "Measured", notMeasured: "Not measured", unsupported: "Unsupported", forbidden: "Permission denied", unknown: "Unknown" };
type Prepared = NonNullable<ReturnType<typeof buildConsoleDiagnostic>>;

export function ConnectionDiagnostics({ connection, nowMs, diagnosticSource, onTest }: {
  connection: BrokerConnection; nowMs: number; diagnosticSource: DiagnosticSource | null; onTest(): Promise<void>;
}) {
  const [running, setRunning] = useState(false);
  const [exporting, setExporting] = useState<Prepared | null>(null);
  const indicators = deriveIndicators(connection, nowMs);
  const capability = connection.capabilities;
  const rows = capability ? buildCapabilityMatrix(capability, nowMs) : [];
  const measured = rows.filter((row) => row.status === "measured").length;
  const target = diagnosticSource?.target;
  const exportable = !!target && target.connectionId === connection.id && target.configVersion === connection.configVersion && target.environmentFingerprint === connection.environmentFingerprint;

  async function rerun() {
    if (running) return;
    setRunning(true);
    try { await onTest(); } finally { setRunning(false); }
  }
  const transport = (name: string, indicator: TransportIndicator) => (
    <tr key={name}>
      <th scope="row">{name}</th>
      <td>
        <StateBadge tone={indicator.state === "failed" ? "red" : indicator.state === "unknown" ? "grey" : indicator.stale ? "amber" : "green"}>
          {TRANSPORT[indicator.state]}{indicator.stale ? " · stale" : ""}
        </StateBadge>
        {indicator.reason && <InfoTip label={`${name} reason`}>{indicator.reason}</InfoTip>}
      </td>
      <td className="bc-num">{indicator.latencyMs === null ? "—" : `${indicator.latencyMs} ms`}</td>
      <td>{indicator.checkedAt === null ? "—" : `${formatDuration(Math.max(0, nowMs - indicator.checkedAt))} ago`}</td>
    </tr>
  );

  return (
    <section className="bc-conn-col" aria-label="Diagnostics">
      <h3 className="bc-section-label">Diagnostics</h3>
      <table className="bc-conn-table" aria-label="Connection status">
        <thead><tr><th>Check</th><th>State</th><th>Latency</th><th>Checked</th></tr></thead>
        <tbody>
          {transport("Admin", indicators.admin)}
          {transport("Binary", indicators.binary)}
          <tr>
            <th scope="row">Produce</th>
            <td>
              <StateBadge tone={indicators.produce.state === "allowed" ? "green" : indicators.produce.state === "locked" ? "amber" : "grey"}>{PRODUCE[indicators.produce.state]}</StateBadge>
              <InfoTip label="Produce reason">{indicators.produce.reason}</InfoTip>
            </td>
            <td>—</td><td>—</td>
          </tr>
        </tbody>
      </table>
      <dl className="bc-kv">
        <dt>Broker version</dt><dd>{capability?.brokerVersion ?? connection.brokerVersion ?? "—"}</dd>
        <dt>Capabilities</dt><dd>{capability ? `${measured}/${rows.length} measured` : "Not probed"}</dd>
      </dl>
      {capability && (
        <details className="bc-ws-details">
          <summary>Capability matrix</summary>
          <table className="bc-conn-table" aria-label="Capability matrix">
            <thead><tr><th>Capability</th><th>Evidence</th><th>Value</th></tr></thead>
            <tbody>{rows.map((row) => (
              <tr key={row.id} data-capability-status={row.status}>
                <th scope="row">{row.label}</th>
                <td>{STATUS[row.status]}{row.reason && <InfoTip label={`${row.label} reason`}>{row.reason}</InfoTip>}</td>
                <td>{row.status === "measured" ? (row.value ? "Yes" : "No") : "—"}</td>
              </tr>
            ))}</tbody>
          </table>
        </details>
      )}
      <div className="bc-conn-actions">
        <button type="button" className="bc-button" disabled={running} onClick={() => void rerun()}>{running ? "Running…" : "Re-run diagnostics"}</button>
        <button type="button" className="bc-button" disabled={!exportable}
          onClick={() => { if (diagnosticSource) setExporting(buildConsoleDiagnostic(connection, diagnosticSource, nowMs)); }}>Export diagnostics…</button>
      </div>
      {!exportable && <p className="bc-sentence" data-tone="grey">Export covers the open topic; open one to export.</p>}
      {exporting && <DiagnosticExportDialog prepared={exporting} onClose={() => setExporting(null)} />}
    </section>
  );
}
```

Create `src/components/broker/console/connections/ConnectionList.tsx`:

```tsx
import { Lock, Plus } from "lucide-react";
import type { BrokerConnection } from "@penguin/broker-contracts";
import { StateBadge } from "../primitives/StateBadge";

export function ConnectionList({ connections, activeId, selectedId, disabled, onSelect, onNew }: {
  connections: BrokerConnection[]; activeId: string | null; selectedId: string | null; disabled: boolean; onSelect(id: string): void; onNew(): void;
}) {
  return (
    <nav className="bc-conn-list" aria-label="Saved connections">
      <ul>
        {connections.map((row) => (
          <li key={row.id}>
            <button type="button" aria-current={row.id === selectedId ? "true" : undefined} disabled={disabled} onClick={() => onSelect(row.id)}>
              <span className="bc-conn-name">{row.name}</span>
              <span className="bc-env-chip" data-env={row.environmentKind}>{row.environmentKind}</span>
              {row.readOnly && <span className="bc-lock" role="img" aria-label="Read-only connection"><Lock size={12} aria-hidden="true" /></span>}
              {row.id === activeId && <StateBadge tone="green">Active</StateBadge>}
            </button>
          </li>
        ))}
      </ul>
      <button type="button" className="bc-button" aria-label="New connection" disabled={disabled} onClick={onNew}><Plus size={14} aria-hidden="true" />New</button>
    </nav>
  );
}
```

Create `src/components/broker/console/connections/ConnectionDetail.tsx`:

```tsx
import { useEffect, useState } from "react";
import type { BrokerConnection } from "@penguin/broker-contracts";
import type { DiagnosticSource } from "@/lib/broker-console/diagnostic-export";
import { MAX_AGE_THRESHOLD_MS, MIN_AGE_THRESHOLD_MS } from "@/lib/broker-console/workspace-state";
import { StateBadge } from "../primitives/StateBadge";
import { ConnectionDiagnostics } from "./ConnectionDiagnostics";

function Group({ title, rows }: { title: string; rows: Array<[string, string, boolean?]> }) {
  return (
    <section aria-label={title}>
      <h3 className="bc-section-label">{title}</h3>
      <dl className="bc-kv">{rows.map(([label, value, mono]) => (
        <div key={label} className="bc-kv-row"><dt>{label}</dt><dd className={mono ? "bc-mono" : undefined} title={value}>{value}</dd></div>
      ))}</dl>
    </section>
  );
}

type Density = "compact" | "comfortable";

function ConsoleSettings({ active, valueMs, onSave, density, onSetDensity }: { active: boolean; valueMs: number; onSave(ms: number): void; density: Density; onSetDensity(density: Density): void }) {
  const [text, setText] = useState(String(Math.round(valueMs / 1000)));
  useEffect(() => setText(String(Math.round(valueMs / 1000))), [valueMs]);
  const seconds = Number(text);
  const valid = Number.isInteger(seconds) && seconds * 1000 >= MIN_AGE_THRESHOLD_MS && seconds * 1000 <= MAX_AGE_THRESHOLD_MS;
  return (
    <section aria-label="Console settings">
      <h3 className="bc-section-label">Console</h3>
      <label className="bc-switch">
        <input type="checkbox" role="switch" aria-label="Comfortable rows (44 px)" checked={density === "comfortable"}
          onChange={(event) => onSetDensity(event.target.checked ? "comfortable" : "compact")} />
        <span>Comfortable rows (44 px)</span>
      </label>
      {active && (
        <>
          <label className="bc-field"><span>Backlog age threshold</span>
            <input className="bc-input bc-num" type="number" min={30} max={86_400} aria-label="Backlog age threshold (seconds)" value={text} onChange={(event) => setText(event.target.value)} />
          </label>
          {!valid && <p className="bc-sentence" data-tone="red">Between 30 s and 24 h.</p>}
          <button type="button" className="bc-button" disabled={!valid || seconds * 1000 === valueMs} onClick={() => onSave(seconds * 1000)}>Save threshold</button>
        </>
      )}
    </section>
  );
}

export function ConnectionDetail({ connection: c, active, pending, nowMs, ageThresholdMs, onSetAgeThresholdMs, density, onSetDensity, diagnosticSource, onSetActive, onEdit, onTest, onDelete }: {
  connection: BrokerConnection; active: boolean; pending: boolean; nowMs: number; ageThresholdMs: number; onSetAgeThresholdMs(ms: number): void;
  density: Density; onSetDensity(density: Density): void;
  diagnosticSource: DiagnosticSource | null; onSetActive(): void; onEdit(): void; onTest(): Promise<void>; onDelete(): void;
}) {
  const scope = [...(c.produceNamespaceAllowlist ?? []), ...(c.produceTopicAllowlist ?? [])].map((value) => value.trim()).filter(Boolean);
  return (
    <>
      <header className="bc-conn-header">
        <h2>{c.name}</h2>
        <span className="bc-env-chip" data-env={c.environmentKind}>{c.environmentKind}</span>
        {c.readOnly && <StateBadge tone="amber">read-only</StateBadge>}
        {active && <StateBadge tone="green">Active</StateBadge>}
        <div className="bc-conn-actions">
          {!active && <button type="button" className="bc-button" data-variant="primary" disabled={pending} onClick={onSetActive}>Set active</button>}
          <button type="button" className="bc-button" disabled={pending} onClick={onEdit}>Edit</button>
        </div>
      </header>
      <div className="bc-conn-columns">
        <div className="bc-conn-col">
          <Group title="Addresses" rows={[["Admin URL", c.adminUrl, true], ["Broker URL", c.brokerUrl, true], ["Default scope", `${c.defaultTenant}/${c.defaultNamespace}`, true]]} />
          <Group title="Security" rows={[["Authentication", c.authType], ["Credential", c.secretHandleId ? "Stored in keychain" : "None"],
            ["TLS verification", c.tlsVerify ? "On" : "Off"], ["Certificate authority", c.tlsCaPath ?? "System trust", true]]} />
          <Group title="Access" rows={[["Read-only", c.readOnly ? "Yes" : "No"], ["Produce scope", scope.length ? scope.join(", ") : "None", true],
            ["Produce credential", c.produceSecretHandleId ? "Stored separately" : "Not configured"]]} />
          <details className="bc-ws-details">
            <summary>Advanced</summary>
            <dl className="bc-kv">
              <div className="bc-kv-row"><dt>Timeout</dt><dd className="bc-num">{c.timeoutMs} ms</dd></div>
              <div className="bc-kv-row"><dt>Configuration revision</dt><dd className="bc-num">{c.configVersion}</dd></div>
              <div className="bc-kv-row"><dt>Environment fingerprint</dt><dd className="bc-mono">{c.environmentFingerprint}</dd></div>
            </dl>
          </details>
          <ConsoleSettings active={active} valueMs={ageThresholdMs} onSave={onSetAgeThresholdMs} density={density} onSetDensity={onSetDensity} />
        </div>
        <ConnectionDiagnostics connection={c} nowMs={nowMs} diagnosticSource={diagnosticSource} onTest={onTest} />
      </div>
      <div className="bc-conn-delete"><button type="button" className="bc-button" data-variant="ghost" disabled={pending} onClick={onDelete}>Delete…</button></div>
    </>
  );
}
```

Create `src/components/broker/console/connections/ConnectionsPage.tsx`:

```tsx
// Spec §4.7: list + two-column detail with full diagnostics; the existing
// editor, its dirty-navigation guard, the confirmed low-emphasis delete and
// the keychain handle pattern are retained.
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { BrokerConnection, BrokerConnectionDraft } from "@penguin/broker-contracts";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import type { UseBrokerConnectionsResult } from "@/hooks/useBrokerConnections";
import type { DiagnosticSource } from "@/lib/broker-console/diagnostic-export";
import { ConnectionForm } from "../../ConnectionForm";
import type { BrokerNavigationGuard } from "../BrokerConsolePage";
import { ConnectionDetail } from "./ConnectionDetail";
import { ConnectionList } from "./ConnectionList";

function toDraft(c: BrokerConnection): BrokerConnectionDraft {
  const { id: _id, configVersion: _version, environmentFingerprint: _fingerprint, lastStatus: _status, lastCheckedAt: _checked, brokerVersion: _broker, capabilities: _capabilities, createdAt: _created, updatedAt: _updated, ...draft } = c;
  return draft;
}

export interface ConnectionsPageProps {
  controller: UseBrokerConnectionsResult; nowMs: number; ageThresholdMs: number; onSetAgeThresholdMs(ms: number): void;
  density: "compact" | "comfortable"; onSetDensity(density: "compact" | "comfortable"): void;
  diagnosticSource: DiagnosticSource | null; onSetActive(id: string): void; onRegisterNavigationGuard(guard: BrokerNavigationGuard | null): void;
}

export function ConnectionsPage({ controller, nowMs, ageThresholdMs, onSetAgeThresholdMs, density, onSetDensity, diagnosticSource, onSetActive, onRegisterNavigationGuard }: ConnectionsPageProps) {
  const { connections, activeId } = controller;
  const [selectedId, setSelectedId] = useState<string | null>(activeId);
  const [editor, setEditor] = useState<{ id?: string; initial?: BrokerConnectionDraft; session: number } | null>(null);
  const [dirty, setDirty] = useState(false);
  const [pending, setPending] = useState(false);
  const [discardOpen, setDiscardOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<BrokerConnection | null>(null);
  const [error, setError] = useState<string | null>(null);
  const dirtyRef = useRef(false);
  const editorRef = useRef(editor);
  editorRef.current = editor;
  const lock = useRef(false);
  const continuation = useRef<(() => void) | null>(null);
  const sessions = useRef(0);
  const lastEditorFocus = useRef<HTMLElement | null>(null);
  const selected = connections.find((row) => row.id === selectedId) ?? connections.find((row) => row.id === activeId) ?? connections[0] ?? null;

  const onDirtyChange = useCallback((value: boolean) => { dirtyRef.current = value; setDirty(value); }, []);
  const requestNavigation = useCallback<BrokerNavigationGuard>((next) => {
    if (lock.current) { setError("Wait for the current connection operation to finish."); return; }
    if (continuation.current) return;
    if (editorRef.current && dirtyRef.current) { continuation.current = next; setDiscardOpen(true); }
    else { setEditor(null); next(); }
  }, []);
  useLayoutEffect(() => { onRegisterNavigationGuard(requestNavigation); return () => onRegisterNavigationGuard(null); }, [onRegisterNavigationGuard, requestNavigation]);

  // Keep editing returns focus to the field the user left (the existing guard's behaviour).
  const keepEditing = () => {
    continuation.current = null;
    setDiscardOpen(false);
    requestAnimationFrame(() => {
      const previous = lastEditorFocus.current;
      if (previous?.isConnected) previous.focus();
      else document.getElementById("conn-name")?.focus();
    });
  };
  const discard = () => {
    const next = continuation.current;
    continuation.current = null;
    dirtyRef.current = false;
    setDirty(false);
    setDiscardOpen(false);
    setEditor(null);
    next?.();
  };
  async function run(action: () => Promise<void>, success?: () => void) {
    if (lock.current) return;
    lock.current = true;
    setPending(true);
    setError(null);
    try { await action(); success?.(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { lock.current = false; setPending(false); }
  }
  async function save(draft: BrokerConnectionDraft) {
    if (lock.current) throw new Error("A connection operation is already pending.");
    lock.current = true;
    setPending(true);
    setError(null);
    try { await controller.save(draft, editorRef.current?.id); dirtyRef.current = false; setDirty(false); setEditor(null); }
    finally { lock.current = false; setPending(false); }
  }
  const openEditor = (target?: BrokerConnection) => requestNavigation(() => {
    sessions.current += 1;
    setError(null);
    setEditor({ id: target?.id, initial: target ? toDraft(target) : undefined, session: sessions.current });
  });

  return (
    <div className="bc-page bc-conn" aria-label="Connections">
      <ConnectionList connections={connections} activeId={activeId} selectedId={editor ? null : selected?.id ?? null} disabled={pending}
        onSelect={(id) => { if (id !== selected?.id || editor) requestNavigation(() => { setSelectedId(id); setError(null); }); }} onNew={() => openEditor()} />
      <section className="bc-conn-detail" aria-label="Connection details"
        onFocusCapture={(event) => { if ((event.target as HTMLElement).closest("form")) lastEditorFocus.current = event.target as HTMLElement; }}>
        {editor ? (
          <>
            <header className="bc-conn-header"><h2>{editor.id ? "Edit connection" : "New connection"}</h2><span className="bc-caption">{dirty ? "Unsaved changes" : "No changes"}</span></header>
            <ConnectionForm key={`${editor.id ?? "new"}:${editor.session}`} initial={editor.initial} onSave={save} onDirtyChange={onDirtyChange} onCancel={() => requestNavigation(() => setEditor(null))} />
          </>
        ) : selected ? (
          <ConnectionDetail connection={selected} active={selected.id === activeId} pending={pending} nowMs={nowMs} ageThresholdMs={ageThresholdMs}
            onSetAgeThresholdMs={onSetAgeThresholdMs} density={density} onSetDensity={onSetDensity} diagnosticSource={diagnosticSource} onSetActive={() => onSetActive(selected.id)}
            onEdit={() => openEditor(selected)} onTest={() => run(() => controller.test(selected.id))} onDelete={() => { setError(null); setDeleteTarget(selected); }} />
        ) : (
          <div className="bc-ws-state">
            <p className="bc-sentence" data-tone="grey">No saved connection.</p>
            <button type="button" className="bc-button" data-variant="primary" onClick={() => openEditor()}>New connection</button>
          </div>
        )}
        {error && <p className="bc-sentence" data-tone="red" role="alert">{error}</p>}
      </section>
      <Dialog open={discardOpen} onOpenChange={(open) => { if (!open) keepEditing(); }}>
        <DialogContent className="bc-modal" aria-label="Discard connection changes?" onClose={keepEditing}>
          <DialogTitle>Discard connection changes?</DialogTitle>
          <p className="bc-modal-sentence">Unsaved fields and credentials are discarded; nothing was saved.</p>
          <div className="bc-confirm-actions">
            <button type="button" className="bc-button" onClick={keepEditing}>Keep editing</button>
            <button type="button" className="bc-button" data-variant="primary" onClick={discard}>Discard changes</button>
          </div>
        </DialogContent>
      </Dialog>
      <Dialog open={deleteTarget !== null} onOpenChange={(open) => { if (!open && !pending) setDeleteTarget(null); }}>
        <DialogContent className="bc-modal" aria-label="Delete connection" onClose={() => { if (!pending) setDeleteTarget(null); }}>
          <DialogTitle>Delete connection</DialogTitle>
          <p className="bc-modal-sentence">Delete {deleteTarget?.name}? Its keychain entries are removed too.</p>
          <div className="bc-confirm-actions">
            <button type="button" className="bc-button" disabled={pending} onClick={() => setDeleteTarget(null)}>Cancel</button>
            <button type="button" className="bc-button" data-variant="danger" disabled={pending}
              onClick={() => { if (deleteTarget) void run(() => controller.remove(deleteTarget.id), () => setDeleteTarget(null)); }}>{pending ? "Deleting…" : "Delete"}</button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
```

In `src/components/broker/console/BrokerConsolePage.tsx`:

Replace `import { BrokerConnections } from "../workspace/BrokerConnections";` with `import { ConnectionsPage } from "./connections/ConnectionsPage";`.

Replace

```tsx
  const switchTarget = pendingSwitch ? connections.connections.find((row) => row.id === pendingSwitch) ?? null : null;
```

with

```tsx
  const switchTarget = pendingSwitch ? connections.connections.find((row) => row.id === pendingSwitch) ?? null : null;
  const activeTab = workspace.activeTab;
  const activeEntry = activeTab && activeTab.status.state === "opened" ? runtime.get(activeTab.key) : undefined;
  const diagnosticSource = activeTab && activeEntry?.data && activeEntry.observedAtMs !== null
    ? { target: activeTab.target, data: activeEntry.data, observedAtMs: activeEntry.observedAtMs } : null;
```

Replace

```tsx
      {workspace.destination === "connections" && <BrokerConnections {...connections} setActive={selectConnection} onRegisterNavigationGuard={registerGuard} />}
```

with

```tsx
      {workspace.destination === "connections" && (
        <ConnectionsPage controller={connections} nowMs={nowMs} ageThresholdMs={workspace.ageThresholdMs} onSetAgeThresholdMs={workspace.setAgeThresholdMs}
          density={workspace.density} onSetDensity={workspace.setDensity}
          diagnosticSource={diagnosticSource} onSetActive={selectConnection} onRegisterNavigationGuard={registerGuard} />
      )}
```

Append to `console.css`:

```css
/* Connections (spec §4.7) */
.bc-conn { display: grid; grid-template-columns: 240px minmax(0, 1fr); gap: 16px; align-items: start; }
.bc-conn-list { display: flex; flex-direction: column; gap: 8px; }
.bc-conn-list ul { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 2px; }
.bc-conn-list li button { width: 100%; display: flex; align-items: center; gap: 6px; border: 1px solid transparent; background: transparent; border-radius: 6px; padding: 6px 8px; text-align: left; font-size: 13px; }
.bc-conn-list li button[aria-current="true"] { background: var(--bc-selected); border-color: var(--bc-line); }
.bc-conn-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.bc-conn-detail { display: flex; flex-direction: column; gap: 12px; min-width: 0; }
.bc-conn-header { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.bc-conn-header h2 { font-size: 18px; margin: 0; }
.bc-conn-actions { display: flex; gap: 8px; margin-left: auto; flex-wrap: wrap; }
.bc-conn-columns { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; }
.bc-conn-col { display: flex; flex-direction: column; gap: 12px; min-width: 0; padding: var(--bc-card-pad); border: 1px solid var(--bc-line); border-radius: 8px; background: var(--bc-panel); }
.bc-conn-col .bc-conn-actions { margin-left: 0; }
.bc-kv-row { display: contents; }
.bc-kv dd { overflow-wrap: anywhere; }
.bc-conn-table { width: 100%; border-collapse: collapse; font-size: 12px; }
.bc-conn-table th, .bc-conn-table td { text-align: left; padding: 4px 6px; border-bottom: 1px solid var(--bc-line); }
.bc-conn-delete { display: flex; justify-content: flex-end; }
.bc-switch { display: inline-flex; align-items: center; gap: 8px; font-size: 13px; }
.bc-button[data-variant="danger"] { background: var(--bc-red); border-color: var(--bc-red); color: #fff; }
.bc-export { width: min(760px, calc(100vw - 32px)); display: flex; flex-direction: column; gap: 10px; }
.bc-export-preview { max-height: 50vh; overflow: auto; border: 1px solid var(--bc-line); border-radius: 6px; padding: 8px; }
/* The kept ConnectionForm keeps its fields and groups; restyle them here. */
.bc-conn .broker-connection-form { display: flex; flex-direction: column; gap: 12px; }
.bc-conn .broker-form-group { border: 1px solid var(--bc-line); border-radius: 8px; padding: 10px 12px; display: flex; flex-direction: column; gap: 10px; }
.bc-conn .broker-form-group legend { font-size: 11px; font-weight: 600; letter-spacing: .05em; text-transform: uppercase; color: var(--bc-muted); padding: 0 4px; }
.bc-conn .broker-form-actions { display: flex; justify-content: flex-end; gap: 8px; }
@media (max-width: 1100px) { .bc-conn { grid-template-columns: minmax(0, 1fr); } .bc-conn-columns { grid-template-columns: minmax(0, 1fr); } }
```

- [ ] **Step 3: Run to verify pass**

Run: `pnpm test:ui -- src/lib/broker-console/__tests__/diagnostic-export.test.ts src/components/broker/console/__tests__/connections-page.test.tsx src/components/broker/console/__tests__/console-send-host.test.tsx src/components/broker/console/__tests__/broker-console-page.test.tsx`
Expected: PASS (2 + 9 + 6 + 3 tests).

- [ ] **Step 4: Commit**

```bash
git add src/lib/broker-console/diagnostic-export.ts src/lib/broker-console/__tests__/diagnostic-export.test.ts \
  src/components/broker/console/connections/ConnectionsPage.tsx src/components/broker/console/connections/ConnectionList.tsx \
  src/components/broker/console/connections/ConnectionDetail.tsx src/components/broker/console/connections/ConnectionDiagnostics.tsx \
  src/components/broker/console/connections/DiagnosticExportDialog.tsx src/components/broker/console/__tests__/connections-page.test.tsx \
  src/components/broker/console/__tests__/console-send-host.test.tsx src/components/broker/console/BrokerConsolePage.tsx src/components/broker/console/console.css
git commit -m "feat(broker-ui): connections page with full diagnostics, export and the age threshold

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 7: Cutover — the console becomes the Broker module; retire the old destinations and the legacy loading commands

**Files:**
- Rewrite: `src/components/broker/BrokerPage.tsx`
- Create: `src/components/broker/__tests__/broker-page.test.tsx`
- Modify: `src/App.tsx` (one import), `src/lib/broker-client.ts`, `src/lib/__tests__/broker-client.test.tsx`
- Modify: `src/components/layout/__tests__/Header.test.tsx` (it imports the deleted `workspace/BrokerConnections`; review 1f I4)
- Rewrite: `src/lib/broker-console/ipc-classes.ts`, `src/lib/broker-console/__tests__/ipc-classes.test.ts`
- Modify: `src/lib/broker-phase-d.ts`, `src/lib/broker-console/status-indicators.ts`, `src/lib/broker-console/__tests__/status-indicators.test.ts` (one evidence-freshness rule, Ruling C7, final review M9)
- Modify: `src-tauri/src/lib.rs` (unregister five commands)
- Delete (59 source files): `src/components/broker/{AnomalyPanel,BrokerDeveloperTab,BrokerMetricCurve,BrokerOverviewTab,BrokerSendTab,BrokerTopicsTab,ConnectionActions,ConnectionTable,ConsumerTable,DeliveryNotice,SubscriptionTable,TopicDetailPanel,TopicObserveSections,TopicTable,TopologyTree}.tsx`, `src/components/broker/{broker-panel-styles,broker-value}.ts`, `src/components/broker/broker-workspace.css`, `src/components/broker/styles/{connections,dialogs,evidence-pages,explorer,foundation,inspector,playground}.css`, `src/components/broker/workspace/{BrokerCapturedDiagnostic,BrokerCommandPalette,BrokerConnectionEvidence,BrokerConnectionSwitcher,BrokerConnections,BrokerDashboard,BrokerDiagnostics,BrokerEmptyState,BrokerExplorer,BrokerLegacyInspector,BrokerMessageAvailability,BrokerPlayground,BrokerPreparedPreview,BrokerRawEvidence,BrokerResourceTree,BrokerSendReceipt,BrokerShortcutHelp,BrokerSidebarContent,BrokerSplitView,BrokerStatus,BrokerTopicDiagnostic,BrokerTopicInspector,BrokerTopicMenu,BrokerTopicMetrics,BrokerTopicTabs,BrokerWorkspaceShell}.tsx`, `src/components/broker/workspace/BrokerResourceEvidence.ts`, `src/hooks/{useBrokerExplorer,useBrokerMetricSeries,useBrokerOverview,useBrokerTopology,useBrokerWorkspace,useTopicDetail}.ts`, `src/lib/broker-shortcuts.ts`
- Delete (27 tests): `src/components/broker/__tests__/{AnomalyPanel,BrokerConnectionEvidence,BrokerConnections,BrokerDeveloperTab,BrokerMessageAvailability,BrokerMetricCurve,BrokerOverviewTab,BrokerSendTab,BrokerSplitView,BrokerTopicMetrics,BrokerTopicsTab,BrokerTopicsTab.wiring,BrokerWorkspaceShell,ConnectionTable,DeliveryNotice,SubscriptionTable,TopicDetailPanel,TopicObserveSections,TopicTable,TopologyTree}.test.tsx`, `src/components/broker/__tests__/broker-value.test.tsx`, `src/hooks/__tests__/{useBrokerExplorer,useBrokerOverview,useBrokerTopology,useBrokerWorkspace,useTopicDetail}.test.tsx`, `src/lib/__tests__/broker-shortcuts.test.ts`
- Delete (UI-coupled browser checks of deleted components): `e2e/subscription-table-harness.html`, `e2e/subscription-table-harness.tsx`, `tests/e2e/subscription-table-layout.spec.ts`, `tests/e2e/broker-workspace.spec.ts`, `tests/e2e/broker-visual-rebuild.spec.ts`, `tests/e2e/broker-evidence-visual.spec.ts` (their console replacements are Task 9)
- Kept on purpose: `ConnectionForm.tsx` (+ test), `workspace/{BrokerControls,BrokerMessageEditor,BrokerMessageOptions,BrokerSendHistory,BrokerTemplateMenu}.tsx` (+ `BrokerMessageEditor.test.tsx`), `useBrokerConnections.ts`, `useBrokerPlayground.ts`, `usePageActivity.ts`, `src/lib/broker-workspace.ts` (topic refs; the v1 migration reads its parser), the Rust command functions (still exercised by `src-tauri/tests/broker_topic_detail.rs`, `broker_topic_list.rs`, `broker_cache.rs`).

**Interfaces:**
- Consumes: `BrokerConsolePage`, `BrokerNavigationGuard` (Tasks 4–6).
- Produces:
  - `BrokerPage({ onClose(): void; onRegisterExitGuard?(guard: BrokerNavigationGuard | null): void })` — unchanged contract for `App.tsx`; `export type { BrokerNavigationGuard }`.
  - `BROKER_IPC_LOAD_CLASS` lists exactly the registered broker commands; the only `loading` entry is `broker_get_topic_workspace`.
  - `src/lib/broker-client.ts` no longer exports `listTopics`, `listNonPersistentTopics`, `getTopicDetail`, `getTopicDetailObserve` or `getOverview`.
  - One evidence-freshness rule (Ruling C7): `broker-phase-d` survives the cutover (Connections, Task 6), so its `CAPABILITY_EVIDENCE_TTL_MS` becomes a re-export of 1c's `EVIDENCE_TTL_MS` (`status-indicators.ts`) instead of a second literal.

- [ ] **Step 1: Write the failing tests**

Replace the contents of `src/lib/broker-console/__tests__/ipc-classes.test.ts` with:

```ts
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BROKER_IPC_LOAD_CLASS, ipcLoadClass } from "../ipc-classes";

const libRs = fs.readFileSync(path.resolve(__dirname, "../../../../src-tauri/src/lib.rs"), "utf8");
const registered = [...libRs.matchAll(/broker::commands::(broker_[a-z_]+)/g)].map((m) => m[1]);
const RETIRED = ["broker_get_overview", "broker_get_topic_detail", "broker_get_topic_detail_observe", "broker_list_topics", "broker_list_non_persistent_topics"];

describe("IPC load classes after the cutover", () => {
  it("classifies exactly the registered broker commands", () => {
    expect(registered.length).toBe(21);
    for (const command of registered) expect(ipcLoadClass(command), command).not.toBe("unclassified");
    expect(Object.keys(BROKER_IPC_LOAD_CLASS).sort()).toEqual([...registered].sort());
  });

  it("only_the_workspace_query_is_a_registered_loading_command", () => {
    expect(registered.filter((command) => ipcLoadClass(command) === "loading")).toEqual(["broker_get_topic_workspace"]);
    for (const command of RETIRED) {
      expect(registered, command).not.toContain(command);
      expect(ipcLoadClass(command), command).toBe("unclassified");
    }
  });
});
```

Create `src/components/broker/__tests__/broker-page.test.tsx`:

```tsx
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { defaultHandlers } from "@/test/console-fixtures";

const ipc = vi.hoisted(() => ({ handlers: {} as Record<string, (args: Record<string, unknown>) => unknown>, persisted: {} as Record<string, string> }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: async (command: string, args: Record<string, unknown> = {}) => ipc.handlers[command](args) }));
vi.mock("@/lib/app-persistence", () => ({
  getPersistedValue: (key: string) => ipc.persisted[key] ?? null,
  setPersistedValue: (key: string, value: string) => { ipc.persisted[key] = value; },
  deletePersistedValue: (key: string) => { delete ipc.persisted[key]; },
  hydratePersistedValues: async () => undefined,
  setPersistedValueConfirmed: async (key: string, value: string) => { ipc.persisted[key] = value; },
}));
const { BrokerPage } = await import("../BrokerPage");

beforeEach(() => {
  ipc.persisted = { "broker.activeConnectionId": "c1" };
  ipc.handlers = defaultHandlers();
});

describe("BrokerPage after the cutover (spec §3)", () => {
  it("mounts the console with exactly three destinations and keeps the module exit contract", async () => {
    const onClose = vi.fn();
    let guard: ((continuation: () => void) => void) | null = null;
    render(<BrokerPage onClose={onClose} onRegisterExitGuard={(next) => { guard = next; }} />);
    await act(async () => { await Promise.resolve(); });
    const nav = screen.getByRole("navigation", { name: "Broker destinations" });
    expect(within(nav).getAllByRole("button").map((button) => button.getAttribute("aria-label"))).toEqual(["Topics", "Subscriptions", "Connections"]);
    for (const removed of ["Dashboard", "Explorer", "Playground", "Diagnostics"]) expect(screen.queryByRole("button", { name: removed })).toBeNull();
    const continuation = vi.fn();
    guard!(continuation);
    expect(continuation).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Home" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
```

Run: `pnpm test:ui -- src/lib/broker-console/__tests__/ipc-classes.test.ts src/components/broker/__tests__/broker-page.test.tsx`
Expected: FAIL — `registered.length` is 26 and the loading list contains the three legacy commands; `BrokerPage` still renders the old shell (`Dashboard` is present, `Broker destinations` has five buttons).

- [ ] **Step 2: Unregister the legacy commands in Rust**

In `src-tauri/src/lib.rs`, inside `tauri::generate_handler![…]`, delete exactly these five lines (they are not adjacent after Plan 1a inserted its commands; delete each line where it is):

```rust
            broker::commands::broker_list_topics,
            broker::commands::broker_list_non_persistent_topics,
            broker::commands::broker_get_topic_detail,
            broker::commands::broker_get_topic_detail_observe,
            broker::commands::broker_get_overview,
```

The command functions stay in `src-tauri/src/broker/commands/` because the existing Rust integration suites call them directly; only the webview can no longer reach them.

Run: `rtk proxy grep -c "broker::commands::broker_" src-tauri/src/lib.rs`
Expected: `21`.

Run: `cd src-tauri && rtk proxy cargo build 2>&1 | tail -3`
Expected: `Finished`, no errors.

Run (repository root): `(cd src-tauri && rtk proxy cargo clippy --lib --tests --message-format=short 2>&1) | rtk proxy grep -E '^(src|tests)/[^ ]+: (warning|error)' | sed -E 's/:[0-9]+:[0-9]+:/:/' | sort -u > evidence/broker-console-p1/clippy-now.txt && comm -13 evidence/broker-console-p1/clippy-baseline.txt evidence/broker-console-p1/clippy-now.txt`
Expected: no output — no lint beyond Plan 1a's pre-flight baseline (the unregistered command functions are `pub` and still called by the integration suites, so they are not dead code).

- [ ] **Step 3: Rewrite the load-class table**

Replace the contents of `src/lib/broker-console/ipc-classes.ts` with:

```ts
// Which Broker IPC commands may load a topic on the broker (spec §6.1,
// Invariant 9, Phase 0 V6c). After the Phase 1 cutover the only loading
// command the webview can reach is the opened-topic workspace query, which
// Rust gates on the topic session. `explicitSend` / `explicitWrite` are user
// actions that load or create their target by design (spec §4.3, §4.6).
export type IpcLoadClass = "local" | "nonLoading" | "loading" | "explicitSend" | "explicitWrite";

export const BROKER_IPC_LOAD_CLASS: Readonly<Record<string, IpcLoadClass>> = {
  broker_list_connections: "local",
  broker_upsert_connection: "local",
  broker_delete_connection: "local",
  broker_test_connection: "nonLoading",
  broker_list_tenants: "nonLoading",
  broker_list_namespaces: "nonLoading",
  broker_get_topic_summaries: "nonLoading",
  broker_find_topic: "nonLoading",
  broker_list_topic_names: "nonLoading",
  broker_begin_topic_session: "local",
  broker_close_topic: "local",
  broker_open_topic: "nonLoading",
  broker_get_create_topic_policy: "nonLoading",
  broker_get_topic_workspace: "loading",
  broker_create_topic: "explicitWrite",
  // Prepare also reads the target's latest schema and existence in Rust
  // (commands/send.rs; the schema read is not proven non-loading). It belongs
  // to the explicit send action, which loads its target by design (spec §4.3,
  // §7); it is never issued by a background path (review M9).
  broker_send_prepare: "explicitSend",
  broker_send_execute: "explicitSend",
  broker_cancel_send: "local",
  broker_list_send_history: "local",
  broker_preview_diagnostics: "local",
  broker_export_diagnostics: "local",
};

export function ipcLoadClass(command: string): IpcLoadClass | "unclassified" {
  return Object.prototype.hasOwnProperty.call(BROKER_IPC_LOAD_CLASS, command) ? BROKER_IPC_LOAD_CLASS[command] : "unclassified";
}
```

- [ ] **Step 4: Rewrite `BrokerPage` and repoint `App.tsx`**

Replace the contents of `src/components/broker/BrokerPage.tsx` with:

```tsx
// The Broker module entry (spec §3). Phase 1 replaces the five-destination
// workspace with the console; this file keeps the contract App relies on:
// onClose, and an exit guard so a dirty connection editor can block leaving.
import { BrokerConsolePage, type BrokerNavigationGuard } from "./console/BrokerConsolePage";

export type { BrokerNavigationGuard };

interface BrokerPageProps { onClose(): void; onRegisterExitGuard?(guard: BrokerNavigationGuard | null): void }

export function BrokerPage({ onClose, onRegisterExitGuard }: BrokerPageProps) {
  return <BrokerConsolePage onClose={onClose} onRegisterExitGuard={onRegisterExitGuard} />;
}
```

In `src/App.tsx` replace

```ts
import type { BrokerNavigationGuard } from "@/components/broker/workspace/BrokerConnections";
```

with

```ts
import type { BrokerNavigationGuard } from "@/components/broker/BrokerPage";
```

- [ ] **Step 5: Remove the legacy client wrappers**

In `src/lib/broker-client.ts` replace

```ts
import type {
  BrokerConnection,
  BrokerConnectionDraft,
  CapabilitySnapshot,
  NamespaceSummary,
  OverviewReport,
  ObserveValue,
  Page,
  PageQuery,
  ResultEnvelope,
  SendExecuteRequest,
  SendExecuteResponse,
  SendHistoryEntry,
  SendPrepareRequest,
  SendPrepareResponse,
  TenantSummary,
  TopicDetail,
  TopicObserveRequestDto,
  TopicSummary,
} from "@penguin/broker-contracts";
```

with

```ts
import type {
  BrokerConnection,
  BrokerConnectionDraft,
  CapabilitySnapshot,
  NamespaceSummary,
  ResultEnvelope,
  SendExecuteRequest,
  SendExecuteResponse,
  SendHistoryEntry,
  SendPrepareRequest,
  SendPrepareResponse,
  TenantSummary,
} from "@penguin/broker-contracts";
```

Delete the `listTopics` function with its doc comment (from `/** \`refresh: true\` bypasses reading the snapshot cache and forces a fresh` through its closing `}`), the `listNonPersistentTopics` function with its doc comment, and the `getTopicDetail`, `getTopicDetailObserve` and `getOverview` functions with their doc comments (from `/** Never reads or writes the snapshot cache` through the closing `}` of `getOverview`). Replace the `listTenants` doc comment

```ts
/** Same `refresh` semantics as `listTopics`: bypasses the cache read without
 *  discarding the cached row, so a failed refresh still serves the last
 *  known list. */
```

with

```ts
/** `refresh: true` bypasses the cache read without discarding the cached
 *  row, so a failed refresh still serves the last known list. */
```

In `src/lib/__tests__/broker-client.test.tsx` delete the line `  listNonPersistentTopics,` from the dynamic import and delete the whole test `it("registered non-persistent wrapper preserves the actual Observe envelope and capability DTO", …)`.

In `src/components/layout/__tests__/Header.test.tsx` (the Header Extras continuation tests drive a dirty connection editor through the module exit guard), keep both test intents on the console's Connections page. Replace

```tsx
import { BrokerConnections, type BrokerNavigationGuard } from "@/components/broker/workspace/BrokerConnections";
```

with

```tsx
import type { BrokerNavigationGuard } from "@/components/broker/BrokerPage";
import { ConnectionsPage } from "@/components/broker/console/connections/ConnectionsPage";
```

and replace the line

```tsx
        {exited ? <p>Fixture Extras page</p> : <BrokerConnections connections={[connection]} activeId="fixture" state="ready" save={saved} remove={vi.fn(async () => {})} setActive={vi.fn()} test={vi.fn(async () => {})} onRegisterNavigationGuard={register}/>}</>;
```

with

```tsx
        {exited ? <p>Fixture Extras page</p> : <ConnectionsPage controller={{ connections: [connection], activeId: "fixture", state: "ready", save: saved, remove: vi.fn(async () => {}), setActive: vi.fn(), test: vi.fn(async () => {}) }} nowMs={0} ageThresholdMs={300_000} onSetAgeThresholdMs={vi.fn()} density="compact" onSetDensity={vi.fn()} diagnosticSource={null} onSetActive={vi.fn()} onRegisterNavigationGuard={register}/>}</>;
```

(`ConnectionsPage` keeps the old editor's labels — `Edit`, `Name`, `Discard connection changes?`, `Keep editing`, `Discard changes` — and its Keep-editing focus return, so the assertions are unchanged.)

- [ ] **Step 6: Delete the retired UI**

```bash
git rm -q \
  src/components/broker/AnomalyPanel.tsx src/components/broker/BrokerDeveloperTab.tsx src/components/broker/BrokerMetricCurve.tsx \
  src/components/broker/BrokerOverviewTab.tsx src/components/broker/BrokerSendTab.tsx src/components/broker/BrokerTopicsTab.tsx \
  src/components/broker/ConnectionActions.tsx src/components/broker/ConnectionTable.tsx src/components/broker/ConsumerTable.tsx \
  src/components/broker/DeliveryNotice.tsx src/components/broker/SubscriptionTable.tsx src/components/broker/TopicDetailPanel.tsx \
  src/components/broker/TopicObserveSections.tsx src/components/broker/TopicTable.tsx src/components/broker/TopologyTree.tsx \
  src/components/broker/broker-panel-styles.ts src/components/broker/broker-value.ts src/components/broker/broker-workspace.css \
  src/components/broker/styles/connections.css src/components/broker/styles/dialogs.css src/components/broker/styles/evidence-pages.css \
  src/components/broker/styles/explorer.css src/components/broker/styles/foundation.css src/components/broker/styles/inspector.css \
  src/components/broker/styles/playground.css \
  src/components/broker/workspace/BrokerCapturedDiagnostic.tsx src/components/broker/workspace/BrokerCommandPalette.tsx \
  src/components/broker/workspace/BrokerConnectionEvidence.tsx src/components/broker/workspace/BrokerConnectionSwitcher.tsx \
  src/components/broker/workspace/BrokerConnections.tsx src/components/broker/workspace/BrokerDashboard.tsx \
  src/components/broker/workspace/BrokerDiagnostics.tsx src/components/broker/workspace/BrokerEmptyState.tsx \
  src/components/broker/workspace/BrokerExplorer.tsx src/components/broker/workspace/BrokerLegacyInspector.tsx \
  src/components/broker/workspace/BrokerMessageAvailability.tsx src/components/broker/workspace/BrokerPlayground.tsx \
  src/components/broker/workspace/BrokerPreparedPreview.tsx src/components/broker/workspace/BrokerRawEvidence.tsx \
  src/components/broker/workspace/BrokerResourceEvidence.ts src/components/broker/workspace/BrokerResourceTree.tsx \
  src/components/broker/workspace/BrokerSendReceipt.tsx src/components/broker/workspace/BrokerShortcutHelp.tsx \
  src/components/broker/workspace/BrokerSidebarContent.tsx src/components/broker/workspace/BrokerSplitView.tsx \
  src/components/broker/workspace/BrokerStatus.tsx src/components/broker/workspace/BrokerTopicDiagnostic.tsx \
  src/components/broker/workspace/BrokerTopicInspector.tsx src/components/broker/workspace/BrokerTopicMenu.tsx \
  src/components/broker/workspace/BrokerTopicMetrics.tsx src/components/broker/workspace/BrokerTopicTabs.tsx \
  src/components/broker/workspace/BrokerWorkspaceShell.tsx \
  src/hooks/useBrokerExplorer.ts src/hooks/useBrokerMetricSeries.ts src/hooks/useBrokerOverview.ts \
  src/hooks/useBrokerTopology.ts src/hooks/useBrokerWorkspace.ts src/hooks/useTopicDetail.ts src/lib/broker-shortcuts.ts
git rm -q \
  src/components/broker/__tests__/AnomalyPanel.test.tsx src/components/broker/__tests__/BrokerConnectionEvidence.test.tsx \
  src/components/broker/__tests__/BrokerConnections.test.tsx src/components/broker/__tests__/BrokerDeveloperTab.test.tsx \
  src/components/broker/__tests__/BrokerMessageAvailability.test.tsx src/components/broker/__tests__/BrokerMetricCurve.test.tsx \
  src/components/broker/__tests__/BrokerOverviewTab.test.tsx src/components/broker/__tests__/BrokerSendTab.test.tsx \
  src/components/broker/__tests__/BrokerSplitView.test.tsx src/components/broker/__tests__/BrokerTopicMetrics.test.tsx \
  src/components/broker/__tests__/BrokerTopicsTab.test.tsx src/components/broker/__tests__/BrokerTopicsTab.wiring.test.tsx \
  src/components/broker/__tests__/BrokerWorkspaceShell.test.tsx src/components/broker/__tests__/ConnectionTable.test.tsx \
  src/components/broker/__tests__/DeliveryNotice.test.tsx src/components/broker/__tests__/SubscriptionTable.test.tsx \
  src/components/broker/__tests__/TopicDetailPanel.test.tsx src/components/broker/__tests__/TopicObserveSections.test.tsx \
  src/components/broker/__tests__/TopicTable.test.tsx src/components/broker/__tests__/TopologyTree.test.tsx \
  src/components/broker/__tests__/broker-value.test.tsx \
  src/hooks/__tests__/useBrokerExplorer.test.tsx src/hooks/__tests__/useBrokerOverview.test.tsx src/hooks/__tests__/useBrokerTopology.test.tsx \
  src/hooks/__tests__/useBrokerWorkspace.test.tsx src/hooks/__tests__/useTopicDetail.test.tsx src/lib/__tests__/broker-shortcuts.test.ts
git rm -q e2e/subscription-table-harness.html e2e/subscription-table-harness.tsx tests/e2e/subscription-table-layout.spec.ts \
  tests/e2e/broker-workspace.spec.ts tests/e2e/broker-visual-rebuild.spec.ts tests/e2e/broker-evidence-visual.spec.ts
```

(`git rm` stages exactly these deletions and nothing else. If any of these paths is itself among the pre-existing uncommitted modifications, `git rm` refuses; then run `git rm -q -f <that path>` for that path only — its working-tree edits were to code this task retires.)

Run: `ls src/components/broker src/components/broker/workspace`
Expected: `BrokerPage.tsx  ConnectionForm.tsx  __tests__  console  workspace` and `BrokerControls.tsx  BrokerMessageEditor.tsx  BrokerMessageOptions.tsx  BrokerSendHistory.tsx  BrokerTemplateMenu.tsx`.

- [ ] **Step 7: One evidence-freshness rule (Ruling C7, final review M9)**

`src/lib/broker-phase-d.ts` survives the cutover, so its 15-minute literal and 1c's `EVIDENCE_TTL_MS` would be two rules. In `src/lib/broker-console/__tests__/status-indicators.test.ts` add `import fs from "node:fs";` and `import path from "node:path";` above the `vitest` import, and replace the test `keeps the local evidence TTL equal to the old workspace's until the 1f cutover` with:

```ts
  it("has one evidence-freshness rule after the cutover (Ruling C7)", () => {
    expect(CAPABILITY_EVIDENCE_TTL_MS).toBe(EVIDENCE_TTL_MS);
    const phaseD = fs.readFileSync(path.resolve(__dirname, "../../broker-phase-d.ts"), "utf8");
    expect(phaseD).toMatch(/export const CAPABILITY_EVIDENCE_TTL_MS = EVIDENCE_TTL_MS;/);
    expect(phaseD).not.toMatch(/CAPABILITY_EVIDENCE_TTL_MS\s*=\s*\d/);
  });
```

Run: `rtk proxy npx vitest run src/lib/broker-console/__tests__/status-indicators.test.ts`
Expected: FAIL — `broker-phase-d.ts` still declares `CAPABILITY_EVIDENCE_TTL_MS = 15 * 60 * 1000`.

In `src/lib/broker-phase-d.ts`, directly after the type-import block that ends `  SendTopic,\n} from "@penguin/broker-contracts";`, add

```ts
import { EVIDENCE_TTL_MS } from "@/lib/broker-console/status-indicators";
```

and replace `export const CAPABILITY_EVIDENCE_TTL_MS = 15 * 60 * 1000;` with

```ts
// One evidence-freshness rule (Ruling C7): the console's status indicators own it.
export const CAPABILITY_EVIDENCE_TTL_MS = EVIDENCE_TTL_MS;
```

(`status-indicators.ts` imports only `@penguin/broker-contracts` types, so there is no cycle.) In `src/lib/broker-console/status-indicators.ts` replace the header comment lines

```ts
// The evidence-freshness rule (15 min TTL) deliberately duplicates the old
// workspace's logic; it is replaced at the Plan 1f cutover (ruling C7), so
// this module does not import the old broker-phase-d module.
```

with

```ts
// The evidence-freshness rule (15 min TTL) is defined here once;
// broker-phase-d's CAPABILITY_EVIDENCE_TTL_MS re-exports it (ruling C7, Plan
// 1f cutover), so there is one rule.
```

Run: `rtk proxy npx vitest run src/lib/broker-console/__tests__/status-indicators.test.ts`
Expected: PASS.

- [ ] **Step 8: Run to verify pass**

Run: `pnpm -F @penguin/broker-contracts build && pnpm test:ui -- src/lib/broker-console/__tests__/ipc-classes.test.ts src/components/broker/__tests__/broker-page.test.tsx src/lib/__tests__/broker-client.test.tsx src/components/layout/__tests__/Header.test.tsx`
Expected: PASS (2 + 1 + the remaining broker-client tests + 2 Header tests).

Run: `npx tsc -p tsconfig.json --noEmit 2>&1 | tail -5`
Expected: no output (no dangling import of a deleted module).

Run: `pnpm test:ui 2>&1 | tail -6`
Expected: the whole UI suite passes.

Run: `rtk proxy grep -rn "getTopicDetailObserve\|broker_get_overview\|broker_get_topic_detail\b\|useBrokerWorkspace\|BrokerExplorer\|BrokerPlayground\b" src --include='*.ts' --include='*.tsx'`
Expected: no output.

Run: `node --test tests/broker-console-registry.test.mjs tests/broker-console-contracts.test.mjs 2>&1 | tail -4` (the Plan 1a/1b registry and contract suites)
Expected: `# fail 0`.

- [ ] **Step 9: Commit**

```bash
git add src/components/broker/BrokerPage.tsx src/components/broker/__tests__/broker-page.test.tsx src/App.tsx \
  src/components/layout/__tests__/Header.test.tsx \
  src/lib/broker-client.ts src/lib/__tests__/broker-client.test.tsx \
  src/lib/broker-console/ipc-classes.ts src/lib/broker-console/__tests__/ipc-classes.test.ts src-tauri/src/lib.rs \
  src/lib/broker-phase-d.ts src/lib/broker-console/status-indicators.ts src/lib/broker-console/__tests__/status-indicators.test.ts
git commit -m "feat(broker): cut over to the console and retire the five-destination UI and legacy loading commands

The webview can no longer reach broker_get_overview, broker_get_topic_detail,
broker_get_topic_detail_observe, broker_list_topics or
broker_list_non_persistent_topics; the only loading command left is the
session-gated workspace query (Invariant 9).

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

(The `git rm` deletions from Step 6 are already staged and are part of this commit.)

---
### Task 8: Unsent drafts survive leaving the module (ruling P4)

**Files:**
- Modify: `src/hooks/useBrokerPlayground.ts` (store factory + `store` option), `src/hooks/__tests__/useBrokerPlayground.test.tsx`
- Create: `src/lib/broker-console/send-session-store.ts`
- Modify: `src/components/broker/console/BrokerConsolePage.tsx` (pass the session store)
- Modify (reset the session store between tests): `src/components/broker/console/__tests__/console-send-host.test.tsx`, `src/components/broker/console/__tests__/broker-console-page.test.tsx`, `src/components/broker/__tests__/broker-page.test.tsx`
- Create: `src/components/broker/__tests__/broker-page-drafts.test.tsx`

**Interfaces:**
- Consumes: `useBrokerPlayground`, `BrokerPlaygroundOptions` (Task 1); `BrokerPage` (Task 7).
- Produces:
  - `useBrokerPlayground.ts`: `export function createBrokerPlaygroundStore(): BrokerPlaygroundStore` (exactly the object literal the hook used inline: drafts, operations, receipts, undo/redo text, templates, history, error/notice, sequence counters, `sentRevisions`); `export type BrokerPlaygroundStore`; `BrokerPlaygroundOptions.store?: BrokerPlaygroundStore` — when given, the hook uses it instead of a fresh per-mount store. The prepare → frozen preview → execute state machine is untouched (Invariant 2).
  - `send-session-store.ts`: `consoleSendStore(): BrokerPlaygroundStore` (one store for the app session, created on first use; process memory only, never `app_kv` — drafts can hold payloads); `resetConsoleSendStoreForTests(): void`.
  - Rules (P4): leaving the Broker module (Home, another module) and returning keeps every unsent draft, its undo history and every receipt; drafts stay keyed by connection revision (`brokerTargetKey` carries id, config version and fingerprint), so a bumped configuration version shows an empty draft and `unsentTargets` ignores the old revision's drafts. A confirmation that was waiting when the module unmounted stays waiting (its Rust token keeps its own expiry) and can be confirmed or cancelled once after returning; a send in flight finishes into the store and its receipt is there on return. App restart clears the store.

- [ ] **Step 1: Write the failing tests**

Append to `src/hooks/__tests__/useBrokerPlayground.test.tsx`:

```ts
it('a shared store keeps drafts, undo text and a waiting confirmation across unmounts, per connection revision (P4)', async () => {
    const { createBrokerPlaygroundStore } = await import("../useBrokerPlayground");
    const store = createBrokerPlaygroundStore();
    mocks.execute.mockResolvedValue({ requestId: 'req-1', status: 'accepted', startedAt: 1, endedAt: 2, messageId: 'id', partition: null, producerName: 'p', closeConfirmed: true, error: null });
    const first = renderHook(() => useBrokerPlaygroundHook(CONNECTION, target, undefined, { readLatestSchema, store }));
    act(() => first.result.current.edit({ payload: 'kept across the module' }));
    await act(() => first.result.current.prepare());
    expect(first.result.current.operation?.phase).toBe('awaiting');
    first.unmount();
    const second = renderHook(() => useBrokerPlaygroundHook(CONNECTION, target, undefined, { readLatestSchema, store }));
    expect(second.result.current.draft.payload).toBe('kept across the module');
    expect(second.result.current.operation?.phase).toBe('awaiting');
    expect(second.result.current.unsentTargets).toEqual([target.fullName]);
    await act(() => second.result.current.execute(second.result.current.operation!.id));
    expect(mocks.execute).toHaveBeenCalledTimes(1);
    expect(second.result.current.receipts[0].result.status).toBe('accepted');
    second.unmount();
    const bumped = { ...CONNECTION, configVersion: 2 };
    const third = renderHook(() => useBrokerPlaygroundHook(bumped, { ...target, configVersion: 2 }, undefined, { readLatestSchema, store }));
    expect(third.result.current.draft.payload).toBe('');
    expect(third.result.current.unsentTargets).toEqual([]);
});
```

Create `src/components/broker/__tests__/broker-page-drafts.test.tsx`:

```tsx
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetBrokerPollingBudgetForTests } from "@/lib/broker-polling";
import { resetConsoleSendStoreForTests } from "@/lib/broker-console/send-session-store";
import { CONNECTION, defaultHandlers } from "@/test/console-fixtures";

const ipc = vi.hoisted(() => ({ handlers: {} as Record<string, (args: Record<string, unknown>) => unknown>, persisted: {} as Record<string, string> }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: async (command: string, args: Record<string, unknown> = {}) => ipc.handlers[command](args) }));
vi.mock("@/lib/app-persistence", () => ({
  getPersistedValue: (key: string) => ipc.persisted[key] ?? null,
  setPersistedValue: (key: string, value: string) => { ipc.persisted[key] = value; },
  deletePersistedValue: (key: string) => { delete ipc.persisted[key]; },
  hydratePersistedValues: async () => undefined,
  setPersistedValueConfirmed: async (key: string, value: string) => { ipc.persisted[key] = value; },
}));
const { BrokerPage } = await import("../BrokerPage");

async function flush(ms = 0) { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); }
async function openOrdersDrawer(): Promise<() => void> {
  const { unmount } = render(<BrokerPage onClose={vi.fn()} />);
  await flush();
  fireEvent.click(document.querySelector('[data-topic="persistent://public/p1/orders"]')!);
  await flush();
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await flush();
  return unmount;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse("2026-10-16T08:00:05Z"));
  resetBrokerPollingBudgetForTests();
  resetConsoleSendStoreForTests();
  ipc.persisted = { "broker.activeConnectionId": "c1" };
  ipc.handlers = defaultHandlers();
});
afterEach(() => { vi.useRealTimers(); });

describe("Leaving the Broker module (ruling P4)", () => {
  it("drafts_survive_leaving_the_module_and_returning", async () => {
    let leave = await openOrdersDrawer();
    fireEvent.click(screen.getByLabelText("Set message key"));
    fireEvent.change(screen.getByLabelText("Message key"), { target: { value: "kept-key" } });
    await flush();
    // Home: App renders BrokerPage only while the module is open, so leaving unmounts it.
    leave();
    await flush();
    leave = await openOrdersDrawer();
    expect(screen.getByLabelText("Message key")).toHaveValue("kept-key");

    // A new configuration version is a different connection revision: no draft.
    leave();
    ipc.handlers.broker_list_connections = () => [{ ...CONNECTION, configVersion: 2 }];
    await flush();
    await openOrdersDrawer();
    expect(screen.getByLabelText("Message key")).toHaveValue("");
  });
});
```

Run: `pnpm test:ui -- src/hooks/__tests__/useBrokerPlayground.test.tsx src/components/broker/__tests__/broker-page-drafts.test.tsx`
Expected: FAIL — `createBrokerPlaygroundStore` is not exported; `@/lib/broker-console/send-session-store` cannot be resolved.

- [ ] **Step 2: Implement**

In `src/hooks/useBrokerPlayground.ts`, replace the store line

```ts
    const store = useRef({ historyText: new BrokerMessageHistory(), drafts: new Map<string, BrokerDraft>(), operations: new Map<string, BrokerSendOperation>(), receipts: [] as BrokerReceipt[], templates: [] as Pick<BrokerPayloadTemplate, "id" | "name">[], history: [] as SendHistoryEntry[], error: null as string | null, notice: null as string | null, auxBusy: false, auxSnapshot: null as Pick<SendPrepareRequest, "payload" | "key" | "properties"> | null, sequence: 0, historyRequest: 0, sentRevisions: new Map<string, number>() }).current;
```

with

```ts
    const store = useRef(options.store ?? createBrokerPlaygroundStore()).current;
```

and add, directly above `export function useBrokerPlayground(`:

```ts
/** The controller's whole retained state. The console passes one store for
 *  the app session (ruling P4) so unsent drafts survive leaving the module;
 *  without a store the hook keeps its previous per-mount behaviour. */
export function createBrokerPlaygroundStore() {
    return { historyText: new BrokerMessageHistory(), drafts: new Map<string, BrokerDraft>(), operations: new Map<string, BrokerSendOperation>(), receipts: [] as BrokerReceipt[], templates: [] as Pick<BrokerPayloadTemplate, "id" | "name">[], history: [] as SendHistoryEntry[], error: null as string | null, notice: null as string | null, auxBusy: false, auxSnapshot: null as Pick<SendPrepareRequest, "payload" | "key" | "properties"> | null, sequence: 0, historyRequest: 0, sentRevisions: new Map<string, number>() };
}
export type BrokerPlaygroundStore = ReturnType<typeof createBrokerPlaygroundStore>;
```

In `BrokerPlaygroundOptions` (Task 1) add:

```ts
    /** A store that outlives this mount (ruling P4). */
    store?: BrokerPlaygroundStore;
```

Create `src/lib/broker-console/send-session-store.ts`:

```ts
// Ruling P4: unsent Send drafts are kept when the user leaves the Broker
// module and comes back, per connection revision, for the app session. One
// in-memory store; never persisted (drafts can hold payloads and keys).
import { createBrokerPlaygroundStore, type BrokerPlaygroundStore } from "@/hooks/useBrokerPlayground";

let sessionStore: BrokerPlaygroundStore | null = null;

export function consoleSendStore(): BrokerPlaygroundStore {
  sessionStore ??= createBrokerPlaygroundStore();
  return sessionStore;
}

/** Test-only: isolate suites that mount the console. */
export function resetConsoleSendStoreForTests(): void {
  sessionStore = null;
}
```

In `src/components/broker/console/BrokerConsolePage.tsx` add `import { consoleSendStore } from "@/lib/broker-console/send-session-store";` and replace

```tsx
  const playgroundOptions = useMemo(() => ({ readLatestSchema: workspaceSchemaReader(() => live.current) }), []);
```

with

```tsx
  const playgroundOptions = useMemo(() => ({ readLatestSchema: workspaceSchemaReader(() => live.current), store: consoleSendStore() }), []);
```

In each of `console-send-host.test.tsx`, `broker-console-page.test.tsx` and `broker-page.test.tsx`, add `import { resetConsoleSendStoreForTests } from "@/lib/broker-console/send-session-store";` and call `resetConsoleSendStoreForTests();` as the first line of `beforeEach` (the session store is module state; without the reset one test's draft would leak into the next).

- [ ] **Step 3: Run to verify pass**

Run: `pnpm test:ui -- src/hooks/__tests__/useBrokerPlayground.test.tsx src/components/broker/__tests__/broker-page-drafts.test.tsx src/components/broker/__tests__/broker-page.test.tsx src/components/broker/console/__tests__/console-send-host.test.tsx src/components/broker/console/__tests__/broker-console-page.test.tsx`
Expected: PASS — every pre-existing test plus the two new ones.

- [ ] **Step 4: Commit**

```bash
git add src/hooks/useBrokerPlayground.ts src/hooks/__tests__/useBrokerPlayground.test.tsx src/lib/broker-console/send-session-store.ts \
  src/components/broker/console/BrokerConsolePage.tsx src/components/broker/__tests__/broker-page-drafts.test.tsx \
  src/components/broker/__tests__/broker-page.test.tsx src/components/broker/console/__tests__/console-send-host.test.tsx \
  src/components/broker/console/__tests__/broker-console-page.test.tsx
git commit -m "feat(broker-ui): keep unsent send drafts for the app session across leaving the module

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 9: Browser verification — console flows on the module harness, screens × states × viewports × palettes on the console harness

**Files:**
- Modify: `src/components/broker/console/topics/TopicsPage.tsx`, `src/components/broker/console/__tests__/topics-page.test.tsx` (append)
- Modify: `e2e/broker-panel-harness.tsx` (console IPC over the existing 1000-topic fixture; legacy command fixtures removed)
- Modify: `e2e/broker-console-fixture.ts` (send and create handlers)
- Modify: `src/lib/__tests__/broker-console-client.test.ts` (the harness row through the strict parser)
- Rewrite: `tests/e2e/global-setup.ts` (entry-point warmup), `tests/e2e/broker-workspace-helpers.ts`, `tests/e2e/broker-panel.spec.ts`, `tests/e2e/broker-phase-e-performance.spec.ts`
- Create: `tests/e2e/broker-console-visual.spec.ts`

**Interfaces:**
- Consumes: the console (Tasks 1–7), `e2e/broker-console-harness.html` (Plan 1e Task 9).
- Produces:
  - `TopicsPage` root attribute `data-console-topics-result`: JSON `{ active: true; state: "ready" | "empty" | "loading" | "error"; observedAt: string | null; currentIdentity: string; requested: ViewKey; completed: ViewKey | null; page: { total: number; offset: 0; limit: 25 }; names: string[] }` with `ViewKey = { identity: string; tenant: string; namespace: string; persistent: boolean; search: string; offset: 0; limit: 25 }` — `completed` is set only when the summaries on screen belong to the requested namespace; `persistent` is `filters.kind === "persistent"`; `names` are the first 25 rows of the filtered, sorted view. (Phase E uses it in Task 10.)
  - Helpers (`tests/e2e/broker-workspace-helpers.ts`): `orders`, `nav(page, name)`, `topicsResult(page)`, `topicsReady(page, total, search)`, `start(page)`, `openOrders(page)`, `openSend(page)`.
  - Visual artifacts in `test-results/broker-console-visual/` (override with `BROKER_CONSOLE_VISUAL_ARTIFACT`): one PNG per scene plus `index.json` listing scene, state, screen, viewport, palette and the layout measurements.

- [ ] **Step 1: Expose the completed Topics view (failing test first)**

Append to `src/components/broker/console/__tests__/topics-page.test.tsx`, inside `describe("TopicsPage", …)`:

```tsx
  it("exposes the completed view for browser and native measurement", async () => {
    render(<Harness />);
    await flush();
    const read = () => JSON.parse(document.querySelector("[data-console-topics-result]")!.getAttribute("data-console-topics-result")!);
    const first = read();
    expect(first.state).toBe("ready");
    expect(first.completed).toEqual(first.requested);
    expect(first.requested).toEqual({ identity: '["c1",1,"fp-1"]', tenant: "public", namespace: "p1", persistent: false, search: "", offset: 0, limit: 25 });
    expect(first.page).toEqual({ total: SUMMARIES.rows.length, offset: 0, limit: 25 });
    expect(first.names).toContain("persistent://public/p1/orders");
    fireEvent.change(screen.getByRole("textbox", { name: "Filter topics" }), { target: { value: "orders" } });
    const filtered = read();
    expect(filtered.completed.search).toBe("orders");
    expect(filtered.page.total).toBe(filtered.names.length);
    expect(filtered.names.every((name: string) => name.includes("orders"))).toBe(true);
  });
```

Run: `pnpm test:ui -- src/components/broker/console/__tests__/topics-page.test.tsx`
Expected: FAIL — `getAttribute(...)` is `null`.

In `src/components/broker/console/topics/TopicsPage.tsx` replace

```tsx
  return (
    <div className="bc-page" aria-label="Topics">
      <TopicsHeader
```

with

```tsx
  const identity = JSON.stringify([connection.id, connection.configVersion, connection.environmentFingerprint]);
  const viewKey = { identity, tenant: scope.tenant, namespace: scope.namespace, persistent: scope.filters.kind === "persistent", search: scope.filters.text, offset: 0, limit: 25 };
  const result = {
    active: true,
    state: data ? (data.rows.length === 0 ? "empty" : "ready") : summaries.error ? "error" : "loading",
    observedAt: summaries.observedAtMs === null ? null : new Date(summaries.observedAtMs).toISOString(),
    currentIdentity: identity,
    requested: viewKey,
    completed: data && data.tenant === scope.tenant && data.namespace === scope.namespace ? viewKey : null,
    page: { total: query.views.length, offset: 0, limit: 25 },
    names: query.views.slice(0, 25).map((view) => view.row.fullName),
  };

  return (
    <div className="bc-page" aria-label="Topics" data-console-topics-result={JSON.stringify(result)}>
      <TopicsHeader
```

Run: `pnpm test:ui -- src/components/broker/console/__tests__/topics-page.test.tsx`
Expected: PASS (5 tests).

- [ ] **Step 2: Serve the console commands from the module harness**

`e2e/broker-panel-harness.tsx` mounts the real `BrokerPage`, which is now the console. Give its in-memory IPC the console commands over the same 1000-topic fixture and remove the fixtures of the commands the webview can no longer reach.

Replace the type import

```ts
import type {
  BrokerConnection,
  CapabilitySnapshot,
  NamespaceSummary,
  OverviewReport,
  Page,
  ResultEnvelope,
  SendHistoryEntry,
  TopicObserveDto,
  TopicDetail,
  TopicSummary,
  TenantSummary,
} from "@penguin/broker-contracts";
```

with

```ts
import type {
  BrokerConnection,
  CapabilitySnapshot,
  CreateTopicRequest,
  EffectiveInactivePolicy,
  NamespaceSummary,
  ResultEnvelope,
  SendHistoryEntry,
  TopicObserveDto,
  TopicObserveRequestDto,
  TopicDetail,
  TopicSummaries,
  TopicSummary,
  TopicSummaryRow,
  TenantSummary,
} from "@penguin/broker-contracts";
```

In `interface BrokerE2EState` replace

```ts
  overviewResult?: ResultEnvelope<OverviewReport>;
  overviewDelayMs?: number;
```

with

```ts
  /** Last create-topic request, fixture-only. */
  lastCreate?: CreateTopicRequest;
```

Replace `if(evidenceScenario==="loading")state.overviewDelayMs=3000;` with `if(evidenceScenario==="loading")state.topicReadDelayMs=3000;`.

In `defaultCapability` replace

```ts
  observeOperations: [{operationId:"listNonPersistentTopics",supported:true},{operationId:"latestSchema",supported:true},{operationId:"schemaVersion",supported:true}],
```

with

```ts
  observeOperations: [{operationId:"listNonPersistentTopics",supported:true},{operationId:"latestSchema",supported:true},{operationId:"schemaVersion",supported:true}],
  brokerSettings: { status: "known", freshness: "live", observedAt: "2026-09-18T00:00:00.000Z", value: {
    statsUpdateFrequencySecs: 60, deleteInactiveTopicsEnabled: true, deleteInactiveTopicsMode: "delete_when_no_subscriptions",
    deleteInactiveTopicsFrequencySecs: 60, deleteInactiveTopicsMaxInactiveDurationSecs: 60, deleteInactivePartitionedTopicMetadataEnabled: false,
    topicLevelPoliciesEnabled: true } },
```

Replace the `page` helper

```ts
function page<T>(items: T[], query: Record<string, unknown> = {}): Page<T> {
  const offset = typeof query.offset === "number" && Number.isInteger(query.offset) ? query.offset : 0;
  const limit = typeof query.limit === "number" && Number.isInteger(query.limit) && query.limit > 0 ? query.limit : 25;
  return { items: items.slice(offset, offset + limit), total: items.length, offset, limit };
}
```

with

```ts
// Console fixtures (Plan 1f). One loaded topic (orders); every other topic is
// idle, as on a real broker where most topics are not loaded. Fixture-only.
const fixturePolicy: EffectiveInactivePolicy = { deletes: true, mode: "delete_when_no_subscriptions", maxInactiveSeconds: 60, checkFrequencySeconds: 60, source: "broker", partitionedMetadataDeleted: false, topicPolicyMayDiffer: true };
const LOADED = new Set(["persistent://public/default/orders"]);
let topicSessions = 0;
const notRequested = { status: "notRequested" as const, reason: "Section was not requested by this fixture command" };
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
function fixtureFullName(args: InvokeArgs): string {
  return `${args.persistent === false ? "non-persistent" : "persistent"}://${args.tenant}/${args.namespace}/${args.topic}`;
}
function findFixtureTopic(args: InvokeArgs): TopicSummary | undefined {
  return topics.find((topic) => topic.fullName === fixtureFullName(args));
}
function summaryRow(topic: TopicSummary): TopicSummaryRow {
  const loaded = LOADED.has(topic.fullName);
  return {
    fullName: topic.fullName, shortName: topic.shortName, tenant: topic.tenant, namespace: topic.namespace, persistent: topic.persistent,
    partitioned: topic.partitions > 0, partitionsListed: topic.partitionNames.length, loadState: loaded ? "loaded" : "idle",
    metrics: loaded ? { msgRateIn: 2, msgRateOut: 1, storageSize: "128", publisherCount: 1, consumerCount: 1,
      // SubscriptionType is the tagged wire shape, never a bare string (parseTopicSummaries rejects one; review 1f C2).
      subscriptions: [{ name: "orders-worker", subType: { state: "named", name: "Shared" }, msgBacklog: 2, msgRateOut: 1, consumerCount: 1 }],
      maxBacklog: { subscription: "orders-worker", msgBacklog: 2 }, partitionsLoaded: topic.partitions } : null,
    unknownReasons: {},
  };
}
function scopedTopics(args: InvokeArgs): TopicSummary[] {
  return (state.emptyTopics ? [] : topics).filter((topic) => topic.tenant === args.tenant && topic.namespace === args.namespace && (topic.persistent || args.includeNonPersistent === true));
}
function observeFor(request: TopicObserveRequestDto, resource: TopicSummary): TopicObserveDto {
  const unsupported = { status: "unsupported" as const, reason: "Fixture operation capability is not established; no request sent" };
  return {
    nonPersistentTopics: request.nonPersistentTopics === true ? (request.nonPersistentCapabilityKnown === true ? observe.nonPersistentTopics : unsupported) : notRequested,
    partitionMetadata: request.partitionMetadata === true ? known({ partitions: resource.partitions, deleted: false }) : notRequested,
    partitionedStats: request.partitionedStatsMode ? known({ mode: request.partitionedStatsMode, partitionCount: resource.partitions, returnedPartitionCount: 0, aggregate: null, perPartition: {}, coverage: { covered: 0, total: resource.partitions, failed: resource.partitionNames }, observation: { source: "admin-rest-fixture", units: {}, observedAt: now } }) : notRequested,
    latestSchema: request.latestSchema === true ? (request.schemaCapabilityKnown === true ? observe.latestSchema : unsupported) : notRequested,
    schemaVersion: request.schemaVersion ? (request.schemaCapabilityKnown === true ? (request.schemaVersion === "7" ? observe.schemaVersion : { status: "unknown" as const, reason: "This explicit schema version is absent from the fixture" }) : unsupported) : notRequested,
    namespaceRetention: request.namespacePolicies === true ? observe.namespaceRetention : notRequested,
    namespaceMessageTtl: request.namespacePolicies === true ? observe.namespaceMessageTtl : notRequested,
    namespaceBacklogQuotaMap: request.namespacePolicies === true ? observe.namespaceBacklogQuotaMap : notRequested,
  };
}
```

Replace the legacy command fixtures (from `    case "broker_get_overview":` through the closing `    }` of the `broker_get_topic_detail_observe` case):

```ts
    case "broker_get_overview":
      // Isolated namespace fixture, never a cluster aggregate or live broker evidence.
      if(state.overviewDelayMs)await new Promise(resolve=>setTimeout(resolve,state.overviewDelayMs));
      if(state.overviewResult)return state.overviewResult;
      return envelope({ tenant: "public", namespace: "default", topicsSampled: Math.min(topics.filter(topic=>topic.persistent).length, 25), topicsTotal: topics.filter(topic=>topic.persistent).length,
        truncated: topics.filter(topic=>topic.persistent).length > 25, anomalies: [], indeterminate: [], topicsUnavailable: 0 });
    case "broker_list_tenants":
      return envelope<TenantSummary[]>([{ name: "public" }]);
    case "broker_list_namespaces":
      return envelope<NamespaceSummary[]>([{ tenant: "public", name: "default", full: "public/default" }, { tenant:"public",name:"denied",full:"public/denied" }]);
    case "broker_list_topics":
      {
        if(state.topicReadDelayMs>0)await new Promise(resolve=>setTimeout(resolve,state.topicReadDelayMs));
        if(state.failedNamespaces.includes(`${args.tenant}/${args.namespace}`))return {...envelope(undefined),error:{code:"FORBIDDEN",message:"Fixture-only namespace denied",retryable:false}};
        const query = (args.query ?? {}) as Record<string, unknown>;
        const search = typeof query.search === "string" ? query.search.trim().toLowerCase() : "";
        const scopedTopics=state.emptyTopics?[]:topics.filter(topic=>topic.persistent && topic.tenant===args.tenant && topic.namespace===args.namespace);
        const filteredTopics = search ? scopedTopics.filter(topic=>topic.fullName.toLowerCase().includes(search)) : scopedTopics;
        const result={...envelope(page(filteredTopics, query)),...(state.topicObservationAt?{observedAt:state.topicObservationAt}:{}),...(state.topicCacheSkew?{cacheObservation:{servedAt:new Date().toISOString(),freshness:"skewed" as const,ageMs:null,identity:"fixture-only"}}:{})};
        return state.cachedTopics?{...result,source:"cache",freshnessMs:120000,warnings:["Fixture-only cache fallback; original observation retained"]}:result;
      }
    case "broker_list_non_persistent_topics": {
      if(args.capabilityKnown!==true)return envelope({status:"unsupported",reason:"Fixture capability unknown; request not sent",...(typeof args.brokerVersion==="string"?{brokerVersion:args.brokerVersion}:{})});
      return envelope(known(topics.filter(topic=>!topic.persistent&&topic.tenant===args.tenant&&topic.namespace===args.namespace).map(topic=>topic.fullName)));
    }
    case "broker_get_topic_detail":
    case "broker_get_topic_detail_observe": {
      const resource=topics.find(topic=>topic.shortName===args.topic&&topic.tenant===args.tenant&&topic.namespace===args.namespace&&topic.persistent===args.persistent);
      if(!resource)return {...envelope(undefined),error:{code:"NOT_FOUND",message:"Topic is not present in this fixture",retryable:false}};
      const request=command==="broker_get_topic_detail_observe"?(args.request??{}) as Record<string,unknown>:{};
      const unrequested={status:"notRequested" as const,reason:"Section was not requested by this fixture command"};
      const unsupported={status:"unsupported" as const,reason:"Fixture operation capability is not established; no request sent"};
      return envelope({...detail,topic:resource.shortName,stats:{...detail.stats,subscriptions:state.topicSubscriptions??detail.stats.subscriptions},observe:{
        nonPersistentTopics:request.nonPersistentTopics===true?(request.nonPersistentCapabilityKnown===true?observe.nonPersistentTopics:unsupported):unrequested,
        partitionMetadata:request.partitionMetadata===true?known({partitions:resource.partitions,deleted:false}):unrequested,
        partitionedStats:request.partitionedStatsMode?known({mode:request.partitionedStatsMode as "aggregate"|"perPartition",partitionCount:resource.partitions,returnedPartitionCount:0,aggregate:null,perPartition:{},coverage:{covered:0,total:resource.partitions,failed:resource.partitionNames},observation:{source:"admin-rest-fixture",units:{},observedAt:now}}):unrequested,
        latestSchema:request.latestSchema===true?(request.schemaCapabilityKnown===true?observe.latestSchema:unsupported):unrequested,
        schemaVersion:request.schemaVersion?(request.schemaCapabilityKnown===true?(request.schemaVersion==="7"?observe.schemaVersion:{status:"unknown" as const,reason:"This explicit schema version is absent from the fixture"}):unsupported):unrequested,
        namespaceRetention:request.namespacePolicies===true?observe.namespaceRetention:unrequested,
        namespaceMessageTtl:request.namespacePolicies===true?observe.namespaceMessageTtl:unrequested,
        namespaceBacklogQuotaMap:request.namespacePolicies===true?observe.namespaceBacklogQuotaMap:unrequested,
      }});
    }
```

with

```ts
    case "broker_list_tenants":
      return envelope<TenantSummary[]>([{ name: "public" }]);
    case "broker_list_namespaces":
      return envelope<NamespaceSummary[]>([{ tenant: "public", name: "default", full: "public/default" }, { tenant:"public",name:"denied",full:"public/denied" }]);
    case "broker_get_topic_summaries": {
      if (state.topicReadDelayMs > 0) await pause(state.topicReadDelayMs);
      if (state.failedNamespaces.includes(`${args.tenant}/${args.namespace}`)) return { ...envelope(undefined), error: { code: "FORBIDDEN", message: "Fixture-only namespace denied", retryable: false } };
      const rows = scopedTopics(args).map(summaryRow);
      const count = (loadState: TopicSummaryRow["loadState"]) => rows.filter((row) => row.loadState === loadState).length;
      const observedAt = new Date().toISOString();
      return { ...envelope<TopicSummaries>({
        tenant: String(args.tenant), namespace: String(args.namespace), rows,
        coverage: { total: rows.length, loaded: count("loaded"), partial: 0, idle: count("idle"), unknown: 0, partitionsDeleted: 0 },
        snapshot: { state: "available", observedAt, scope: "connectionBroker" },
        nonPersistent: args.includeNonPersistent === true ? "listed" : "notListed",
        statsUpdateFrequency: { seconds: 60, assumed: false },
      }), observedAt };
    }
    case "broker_list_topic_names":
      return envelope(scopedTopics(args).map((topic) => ({ fullName: topic.fullName, shortName: topic.shortName, persistent: topic.persistent, partitioned: topic.partitions > 0 })));
    case "broker_find_topic": {
      const topic = findFixtureTopic(args);
      return envelope({ fullName: fixtureFullName(args), exists: !!topic, partitioned: (topic?.partitions ?? 0) > 0, partitionsListed: topic?.partitionNames.length ?? 0 });
    }
    case "broker_begin_topic_session":
      return `e2e-session-${++topicSessions}`;
    case "broker_close_topic":
      return null;
    case "broker_open_topic": {
      const topic = findFixtureTopic(args);
      if (!topic) return envelope({ state: "notFound", fullName: fixtureFullName(args) });
      const row = summaryRow(topic);
      const confirm = row.loadState !== "loaded" && args.confirmed !== true;
      return envelope({ state: confirm ? "confirmRequired" : "opened", fullName: topic.fullName, loadState: row.loadState, policy: known(fixturePolicy),
        partitioned: topic.partitions > 0, partitionsListed: topic.partitionNames.length });
    }
    case "broker_get_topic_workspace": {
      const topic = findFixtureTopic(args);
      if (!topic) return envelope({ state: "gone", fullName: fixtureFullName(args), deletedByInactivePolicy: true });
      const request = (args.request ?? {}) as { ageScope: "measured" | "notMeasured"; internalStats?: boolean; inactivePolicy?: boolean; observe?: TopicObserveRequestDto };
      return envelope({
        state: "observed", fullName: topic.fullName, partitioned: topic.partitions > 0, ageScope: request.ageScope,
        stats: { ...detail.stats, subscriptions: state.topicSubscriptions ?? detail.stats.subscriptions },
        partitionCount: topic.partitions > 0 ? topic.partitions : null,
        partitionsListed: topic.partitions > 0 ? topic.partitionNames.length : null,
        metricsAreLowerBounds: topic.partitions > 0 && topic.partitionNames.length < topic.partitions, subscriptionAges: [],
        internal: request.internalStats ? known(detail.internal) : notRequested,
        inactivePolicy: request.inactivePolicy ? known(fixturePolicy) : notRequested,
        anomalies: [], indeterminate: [], observe: observeFor(request.observe ?? {}, topic),
        statsElapsedMs: 12, observedAt: new Date().toISOString(),
      });
    }
    case "broker_get_create_topic_policy":
      return envelope(known(fixturePolicy));
    case "broker_create_topic": {
      const request = args.request as CreateTopicRequest;
      const fullName = `${request.persistent ? "persistent" : "non-persistent"}://${request.tenant}/${request.namespace}/${request.name}`;
      if (topics.some((topic) => topic.fullName === fullName)) return envelope({ outcome: "failed", code: "alreadyExists", message: "Already exists" });
      state.lastCreate = request;
      topics.push({ fullName, shortName: request.name, tenant: request.tenant, namespace: request.namespace, persistent: request.persistent, partitions: request.partitions,
        partitionNames: Array.from({ length: request.partitions }, (_, partition) => `${fullName}-partition-${partition}`) });
      return envelope({ outcome: "created", fullName, partitioned: request.partitions > 0, partitions: request.partitions });
    }
```

(The old `broker_list_tenants` / `broker_list_namespaces` cases sat inside the replaced range and are restated above unchanged.)

Run: `pnpm typecheck:e2e 2>&1 | tail -5`
Expected: no output. `summaryRow` is typed `TopicSummaryRow`, so a wire-shape mistake (such as a bare-string `subType`) is a type error here instead of a parser rejection at warmup.

Prove the fixture survives the strict parser the console uses: append to `src/lib/__tests__/broker-console-client.test.ts` (Plan 1c) —

```ts
  it("the module harness's summary rows pass the strict parser (review 1f C2)", async () => {
    const { parseTopicSummaries } = await import("@penguin/broker-contracts");
    const row = { fullName: "persistent://public/default/orders", shortName: "orders", tenant: "public", namespace: "default", persistent: true, partitioned: true, partitionsListed: 2,
      loadState: "loaded", unknownReasons: {}, metrics: { msgRateIn: 2, msgRateOut: 1, storageSize: "128", publisherCount: 1, consumerCount: 1,
        subscriptions: [{ name: "orders-worker", subType: { state: "named", name: "Shared" }, msgBacklog: 2, msgRateOut: 1, consumerCount: 1 }],
        maxBacklog: { subscription: "orders-worker", msgBacklog: 2 }, partitionsLoaded: 2 } };
    const summaries = { tenant: "public", namespace: "default", rows: [row], nonPersistent: "listed", statsUpdateFrequency: { seconds: 60, assumed: false },
      coverage: { total: 1, loaded: 1, partial: 0, idle: 0, unknown: 0, partitionsDeleted: 0 }, snapshot: { state: "available", observedAt: "2026-09-18T00:00:00.000Z", scope: "connectionBroker" } };
    expect(() => parseTopicSummaries(structuredClone(summaries))).not.toThrow();
    row.metrics.subscriptions[0].subType = "Shared" as never;
    expect(() => parseTopicSummaries(structuredClone(summaries))).toThrow();
  });
```

(inside its `describe("broker-console-client", …)`), and run `pnpm test:ui -- src/lib/__tests__/broker-console-client.test.ts` — Expected: PASS. Keep the literal in this test identical to the harness's `summaryRow` output for `orders`.

- [ ] **Step 3: Send and create in the console harness fixture**

In `e2e/broker-console-fixture.ts`, inside `createConsoleFixture`, add to the `handlers` object after `broker_list_send_history: () => [],`:

```ts
    broker_send_prepare: (args) => {
      const request = args.request as { connectionId: string; topic: unknown; payloadEncoding: string; properties: unknown[] };
      return { requestId: "console-req-1", status: "awaitingConfirmation", expiresAt: Date.now() + 300_000, confirmationToken: "console-token-1", error: null,
        preview: { connectionId: request.connectionId, configVersion: 1, topic: request.topic, payloadEncoding: request.payloadEncoding, payloadLength: 0,
          payloadSha256: "0".repeat(64), keyPresent: false, keyLength: 0, properties: request.properties, eventTimeMs: null, producerName: "penguin-console-harness", allowRule: "namespace:public/p1" } };
    },
    broker_send_execute: () => ({ requestId: "console-req-1", status: "accepted", startedAt: Date.now(), endedAt: Date.now(), messageId: "7:9:-1", partition: null, producerName: "penguin-console-harness", closeConfirmed: true, error: null }),
    broker_cancel_send: () => ({ requestId: "console-req-1", status: "cancelledBeforeSend", startedAt: null, endedAt: Date.now(), messageId: null, partition: null, producerName: null, closeConfirmed: null, error: null }),
    broker_create_topic: (args) => {
      const request = args.request as { tenant: string; namespace: string; name: string; persistent: boolean; partitions: number };
      return envelope({ outcome: "created", fullName: `${request.persistent ? "persistent" : "non-persistent"}://${request.tenant}/${request.namespace}/${request.name}`, partitioned: request.partitions > 0, partitions: request.partitions });
    },
    broker_preview_diagnostics: () => "# Diagnostic (fixture)",
    broker_export_diagnostics: () => ({ path: null, format: "markdown", bytes: 0, cancelled: true }),
```

- [ ] **Step 4: Rewrite the warmup, helpers and the flow spec**

In `tests/e2e/global-setup.ts` replace the body of `assertBrowserEntrypoint` between `await page.goto(HARNESS_URL, { … });` and the `} finally {` with:

```ts
    // The real BrokerPage (now the console) must hydrate, land on Topics,
    // complete the 1000-topic summary read and react to a genuine
    // connection action. A static label alone cannot pass warmup.
    const topics = page.getByRole("navigation", { name: "Broker destinations" }).getByRole("button", { name: "Topics", exact: true });
    await topics.waitFor({ state: "visible", timeout: SELECTOR_TIMEOUT_MS });
    await page.waitForFunction(() => {
      const raw = document.querySelector<HTMLElement>("[data-console-topics-result]")?.dataset.consoleTopicsResult;
      if (!raw) return false;
      const result = JSON.parse(raw);
      return result.completed !== null && result.page.total === 1001;
    }, {}, { timeout: SELECTOR_TIMEOUT_MS });
    await page.getByRole("combobox", { name: "Active Broker connection" }).click({ timeout: SELECTOR_TIMEOUT_MS });
    await page.getByRole("listbox", { name: "Active Broker connection" }).getByRole("option", { name: /^QAT fixture/ }).click({ timeout: SELECTOR_TIMEOUT_MS });
    await page.waitForFunction(() => window.__BROKER_E2E__.calls.some((call) => call.command === "broker_get_topic_summaries"), {}, { timeout: SELECTOR_TIMEOUT_MS });
```

Replace the contents of `tests/e2e/broker-workspace-helpers.ts` with:

```ts
import { expect, type Page } from "@playwright/test";

export const orders = "persistent://public/default/orders";
export const nav = (page: Page, name: string) => page.getByRole("navigation", { name: "Broker destinations" }).getByRole("button", { name, exact: true });

export interface TopicsResult {
  state: string; observedAt: string | null; currentIdentity: string;
  requested: { search: string; persistent: boolean; tenant: string; namespace: string };
  completed: { search: string; persistent: boolean; tenant: string; namespace: string } | null;
  page: { total: number }; names: string[];
}

export async function topicsResult(page: Page): Promise<TopicsResult | null> {
  return page.locator("[data-console-topics-result]").evaluate((element) => JSON.parse(element.getAttribute("data-console-topics-result")!)).catch(() => null);
}

/** Waits for the Topics view whose completed key equals its requested key. */
export async function topicsReady(page: Page, total: number, search: string) {
  await expect.poll(async () => {
    const result = await topicsResult(page);
    return result?.completed && JSON.stringify(result.completed) === JSON.stringify(result.requested) ? { total: result.page.total, search: result.completed.search } : null;
  }).toEqual({ total, search });
}

export async function start(page: Page) {
  await page.goto("/e2e/broker-panel-harness.html", { waitUntil: "domcontentloaded" });
  await expect(nav(page, "Topics")).toHaveAttribute("aria-current", "page");
  await topicsReady(page, 1001, "");
}

export async function openOrders(page: Page) {
  await page.getByRole("textbox", { name: "Filter topics" }).fill(orders);
  await topicsReady(page, 1, orders);
  await page.locator(`[data-topic="${orders}"]`).click();
  await expect(page.getByRole("tablist", { name: "Topic sections" })).toBeVisible();
}

export async function openSend(page: Page) {
  await openOrders(page);
  await page.getByRole("button", { name: "Send message" }).click();
  await expect(page.getByRole("complementary", { name: "Send to orders" })).toBeVisible();
}
```

Replace the contents of `tests/e2e/broker-panel.spec.ts` with:

```ts
import { expect, test } from "@playwright/test";
import { nav, openOrders, openSend, orders, start, topicsReady } from "./broker-workspace-helpers";

const LOADING = new Set(["broker_get_topic_workspace"]);
const RETIRED = /broker_get_overview|broker_get_topic_detail|broker_list_topics$|broker_list_non_persistent_topics|consumer|reader|delete_topic|produce_one/i;

test.describe("Broker console browser flows (module harness)", () => {
  test.beforeEach(async ({ page }) => start(page));

  test("background refresh never issues a loading read and no retired command is called (Invariant 9)", async ({ page }) => {
    // The summary cadence is 15–30 s with jitter; wait past one full interval.
    test.setTimeout(75_000);
    await page.waitForTimeout(31_000);
    await nav(page, "Subscriptions").click();
    await page.waitForTimeout(1_000);
    await nav(page, "Topics").click();
    await topicsReady(page, 1001, "");
    const calls = await page.evaluate(() => window.__BROKER_E2E__.calls.map((call) => call.command));
    expect(calls.filter((command) => command === "broker_get_topic_summaries").length).toBeGreaterThanOrEqual(2);
    expect(calls.filter((command) => LOADING.has(command))).toEqual([]);
    expect(calls.filter((command) => RETIRED.test(command))).toEqual([]);
  });

  test("a new connection keeps secure defaults and sends the token only in the secret IPC field", async ({ page }) => {
    await nav(page, "Connections").click();
    await page.getByRole("button", { name: "New connection" }).first().click();
    const form = page.locator(".broker-connection-form");
    await expect(form.getByRole("switch", { name: "Read-only", exact: true })).toBeChecked();
    await form.getByLabel("Name", { exact: true }).fill("Secure browser fixture");
    await form.getByLabel("Admin URL", { exact: true }).fill("http://127.0.0.1:8081");
    await form.getByLabel("Broker URL", { exact: true }).fill("pulsar+ssl://localhost:6651");
    await form.getByLabel("Auth type", { exact: true }).selectOption("jwt");
    await form.getByLabel("Token", { exact: true }).fill("browser-secret");
    await form.getByRole("button", { name: "Save", exact: true }).click();
    await expect(form).toHaveCount(0);
    const ipc = await page.evaluate(() => window.__BROKER_E2E__.lastUpsert);
    expect(ipc?.secret).toBe("browser-secret");
    expect(JSON.stringify(ipc?.draft)).not.toContain("browser-secret");
    await expect(page.getByRole("navigation", { name: "Saved connections" })).toContainText("Secure browser fixture");
    expect(await page.locator("body").textContent()).not.toContain("browser-secret");
  });

  test("connection diagnostics show three separate statuses and re-run once", async ({ page }) => {
    await nav(page, "Connections").click();
    const diagnostics = page.getByRole("region", { name: "Diagnostics" });
    await expect(diagnostics.getByRole("table", { name: "Connection status" })).toContainText("Admin");
    await expect(diagnostics.getByRole("table", { name: "Connection status" })).toContainText("Binary");
    await expect(diagnostics.getByRole("table", { name: "Connection status" })).toContainText("Produce");
    const before = await page.evaluate(() => window.__BROKER_E2E__.calls.filter((call) => call.command === "broker_test_connection").length);
    await diagnostics.getByRole("button", { name: "Re-run diagnostics" }).click();
    await expect.poll(() => page.evaluate(() => window.__BROKER_E2E__.calls.filter((call) => call.command === "broker_test_connection").length)).toBe(before + 1);
  });

  test("the opened topic's workspace reads only that topic and only on demand", async ({ page }) => {
    await openOrders(page);
    await expect(page.getByRole("tablist", { name: "Topic sections" }).getByRole("tab", { name: "Overview" })).toHaveAttribute("aria-selected", "true");
    await page.getByRole("tablist", { name: "Topic sections" }).getByRole("tab", { name: "Config" }).click();
    await expect.poll(() => page.evaluate(() => window.__BROKER_E2E__.calls.some((call) => call.command === "broker_get_topic_workspace"
      && (call.args.request as { observe?: { namespacePolicies?: boolean } }).observe?.namespacePolicies === true))).toBe(true);
    const workspaceCalls = await page.evaluate(() => window.__BROKER_E2E__.calls.filter((call) => call.command === "broker_get_topic_workspace"));
    expect(workspaceCalls.every((call) => call.args.topic === "orders" && call.args.tenant === "public" && call.args.namespace === "default")).toBe(true);
    await page.getByRole("button", { name: `Close ${orders}` }).click();
    await expect(page.getByRole("tablist", { name: "Topic sections" })).toHaveCount(0);
  });

  test("Preview freezes the draft and Confirm sends exactly once through the structured IPC", async ({ page }) => {
    await openSend(page);
    const editor = page.getByRole("textbox", { name: "Payload", exact: true });
    await editor.fill("browser payload");
    await page.getByRole("button", { name: "Preview ⌘↵" }).click();
    await expect(page.getByRole("region", { name: "Frozen preview" })).toContainText(orders);
    await expect(editor).toHaveAttribute("contenteditable", "false");
    await page.getByRole("button", { name: "Confirm send" }).click();
    await expect(page.getByRole("region", { name: "Send result" })).toContainText("Sent · message ID");
    const calls = await page.evaluate(() => window.__BROKER_E2E__.calls);
    expect(calls.filter((call) => call.command === "broker_send_prepare")).toHaveLength(1);
    expect(calls.filter((call) => call.command === "broker_send_execute")).toHaveLength(1);
  });

  test("an unknown outcome stays terminal without an implicit resend", async ({ page }) => {
    await openSend(page);
    await page.evaluate(() => { window.__BROKER_E2E__.sendExecuteStatus = "unknownOutcome"; });
    await page.getByRole("textbox", { name: "Payload", exact: true }).fill("unknown browser payload");
    await page.getByRole("button", { name: "Preview ⌘↵" }).click();
    await page.getByRole("button", { name: "Confirm send" }).click();
    await expect(page.getByRole("region", { name: "Send result" })).toContainText("Outcome unknown: the broker may have published it. It is never retried.");
    await expect(page.getByRole("button", { name: "Confirm send" })).toHaveCount(0);
    expect(await page.evaluate(() => window.__BROKER_E2E__.calls.filter((call) => call.command === "broker_send_execute").length)).toBe(1);
  });

  test("a partitioned topic is created, not opened, and states its consequence", async ({ page }) => {
    await page.getByRole("button", { name: "New topic" }).click();
    const dialog = page.getByRole("dialog", { name: "New topic" });
    await dialog.getByRole("textbox", { name: "Topic name" }).fill("fresh-e2e");
    await dialog.getByRole("spinbutton", { name: "Partitions" }).fill("4");
    await expect(dialog).toContainText("The broker deletes this topic's partitions about 1–2 min after they have no subscriptions and no producers; the name stays taken.");
    await dialog.getByRole("button", { name: "Create" }).click();
    await expect(dialog).toContainText("Created persistent://public/default/fresh-e2e · 4 partitions");
    const calls = await page.evaluate(() => window.__BROKER_E2E__.calls.map((call) => call.command));
    expect(calls.filter((command) => command === "broker_create_topic")).toHaveLength(1);
    expect(calls.filter((command) => command === "broker_open_topic" || command === "broker_get_topic_workspace")).toEqual([]);
  });

  test("an idle topic asks before its first loading read", async ({ page }) => {
    await page.getByRole("textbox", { name: "Filter topics" }).fill("synthetic-0002");
    await topicsReady(page, 1, "synthetic-0002");
    await page.locator('[data-topic="persistent://public/default/synthetic-0002"]').click();
    await expect(page.getByRole("alertdialog", { name: "Open synthetic-0002?" })).toContainText("This topic is idle on the broker.");
    expect(await page.evaluate(() => window.__BROKER_E2E__.calls.some((call) => call.command === "broker_get_topic_workspace"))).toBe(false);
    await page.getByRole("button", { name: "Cancel" }).click();
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
    expect(await page.evaluate(() => window.__BROKER_E2E__.calls.some((call) => call.command === "broker_get_topic_workspace"))).toBe(false);
  });
});
```

Replace the contents of `tests/e2e/broker-phase-e-performance.spec.ts` with:

```ts
import { expect, type Page, test } from "@playwright/test";
import { nav, openOrders, orders, start, topicsReady } from "./broker-workspace-helpers";

type TrendReport = {
  schemaVersion: "phase-e-v1"; phase: "E"; stage: "E1"; environment: "chromium-stub"; claimClass: "trend"; status: "pass";
  command: string; result: { samplesMs: Record<string, number[]>; longTasksMs: number[] }; limitations: string[];
};

async function elapsed(page: Page, action: () => Promise<void>) {
  const started = await page.evaluate(() => performance.now());
  await action();
  return (await page.evaluate(() => performance.now())) - started;
}

test.describe("Phase E browser trend evidence (console)", () => {
  test("measures Connections → Topics, the Topics filter and an opened-topic revisit without promoting Chromium to native", async ({ page }, testInfo) => {
    await start(page);
    const samplesMs: Record<string, number[]> = { connectionsToTopics: [], cachedTopicSearch: [], cachedTopicDetailRevisit: [], connectionsNavigation: [] };
    const filter = page.getByRole("textbox", { name: "Filter topics" });

    for (let iteration = 0; iteration < 3; iteration += 1) {
      await nav(page, "Connections").click();
      samplesMs.connectionsToTopics.push(await elapsed(page, async () => { await nav(page, "Topics").click(); await topicsReady(page, 1001, ""); }));
    }
    for (let iteration = 0; iteration < 3; iteration += 1) {
      samplesMs.cachedTopicSearch.push(await elapsed(page, async () => {
        await filter.fill(orders);
        await topicsReady(page, 1, orders);
        await filter.fill("");
        await topicsReady(page, 1001, "");
      }));
    }
    for (let iteration = 0; iteration < 3; iteration += 1) {
      samplesMs.cachedTopicDetailRevisit.push(await elapsed(page, async () => {
        await openOrders(page);
        await page.getByRole("button", { name: `Close ${orders}` }).click();
        await expect(page.getByRole("tablist", { name: "Topic sections" })).toHaveCount(0);
        await filter.fill("");
        await topicsReady(page, 1001, "");
      }));
    }
    samplesMs.connectionsNavigation.push(await elapsed(page, async () => {
      await nav(page, "Connections").click();
      await expect(page.getByRole("region", { name: "Diagnostics" })).toBeVisible();
    }));

    const longTasksMs = await page.evaluate(() => performance.getEntriesByType("longtask").map((entry) => entry.duration).filter((duration) => Number.isFinite(duration)));
    const report: TrendReport = {
      schemaVersion: "phase-e-v1", phase: "E", stage: "E1", environment: "chromium-stub", claimClass: "trend", status: "pass",
      command: "rtk pnpm test:e2e -- tests/e2e/broker-phase-e-performance.spec.ts",
      result: { samplesMs, longTasksMs },
      limitations: [
        "Console v1: Topics completion is the completed summary view whose key equals the requested namespace, filter and persistence.",
        "This is headless Chromium with the in-memory Tauri IPC harness, not a native Tauri WebView measurement.",
        "The harness does not measure Pulsar Admin REST latency, broker load, payload size, Windows runtime, or external Pulsar behavior.",
        "These trend samples cannot satisfy the native §15.7 reference-performance budgets.",
      ],
    };
    await testInfo.attach("phase-e-browser-trend.json", { body: JSON.stringify(report, null, 2), contentType: "application/json" });
    for (const [key, count] of [["connectionsToTopics", 3], ["cachedTopicSearch", 3], ["cachedTopicDetailRevisit", 3], ["connectionsNavigation", 1]] as const) {
      expect(samplesMs[key]).toHaveLength(count);
      expect(samplesMs[key].every((sample) => Number.isFinite(sample) && sample >= 0)).toBe(true);
    }
  });
});
```

- [ ] **Step 5: Screens × states × viewports × palettes**

Create `tests/e2e/broker-console-visual.spec.ts`:

```ts
// Spec §11 browser: every console screen in every data state, every screen at
// the four §5 viewports in the dark, light and inherited (mascot) palettes.
// Each scene asserts no page-level scroll on the document, no nested page
// scroll, and no horizontal scroll of a page region, then saves a screenshot
// for inspection. Fixture data only; never a live broker.
import { expect, test, type Page } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ARTIFACTS = process.env.BROKER_CONSOLE_VISUAL_ARTIFACT ?? join("test-results", "broker-console-visual");
const VIEWPORTS = [[1440, 900], [1280, 800], [1100, 740], [900, 600]] as const;
const PALETTES = ["dark", "light", "penguin"] as const;
const STATES = ["noConnection", "empty", "default", "stale", "denied", "failure", "loading", "long", "readOnly", "namesOnly", "large"] as const;
const SCREENS = ["topics", "subscriptions", "workspace", "send", "create", "connections"] as const;
type State = (typeof STATES)[number];
type Screen = (typeof SCREENS)[number];
const WITH_ROWS = new Set<State>(["default", "stale", "long", "readOnly", "namesOnly", "large"]);
const scenes: Array<Record<string, unknown>> = [];

function reachable(state: State, screen: Screen): boolean {
  if (state === "noConnection") return screen === "topics" || screen === "connections";
  if (screen === "workspace" || screen === "send") return WITH_ROWS.has(state);
  if (screen === "create") return state !== "readOnly";
  return true;
}

async function open(page: Page, state: string, palette: string) {
  await page.goto(`/e2e/broker-console-harness.html?scenario=${state}&theme=${palette}`, { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("region", { name: "Broker console" })).toBeVisible();
}

async function show(page: Page, screen: Screen, state: State) {
  const nav = (name: string) => page.getByRole("navigation", { name: "Broker destinations" }).getByRole("button", { name, exact: true });
  if (screen === "subscriptions") await nav("Subscriptions").click();
  if (screen === "connections") await nav("Connections").click();
  if (screen === "topics") await nav("Topics").click();
  if (screen === "workspace" || screen === "send") {
    // Filter first: in the `large` state `orders` sorts after ~1000 rows and the
    // virtualised grid does not mount it (review 1f I6).
    await page.getByRole("textbox", { name: "Filter topics" }).fill(state === "long" ? "settlement-reconciliation" : "persistent://public/p1/orders");
    const row = state === "long" ? page.locator('[data-topic*="settlement-reconciliation"]') : page.locator('[data-topic="persistent://public/p1/orders"]');
    await row.first().click();
    await expect(page.getByRole("tablist", { name: "Topic sections" })).toBeVisible();
    if (screen === "send") {
      await page.getByRole("button", { name: "Send message" }).click();
      await expect(page.getByRole("complementary", { name: /^Send to / })).toBeVisible();
    }
  }
  if (screen === "create") {
    await page.getByRole("button", { name: "New topic" }).click();
    await expect(page.getByRole("dialog", { name: "New topic" })).toBeVisible();
  }
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

async function layout(page: Page) {
  return page.evaluate(() => {
    const doc = document.scrollingElement!;
    const regions = Array.from(document.querySelectorAll<HTMLElement>(".bc-page, .bc-grid-body, .bc-ws-page, .bc-drawer-body"));
    const scrollsY = (el: HTMLElement) => /(auto|scroll)/.test(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight + 1;
    const scrolling = regions.filter(scrollsY);
    return {
      documentScroll: { x: doc.scrollWidth > window.innerWidth + 1, y: doc.scrollHeight > window.innerHeight + 1 },
      nested: scrolling.filter((el) => scrolling.some((other) => other !== el && other.contains(el))).map((el) => el.className),
      horizontal: regions.filter((el) => !el.classList.contains("bc-grid-body") && el.scrollWidth > el.clientWidth + 1).map((el) => el.className),
    };
  });
}

async function scene(page: Page, name: string, meta: Record<string, unknown>) {
  const measured = await layout(page);
  expect(measured.documentScroll, name).toEqual({ x: false, y: false });
  expect(measured.nested, name).toEqual([]);
  expect(measured.horizontal, name).toEqual([]);
  mkdirSync(ARTIFACTS, { recursive: true });
  const file = join(ARTIFACTS, `${name}.png`);
  await page.screenshot({ path: file });
  scenes.push({ name, file, ...meta, layout: measured });
}

test.describe.configure({ mode: "serial" });

test("the console harness loads through the dev server (smoke)", async ({ page }) => {
  await open(page, "default", "dark");
  await expect(page.locator("[data-console-topics-result]")).toBeVisible();
});

test.afterAll(() => {
  mkdirSync(ARTIFACTS, { recursive: true });
  writeFileSync(join(ARTIFACTS, "index.json"), JSON.stringify({ fixtureOnly: true, scenes }, null, 2));
});

for (const state of STATES) {
  test(`every screen in state ${state} at 1280×800, dark`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    for (const screen of SCREENS) {
      if (!reachable(state, screen)) continue;
      await open(page, state, "dark");
      await show(page, screen, state);
      await scene(page, `${state}-${screen}-1280x800-dark`, { state, screen, viewport: "1280x800", palette: "dark" });
    }
  });
}

for (const [width, height] of VIEWPORTS) {
  for (const palette of PALETTES) {
    test(`every screen at ${width}×${height}, ${palette}`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      for (const screen of SCREENS) {
        await open(page, "default", palette);
        await show(page, screen, "default");
        await scene(page, `default-${screen}-${width}x${height}-${palette}`, { state: "default", screen, viewport: `${width}x${height}`, palette });
      }
    });
  }
}

test("the open confirm and the gone page", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await open(page, "confirm", "dark");
  await page.locator('[data-topic="persistent://public/p1/idle"]').click();
  // 1c's shell confirm (final review M1): a non-modal alertdialog named "Open <shortName>?".
  await expect(page.getByRole("alertdialog", { name: "Open idle?" })).toBeVisible();
  await scene(page, "confirm-dialog-1280x800-dark", { state: "confirm", screen: "workspace" });
  await open(page, "gone", "dark");
  await page.locator('[data-topic="persistent://public/p1/orders"]').click();
  await expect(page.getByText("Deleted by the broker's inactive-topic policy.")).toBeVisible();
  await scene(page, "gone-workspace-1280x800-dark", { state: "gone", screen: "workspace" });
});

test("state semantics: names-only, read-only, denied and loading say so once", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await open(page, "namesOnly", "dark");
  await expect(page.getByText("Showing names only: this credential cannot read the broker's stats snapshot.")).toHaveCount(1);
  await open(page, "readOnly", "dark");
  await expect(page.getByRole("img", { name: "Read-only connection" })).toBeVisible();
  await expect(page.getByRole("button", { name: "New topic" })).toBeDisabled();
  await open(page, "denied", "dark");
  await expect(page.getByText("The credential is not authorized to list topics.")).toBeVisible();
  await open(page, "loading", "dark");
  await expect(page.getByRole("region", { name: "Broker console" })).toBeVisible();
  expect(await page.evaluate(() => window.__BROKER_CONSOLE__.calls.filter((call) => call.command === "broker_get_topic_workspace").length)).toBe(0);
});
```

- [ ] **Step 6: Run the browser suites**

Run: `pnpm typecheck:e2e 2>&1 | tail -5 && pnpm test:e2e -- tests/e2e/broker-panel.spec.ts tests/e2e/broker-phase-e-performance.spec.ts tests/e2e/broker-console-visual.spec.ts 2>&1 | tail -8`
Expected: every test passes; `test-results/broker-console-visual/` holds 127 PNGs and `index.json`.

If a layout assertion fails, fix the console CSS (not the assertion): the page region that should own vertical scrolling is `.bc-grid-body` on Topics and Subscriptions, `.bc-ws-page` in the workspace, `.bc-conn` on Connections and `.bc-drawer-body` in the drawer; every other region must fit (`min-width: 0`, wrapping, ellipsis). Re-run until clean.

Inspect the screenshots: open `test-results/broker-console-visual/` and look at every scene for clipped text, overlapping controls, unreadable contrast and an `≈`/`—`/`0` that does not match the state. Record what was inspected in the walkthrough log in Task 11.

- [ ] **Step 7: Commit**

```bash
git add src/components/broker/console/topics/TopicsPage.tsx src/components/broker/console/__tests__/topics-page.test.tsx \
  src/lib/__tests__/broker-console-client.test.ts e2e/broker-panel-harness.tsx e2e/broker-console-fixture.ts tests/e2e/global-setup.ts tests/e2e/broker-workspace-helpers.ts \
  tests/e2e/broker-panel.spec.ts tests/e2e/broker-phase-e-performance.spec.ts tests/e2e/broker-console-visual.spec.ts
git commit -m "test(broker-ui): console browser flows and the screens × states × viewports × palettes matrix

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

(`test-results/` is git-ignored; screenshots are evidence for inspection, not committed.)

---
### Task 10: Retarget the Phase E measurements from Explorer to the console

**Files:**
- Modify: `e2e/phase-e-normal-protocol.mjs`, `e2e/phase-e-normal-protocol.d.mts`, `e2e/phase-e-measurement-mode.mjs`, `e2e/phase-e-measurement-mode.d.mts`
- Modify: `src/diagnostics/phase-e-normal-observer.ts`
- Modify: `e2e/broker-panel-harness.tsx` (native probe)
- Modify: `scripts/broker-phase-e-normal-fixture.mjs` (three console reads)
- Modify: `tests/broker-phase-e-normal-protocol.test.mjs`, `tests/broker-phase-e-native.test.mjs`, `tests/broker-phase-e-normal-fixture.test.mjs`
- Create: `src/diagnostics/__tests__/phase-e-console-protocol.test.tsx`
- Modify: `e2e/phase-e-workspace-protocol.md` (append)

**Interfaces:**
- Consumes: `data-console-topics-result` (Task 9); console nav (`nav[aria-label="Broker destinations"] button[aria-label="Topics" | "Connections"]`), `input[aria-label="Filter topics"]`, the `Persistence` select (1d Task 6), `Re-run diagnostics` (Task 6).
- Produces:
  - `completedNormalTopicsView(snapshot: unknown, expected: NormalQuery, capturedIdentity: string): boolean` (replaces `completedNormalExplorerQuery`; same rules: active, a ready/stale/empty state, an observation time, completed key equal to the requested key and to the expected namespace/persistence/search/page, the expected total, and exactly the first `min(limit, total)` names, all under `persistent://public/default/`).
  - Normal-App descriptor `phase-e-normal-App-measurement-v3` and native descriptor `phase-e-native-measurement-mode-v3` (the measured UI changed, so evidence from the Explorer generation can never be mixed with console evidence); action `cachedPageSwitch` is Connections → Topics with `expected.destination: "topics"`.
  - The measured workload is unchanged in size: the 1000 persistent topics of `public/default` (Persistence = Persistent), the page switch Connections → Topics, and the filter `persistent://public/default/orders` → 1 row → cleared.
  - The owned loopback fixture also answers `broker-stats/topics` (`{}`: every topic idle), `non-persistent/public/default/partitioned` (`[]`) and `brokers/configuration/runtime` (the seven keys, incl. `topicLevelPoliciesEnabled`, Ruling F5), so the console's summary read completes without warnings.

- [ ] **Step 1: Write the failing tests**

Create `src/diagnostics/__tests__/phase-e-console-protocol.test.tsx`:

```tsx
// Proves the Phase E normal-App protocol accepts exactly what the console
// renders: the measured endpoint is the TopicsPage completed-view attribute.
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { useMemo } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrokerConnection, TopicSummaries, TopicSummaryRow } from "@penguin/broker-contracts";
import { resetBrokerPollingBudgetForTests } from "@/lib/broker-polling";
import { CONNECTION, defaultHandlers, envelope } from "@/test/console-fixtures";
import { completedNormalTopicsView, normalAppQuery } from "../../../e2e/phase-e-normal-protocol.mjs";

const ipc = vi.hoisted(() => ({ handlers: {} as Record<string, (args: Record<string, unknown>) => unknown> }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: async (command: string, args: Record<string, unknown> = {}) => ipc.handlers[command](args) }));
const { useConsoleWorkspace } = await import("@/hooks/useConsoleWorkspace");
const { useTopicSummaries } = await import("@/hooks/useTopicSummaries");
const { TopicsPage } = await import("@/components/broker/console/topics/TopicsPage");

const E2E: BrokerConnection = { ...CONNECTION, id: "e2e-connection", environmentFingerprint: "fixture", defaultNamespace: "default", produceNamespaceAllowlist: ["public/default"] };
const row = (shortName: string, persistent = true): TopicSummaryRow => ({
  fullName: `${persistent ? "persistent" : "non-persistent"}://public/default/${shortName}`, shortName, tenant: "public", namespace: "default", persistent,
  partitioned: false, partitionsListed: 0, loadState: "idle", metrics: null, unknownReasons: {},
});
const rows = [row("orders"), ...Array.from({ length: 999 }, (_, i) => row(`synthetic-${String(i + 1).padStart(4, "0")}`)), row("heartbeats", false)];
const summaries: TopicSummaries = {
  tenant: "public", namespace: "default", rows, nonPersistent: "listed", statsUpdateFrequency: { seconds: 60, assumed: false },
  coverage: { total: rows.length, loaded: 0, partial: 0, idle: rows.length, unknown: 0, partitionsDeleted: 0 },
  snapshot: { state: "available", observedAt: "2026-10-16T08:00:00Z", scope: "connectionBroker" },
};

function Harness() {
  const controller = useMemo(() => ({ connections: [E2E], activeId: E2E.id, state: "ready" as const, setActive: vi.fn(), save: vi.fn(), remove: vi.fn(), test: vi.fn() }), []);
  const workspace = useConsoleWorkspace(controller, { persist: false });
  const scope = workspace.scope && workspace.scope.namespace ? { tenant: workspace.scope.tenant, namespace: workspace.scope.namespace } : null;
  const live = useTopicSummaries(workspace.connection, scope, { random: () => 0 });
  return <TopicsPage workspace={workspace} summaries={live} nowMs={Date.now()} />;
}
async function flush(ms = 0) { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); }
const result = () => JSON.parse(document.querySelector("[data-console-topics-result]")!.getAttribute("data-console-topics-result")!);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse("2026-10-16T08:00:05Z"));
  resetBrokerPollingBudgetForTests();
  ipc.handlers = defaultHandlers({ broker_list_connections: () => [E2E], broker_get_topic_summaries: () => envelope(structuredClone(summaries)) });
});
afterEach(() => { vi.useRealTimers(); });

describe("Phase E normal-App protocol against the console", () => {
  it("accepts the 1000-persistent-topic view and the filtered orders view, and nothing in between", async () => {
    render(<Harness />);
    await flush();
    expect(completedNormalTopicsView(result(), normalAppQuery(), result().currentIdentity)).toBe(false); // "All kinds" still includes heartbeats
    fireEvent.click(screen.getByRole("combobox", { name: "Persistence" }));
    fireEvent.click(within(screen.getByRole("listbox", { name: "Persistence" })).getByRole("option", { name: "Persistent" }));
    await flush();
    const identity = result().currentIdentity;
    expect(identity).toBe('["e2e-connection",1,"fixture"]');
    expect(completedNormalTopicsView(result(), normalAppQuery(), identity)).toBe(true);
    fireEvent.change(screen.getByRole("textbox", { name: "Filter topics" }), { target: { value: "persistent://public/default/orders" } });
    expect(completedNormalTopicsView(result(), normalAppQuery("persistent://public/default/orders"), identity)).toBe(true);
    expect(completedNormalTopicsView(result(), normalAppQuery(), identity)).toBe(false);
    expect(completedNormalTopicsView(result(), normalAppQuery("persistent://public/default/orders"), '["e2e-connection",2,"rotated"]')).toBe(false);
  });
});
```

In `tests/broker-phase-e-normal-protocol.test.mjs`:
- replace `import { normalAppMeasurementDescriptor, normalAppResourceBoundary, runNormalAppActions, completedNormalExplorerQuery } from '../e2e/phase-e-normal-protocol.mjs';` with `import { normalAppMeasurementDescriptor, normalAppResourceBoundary, runNormalAppActions, completedNormalTopicsView } from '../e2e/phase-e-normal-protocol.mjs';`;
- replace every remaining `completedNormalExplorerQuery(` with `completedNormalTopicsView(` (three call sites in the `retained workspace v2 …` test);
- replace `assert.equal(normalAppMeasurementDescriptor().schemaVersion,'phase-e-normal-App-measurement-v2');` with `assert.equal(normalAppMeasurementDescriptor().schemaVersion,'phase-e-normal-App-measurement-v3');`;
- append:

```js
test('the page-switch action measures Connections → Topics on the console', () => {
  const [pageSwitch, search] = normalAppActionSpecs();
  assert.deepEqual(pageSwitch.input, { fromDestination: 'connections', toDestination: 'topics' });
  assert.equal(pageSwitch.expected.destination, 'topics');
  assert.deepEqual(search.expected.visibleTopicNames, ['persistent://public/default/orders']);
});
```

and add `normalAppActionSpecs` to that import list.

In `tests/broker-phase-e-native.test.mjs` replace `  assert.match(source, /topology selection is recreated once/);` with:

```js
  assert.match(source, /retained Topics view resumes its completed view/);
  assert.match(source, /completedNormalTopicsView/);
  assert.doesNotMatch(source, /treeitem|data-broker-query-result|Explorer/);
```

In `tests/broker-phase-e-normal-fixture.test.mjs` replace

```js
    const unknown=await fetch(binding.adminUrl+'/admin/v2/unknown');assert.equal(unknown.status,404);
```

with

```js
    assert.deepEqual(await (await fetch(binding.adminUrl+'/admin/v2/broker-stats/topics')).json(),{});
    assert.deepEqual(await (await fetch(binding.adminUrl+'/admin/v2/non-persistent/public/default/partitioned')).json(),[]);
    const runtime=await (await fetch(binding.adminUrl+'/admin/v2/brokers/configuration/runtime')).json();
    assert.deepEqual(Object.keys(runtime).sort(),['brokerDeleteInactivePartitionedTopicMetadataEnabled','brokerDeleteInactiveTopicsEnabled','brokerDeleteInactiveTopicsFrequencySeconds','brokerDeleteInactiveTopicsMaxInactiveDurationSeconds','brokerDeleteInactiveTopicsMode','statsUpdateFrequencyInSecs']);
    const unknown=await fetch(binding.adminUrl+'/admin/v2/unknown');assert.equal(unknown.status,404);
```

Run: `pnpm test:ui -- src/diagnostics/__tests__/phase-e-console-protocol.test.tsx && node --test tests/broker-phase-e-normal-protocol.test.mjs tests/broker-phase-e-native.test.mjs tests/broker-phase-e-normal-fixture.test.mjs 2>&1 | tail -6`
Expected: FAIL — `completedNormalTopicsView` is not exported; the descriptor is still `v2`; the harness still contains `treeitem`; the fixture answers 404 for the three reads.

- [ ] **Step 2: Retarget the protocol modules**

In `e2e/phase-e-normal-protocol.mjs`:
- replace `schemaVersion:'phase-e-normal-App-measurement-v2'` with `schemaVersion:'phase-e-normal-App-measurement-v3'`;
- replace `input:{fromDestination:'connections',toDestination:'explorer'},expected:{destination:'explorer',` with `input:{fromDestination:'connections',toDestination:'topics'},expected:{destination:'topics',`;
- replace `export function completedNormalExplorerQuery(snapshot,expected,capturedIdentity){` with

```js
/** The console's Topics page publishes its completed view (data-console-topics-result).
 *  A view qualifies only when its completed key equals the requested key and
 *  the expected namespace, persistence, filter and first page. */
export function completedNormalTopicsView(snapshot,expected,capturedIdentity){
```

In `e2e/phase-e-normal-protocol.d.mts` replace `export function completedNormalExplorerQuery(snapshot:unknown,expected:NormalQuery,capturedIdentity:string):boolean;` with `export function completedNormalTopicsView(snapshot:unknown,expected:NormalQuery,capturedIdentity:string):boolean;`.

In `e2e/phase-e-measurement-mode.mjs` replace `schemaVersion:'phase-e-native-measurement-mode-v2'` with `schemaVersion:'phase-e-native-measurement-mode-v3'`; in `e2e/phase-e-measurement-mode.d.mts` replace `schemaVersion:'phase-e-native-measurement-mode-v2'` with `schemaVersion:'phase-e-native-measurement-mode-v3'`.

- [ ] **Step 3: Retarget the normal-App observer**

In `src/diagnostics/phase-e-normal-observer.ts`:

Replace the import `import { normalAppMeasurementDescriptor, runNormalAppActions, normalAppQuery, completedNormalExplorerQuery, type NormalAction } from '../../e2e/phase-e-normal-protocol.mjs';` with `import { normalAppMeasurementDescriptor, runNormalAppActions, normalAppQuery, completedNormalTopicsView, type NormalAction } from '../../e2e/phase-e-normal-protocol.mjs';`.

Replace

```ts
const destination=(name:string)=>document.querySelector<HTMLButtonElement>(`.broker-local-navigation button[title="${name}"]`);
const tree=(name:string)=>document.querySelector<HTMLElement>(`[role="treeitem"][aria-label="${name}"]`);
const search=()=>document.querySelector<HTMLInputElement>('input[aria-label="Search topics"]');
const topicsState=()=>document.querySelector<HTMLElement>('[data-broker-query-result]');
let capturedIdentity='';
const readyTopics=(total:number)=>{
  try { return destination('Explorer')?.getAttribute('aria-current')==='page' && completedNormalExplorerQuery(JSON.parse(topicsState()?.dataset.brokerQueryResult??'null'),normalAppQuery(total===1?'persistent://public/default/orders':''),capturedIdentity); } catch { return false; }
};
function input(value:string){const el=search();if(!el)throw new Error('selected topic search input missing');
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(el,value);el.dispatchEvent(new Event('input',{bubbles:true}));}
async function hydrateTopics(){
  const explorer=destination('Explorer');if(!explorer)throw new Error('normal Broker Explorer missing');explorer.click();
  const tenant=await waitFor(()=>tree('public'));if(tenant.getAttribute('aria-expanded')!=='true')tenant.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true}));
  const namespace=await waitFor(()=>tree('default'));namespace.click();if(namespace.getAttribute('aria-expanded')!=='true')namespace.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true}));
  capturedIdentity=(await waitFor(()=>document.querySelector<HTMLElement>('[data-broker-current-identity]'))).dataset.brokerCurrentIdentity??'';
  await waitFor(()=>readyTopics(1000));await paint();
}
async function prepareWorkflow(){
  // Wait for genuine product authentication and permission; never manufacture it.
  let broker:HTMLButtonElement|null=null;
  while(!broker){broker=document.querySelector<HTMLButtonElement>('aside[aria-label="Module navigation"] button[aria-label="Broker"]');if(!broker)await pause(50);}
  broker.click();await waitFor(()=>destination('Dashboard'));await hydrateTopics();
}
```

with

```ts
const destination=(name:string)=>document.querySelector<HTMLButtonElement>(`nav[aria-label="Broker destinations"] button[aria-label="${name}"]`);
const search=()=>document.querySelector<HTMLInputElement>('input[aria-label="Filter topics"]');
type TopicsView={currentIdentity?:string;names?:string[]}|null;
const topicsResult=():TopicsView=>{try{return JSON.parse(document.querySelector<HTMLElement>('[data-console-topics-result]')?.dataset.consoleTopicsResult??'null');}catch{return null;}};
let capturedIdentity='';
const readyTopics=(total:number)=>destination('Topics')?.getAttribute('aria-current')==='page'&&completedNormalTopicsView(topicsResult(),normalAppQuery(total===1?'persistent://public/default/orders':''),capturedIdentity);
function input(value:string){const el=search();if(!el)throw new Error('selected topic filter input missing');
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(el,value);el.dispatchEvent(new Event('input',{bubbles:true}));}
async function choosePersistent(){
  const trigger=()=>document.querySelector<HTMLButtonElement>('button[role="combobox"][aria-label="Persistence"]');
  await waitFor(()=>trigger());
  if(trigger()!.textContent?.trim()==='Persistent')return;
  trigger()!.click();
  const option=await waitFor(()=>Array.from(document.querySelectorAll<HTMLElement>('ul[role="listbox"][aria-label="Persistence"] [role="option"]')).find(item=>item.textContent?.trim()==='Persistent')??null);
  option.click();
  await waitFor(()=>trigger()?.textContent?.trim()==='Persistent');
}
async function hydrateTopics(){
  const topics=destination('Topics');if(!topics)throw new Error('normal Broker console Topics missing');topics.click();
  await choosePersistent();
  capturedIdentity=await waitFor(()=>topicsResult()?.currentIdentity??null);
  await waitFor(()=>readyTopics(1000));await paint();
}
async function prepareWorkflow(){
  // Wait for genuine product authentication and permission; never manufacture it.
  let broker:HTMLButtonElement|null=null;
  while(!broker){broker=document.querySelector<HTMLButtonElement>('aside[aria-label="Module navigation"] button[aria-label="Broker"]');if(!broker)await pause(50);}
  broker.click();await waitFor(()=>destination('Topics'));await hydrateTopics();
}
```

Replace

```ts
    perform:async action=>{if(action.id==='cachedPageSwitch')destination('Explorer')!.click();else input(String(action.input.value));},
    complete:async action=>{
      if(action.id==='cachedPageSwitch'){
        await waitFor(()=>readyTopics(1000));
        return {destination:'explorer',query:normalAppQuery(),currentConfigurationMatched:true,paintCompleted:true};
      }
      await waitFor(()=>search()?.value==='persistent://public/default/orders'&&readyTopics(1));
```

with

```ts
    perform:async action=>{if(action.id==='cachedPageSwitch')destination('Topics')!.click();else input(String(action.input.value));},
    complete:async action=>{
      if(action.id==='cachedPageSwitch'){
        await waitFor(()=>readyTopics(1000));
        return {destination:'topics',query:normalAppQuery(),currentConfigurationMatched:true,paintCompleted:true};
      }
      await waitFor(()=>search()?.value==='persistent://public/default/orders'&&readyTopics(1));
```

Replace

```ts
      return {inputValue:search()!.value,query:normalAppQuery('persistent://public/default/orders'),currentConfigurationMatched:true,visibleTopicNames:JSON.parse(topicsState()!.dataset.brokerQueryResult!).names,paintCompleted:true};
```

with

```ts
      return {inputValue:search()!.value,query:normalAppQuery('persistent://public/default/orders'),currentConfigurationMatched:true,visibleTopicNames:topicsResult()!.names,paintCompleted:true};
```

Replace

```ts
        if(!readyTopics(1)||search()?.value!=='persistent://public/default/orders'||destination('Explorer')?.getAttribute('aria-current')!=='page')throw new Error('actual idle workload state differs');
```

with

```ts
        if(!readyTopics(1)||search()?.value!=='persistent://public/default/orders'||destination('Topics')?.getAttribute('aria-current')!=='page')throw new Error('actual idle workload state differs');
```

- [ ] **Step 4: Retarget the native probe in the module harness**

In `e2e/broker-panel-harness.tsx`:

Replace `import { completedNormalExplorerQuery, normalAppQuery } from "./phase-e-normal-protocol.mjs";` with `import { completedNormalTopicsView, normalAppQuery } from "./phase-e-normal-protocol.mjs";`.

Replace

```ts
const nativeDestination=(name:string)=>document.querySelector<HTMLButtonElement>(`.broker-local-navigation button[title="${name}"]`);
const nativeQueryReady=(total:number)=>{try{const root=document.querySelector<HTMLElement>('[data-broker-current-identity]');const result=document.querySelector<HTMLElement>('[data-broker-query-result]');return nativeDestination('Explorer')?.getAttribute('aria-current')==='page'&&completedNormalExplorerQuery(JSON.parse(result?.dataset.brokerQueryResult??'null'),normalAppQuery(total===1?'persistent://public/default/orders':''),root?.dataset.brokerCurrentIdentity??'');}catch{return false;}};
```

with

```ts
const nativeDestination=(name:string)=>document.querySelector<HTMLButtonElement>(`nav[aria-label="Broker destinations"] button[aria-label="${name}"]`);
const nativeTopicsResult=():{currentIdentity?:string}|null=>{try{return JSON.parse(document.querySelector<HTMLElement>('[data-console-topics-result]')?.dataset.consoleTopicsResult??'null');}catch{return null;}};
const nativeQueryReady=(total:number)=>{const result=nativeTopicsResult();return nativeDestination('Topics')?.getAttribute('aria-current')==='page'&&completedNormalTopicsView(result,normalAppQuery(total===1?'persistent://public/default/orders':''),result?.currentIdentity??'');};
```

Replace

```ts
    limitations: [
      "Records all function timers requested with delay50 inside this owned search window; callback source/stack and filtered query identify the observed path.",
      "Timer interception and DOM snapshots add measurement overhead; diagnostic only, not a controlled improvement or formal budget measurement.",
      "rAF callback delivery and frame timestamps do not prove physical display completion or OS keyboard dispatch.",
    ],
```

with

```ts
    limitations: [
      "Records all function timers requested with delay50 inside this owned search window; callback source/stack and filtered view identify the observed path.",
      "Timer interception and DOM snapshots add measurement overhead; diagnostic only, not a controlled improvement or formal budget measurement.",
      "rAF callback delivery and frame timestamps do not prove physical display completion or OS keyboard dispatch.",
      "The console filters the retained summary client-side; filterRequests lists summary refreshes that overlapped the window, not per-keystroke requests.",
    ],
```

Replace

```ts
    trace.filterRequests = state.calls.slice(callStart)
      .filter((call) => call.command === "broker_list_topics"
        && typeof call.nativeTimestampMs === "number")
      .map((call) => ({
        observedAtMs: call.nativeTimestampMs!,
        search: String((call.args.query as Record<string, unknown> | undefined)?.search ?? ""),
      }));
```

with

```ts
    trace.filterRequests = state.calls.slice(callStart)
      .filter((call) => call.command === "broker_get_topic_summaries"
        && typeof call.nativeTimestampMs === "number")
      .map((call) => ({
        observedAtMs: call.nativeTimestampMs!,
        search: "",
      }));
```

Replace

```ts
async function prepareNativeTopics(): Promise<void> {
  nativeDestination("Diagnostics")?.click();
  await waitForNative(()=>!!buttonByName("Run checks"));buttonByName("Run checks")?.click();
  await prepareNativeTopicTree();
}
async function prepareNativeTopicTree(): Promise<void> {
  nativeDestination("Explorer")?.click();
  await waitForNative(()=>!!elementByRole("treeitem","public"));
  if(elementByRole("treeitem","public")?.getAttribute("aria-expanded")!=="true")await keyNativeRole("treeitem","public","ArrowRight");
  await waitForNative(()=>!!elementByRole("treeitem","default"));
  elementByRole("treeitem","default")?.click();
  if(elementByRole("treeitem","default")?.getAttribute("aria-expanded")!=="true")await keyNativeRole("treeitem","default","ArrowRight");
  await waitForNative(()=>nativeQueryReady(1000));
}
```

with

```ts
async function prepareNativeTopics(): Promise<void> {
  nativeDestination("Connections")?.click();
  await waitForNative(()=>!!buttonByName("Re-run diagnostics"),10_000,"Connections diagnostics visible");buttonByName("Re-run diagnostics")?.click();
  await prepareNativeTopicsView();
}
async function chooseNativePersistent(): Promise<void> {
  const trigger=()=>document.querySelector<HTMLButtonElement>('button[role="combobox"][aria-label="Persistence"]');
  await waitForNative(()=>!!trigger(),10_000,"Persistence filter visible");
  if(trigger()?.textContent?.trim()==="Persistent")return;
  trigger()?.click();
  const option=()=>Array.from(document.querySelectorAll<HTMLElement>('ul[role="listbox"][aria-label="Persistence"] [role="option"]')).find((item)=>item.textContent?.trim()==="Persistent")??null;
  await waitForNative(()=>!!option(),10_000,"Persistence options visible");
  option()?.click();
  await waitForNative(()=>trigger()?.textContent?.trim()==="Persistent",10_000,"Persistence set to Persistent");
}
async function prepareNativeTopicsView(): Promise<void> {
  nativeDestination("Topics")?.click();
  await chooseNativePersistent();
  await waitForNative(()=>nativeQueryReady(1000),10_000,"Topics shows the 1000 persistent topics");
}
```

Replace

```ts
  await waitForNative(
    () => nativeDestination("Dashboard")?.getAttribute("aria-current")==="page" && !!document.querySelector('select[aria-label="Active Broker connection"]'),
    10_000,
    "Connections fixture ready",
  );
```

with

```ts
  await waitForNative(
    () => nativeDestination("Topics")?.getAttribute("aria-current")==="page" && !!document.querySelector('button[role="combobox"][aria-label="Active Broker connection"]'),
    10_000,
    "Console fixture ready",
  );
```

Replace

```ts
  const findTopicSearch = () => document.querySelector<HTMLInputElement>('input[aria-label="Search topics"]');
  await waitForNative(() => findTopicSearch() !== null, 10_000, "topic search input visible");
```

with

```ts
  const findTopicSearch = () => document.querySelector<HTMLInputElement>('input[aria-label="Filter topics"]');
  await waitForNative(() => findTopicSearch() !== null, 10_000, "topic filter input visible");
```

Replace

```ts
    try { cachedPageSwitchMs = await measureNative(async () => {
      nativeDestination("Explorer")?.click();
      await waitForNative(
        () => nativeQueryReady(1000),
        10_000,
        `iteration-${iteration} Topics selected`,
      );
```

with

```ts
    try { cachedPageSwitchMs = await measureNative(async () => {
      nativeDestination("Topics")?.click();
      await waitForNative(
        () => nativeQueryReady(1000),
        10_000,
        `iteration-${iteration} Topics selected`,
      );
```

Replace

```ts
  // Retained Explorer state resumes its completed current query on return.
  nativeDestination("Connections")?.click();
  await prepareNativeTopicTree();
```

with

```ts
  // The retained Topics view resumes its completed view on return.
  nativeDestination("Connections")?.click();
  await prepareNativeTopicsView();
```

Replace

```ts
          treeItems: Array.from(document.querySelectorAll<HTMLElement>('[role="treeitem"]'))
            .map((element) => ({
              label: element.getAttribute("aria-label"),
              text: element.textContent?.slice(0, 200) ?? "",
            })),
```

with

```ts
          topicsResult: nativeTopicsResult(),
```

Delete the helpers `elementByRole` and `keyNativeRole` (both whole function blocks): after the replacements above nothing calls them.

Run: `rtk proxy grep -n "elementByRole\|keyNativeRole\|treeitem\|Explorer\|data-broker-query-result" e2e/broker-panel-harness.tsx`
Expected: no output.

- [ ] **Step 5: Serve the console's reads from the owned loopback fixture**

In `scripts/broker-phase-e-normal-fixture.mjs` replace

```js
    ['/admin/v2/clusters',['owned-fixture']],['/admin/v2/brokers/version','4.2.4'],
```

with

```js
    ['/admin/v2/clusters',['owned-fixture']],['/admin/v2/brokers/version','4.2.4'],
    // Console reads (Phase 1): an empty snapshot (every topic idle), no
    // non-persistent partitioned topics, and the seven runtime keys the
    // console reduces the configuration to.
    ['/admin/v2/broker-stats/topics',{}],
    ['/admin/v2/non-persistent/public/default/partitioned',[]],
    ['/admin/v2/brokers/configuration/runtime',{statsUpdateFrequencyInSecs:'60',brokerDeleteInactiveTopicsEnabled:'true',brokerDeleteInactiveTopicsMode:'delete_when_no_subscriptions',brokerDeleteInactiveTopicsFrequencySeconds:'60',brokerDeleteInactiveTopicsMaxInactiveDurationSeconds:'60',brokerDeleteInactivePartitionedTopicMetadataEnabled:'false',topicLevelPoliciesEnabled:'true'}],
```

- [ ] **Step 6: Document the retarget**

Append to `e2e/phase-e-workspace-protocol.md`:

```markdown

## Console v1 retarget (Phase 1f)

The Explorer destination no longer exists. The normal-App descriptor is `phase-e-normal-App-measurement-v3` and the native descriptor `phase-e-native-measurement-mode-v3`; v2 packets were measured on the Explorer UI and are not comparable. The workload keeps its size and meaning: the 1000 persistent topics of `public/default` (Persistence = Persistent on the console's Topics page), the page switch Connections → Topics, and the filter `persistent://public/default/orders` → one row → cleared. The completion endpoint is the Topics page's `data-console-topics-result` attribute: the completed key (connection identity, tenant, namespace, persistence, filter, first page) must equal the requested key and the expected one, with the expected total and the first 25 names, checked again after two animation frames. The console filters the retained summary client-side, so the search window contains no per-keystroke request; summary refreshes that overlap it are recorded as such. No native or Phase E gate is certified by this retarget.
```

- [ ] **Step 7: Run to verify pass**

Run: `pnpm test:ui -- src/diagnostics/__tests__/phase-e-console-protocol.test.tsx`
Expected: PASS (1 test).

Run: `node --test tests/broker-phase-e-normal-protocol.test.mjs tests/broker-phase-e-native.test.mjs tests/broker-phase-e-normal-fixture.test.mjs tests/broker-phase-e-native-ownership.test.mjs 2>&1 | tail -4`
Expected: `# fail 0`.

Run: `pnpm test 2>&1 | tail -4` (the whole Node suite, which includes every `tests/broker-phase-e-*.test.mjs`)
Expected: `# fail 0`.

Run: `pnpm test:e2e -- tests/e2e/broker-phase-e-performance.spec.ts 2>&1 | tail -3`
Expected: `1 passed`.

Run: `npx tsc -p tsconfig.json --noEmit 2>&1 | tail -3`
Expected: no output.

- [ ] **Step 8: Commit**

```bash
git add e2e/phase-e-normal-protocol.mjs e2e/phase-e-normal-protocol.d.mts e2e/phase-e-measurement-mode.mjs e2e/phase-e-measurement-mode.d.mts \
  src/diagnostics/phase-e-normal-observer.ts src/diagnostics/__tests__/phase-e-console-protocol.test.tsx e2e/broker-panel-harness.tsx \
  scripts/broker-phase-e-normal-fixture.mjs tests/broker-phase-e-normal-protocol.test.mjs tests/broker-phase-e-native.test.mjs \
  tests/broker-phase-e-normal-fixture.test.mjs e2e/phase-e-workspace-protocol.md
git commit -m "test(broker): retarget the Phase E measurements from Explorer to the console Topics view

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 11: Native five-flow walkthrough on local Pulsar, the progress checkpoint, and the Phase 1 exit check

**Files:**
- Create: `docs/broker/console-phase1-native-walkthrough.md` (procedure + filled results)
- Create (evidence, force-added): `evidence/broker-console-p1/native-<flow>-*.png`, `evidence/broker-console-p1/native-cli-*.log`
- Modify: `docs/pulsar-panel-progress.md` (new current checkpoint)

**Interfaces:**
- Consumes: the built app bundle; local Pulsar 4.2.4 (`broker-pulsar-local`, admin `http://localhost:8080`, real business topics present); the Plan 1b live suite.
- Produces: native evidence for spec §11 "Native: build the ordinary app bundle and walk the five core flows … using only scratch topics": choose topic → send → locate; view backlog; create topic; switch connection; read-only lock.

- [ ] **Step 1: Write the walkthrough procedure**

Create `docs/broker/console-phase1-native-walkthrough.md`:

````markdown
# Broker console Phase 1 — native walkthrough

Spec §11 "Native". Ordinary app bundle, local Pulsar 4.2.4 (`broker-pulsar-local`), **scratch namespace only**. Business topics in other namespaces are never opened, sent to or created in. Every step records what was observed, not what was expected.

## Setup

```bash
docker exec broker-pulsar-local bin/pulsar-admin brokers version            # 4.2.4
export NS=public/penguin-p1-native-$(date +%s)
docker exec broker-pulsar-local bin/pulsar-admin namespaces create $NS
docker exec broker-pulsar-local bin/pulsar-admin topics create persistent://$NS/orders-native
docker exec broker-pulsar-local bin/pulsar-admin topics create-subscription -s native-sub persistent://$NS/orders-native
docker exec broker-pulsar-local bin/pulsar-client produce -m native-backlog -n 5 persistent://$NS/orders-native
rtk proxy pnpm tauri build --bundles app
open src-tauri/target/release/bundle/macos/Penguin.app
```

In the app: Broker → Connections → **New connection** `Local scratch` (Admin `http://localhost:8080`, Broker `pulsar://localhost:6650`, not read-only, Produce scope `$NS`) and a second one `Local read-only` (same URLs, read-only on). Set `Local scratch` active; Topics → tenant `public`, namespace = the scratch namespace.

## Flows

| # | Flow | Steps | Must hold | Observed | Evidence |
|---|---|---|---|---|---|
| 1 | Choose topic → send → locate | Open `orders-native` from the Topics table → **Send message** → payload `{"n":1}`, encoding json → **Preview ⌘↵** → **Confirm send** | Frozen preview shows the exact URI and bytes; exactly one send; result `Sent · message ID …`; `msgInCounter` rises by 1 in `native-cli-1.log` and the receipt's message ID matches the entry read back with `pulsar-admin topics get-message-by-id`; the Backlog card rises by one entry on a following workspace refresh. **In msg/s may stay 0** — a one-shot producer can come and go inside one 60 s averaging window (spec §6.1, Phase 0 V1b) — so the In rate is not a pass criterion. Locate-in-Messages is Phase 2a (ruling P2): the Messages tab says reading arrives in Phase 2 | | `native-1-*.png`, `native-cli-1.log` (`pulsar-admin topics stats` before/after; `get-message-by-id` for the receipt ID) |
| 2 | View backlog | Overview of `orders-native`; Subscriptions tab | The Backlog card shows `≈ N` where N is `msgBacklog` of `native-sub` from `pulsar-admin topics stats` taken at the same time (the producer may batch, so N counts entries, not the 5 + 1 messages), with an age; `native-sub` row shows that backlog, no consumers, and the §4.2 status; nothing reads another topic (Connections → Diagnostics shows no error) | | `native-2-*.png`, `native-cli-2.log` (`topics stats` at the time of the screenshot) |
| 3 | Create topic | **New topic** → `fresh-plain` (0 partitions) → Create; again `fresh-parts` with 4 partitions | Consequence sentence `…about 1–2 min…` shown before Create; `fresh-plain` opens; `fresh-parts` shows `Created … · 4 partitions` with **Open** and is **not** opened; after ≈ 2 min the `fresh-plain` page says `Deleted by the broker's inactive-topic policy.`; re-creating `fresh-parts` → `Already exists` with **Open it** | | `native-3-*.png`, `native-cli-3.log` (`topics list`, `topics list-partitioned-topics` for `$NS`) |
| 4 | Switch connection | Type a key in the Send drawer for `orders-native`, close the drawer, switch the top-bar connection to `Local read-only` | Exactly one `Switch to Local read-only?` prompt; Stay keeps `Local scratch`; Switch changes connection. Then switch back to `Local scratch`: its tabs come back name-only and issue no read until clicked, and reopening the drawer for `orders-native` shows the typed key. Finally click **Home**, open another module, return to Broker and reopen the drawer: the key is still there (ruling P4) | | `native-4-*.png` |
| 5 | Read-only lock | On `Local read-only`: open `orders-native` (through the confirm if asked) → **Send message**; Topics → **New topic** | Drawer shows `This connection is read-only.` with **Connection settings**; Preview disabled; New topic disabled with the lock; no `broker_send_prepare` reaches Rust (check the app log) | | `native-5-*.png` |

## Invariant 9 spot check

While flows 1–5 run, a second scratch topic `idle-native` created with `pulsar-admin topics create` and never opened must stay out of `broker-stats/topics` and must still exist after 3 GC cycles (≥ 3 min): `docker exec broker-pulsar-local bin/pulsar-admin topics list $NS` before and after, saved to `native-cli-inv9.log`.

## Carried checks (Plans 1b–1c, final review M10)

Checks that jsdom cannot prove; each is done in the bundled app (WKWebView).

| # | Check | Steps | Must hold | Observed | Evidence |
|---|---|---|---|---|---|
| C1 | Last scroll and density survive an app quit | Open `orders-native`, scroll the workspace to the bottom, switch density to Comfortable, then quit with ⌘Q within one second (Tauri may not fire `pagehide`); relaunch → Broker | The same tab is restored name-only at the same scroll position and the density is Comfortable; if either is lost, the workspace store needs an explicit flush on app exit | | `native-c1-*.png` |
| C2 | Closed ⓘ panels stay hidden | On a row or card showing `—`, look before clicking its ⓘ; click it; click elsewhere | No ⓘ reason is visible until its ⓘ is clicked, and it disappears again when closed (the `[hidden]` rule under `.broker-console`, not Tailwind preflight) | | `native-c2-*.png` |
| C3 | Focus returns in WKWebView | Keyboard only: open the Send drawer from **Send message** and close it with Escape; activate an idle tab so the open confirm appears and press Cancel; open the Admin status popover and close it with Escape | Focus lands back on **Send message**, on the activated tab, and on the Admin indicator respectively (a visible focus ring each time), never on the page body | | `native-c3-*.png` |
| C4 | The select trigger takes focus on click | Click the Tenant select's trigger, then press ↓ and Enter | The trigger shows focus on click and the keyboard moves through and picks options | | `native-c4-*.png` |
| C5 | Escape order | With the Send drawer open, activate an idle tab so the open confirm appears, press ⌘K; press Escape three times | 1st Escape closes only ⌘K; 2nd closes only the confirm (the tab stays name-only); 3rd closes the drawer | | `native-c5-*.png` |
| C6 | Sticky grid header never hides the focused row | In the Topics table with more rows than fit, focus a row and press ArrowUp/Home/PageUp repeatedly, then Shift+Tab/Tab back into the table | The focused row is always fully visible below the sticky header (the virtualizer's `scrollPaddingStart` and `scroll-padding-top` are 32px); jsdom cannot check geometry | | `native-c6-*.png` |
| C7 | Keyed reorder keeps the focused row | In the Topics table focus a row with the keyboard, then let an auto-refresh reorder the rows (or change the sort with the focus still in the table) | Focus stays on the same topic's row (it follows the row, not the index) and the sticky header never hides it; jsdom cannot see the reorder | | `native-c7-*.png` |

## Browser screenshots inspected (Task 9)

Record who inspected `test-results/broker-console-visual/` and every finding (clipping, overlap, contrast, value states).

## Cleanup

```bash
docker exec broker-pulsar-local bin/pulsar-admin namespaces delete --force $NS
docker exec broker-pulsar-local bin/pulsar-admin namespaces list public | grep penguin-p1-native || echo "scratch removed"
```
````

- [ ] **Step 2: Run the live suites and the walkthrough**

Run: `mkdir -p evidence/broker-console-p1 && cd src-tauri && rtk proxy cargo test --test broker_console_p1_live -- --ignored --nocapture --test-threads=1 2>&1 | tee ../evidence/broker-console-p1/rust-live-$(date +%Y%m%d-%H%M%S).log | tail -15`
Expected: every live test passes and each scratch namespace is deleted (the Plan 1b suite: Invariant 9 live, create-topic with GC, workspace age scopes).

Walk flows 1–5 and the carried checks C1–C5 exactly as written, fill the `Observed` and `Evidence` columns with what happened (a flow that does not hold is a defect to fix before this plan is done, never a row to soften), save screenshots as `evidence/broker-console-p1/native-<flow>-<n>.png` and CLI output as `evidence/broker-console-p1/native-cli-<flow>.log`, and run the cleanup.

Run: `docker exec broker-pulsar-local bin/pulsar-admin namespaces list public | rtk proxy grep -c "penguin-p1-" || true`
Expected: `0`.

- [ ] **Step 3: Record the checkpoint**

In `docs/pulsar-panel-progress.md`, replace the heading line `## 2026-10-13 当前检查点：原生 JSON 比较和并发所有权修复已审查` with `## 2026-10-13 历史检查点：原生 JSON 比较和并发所有权修复已审查`, and insert directly above it (dates are the day you complete this task):

```markdown
## <完成日期> 当前检查点：Broker 控制台 Phase 1 已切换

Broker 模块现在只有控制台（Topics · Subscriptions · Connections）。旧的 Dashboard / Explorer / Playground / Diagnostics 及其组件、钩子、样式和测试已删除；`broker_get_overview`、`broker_get_topic_detail`、`broker_get_topic_detail_observe`、`broker_list_topics`、`broker_list_non_persistent_topics` 已从 IPC 注销（Rust 函数保留供集成测试）。唯一可达的 loading 命令是受会话门控的 `broker_get_topic_workspace`（Invariant 9）。

| 项目 | 证据 |
|---|---|
| Phase 1a–1f 单元 / 契约 / Rust 套件 | 各计划 exit check 输出 |
| Live Pulsar 4.2.4（scratch 命名空间） | `evidence/broker-console-p1/rust-live-*.log` |
| 浏览器：流程 + 屏幕 × 状态 × 视口 × 调色板 | `pnpm test:e2e`；`test-results/broker-console-visual/index.json`（已人工检查） |
| Phase E 测量改为 Connections → Topics | `phase-e-normal-App-measurement-v3` / `phase-e-native-measurement-mode-v3`；未重新认证任何 Phase E 门禁 |
| 原生五流程 | `docs/broker/console-phase1-native-walkthrough.md` |

Phase 2（消息读取）未开始；Messages 标签明确说明将在 Phase 2 提供。
```

Also replace the progress line `> 当前进度：2026-10-13 · feat/broker-module · 旧版Tauri penguin-app；Swift迁移非前置，CC忽略。` with `> 当前进度：<完成日期> · feat/broker-module · Broker 控制台 Phase 1 已切换；Phase 2 未开始。旧版Tauri penguin-app；Swift迁移非前置，CC忽略。` (same date).

- [ ] **Step 4: Commit**

```bash
git add docs/broker/console-phase1-native-walkthrough.md docs/pulsar-panel-progress.md
git add -f evidence/broker-console-p1/rust-live-*.log evidence/broker-console-p1/native-*.png evidence/broker-console-p1/native-cli-*.log
git commit -m "docs(broker): Phase 1 native walkthrough evidence and progress checkpoint

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

## Plan 1f exit check (Phase 1 exit)

- [ ] Run:

```bash
pnpm -F @penguin/broker-contracts build
pnpm test 2>&1 | tail -4
pnpm test:ui 2>&1 | tail -5
npx tsc -p tsconfig.json --noEmit 2>&1 | tail -5
pnpm test:e2e 2>&1 | tail -6
cd src-tauri && rtk proxy cargo test --lib broker:: 2>&1 | tail -3
for t in broker_console_p1_summaries broker_console_p1_workspace broker_console_p1_sessions broker_console_p1_create broker_topic_detail broker_topic_list broker_cache; do rtk proxy cargo test --test $t 2>&1 | tail -2; done
cd ..
(cd src-tauri && rtk proxy cargo clippy --lib --tests --message-format=short 2>&1) | rtk proxy grep -E '^(src|tests)/[^ ]+: (warning|error)' | sed -E 's/:[0-9]+:[0-9]+:/:/' | sort -u > evidence/broker-console-p1/clippy-now.txt && comm -13 evidence/broker-console-p1/clippy-baseline.txt evidence/broker-console-p1/clippy-now.txt
```

Expected: every suite passes, no type errors, the clippy gate prints nothing (no lint beyond Plan 1a's pre-flight baseline); the live suite and the native walkthrough already passed in Task 11.

## Self-review record (plan author)

- **Spec coverage:** §4.3 drawer (single shared drawer, 640 px / expandable, header + chooser, consequence for idle/unknown targets from the opened-tab or before-open policy, Edit / History, encoding/key/properties/templates, CodeMirror, Preview ⌘↵ → frozen preview → Confirm send, unknown outcome terminal, read-only lock with settings link, drafts kept per topic on close, connection switch asks once) — Tasks 1–4. §3 (c) chooser checks existence from the lists only and discards a frozen preview — Task 3. §4.6 Create Topic (prefilled scope, persistence, name, partitions, live URI preview, validation mirroring Rust, consequence sentence incl. partitioned and unknown, Create disabled until valid, read-only lock, plain opens / partitioned offers Open, Already exists → Open it, other errors one sentence + evidence) — Task 5. §4.7 Connections (list with env chip, lock, active badge, + New; two-column detail; Admin/Binary/Produce with latency, broker version, capability summary → matrix, Re-run, Export via the existing native path; existing editor and guard; confirmed low-emphasis delete; secrets never shown) — Task 6. §3 removed destinations; §7 create-only; Invariant 9 after cutover (one loading command) — Task 7. Ruling P4 (unsent drafts survive leaving the module, per connection revision, for the app session) — Task 8. §11 browser (all screens × states, four viewports × three palettes, no page-level horizontal or nested scroll, screenshots inspected) — Task 9; Phase E evidence kept honest after the UI change (ruling P3) — Task 10; §11 native five flows (flow 1 judged by receipt ID + `msgInCounter`, ruling P2) and the live suite — Task 11. §4.1 comfortable 44 px density setting — Task 6. Review fix log: `.superpowers/plan-review-phase1/fix-log-1.md`.
- **Placeholder scan:** the only fill-in values are run-time observations (walkthrough `Observed`/`Evidence` cells, the completion date); all code, commands and expected outputs are concrete.
- **Type consistency:** `BrokerPlaygroundOptions`, `unsentTargets`, `draftRevision` (Task 1) are used by Tasks 3–4; `SendDrawerProps` matches the page call; `DiagnosticSource` (Task 6) is built from `WorkspaceRuntimeEntry` (1e); `BrokerNavigationGuard` is exported by `BrokerConsolePage` and re-exported by `BrokerPage` for `App.tsx`; `completedNormalTopicsView` replaces `completedNormalExplorerQuery` in the module, its `.d.mts`, the observer, the native probe and the Node tests.
