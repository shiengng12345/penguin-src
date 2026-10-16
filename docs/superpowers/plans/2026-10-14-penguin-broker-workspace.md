# Penguin Broker Workspace Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development. Execute task by task with independent spec-compliance and quality review. The user authorizes continuous local implementation; do not ask routine design approval. Do not commit or push.

**Goal:** Deliver a professional, coherent Pulsar developer IDE with real data, preserved safety and complete runnable production code.

**Architecture:** One connection-scoped workspace controller separates persisted UI metadata from observed server envelopes. Lazy topology and one active Inspector share identity-aware, deduplicated reads; Playground preserves byte-exact preparation and explicit execution. Existing React/Tauri APIs and security boundaries remain authoritative.

**Tech Stack:** React 19, TypeScript 5.7, Tailwind 4, Zustand 5, Tauri 2, CodeMirror 6, TanStack Virtual, lucide-react, Vitest, Playwright, Rust. No additional dependency required.

**Spec:** `docs/superpowers/specs/2026-10-14-penguin-broker-workspace-design.md`.

## Execution checkpoint

Audit and architecture preflight complete. Tasks 1–7 are implemented and independently approved, including cache/send revision binding, single-owner workspace, Explorer, six-section Inspector, byte-exact Playground, truthful Dashboard/Diagnostics/Connections, keyboard/IME safeguards, eight-palette responsive polish and explicit measurement-protocol migration. Task 8 integrated UI (539), relevant Node (287), Broker Rust lib (345 passed / 3 ignored), applicable integrations (49 passed / 22 ignored / 7 real-write cases filtered), TypeScript, all Broker Playwright (39) and the actual production build passed. The current ordinary default-feature App is packaged and launched at the exact cached bundle path; its binary and all 40 production JS/CSS assets are bound to current source/output. Actual native GUI is OPEN because the desktop is factually locked; user unlock was requested once. The Chinese guide and current-source private index/documentation correspondence are handed off with exact status in `.superpowers/sdd/2026-10-14-penguin-broker-workspace/task-8-report.md`; actual native evidence/status is `.superpowers/sdd/2026-10-14-penguin-broker-workspace/task-8-root-native-report.md`. Final whole-candidate independent Spec/Quality approval and leaving the inspected App on Broker remain OPEN. Authoritative detailed evidence and exact disk deltas: `.superpowers/sdd/2026-10-14-penguin-broker-workspace/progress.md`. This checkpoint does not close historical Phase E release or performance gates.

## Global Constraints

- Local feat/broker-module work only; preserve all existing dirty work. No commit, push, reset, clean, credentials/user database inspection, external model or broker mutation for screenshots.
- Prefix every shell command with rtk. Query Penguin Knowledge before understanding/editing code; stale index is navigation only, current source is authority.
- Preserve one Penguin global rail, normal auth/Developer Mode/Broker permission gate and eight theme palettes. Broker styling is scoped.
- Maintain every existing Broker business capability, readonly/allowlist/separate JWT Produce credential, explicit prepare/execute/cancel, sensitive template acknowledgement and native redacted diagnostic export.
- Never fabricate counts, trends, messages, recent broker events or healthy/permission facts. Dashboard is default-namespace sampled coverage; Messages has no registered browse provider.
- One connections hook, exact identity (connectionId/configVersion/environmentFingerprint/fullTopicName), existing four-slot polling budget, active-only observers, no duplicate matching read and no automatic send retry.
- UI metadata via versioned app_kv only: at most 12 open topic tabs, 50 recent resources, 100 favorites. No automatic raw payload/confirmationToken/evidence persistence.
- UTF-8/JSON editor Enter preserves bytes; format explicit; prepared editor dynamically readonly; Mod+Enter prepares only.
- Verify compact 800×600, regular 1024×720, wide 1440×900, light/dark plus inherited palettes, accessible keyboard/focus/split lifecycle.
- Preserve old Phase E adapters by explicit migration/versioning; old measurements do not certify this candidate. Keep this task evidence because no commits are authorized.

## Review Focus

1. Same connection ID with config/credential rotation or rapid A→B→A: old responses/caches/tokens must not be rebound to current identity. Tests in Tasks 1, 2, 3 and 5.
2. Large topology with one denied/failed namespace, unusual names and persistent/non-persistent collisions: unaffected branches remain usable, search is scope-honest and DOM bounded. Tests in Tasks 3 and 7.
3. Unknown/null/sentinel/u64/skew/partial observations: missing never becomes zero, fresh or healthy; provenance and coverage remain visible. Tests in Tasks 1, 4 and 6.
4. CodeMirror/IME/modals and pointer drag during unmount: keyboard does not send or hijack another module, frozen bytes cannot change, focus/drag handlers recover. Tests in Tasks 2, 5 and 7.
5. Hidden/closed tabs, offline and delayed reads/prepare/execute: no obsolete queued reads/overlapping polling; in-flight send remains attributed and unknown is not retried. Tests in Tasks 2, 3, 5 and 8.

