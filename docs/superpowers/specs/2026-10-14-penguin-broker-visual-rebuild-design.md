# Penguin Broker — Visual Rebuild

Date: 2026-10-14. Binding brief: the user's Complete Visual Rebuild request and subsequent negative screenshot. This rebuild replaces the previous visual acceptance target; previous business protections remain binding. Work is local, continuous and uncommitted.

## Intent and evidence

A restrained, legible macOS developer workspace using the existing English interface, system font and Penguin global rail. The user explicitly authorizes implementation through verification without design-approval questionnaires. Their supplied screenshots are negative examples, never Broker facts or layouts to copy.

Phase A has inspected the actual ordinary native App: all five pages render the current Broker workspace, and current source matches the prior 949-file checkpoint. The live Explorer contains repeated hidden/stale messages as tree rows; Connections duplicates a full endpoint summary; Playground exposes its large target picker above the editor; Diagnostics reads as prose and raw endpoint keys. Imported Broker styles visibly affect selection and layout. The visual failure is therefore not established as a missing stylesheet or an old-route fallback. The source audit must establish remaining precise causes before changes.

## Preserved contracts

- Keep React, TypeScript, Vite, Tailwind, Tauri and the existing CodeMirror editor. No framework, global-theme or unrelated-module rewrite; no added backend platform or dependencies without a concrete need.
- Preserve one connection owner, workspace-lifetime Explorer/Inspector/send owners, exact connection/configVersion/fingerprint/fullTopic identity, bounded retention, shared read coordination, eligibility, cache provenance, cancellation and late-result protection.
- Preserve all six Inspector sections, producer/partition/internal observations, schema version/compare, real session metrics and truthful unsupported Messages explanation.
- Preserve exact payload bytes, explicit lexical JSON format, Undo/Redo, encoding/key/properties/event time, saved templates and consent, audit history, prepare/cancel/explicit once-only execute, frozen target/revision and terminal Unknown Outcome.
- Read-only, Produce allowlist and independent JWT Produce credentials remain authoritative. Native redacted diagnostic preview/export and secret-handle retention remain intact. Diagnostics page opening cannot perform a real write probe.
- No real Broker writes, creates/deletes, acknowledgements or cursor resets for visual QA; no credentials or product-database rows inspected. Existing ordinary App use is authorized. Native actions use Computer Use; desktop/token are requested only if genuinely unavailable.

## Visual system

Light palette: canvas #F5F6F8, sidebar #F0F2F5, primary surface #FFFFFF, secondary #F8F9FB, border #E3E6EB, text #18202C, support #667085, action #1676D2, selected #E8F2FD, success #1B7F55, warning #98620D, error #C5393A. These are Broker-scoped; dark and the six inherited mascot palettes preserve distinct readable appearances. Controls reuse sound existing primitives with scoped treatment; an existing primitive with missing accessibility or clipped popovers is not reused blindly.

System font; titles 20px/600, sections 13–14px/600, body 13px, support 12px. 11px is reserved for noncritical compact metadata. Mono is for technical values, not all diagnostic text. Spacing 4/8/12/16/20/24/32. Controls 32px, toolbar controls 28px, tree/list rows 30–32px; 6–8px control corners and 10px major surfaces. Use restrained borders and shadows only for overlays. Cover hover, selected, focus, disabled, loading and errors; honor reduced motion.

## Shell and composition

Keep the original Penguin rail. Broker has a 48–52px context toolbar, one sidebar (default approximately236px) and one main area. Integrate Explorer resources or Connections targets below the same five-destination navigation. No permanent third resource column or right Inspector sidebar. Existing saved user widths may be retained within safe geometry; newly initialized sidebar width is236px. Resizing reserves a usable main area.

Toolbar shows Broker, connection name, one access badge, one concise observed-status affordance and search. Omit unconfigured environment noise; show Not set in settings. Needs refresh describes stale evidence, never current failure. A keyboard-accessible status popover holds endpoint/permission/configuration/observation details. Never turn an old successful check into current health.

Use a shared sidebar outlet/render slot under the shell. Display owners send sidebar and main nodes through that slot; no duplicated hooks, live observers or list requests. Preserve focus, scroll, persisted metadata and open-topic references when moving nodes.

## Explorer reference

