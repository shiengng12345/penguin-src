# Penguin Broker Visual Rebuild Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Preserve local disk preimages instead of commits.

**Goal:** Deliver five visually rebuilt Broker destinations in the actual ordinary Penguin App, with truthful data and no business regression.

**Architecture:** Retain current connection/workspace/send owners. Rebuild scoped visual primitives and a stable shell sidebar outlet; page owners supply their sidebar presentation without duplicating hooks. Establish Explorer in the ordinary runtime before rolling the same system into the other pages.

**Tech Stack:** Existing React/TypeScript/Vite/Tailwind/Tauri, lucide, TanStack virtualizer, CodeMirror; existing shared controls where their behavior is suitable.

**Spec:** `docs/superpowers/specs/2026-10-14-penguin-broker-visual-rebuild-design.md`

## Global Constraints

- Local `feat/broker-module` checkout; no commit/push/reset/clean, external AI, broker mutations for QA, credential/product-DB-row inspection or unrelated module rewrite.
- Every shell command uses `rtk` and `login:false`. Query Penguin before understanding/editing code; current source is authority over stale snapshots.
- Keep the Penguin global rail, ordinary auth/Developer Mode/Broker permission gates and eight themes; product copy stays English.
- One connection/workspace/send owner; exact connection/configVersion/fingerprint/fullTopic identity, bounded state, shared four-slot read coordination and original cancellation/backoff/late-result protections.
- Keep read-only/allowlist/independent JWT Produce credentials, exact bytes/UndoRedo/templates/history, native prepare/cancel/one-shot confirmation and Unknown Outcome safety, all six Inspector sections and native redacted export.
- No fabricated counts, healthy facts, messages, broker activity or historical curves. Stale empty is not current empty. Configuration is not a measured handshake; Binary reachability is not Produce authorization.
- Broker light tokens and typography follow the binding spec; default sidebar236px, toolbar48–52px, controls32/28px, resource rows30–32px. Existing saved widths remain safe and usable.
- Browser fixtures remain isolated and visibly labelled. Actual native proof uses the exact ordinary bundle and Computer Use. Preserve old evidence; a changed candidate gets a new source/build/screenshot checkpoint.
- No task or final gate closes from typecheck alone. Inspect actual screenshots and natural test results. Genuine desktop/auth absence is the only relevant environment handoff.

## Review Focus

1. A normal async observation arrives after the display clock tick: it must not become false Clock skew; real future/native-skew evidence stays visible.
2. A namespace error or pause survives repeated navigation: its resource remains usable and raw failure accessible, without duplicated lifecycle prose or cross-branch suppression.
3. A dirty connection editor faces sidebar/palette/connection/module navigation: preserve or explicitly discard the draft, never auto-save secrets or turn selection into activation.
4. Prepare/pending/Unknown Outcome survives a Topic/connection/destination change: no rebound confirmation, unexpected execute, automatic retry or editable frozen payload.
5. Long names, menus and primary actions at900×600 with keyboard/IME: keep usable geometry, accessible details, focus recovery and one intended observer.

---

### Task 1: Visual foundation and Explorer reference (Phases B/C)

**Files:**
- Modify `src/components/broker/BrokerPage.tsx`, `workspace/BrokerWorkspaceShell.tsx`, `BrokerConnectionSwitcher.tsx`, `BrokerStatus.tsx`, `BrokerConnectionEvidence.tsx`, `BrokerExplorer.tsx`, `BrokerResourceTree.tsx`, `BrokerTopicTabs.tsx`, `BrokerTopicInspector.tsx`, `BrokerSplitView.tsx`, `broker-workspace.css`.
- Modify only presentation metadata/activity notice in `src/hooks/useBrokerExplorer.ts` and the sidebar default in `src/lib/broker-workspace.ts` if needed; preserve network/identity/eligibility semantics.
- Create scoped `workspace/BrokerSidebarContent.tsx`, `workspace/BrokerControls.tsx`, `workspace/BrokerEmptyState.tsx` and organized `styles/` CSS. Keep existing entry import; avoid accumulating contradictory appended rules.
- Tests: existing shell/explorer/evidence/inspector/split/coordinator tests; new `tests/e2e/broker-visual-rebuild.spec.ts`; adapt existing helpers/geometry locators to real new DOM without hidden compatibility markup.