## File boundaries

Keep `BrokerPage.tsx` as the module integration point and the single connections owner. New focused workspace UI belongs in `src/components/broker/workspace/`, with pure target/persistence/request helpers under `src/lib/broker-workspace.ts`, `src/lib/broker-read-coordinator.ts` and `src/hooks/`. The workspace CSS belongs in `src/components/broker/broker-workspace.css` and inherits current theme variables. Legacy exported component names may remain as compatible thin entry points while their UI is replaced; do not leave unused competing product pages or hidden compatibility controls. Existing contracts remain in packages/broker-contracts. Rust work stays under src-tauri/src/broker.

All agents read their extracted task brief and referenced spec sections; do not inherit unrelated prior plans. Before each task save disk preimages for every touched existing path, and write exact task delta/test evidence to this plan workspace. One implementation agent at a time. Reviewers inspect the candidate without editing it and return both spec and quality verdicts.

### Task 1: Cache provenance, revision isolation and send binding

**Phase:** Audit findings → backend prerequisite. **Owner:** backend implementer; independent reviewer.

**Files:** Modify `src-tauri/src/broker/commands/cache_read.rs`, `src-tauri/src/broker/cache.rs`, `src-tauri/src/broker/commands/connection.rs`, `src-tauri/src/broker/commands/send.rs`, `src-tauri/src/broker/envelope.rs`, `packages/broker-contracts/src/envelope.ts`; modify `store.rs` or tests only where the actual call chain requires it. Add focused tests next to existing Rust cache/connection/send tests and `tests/` contract checks. Read `.superpowers/broker-redesign-20261014/backend-audit.md` first, especially its first-task repair section.

**Interfaces:** Existing command names/arguments and required envelope fields remain compatible. Add optional typed cache provenance:

```ts
export interface CacheObservation {
  servedAt: string;
  freshness: 'fresh' | 'stale' | 'skewed';
  ageMs: number | null;
  identity: string;
}
// ResultEnvelope<T>: add cacheObservation?: CacheObservation;
// observedAt is always the original broker observation time, including cache hits.
```

The backend cache identity must include monotonic connection configVersion separately from the stable environment fingerprint. This deliberately invalidates topology after any saved connection revision, including display edits; preserve already-failed refresh fallback only within the same identity. A→B→A may retrieve old data only when the exact revision matches. Validate the current revision before old async topology completion writes cache. Same credential handle replacement still advances revision. Legacy freshnessMs remains for compatibility; cacheObservation.ageMs is null for clock skew, warning and freshness='skewed' are explicit, never label legacy zero as fresh.

Send's frozen revision becomes the real monotonic connection configVersion, not max(updatedAt, policy.updatedAt). Saving Produce policy through connection save must advance that same revision. Probe timestamps do not invalidate preparation. After Admin preflight and immediately before single-use claim/producer invocation, reload and validate current connection/security/policy identity; serialize relevant save/claim boundary if needed, without leaking secrets or weakening token once-only behavior. Preserve rateLimited awaitingConfirmation, accepted/unknownOutcome and cancellation semantics. No SDK/network calls in unit tests.

- [x] Add substantive tests before fixes: cache original observedAt survives fresh/stale/failed-refresh; future timestamp stays skewed including fallback; same-handle rotation cannot read or rewrite old revision snapshot; display-save invalidates according to defined revision rule; probe-only changes do not expire confirmation; config change while queued/preflight rejects before producer; double execute remains single-use.
- [x] Run those targeted tests and retain actual pre-fix outcomes; existing tests may already pass some cases, do not manufacture failing evidence.
- [x] Implement optional wire type and exact original-time construction, revision-bound cache key/read/write and final send revalidation. Keep corrupt cache self-healing and stale fallback. Example invariant test:

```rust
assert_eq!(cached.observed_at, original_timestamp);
assert_eq!(cached.cache_observation.as_ref().unwrap().freshness, "skewed");
assert_eq!(cached.cache_observation.as_ref().unwrap().age_ms, None);
```