The unified sidebar contains resources search/refresh/domain controls and a virtualized tenant→namespace→topic→subscription tree. Resource names occupy rows; short non-color status affordances expose branch-specific evidence and Retry. Do not render raw warnings or repeated lifecycle notes as resource entities. Raw evidence remains available in an accessible disclosure. Selecting a namespace produces an explicit main context, real topic rows or designed empty/error/loading/stale state. Cached empty and measured empty are distinct. No fabricated counts or unknown-to-zero conversion.

Opened resources use compact tabs, breadcrumb, full-name copy and explicit actions. Keep all six detail sections. Sources and timestamps are available through details rather than repeated throughout the first screen. Open in Playground carries the verified Topic. Full-name jump is a compact action/picker, not a permanent full-width form. Topic/domain identity and request budgets do not change.

## Other four destinations

- **Playground:** compact Topic context; target selection belongs in a controlled picker/panel. Editor is the visual subject, approximately58/42 edit/results with a usable adjustable split and optional result collapse. Keep actual CodeMirror line numbers/highlighting. Organize message options and templates as secondary controls. Native Prepare, frozen confirmation and results remain separate. Read-only gets a short lock notice and relevant requirements/settings actions. Any local preview is visibly local and must not invoke native Prepare/Producer/Execute. Prepared payload stays frozen. Show actual result/history metadata with unknown-outcome safety visible.
- **Connections:** saved targets in the unified sidebar; selected and active remain distinct. Main detail/edit uses organized General/Auth/TLS/Access/Advanced groups. Name width is bounded, URIs wider, advanced fields collapsed, dangerous actions low emphasis. Preserve Save/Test error and pending semantics and blank retained-secret inputs. Handle genuinely dirty navigation deliberately; never auto-save or silently discard credentials/drafts.
- **Diagnostics:** concise read/configured/permission summary, then aligned Check/Result/Latency/Observed/Details rows. Use friendly check names, not raw probe keys. Expand raw target/error/time/status/source/config/fingerprint/capability evidence. Explicit Run checks is read-only. Configuration, measured result, age and permission are separate dimensions. Connection IDs do not dominate the first screen.
- **Dashboard:** scope and freshness first, a composed empty namespace state when genuinely empty, and useful actions plus compact checks/findings. Avoid a row of zero/unknown KPIs and disclaimer paragraphs. Retain sampling/provenance/raw errors in accessible details. No unsupported aggregate, activity log or historical chart; unknowns never become zero, and no topic checks never becomes no anomalies.

The presentation clock must sample actual current time when new observations arrive; a stale display tick cannot make a normal async result Clock skew. Preserve genuinely future timestamps and native skew evidence.

## Verification and delivery

Before broad four-page rollout, build and open the ordinary current App with the Explorer reference and capture a native screenshot proving the new tokens/controls/shell entered the real runtime. Browser fixtures are explicitly isolated, labelled and never default product data.

Final coverage: all five destinations; no connection, empty namespace, many topics, stale, permission denied, read-only, request failure, loading, long names and editor/result states. Browser viewport1440×900,1280×800,1100×740 and actual900×600 minimum; light/dark plus inherited palettes. Check geometry, dropdown clipping, fixed primary actions, separate internal scrolling, tree/editor minima, focus/IME/keyboard and layout stability. Native inspect available real paths at supported sizes; never substitute fixture data for unavailable live paths.

Run meaningful existing/current UI and Broker contracts, TypeScript, actual production build and browser interaction/visual checks. Preserve raw logs and natural process results. Inspect screenshots and fix concrete problems. Independent task and final integrated review include actual visual proof, not only code/typecheck. Final deliverable identifies changed scope, each page, actual screenshots, tests, safety constraints and exact unverified limits; App remains open on Broker. No commit/push, external distribution or historical release/performance claim.


## Integrated evidence checkpoint — 2026-10-14

Tasks1–3 have scoped independent Spec+Quality approval, with Task3's approved candidate480a3f. Task4 owns the current integrated UI/types/contracts/browser grid, actual ordinary native proof, guide and final private index; task-local approval does not close those gates. The observed duck selected-text contrast defect is corrected using Broker-scoped readable text foreground, retaining decorative/selected/primary/syntax roles. Exact current source, natural failed and successful command results, actual fixture/native captures, source→dist→bundle correspondence and remaining gates are recorded in `.superpowers/sdd/2026-10-14-penguin-broker-visual-rebuild/task-4-report.md` and its final independent review. Those records determine gate status; this checkpoint does not self-approve native or final acceptance. Original task packets and the earlier default-store index incident remain preserved.