**Interfaces:**
- Consume existing `UseBrokerWorkspaceResult`, exact `workspace.explorer`, tabs/inspector/capture and root connection controller. No new server owner.
- Produce a stable `BrokerSidebarContent({children: ReactNode})` presentation outlet used by Explorer and later Connections, plus shared scoped controls/empty-state/status-details patterns.
- The sidebar outlet moves only list/tree presentation, never an editable connection form into a changing portal host. Production host remains stable through width changes. Standalone component entrypoints retain their functional fallback.

- [ ] Preserve the exact current source baseline and meaningful failing tests for a single integrated sidebar, resource-level compact details and async-display-clock misclassification. Read Phase A report and coverage first.
- [ ] Implement tokens, organized scoped styles, accessible shared controls, one concise context toolbar and one navigation/context sidebar. Reuse existing Button/Input behavior; controlled styled native selects or accessible scoped popovers retain exact values. Never infer environment from name.
- [ ] Implement the stable sidebar composition contract. A minimal valid outlet shape is:

```tsx
const BrokerSidebarContext = createContext<HTMLElement | null | undefined>(undefined);
function BrokerSidebarContent({ children }: { children: ReactNode }) {
  const target = useContext(BrokerSidebarContext);
  if (target === undefined) return <>{children}</>;
  return target ? createPortal(children, target) : null;
}
```

The shell owns a stable host/ref and provider. Explorer still owns its existing jump/search handler and consumes the one workspace Explorer controller. Its tree moves into the outlet; main shows namespace context/topic list or tabs/Inspector. Update owned search and last-tab focus fallback when controls move into a chooser.

- [ ] Rebuild tree rows and namespace/topic workspaces; preserve virtualization/roving focus/search/paging/refresh/context menu/favorites/recent/resize/scroll. Show compact status/details/retry per affected resource. Distinguish measured empty, cached empty, unknown, pending and denied. Preserve full raw evidence in disclosures; represent the known activity notice separately instead of appending it repeatedly to raw errors.
- [ ] Correct the display clock so a new response compares against current render time while a periodic tick still updates ages without network. Keep native skew and truly future observedAt. Preserve all endpoint classification/retained-probe semantics.
- [ ] Add actual DOM/behavior tests. For example, against the existing isolated harness:

```ts
await start(page);
await explorer(page);
await expect(page.locator('.broker-sidebar-context').getByRole('tree', {name:'Broker resources'})).toHaveCount(1);
await expect(page.locator('.broker-workspace-content').getByRole('tree', {name:'Broker resources'})).toHaveCount(0);
await page.getByRole('treeitem', {name:'default', exact:true}).click();
await expect(page.getByRole('heading', {name:'public/default', exact:true})).toBeVisible();
```

Use the actual new accessible namespace heading spelling consistently. Additional cases verify old empty snapshots, one denied branch plus usable sibling, details keyboard access, one read owner, genuine skew and freshly arrived timestamps. Test computed typography/control geometry and captured render, not merely CSS constants.
- [ ] Run affected behavior/type/browser checks, capture1440/1280/900 renders including real empty and fixture populated/error/stale, inspect them and fix concrete issues. Include no whole-page overflow, menu bounds and primary actions.
- [ ] Build current production frontend then ordinary app-only/no-sign bundle using the existing cached target and reviewable local overlay. Root normally quits/opens the exact App through Computer Use and captures the Explorer reference. Bind source/dist/binary and current native screenshot. Do not start Task2 product edits before this actual rendering proof and task review.
- [ ] Freeze complete current source copies, exact preimage delta, natural process logs, screenshots and report; independent Spec/Quality review completes this task.

### Task 2: Editor-first Playground and organized Connections (Phase D)

**Files:**
- Modify `workspace/BrokerPlayground.tsx`, `BrokerMessageEditor.tsx`, `BrokerMessageOptions.tsx`, `BrokerPreparedPreview.tsx`, `BrokerSendReceipt.tsx`, `BrokerSendHistory.tsx`, `BrokerTemplateMenu.tsx`, `BrokerConnections.tsx`, `src/components/broker/ConnectionTable.tsx`, `ConnectionForm.tsx`, `BrokerPage.tsx` and scoped playground/connections CSS.
- A minimal Broker-only module-exit guard bridge in `src/App.tsx` is allowed if required to protect genuinely dirty form navigation; preserve all existing module/auth behavior.
- Tests: current playground/editor/template/history/controller and connection/form suites; new visual-flow cases in `tests/e2e/broker-visual-rebuild.spec.ts`; adapt existing full browser flows semantically.