Use actual helper types rather than a boolean placeholder in final tests: assert cache misses/current-row contents and producer call count are zero for rejected old revision.
- [x] Run focused Rust Broker tests using the existing target artifacts (`rtk cargo test --manifest-path src-tauri/Cargo.toml broker:: --lib` when appropriate), TS broker-contracts build and targeted contract tests. If build infrastructure exposes a preexisting failure, record exact cause and fix only within authorized necessary scope.
- [x] Self-review all read/write paths; report touched files, exact hashes, tests and concerns. No commit. Independent spec+quality gate before Task 2.

### Task 2: Workspace controller, shell, tokens and async eligibility

**Phase:** UX Architecture / Design System / Core Workspace foundation.

**Files:** Modify `src/components/broker/BrokerPage.tsx`, `src/hooks/useBrokerConnections.ts`, `src/hooks/useBrokerOverview.ts`, `src/hooks/useTopicDetail.ts`, `src/lib/broker-shortcuts.ts`; create `src/lib/broker-workspace.ts`, `src/lib/broker-read-coordinator.ts`, `src/hooks/useBrokerWorkspace.ts`, `src/components/broker/broker-workspace.css`, `src/components/broker/workspace/BrokerWorkspaceShell.tsx`, `BrokerConnectionSwitcher.tsx`, `BrokerStatus.tsx`, `BrokerSplitView.tsx`; create focused workspace/helper/splitter tests in existing __tests__ patterns. Add a persistence-key declaration if the existing key registry needs one. Extend e2e/broker-panel-harness.tsx for Overview envelopes as soon as the new Dashboard default uses that command; the fixture must fail unknown IPC instead of universal success. Do not edit App/MainSidebar unless a demonstrated integration requirement exists.

**Interfaces:**

```ts
export type BrokerDestination = 'dashboard'|'explorer'|'playground'|'diagnostics'|'connections';
export type TopicInspectorSection = 'overview'|'messages'|'subscriptions'|'consumers'|'metrics'|'configuration';
export interface BrokerTopicRef {
  connectionId: string; configVersion: number; environmentFingerprint: string;
  fullName: string; tenant: string; namespace: string; shortName: string; persistent: boolean;
}
export function brokerTargetKey(ref: BrokerTopicRef): string;
export interface BrokerWorkspaceApi {
  destination: BrokerDestination;
  setDestination(value: BrokerDestination): void;
  openTopic(topic: BrokerTopicRef): void;
  openPlayground(topic: BrokerTopicRef): void;
}
export interface BrokerReadLease { eligible(): boolean; }
export class BrokerReadSupersededError extends Error {}
export function withBrokerRead<T>(key: string, read: () => Promise<T>, lease?: BrokerReadLease): Promise<T>;
```

The workspace also owns a separate bounded in-memory runtime snapshot/metric cache keyed by exact BrokerTopicRef. Do not serialize this server state or mix it into app_kv metadata. The active Inspector controller stays at workspace lifecycle and changes enabled eligibility with destination/tab, while its visual section bodies mount independently. Preserve slow Observe cache and auth-stop eligibility per exact target so section/tab remount cannot bypass a denied endpoint; close/evict or revision change clears the slot. Bound tree branch/page memory separately from virtualized DOM and document the actual eviction policy. The controller also exposes bounded tab descriptors, active tab, sections, favorites/recents, width and scroll metadata, active connection slice, and target passed to Playground. Document final inferred hook return shape for downstream briefs. Topic refs never include payload or credentials. Use `broker.workspace.v1` app_kv key. Validate serialized schema/path lengths and numeric width bounds; clear missing connections. `withBrokerRead` deduplicates only concurrent identical exact identities; resolved envelopes belong to owning bounded snapshots, not a forever module cache. It uses the existing scheduler exactly once, not nested slots. Each caller owns a lease; a shared queued read begins only if at least one registered caller is still eligible. Reject an obsolete caller with BrokerReadSupersededError before/after the read without terminating an eligible deduplicated caller. Read keys include command, connection/config/fingerprint, target, PageQuery, all Observe flags/schema version/partition mode and explicit force/refresh semantics; forced fresh and cache reads never share a key. Explorer, Overview, detail and Playground discovery/schema use the coordinator; send mutations and native save/export never do. Hooks treat that logical supersession as ignored work, not a new business error. Add tests where A closes while B still awaits the same key and where all callers close before a polling slot is granted.

Add `enabled?: boolean` (default true for existing callers) and `configVersion?: number` to UseTopicDetailOptions. enabled=false prevents initial fetch, polling and queued reads; pause keeps historical snapshot. Extend Overview with exact identity/request sequence guards and eligibility. Connections refresh also needs latest sequence guard and current active existence cleanup. Invalidate before and after scheduler await. No arbitrary abort claim.

- [x] Add tests for metadata parsing/bounds/deleted connections, cross-domain keys, dedup rejection cleanup, A→B late Overview/connection list, disabled detail no IPC, queued eligibility loss, active switch preserving scoped metadata. Example assertion:

```ts
expect(brokerTargetKey(persistentRef)).not.toBe(brokerTargetKey(nonPersistentRef));
expect(invoke).not.toHaveBeenCalled(); // disabled initial detail
expect(JSON.stringify(persistedWorkspace)).not.toMatch(/confirmationToken|payload|secret/);
```

Use real spies against exact commands and explicit serialized keys; no broad simplistic regex as sole persistence proof.
- [x] Implement 48px toolbar, one compact Broker-local navigation, quick selector with readonly/evidence and search entry, Home, scoped tokens and splitter. Wire the five new destinations to real legacy bodies temporarily while later tasks replace them. Workspace shell owns overflow; no duplicate connections hook. Until Task5 replaces its controller, key the temporary legacy Send body by exact connection/config/fingerprint so a late prepare callback from a replaced instance cannot attach to the switched connection. This interim key is removed in favor of the workspace-lifetime scoped controller in Task5; do not deliver the intermediate layout as completed redesign.
- [x] Implement accessible pointer+keyboard split handle with min/max/clamp and pointer cancel/unmount cleanup. In compact width local nav collapses to labeled icon navigation or horizontal strip; no core content hidden without a reachable switch.
- [x] Test shell with current connection fixture, error/empty/unknown and all themes; run targeted UI tests plus incremental TS `rtk pnpm exec tsc -b --pretty false`. Retain tests showing legacy safety/API behavior still works.
- [x] Self-review/report and independent task gate; record exported exact controller API for Tasks 3–7. No commit.

### Task 3: Lazy Explorer tree, namespace search and topic tabs

**Phase:** Core Workspace.

**Files:** Create `src/hooks/useBrokerExplorer.ts`, `src/components/broker/workspace/BrokerExplorer.tsx`, `BrokerResourceTree.tsx`, `BrokerTopicTabs.tsx`, `BrokerTopicMenu.tsx`; modify `BrokerTopicsTab.tsx` as an integration entry point, `useBrokerTopology.ts` only if reuse requires it, workspace controller/helper, `src/lib/broker-client.ts` for a typed registered non-persistent wrapper if needed, and applicable tests. Keep the original list-pagination/error/refresh semantics. Read full frontend audit before implementation.

**Interfaces:** Consume Task 2 BrokerWorkspaceApi/TopicRef/state and exact current connection. Use existing listTenants/listNamespaces/listTopics wrappers and PageQuery; never download all branches to populate a tree. `useBrokerExplorer` owns per-identity tenant/namespace branch maps and per-namespace paged topic resources. Its UI result distinguishes unloaded/loading/empty/ready/stale/error and includes whole envelope provenance. Active list query retains backend total/offset/limit/search and logical/physical folding. Expose observed topic refs to the palette and Playground. `BrokerExplorer` emits `openTopic(ref)`, selection and Inspector state; only active tab is mounted.

Call the Explorer controller at workspace/BrokerPage lifecycle with destination eligibility; do not discard branch expansion/query/page-window/scroll state when the visual Explorer unmounts. Extend the versioned, validated workspace metadata with bounded UI-only tree/search/pagination/scroll descriptors where restoration requires them; never persist branch envelopes or infer restored resources as measured. Restoring UI state must not trigger an all-tree scan: only expanded, eligible visible branches may read, within the existing four-slot budget. Publish the exact Explorer owner/view API for Tasks4–7.

Namespace list page size25 and search debounce50ms retain current contract. Tree node expansion and topic tab selection are distinct. Topics load on namespace expand; Load more uses the current query, is clearly labeled and bounded/virtualized. Subscription nodes expand from actual active/cached TopicDetail observations; explain Not measured for unopened topic instead of eagerly fetching every detail. Favorites/recent target reopening revalidates identity/config and reads current data; stale/missing refs show actionable reasons. Scope label explicitly says namespace search; palette says observed resources. Add explicit Open topic by full name using existing read-only detail verification, strict supported scheme/nonempty tenant/namespace/name parsing that preserves opaque names and never URL-normalizes or auto-creates a topic. It must verify actual response identity before adding a recent ref or handing off to Playground. Expose registered broker_list_non_persistent_topics via its actual typed ObserveValue return only when real capability evidence permits; retain domain and unknown/unsupported per-branch states rather than pretending listTopics contains both domains.