**Interfaces:**
- Consume Task1 `BrokerSidebarContent`, scoped controls/empty/status pattern and the unchanged root send controller. Publish any presentation navigation-guard callback contract in the report for remaining pages/shortcuts/palette; no server DTO changes.
- Connections supplies only its saved-list node to the stable sidebar outlet; one selected/editor/action owner renders the main form and dialogs.

- [ ] Preserve preimages and write regressions for selected-vs-active, dirty draft navigation, hidden/late target chooser results and frozen/pending send identity. Baseline raw bytes and native permission contracts remain unchanged.
- [ ] Replace permanent target form with a compact verified Topic bar and controlled chooser containing all existing tenant/namespace/search/paging/full-URI paths. Keep its own guarded read chain; do not duplicate Explorer reads. Visibility/lazy mounting cannot discard selected target or pending send; verify actual request counts and cancellation if lifecycle changes.
- [ ] Build editor/results approximately58/42, adjustable and collapsible, with compact mode when necessary. Real CodeMirror line numbers/highlighting and bounded UndoRedo remain. Show one primary action per native stage; keep options/templates secondary and actual result/history usable. A local preview, if presented, is explicitly local and sends zero native prepare/producer/execute calls.
- [ ] Replace the generic red blocker paragraph with the actual applicable lock/reason and accessible requirements/settings action. Preserve all underlying guards; writable configuration alone never grants Produce.
- [ ] Place saved connection list in the shared sidebar. Organize selected detail/edit fields, bounded name/wider URI, grouped security/access and collapsed advanced evidence. Active is a badge. Test/Edit/Save/Cancel remain precise; Delete is a confirmed low-emphasis action.
- [ ] Handle dirty connection navigation across the actual entrypoints without silently discarding or persisting secrets. Use one presentation continuation guard; Keep editing returns focus, explicit discard proceeds exactly once, failed save keeps the draft. Do not make all five pages permanently mounted or move secret text into app_kv.
- [ ] Preserve and test independent secure handles, empty-secret retention, allowlists, template consent/durable failure, exact byte format/Undo/Prepare, schema/environment/revision races and terminal Unknown Outcome. A representative browser contract continues to assert:

```ts
await editor.press('Meta+Enter');
expect(prepareCalls).toHaveLength(1);
expect(executeCalls).toHaveLength(0);
expect(prepareCalls[0].payload).toEqual(originalExactPayload);
```

Use the existing harness's actual call ledger and platform shortcut adapter; no live publish for native visual proof.
- [ ] Capture and inspect editable/read-only/prepared/result/history and connection selected/edit/error/dirty states at1440/1280/900; verify menus, main controls, keyboard and no nested page scrolling. Run affected suites and types, freeze and obtain independent Spec/Quality approval.

### Task 3: Composed Dashboard and evidence-led Diagnostics (Phase D)

**Files:**
- Modify `workspace/BrokerDashboard.tsx`, `BrokerDiagnostics.tsx`, `BrokerConnectionEvidence.tsx`, `BrokerRawEvidence.tsx`, `BrokerCapturedDiagnostic.tsx`, `src/components/broker/AnomalyPanel.tsx`, `CapabilityMatrix.tsx` and scoped dashboard/diagnostics CSS.
- Keep `BrokerTopicDiagnostic.tsx` native preview/save identity contract; presentation changes require the existing export tests.
- Tests: dashboard/anomaly/connection-evidence/developer/Observe/export tests and current visual-browser suite.

**Interfaces:**
- Consume shared shell/controls/status details and existing OverviewResult/ResultEnvelope/capability/captured-topic objects. No new cluster/history/activity sources, no additional detail/probe owner.