- [x] Test two tenants expanded concurrently and one namespace denied/failed while the other remains usable; search across all namespace pages (not only current25); late query response rejected; slash/unusual topic names preserved; same shortName across connections/domains creates independent keys. Test no bulk fanout, only visible eligible reads, and four-slot budget. Add full-name jump success/notfound/forbidden/unusual-name tests and persistent/non-persistent capability-gated tree/list tests; no inferred capabilityKnown=true and no auto-create endpoint.
- [x] Implement virtualized flattened visible tree, roving keyboard ArrowUp/Down/Left/Right/Home/End, separate expander selection, clear branch retry/refresh and stale warnings. Use existing virtualization packages, fixed safe row heights with dynamic subscription expansions where needed.
- [x] Implement topic tab strip, active/close/middle-click if consistent, context menu close/copy/favorite/open in Playground, no destructive fake actions. Preserve per-tab section/scroll and bounded snapshots; remove timers/pending eligibility on close or config change. Tree/list focus survives refresh.
- [x] Add integration tests exercising tree→topic→second topic→return, favorite/recent/open/close and active-only polling. Assertions must verify actual rendered topic identity, not only selected styles. Run targeted topology/topics/Explorer/workspace tests and incremental tsc.
- [x] Self-review/report with final Explorer→Inspector interface and exact data-attribute adapter surface. Independent gate. No commit.

### Task 4: Six-page Topic Inspector without lost observations

**Phase:** Core Workspace completion.

**Files:** Create `src/components/broker/workspace/BrokerTopicInspector.tsx`, `BrokerMessageAvailability.tsx`, `BrokerTopicMetrics.tsx`; split/export focused presentational sections from `TopicDetailPanel.tsx` and `TopicObserveSections.tsx`, preserving SubscriptionTable/ConsumerTable/BrokerMetricCurve/DeliveryNotice and broker-value semantics. Add a pure future read-only browse-provider type in `src/lib/broker-message-inspection.ts` with no production stub or provider. Modify associated tests, Explorer integration and first-use isolated harness support for Observe flags plus native diagnostic preview/export/cancel. Required fixture fields accurately reflect requested/notRequested state, preview format/export version and identity guards; do not wait until Task7 for an earlier tool to become runnable.

**Interfaces:** Consume one active `useTopicDetail(connectionId, topic, capabilities, {enabled,configVersion,environmentFingerprint,partitionsOpen})` snapshot and Task 2 inspector section. Presentational child sections never invoke basic detail independently. Keep exact existing diagnostic snapshot/capture/export guards accessible from Inspector. Publish a cross-page capture action carrying BrokerTopicRef plus actual ResultEnvelope<TopicDetail> and existing exportVersion; preserve original identity/time on Diagnostics. If current connection/config drifts, export remains blocked by the original guard until a valid fresh capture. Task4 may modify useTopicDetail/controller types for explicit schemaVersion propagation. Metrics state uses current 60-sample identity-aware implementation without conditional hook calls. Runtime samples/snapshots belong to the workspace-owned exact-key cache, not the conditionally mounted Metrics visual section: section changes cannot reset or miss eligible active-topic samples; inactive topics never poll. Configuration specific-version entry accepts an explicit nonnegative decimal string (not Number), passes TopicObserveRequestDto.schemaVersion through buildTopicObserveRequest/getTopicDetailObserve, uses version-keyed slow observation cache, and guards late response identity/version. There is no schema-version enumeration or fabricated version dropdown. Browse-provider type specifies identity/limit/cursor/provenance/sideEffects and abort eligibility but is unimplemented and cannot imply support.

- [x] Add tests for all existing stats/anomaly/indeterminate/internal cursor/producers/partitions/schema/policy fields still reachable after splitting; six section keyboard navigation; unknown/null/u64/sentinel and excluded-consumer semantics; partition request only after explicit expansion; inactive tab no new calls.
- [x] Build a common compact topic frame with breadcrumb/domain/source/time/refresh/pause/warnings and context actions. Overview contains expandable producers/partition/internal cursor detail. Subscriptions and Consumers reuse verified measurement semantics and stable consumer keys; show subscription source, not a fictitious global consumer list.
- [x] Metrics render true snapshot values and observed session samples with gap/reset markers, no interpolation/zero fill or chart at invented historical times. Configuration groups schema/latest/specific-version/local diff and namespace policies, leaving inherited/effective/topic policy unknown when unobserved.
- [x] Messages renders a concise Unsupported/Unavailable explanation plus real navigation to Playground/Subscriptions; no sample rows and no dead action buttons. Add a test asserting no browse IPC is invoked and no fake content rendered.
- [x] Keep all raw provenance reachable, unique IDs/useId per active panel, no hook-order conditional. Preserve diagnostic native preview/export identity/format/version/renderer guarding. Run detail/Observe/value/subscription/consumer/diagnostics UI tests and incremental tsc.
- [x] Self-review/report and independent gate. No commit.

### Task 5: Byte-exact Message Playground and scoped send state machine

**Phase:** Main Tools.

**Files:** Refactor `BrokerSendTab.tsx` into entry point and create `src/hooks/useBrokerPlayground.ts`, `src/components/broker/workspace/BrokerPlayground.tsx`, `BrokerMessageEditor.tsx`, `BrokerMessageOptions.tsx`, `BrokerPreparedPreview.tsx`, `BrokerSendReceipt.tsx`, `BrokerSendHistory.tsx`, `BrokerTemplateMenu.tsx`; reuse `broker-template-store.ts`, send contracts and wrappers. Modify focused send/template/editor/race tests. No changes to shared JsonEditor behavior for other modules. CodeMirror handles its own ModEnter once with preventDefault/stopPropagation; workspace keyboard logic does not handle that already-consumed event. Add exact prepareCount=1/executeCount=0 tests.

**Interfaces:** Consume Task 2 workspace connection/target; drafts are memory-only keyed by full target identity and survive destination switches. Call useBrokerPlayground unconditionally at BrokerPage/workspace lifecycle; its visual editor/options/results may mount only on Playground. Prepare/execute/cancel and terminal receipts outlive destination changes and remain accessible under original target. Do not put the operation controller solely inside a conditionally mounted destination body. `BrokerMessageEditor` accepts value/onChange, encoding, readonly and onPrepare, with CodeMirror per-instance editable/language/theme compartments. It never dispatches a document keyboard event or alters bytes on Enter. The controller captures target key/config/draft revision for every prepare/template/schema/history promise. Prepared state freezes all fields; execute/cancel only use the frozen requestId/token. Results remain attributable to original send identity while navigation changes. Register in-flight send target keys with workspace tab eviction, extending useBrokerWorkspace/broker-workspace if needed: opening a 13th resource cannot silently evict a sending target. Test eviction while a send is pending and retain original receipt attribution. Template/history persistence and validation remain existing contracts.

- [x] Add tests for exact JSON whitespace/newline/Unicode byte preservation, dynamic readonly transition, explicit Format only, UTF8/Base64 validation, unset/empty key, duplicate properties, event-time bounds, and ModEnter preparing without execute. Example:

```ts
expect(prepareSend.mock.calls[0][0].payload).toBe(originalTypedText);
expect(executeSend).not.toHaveBeenCalled();
```

Use real editor DOM transactions and encoding/hash fixtures, not just prop checks.

Explicit JSON Format changes layout without losing numeric/string token semantics: retain large integer, decimal/exponent and string escape lexemes. Validation may parse a copy, but do not format through lossy JSON.parse/stringify number roundtrips. Add large-integer/exponent/escaped-Unicode formatter assertions alongside byte preservation.
- [x] Add deferred-response tests: A prepare resolves after B selected; template schema resolves after draft edit; same-ID config rotates during prepare; navigation while execute pending retains original receipt; cancel only awaitingConfirmation; unknownOutcome does not retry; rateLimited token remains confirmable; deleting connection does not relabel a sending receipt. Assert exact command count and target identity.
- [x] Build compact target context with paged observed selection, editor toolbar/line numbers, explicit Format/Validate, grouped key/properties/event options and template actions. Split editor/result at wide widths; compact result switch keeps confirmation visible and accessible. No permanently imposed history sidebar. History tab contains only actual local send audit metadata, with no Replay action.
- [x] Refactor existing prepare/confirm/cancel logic preserving readonly, allowlist, separate JWT credential, frozen token, schema preflight and sensitive template acknowledgement. All existing business errors remain actionable inline. Do not introduce send shortcuts beyond Prepare.
- [x] Run send contracts/template store/editor/full BrokerSendTab tests and incremental tsc. Verify against Task 1 backend revision semantics and real command DTO. Self-review/report, independent gate. No commit.

### Task 6: Honest Dashboard, layered Diagnostics and master/detail Connections

**Phase:** Main Tools completion.