- [ ] Preserve preimages and add cases for fresh measured zero versus stale zero versus no measurement, empty-topic namespace capability failure, partial/denied coverage, unprobed permission and configured TLS without a measured TLS handshake.
- [ ] Compose Dashboard around the current observed namespace and freshness. Real empty gets a coherent main empty state and useful refresh/browse actions. Populated sampling gets concise real coverage/findings; unknown aggregates and exact provenance remain accessible details, not fake cards/charts. Preserve anomaly target actions and all namespace findings.
- [ ] Rebuild Diagnostics as a concise summary and aligned friendly Check/Result/Latency/Observed/Details list, with explicit read-only Run checks. Raw keys/HTTP paths/reasons/config/fingerprint are expanded evidence. Keep every existing capability and captured-topic export path. Binary non-HTTP status is not a missing HTTP health result.
- [ ] Remove repeated aggregate-health/clock/config prose from primary presentation without hiding real resource/endpoint failure differences. Display readable ages; exact UTC/time/source are accessible and copyable. Never show unexecuted checks as no anomalies or TLS configuration as handshake success.
- [ ] Run affected existing/new state and export-guard tests, typechecks and browser flows. Capture and inspect empty/partial/failure/stale/unknown/capability/raw details across relevant themes and sizes, freeze and obtain independent Spec/Quality approval.

### Task 4: Actual runtime verification, polish and handoff (Phase E)

**Files:**
- Verify all modified Broker components and existing/new tests. Update `docs/broker-workspace.md` and this plan/spec checkpoint with actual evidence. Test harness additions remain isolated and labelled.
- Own reports, full original-disk delta, source/build/index manifests and screenshots under this plan's workspace. Product fixes only for observed concrete defects, with retained preimages and covering checks.

**Interfaces:**
- Consume the reviewed complete visual candidate and all three task reports. Root owns Computer Use and the most-capable independent final review; worker owns integrated command runs/build/fixture grid/guide/index.

- [ ] Run the current complete UI suite, TypeScript/E2E types, relevant Broker contracts and current browser flow/visual tests, plus actual production frontend and ordinary cached app-only/no-sign build. Do not repeat broad passing suites absent a new changed/failing scope. Backend unchanged tests remain scoped; report unexecuted real-write/secure-environment gates precisely.
- [ ] Isolated state matrix covers all five destinations, six Inspector sections and no connection/empty/populated/stale/denied/failure/loading/long/read-only/editor/prepared/result/history. Viewports1440×900,1280×800,1100×740 and900×600, dark/light/inherited palettes. Screenshots carry fixture identity, actual source hashes and geometry/page-error results. Inspect screenshots and iterate on failures.
- [ ] Root opens the exact ordinary current bundle, verifies new-source rendering and available actual read-only Local paths, all five destinations, safe editor operations, sidebar/search/tabs/menu/focus/resize, configuration inspection and native diagnostic preview/export cancel when available. No sends or real Topic fixture creation. Record exact native geometry and genuinely unavailable data instead of fabricating a populated live Broker.
- [ ] Re-index current changed code through the current CLI using owned private storage; preserve prior frozen index/bundle evidence if reusing derived data. Verify final source/blob correspondence and retain partial graph labels. No blanket privileged/background bypass or user-store mutation.
- [ ] Freeze final source/build/artifact correspondence and complete task-disk delta against this rebuild's baseline, preserving prior business work and all original failure logs. Final independent most-capable reviewer returns both Spec and Quality verdicts with screenshot inspection. Handle one consolidated fix wave and scoped re-review per the active skill.
- [ ] Deliver actual five-page scope and screenshots, executed tests, safety guarantees and exact limitations, with current App open on Broker. Preserve local proof because commits/pushes are prohibited. Do not claim old Phase E/resource/signing/Windows/Swift gates.


## Integrated evidence checkpoint — 2026-10-14

Tasks1–3 have scoped independent Spec+Quality approval, with Task3's approved candidate480a3f. Task4 owns the current integrated UI/types/contracts/browser grid, actual ordinary native proof, guide and final private index; task-local approval does not close those gates. The observed duck selected-text contrast defect is corrected using Broker-scoped readable text foreground, retaining decorative/selected/primary/syntax roles. Exact current source, natural failed and successful command results, actual fixture/native captures, source→dist→bundle correspondence and remaining gates are recorded in `.superpowers/sdd/2026-10-14-penguin-broker-visual-rebuild/task-4-report.md` and its final independent review. Those records determine gate status; this checkpoint does not self-approve native or final acceptance. Original task packets and the earlier default-store index incident remain preserved.