**Files:** Replace/refactor `BrokerOverviewTab.tsx`, `BrokerDeveloperTab.tsx`, `ConnectionActions.tsx`, `ConnectionForm.tsx`, `ConnectionTable.tsx`; create focused workspace components `BrokerDashboard.tsx`, `BrokerDiagnostics.tsx`, `BrokerConnections.tsx`, `BrokerConnectionEvidence.tsx` and helpers as needed. Retain AnomalyPanel coverage semantics and existing `broker-diagnostics.ts` redaction/export. Update associated tests and shell integration.

**Interfaces:** All consume the one Task 2 connection controller. Dashboard uses identity-guarded OverviewReport and connection probe evidence only, plus explicitly scoped already-observed topic metrics if rendered. Diagnostics consumes current connection and explicitly captured topic diagnostic identity. Connections save returns a Promise and errors remain in editor until success. Never duplicate useBrokerConnections or implicit test all connections.

- [x] Tests for empty/unknown/forbidden/stale/skew/truncated/partial data never appearing Healthy or zero; scoped topic count and samples clear; unavailable totals explain data gap; no fake recent broker activity/trend arrows. Dashboard anomaly navigation opens actual topic reference.
- [x] Design compact health strip + namespace coverage + anomaly/indeterminate list with action links, last actual refresh and real scope. Unavailable metric cells are concise and informative; no giant empty card placeholders. Retain all warnings/retry.
- [x] Diagnostics organizes health summary, capability matrix, endpoint checks, cache freshness/troubleshooting and advanced expandable raw evidence. Display relative and exact timestamp without network polling for age. Preserve NotMeasured/Unsupported/Denied/Unavailable/Error/Skew distinctions. Copy actions operate real evidence; exports use the existing frozen redacted native flow and cannot export arbitrary raw JSON.
- [x] Connections provides selectable list, add/edit master detail, General/Auth/TLS/Access/Advanced groups, active target indicators and Test/Save/Delete actions. Preserve all draft fields/defaults/TLS/JWT constraints, independent Produce secret, allowlists and explicit Delete dialog. Pending Save cannot appear successful on rejection; secret field stays blank on edit with retained-handle explanation.
- [x] Add tests for keyboard list/detail flow, rejected save/retained draft, new connection secure defaults, delete confirmation, secret one-way args, direct switch probe once, Diagnostics raw/copy/unknown statuses. Run all corresponding current/new UI tests plus incremental tsc. Self-review/report, independent gate. No commit.

### Task 7: Efficiency, responsive polish and measurement-adapter migration

**Phase:** Polish.

**Files:** Create `src/components/broker/workspace/BrokerCommandPalette.tsx`, `BrokerShortcutHelp.tsx`; finalize shell/Explorer/Playground/Diagnostics/Connections scoped CSS and keyboard helpers. Modify `e2e/broker-panel-harness.tsx`, `src/diagnostics/phase-e-normal-observer.ts`, `e2e/phase-e-normal-protocol.mjs`, relevant performance scripts only where navigation/predicate migration requires it, `tests/e2e/broker-panel.spec.ts`, `tests/e2e/global-setup.ts`, `subscription-table-layout.spec.ts`, `broker-phase-e-performance.spec.ts`; explicitly migrate `e2e/phase-e-normal-protocol.d.mts`, `scripts/broker-phase-e-m2-content.mjs`, `scripts/broker-phase-e-native-ready-observer.mjs`, `scripts/broker-phase-e-native-ownership.mjs` when their strict producer/consumer contracts change; add `tests/e2e/broker-workspace.spec.ts` responsive/evidence/accessibility checks.

**Interfaces:** Palette data = safe commands, connection refs and already observed topic refs. CmdK opens scoped Dialog, CmdF focuses active search, CmdR only current scope, CmdW closes active resource, ModEnter prepares only in Playground. Legacy outside-input 1–5/g/t/r/? remain documented and editable/IME/dialog-safe. Native adapter predicates target the actual active Explorer results and actual current query identity; no hidden legacy buttons/attributes unrelated to real state. Version retained-state measurement protocol and clearly document changes from remount semantics.

- [x] Tests for palette open/filter/Arrow/Home/End/Enter/Escape/focus return; no global client action or Developer Mode shortcut interception; editable/CodeMirror/IME isolation; menu and tab keyboard patterns; splitter pointer-cancel/unmount cleanup/keyboard bounds; persisted scroll restoration.
- [x] Refine actual density/layout across 800×600,1024×720,1440×900 and light/dark plus inherited palette. Fix clipping, duplicated scrollbars, invisible actions, no horizontal page scroll, long values and large topology. Respect reduced motion; keep visible focus and names.
- [x] Migrate the bounded E2E global-setup warmup from its old initial Connections/Set active assumptions to the actual initial Dashboard/connection-switcher flow. Preserve a real interactive connection action and completed application readiness, not a static-label-only warmup.
- [x] Correct browser fixtures to honor Observe request flags and cache provenance; add bounded1000-topic and independent-namespace failure fixtures, clearly fixture-only. Record screenshots from actual React workspace pages; assert real requested DTOs alongside UI states.
- [x] Migrate harness and normal-App reference/diagnostic preparation from old Connections/Topics role tabs and automatic remount assumptions to explicit new UI. DOM predicate must reflect actual paged/filtered query completion, not just navigation selected color. Keep normal reference free of timer/DOM snapshot/callback-stack interception. Sync strict ready/ownership/content validators and declaration with the protocol version. Add negative tests that an old remount packet cannot certify this workspace and that selected styling without completed real query cannot reach the endpoint. Preserve ownership/idle/active/request checks rather than weakening them. Do not rerun or certify old Phase E gate as part of UI polishing.
- [x] Run targeted UI keyboard/layout tests, `rtk pnpm typecheck:e2e`, relevant Playwright suite and pure Node protocol/validator tests: tests/broker-phase-e-normal-protocol.test.mjs, broker-phase-e-normal-repair.test.mjs, broker-phase-e-normal-overhead.test.mjs, broker-phase-e-m2-content.test.mjs, broker-phase-e-native-ready-observer.test.mjs, broker-phase-e-native-ownership.test.mjs; inspect responsive/light-dark screenshots and fix observed defects. Self-review/report, independent gate. No commit.

### Task 8: Integrated verification, real native UI and documentation handoff

**Phase:** Verification.

**Files:** Add/update `docs/broker-workspace.md` and task spec/plan completion evidence; only modify product code for defects found in integrated verification, reviewed afterwards. Use task workspace for reports, source hashes, exact delta, screenshots and final review packet.

**Interfaces:** Candidate includes all prior reviewed tasks, current ordinary default-profile App, browser fixture suite and actual read-only local Broker observations. Required independently reviewed result is all seven user phases, not only new pages rendering.

- [x] Freeze/record current task source and build hashes. Run full `rtk pnpm test:ui`, incremental `rtk pnpm exec tsc -b --pretty false`, workspace builds needed by modified packages, `rtk pnpm typecheck:e2e`, relevant Broker Node tests and full Broker Rust tests. Run `rtk pnpm build` once for actual integrated production output and all Broker responsive/error/keyboard/performance Playwright tests. Do not repeat broad suites without a new change/failure reason.
- [ ] Build the ordinary default-feature Penguin App with existing target cache, avoiding broad unrelated artifact regeneration or another 8h/Windows/Swift gate. Verify bundled current frontend and no diagnostic-only permission bypass. Use actual native GUI to inspect all five destinations, resize, switch selected topic, read-only prepare disabled, schema/metrics/evidence and connection unknown/error states where naturally observable. Local API reads only; no send/create/delete/reset for test data. If unavailable credentials prevent a particular live path, retain complete isolated tests and report that specific live gate as open without pretending all verification passed.
- [x] Re-index changed code through the authorized Penguin index path with private/isolated knowledge data if needed to keep user data untouched. Verify index/source revision correspondence; old MCP snapshot never proves current candidate.
- [x] Write user-facing module guide explaining each destination, scope limitations, exact shortcuts, restored workspace metadata and send safety. Link audit/spec/plan and precise proof, distinguishing browser fixtures from actual local native evidence and unimplemented message browsing.
- [ ] Prepare final full-task delta against original preimages, source inventory and reports. Independent most-capable integrated reviewer returns explicit spec and quality verdicts; handle findings without discarding earlier task coverage. Final review does not use external Claude/DeepSeek unless explicitly requested for this task.
- [ ] Deliver runnable local App opened to Broker, concise Chinese description, verified tests and material limitations. Preserve evidence/no commits. Do not claim release/performance gates or real broker message browsing completed.

Task 8 checkpoint: ordinary App build is verified, but the second checkbox includes actual native interaction and remains unchecked until Computer Use completes all required available paths. No native screenshots, 900×600 layout, five destinations, six Inspector regions or safe native dialog paths are certified while the session is locked. Final review and delivery checkboxes remain unchecked. The Knowledge checkbox follows the actual final private index/source correspondence recorded in the Task 8 report, rather than the old MCP graph or a dry-run alone.
