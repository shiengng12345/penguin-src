# Penguin Broker Console Phase 1c — UI Foundation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the webview foundation every Phase 1 screen stands on: a typed, parsing client for the new commands; pure presentation rules (consequence sentences, value states, load-state freshness, status indicators); the §5 visual tokens with measured contrast; the shared primitives (ⓘ tips, value cells, badges, styled select, single right drawer); the top bar with separate Admin / Binary / Produce status; the persisted workspace state v2 with session-aware restored tabs; and the console shell with the Topics · Subscriptions · Connections navigation.

**Architecture:** Pure modules in `src/lib/broker-console/` hold every rule that decides what the UI says, so they are unit-tested without rendering. `useConsoleWorkspace` owns navigation, persisted UI metadata and the topic-session lifecycle (`broker_begin_topic_session` on every connection identity change; tabs restored from storage are `restored` and issue no topic read until activated through `broker_open_topic`). Components live in `src/components/broker/console/` and use only the console tokens in `console.css`. Nothing here replaces `BrokerPage` yet; the cutover is Plan 1f.

**Tech Stack:** React 19, TypeScript, Tailwind 4 (utility classes only where the console CSS does not apply), Vitest + Testing Library (jsdom), lucide-react icons.

**Spec:** `docs/superpowers/specs/2026-10-16-penguin-broker-console-redesign-design.md` (binding; §3, §3.1, §3.2, §4.1 load states, §4.2 open rule, §4.3/§4.6 consequence sentences, §5, §9) and `docs/broker/console-redesign-phase0-report.md`. Depends on Plans 1a and 1b.

## Phase 1 plan set

Phase 1 is too large for one plan. It is split into six plans; each one ends with working, tested software and is executed in order.

| Plan | File | Delivers |
|---|---|---|
| 1a | `2026-10-16-penguin-broker-console-phase1a.md` | Non-loading backend reads, Admin pool, settings, policy model, snapshot, summaries, existence/name commands, contracts |
| 1b | `2026-10-16-penguin-broker-console-phase1b.md` | Age-scoped stats, single write verb, session gate (Invariant 9 in Rust), open rule, workspace query, create topic, live Pulsar tests |
| 1c | `2026-10-16-penguin-broker-console-phase1c.md` (this file) | Console client, pure presentation libs, visual tokens, primitives, top bar status, workspace state v2 + session hook, shell, browser harness |
| 1d | `2026-10-16-penguin-broker-console-phase1d.md` | Topics home (KPI row, virtualised table, filters), Subscriptions ranking page, ⌘K |
| 1e | `2026-10-16-penguin-broker-console-phase1e.md` | Topic workspace: open confirm, Overview/Messages shell/Subscriptions/Producers/Config, charts, gone states |
| 1f | `2026-10-16-penguin-broker-console-phase1f.md` | Send drawer, Create Topic, Connections, cutover + retirement of old destinations/commands, browser and native verification, docs |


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

1. **A broker whose inactive-topic settings are unreadable** (secured cluster, 403) must never produce a confident deletion time: every consequence sentence switches to "may delete … (policy unknown)" wording, and a missing `maxInactiveSeconds` or `checkFrequencySeconds` drops the time range instead of inventing one. Pinned by `unknown_policy_and_missing_timing_never_invent_a_time_range` (Task 2).
2. **A snapshot that has gone stale because refreshes are failing** (offline laptop, VPN drop) must flip every row's load state to `unknown` once it is older than one `statsUpdateFrequencyInSecs`, so the open confirm and the Send drawer warning reappear. Pinned by `a_snapshot_older_than_one_stats_interval_makes_rows_unknown` (Task 3).
3. **A persisted workspace from the old five-destination UI** (`broker.workspace.v1`) must migrate its tabs, favourites and recents without carrying over any reason to read: every migrated tab is `restored`. Pinned by `v1_metadata_migrates_tabs_as_restored_name_only_tabs` (Task 7) and `restored_tabs_issue_no_topic_ipc_until_activated` (Task 8).
4. **Fast connection switching** (A → B → A while a `broker_begin_topic_session` or `broker_open_topic` is still in flight) must drop late responses so an open result for A's old session can never mark a tab opened under the new session. Pinned by `a_late_open_result_from_an_older_session_is_ignored` (Task 8).
5. **Keyboard-only use of the styled select** (it replaces native selects, spec §5 "retaining exact values and keyboard behaviour"): arrows, Home/End, type-ahead, Enter and Escape must work and exact option values containing `/`, spaces or `%` must round-trip unchanged. Pinned by `keyboard_selection_round_trips_exact_values` (Task 5).

## File Structure

| File | Status | Responsibility |
|---|---|---|
| `src/lib/broker-console-client.ts` | Create | Typed IPC wrappers that parse every Phase 1 DTO |
| `src/lib/broker-console/ipc-classes.ts` | Create | Command → load class (non-loading / loading / explicit) for recording tests |
| `src/test/console-fixtures.ts` | Create | Connection, capability, envelopes and default IPC handlers built from the Rust goldens |
| `src/lib/broker-console/inactive-policy-copy.ts` | Create | Open-confirm, create, Send-drawer, badge and gone sentences |
| `src/lib/broker-console/values.ts` | Create | Value states (`≈`, `≥` lower bound, `—`+reason, measured 0), ages, rates, load-state freshness |
| `src/lib/broker-console/status-indicators.ts` | Create | Admin / Binary / Produce indicator derivation |
| `src/components/broker/console/console.css` | Create | §5 tokens (dark, light, mascot mapping), density, layout primitives |
| `src/components/broker/console/primitives/*.tsx` | Create | `InfoTip`, `MetricValue`, `StateBadge`, `ConsoleSelect`, `ConsoleDrawer` |
| `src/components/broker/console/shell/*.tsx` | Create | `ConsoleTopBar`, `StatusIndicators`, `ConsoleNav`, `ConsoleShell`, `ConsoleWorkspaceTabs` (+ `ConsoleWorkspacePanel`), `OpenConfirmDialog` (Task 9, Ruling C19) |
| `src/lib/broker-validate.ts` | Create | Shared v1/v2 whitelist helpers (`object`, `text`, `boundedNumber`, `unique`) and the one tab cap `MAX_BROKER_TABS` (Ruling C7) |
| `src/lib/broker-console/workspace-state.ts` | Create | Persisted metadata v2, v1 migration, whitelist parser, debounced writer, reconcile against the connection list |
| `src/hooks/console-workspace-store.ts` | Create | `useConsoleWorkspaceStore`: read once, debounced writes, flush on pagehide / hidden / unmount (Ruling C17) |
| `src/lib/broker-console/per-key-queue.ts` | Create | Per-topic ordering of open/close (Ruling C18e) |
| `src/lib/broker-console/topic-session-refusals.ts` | Create | The one place Rust's topic-session refusal prefixes live (Ruling C18) |
| `src/hooks/useConsoleWorkspace.ts` | Create | Navigation, tabs, session lifecycle, §4.2 open flow |
| `src/components/broker/console/__tests__/*.test.tsx` (incl. `shell-wiring.test.tsx`, `escape-layering.test.tsx`), `src/lib/broker-console/__tests__/*.test.ts`, `src/hooks/__tests__/useConsoleWorkspace{,.lifecycle,.persistence}.test.tsx` | Create | Unit tests |

---
### Task 1: A parsing console client, IPC load classes and shared test fixtures

**Files:**
- Create: `src/lib/broker-console-client.ts`
- Create: `src/lib/broker-console/ipc-classes.ts`
- Create: `src/test/console-fixtures.ts`
- Create: `src/lib/__tests__/broker-console-client.test.ts`, `src/lib/broker-console/__tests__/ipc-classes.test.ts`

**Interfaces:**
- Consumes: TS contracts and parsers from Plans 1a/1b (`parseTopicSummaries`, `parseTopicExistence`, `parseTopicNames`, `parseOpenTopicResult`, `parseTopicWorkspace`, `parseCreateTopicResult`, `parseEffectiveInactivePolicy`, `parseObserveValue`); commands registered in `src-tauri/src/lib.rs`.
- Produces:
  - `export interface ConsoleTopicRef { tenant: string; namespace: string; topic: string; persistent: boolean }`
  - `getTopicSummaries(connectionId: string, tenant: string, namespace: string, includeNonPersistent: boolean, includeSnapshot = true): Promise<ResultEnvelope<TopicSummaries>>` — `includeSnapshot: false` skips the `broker-stats/topics` read (snapshot state `notRequested`; Ruling F1, used by 1d after a snapshot 401/403)
  - `findTopic(connectionId: string, ref: ConsoleTopicRef): Promise<ResultEnvelope<TopicExistence>>`
  - `listTopicNames(connectionId: string, tenant: string, namespace: string, includeNonPersistent: boolean): Promise<ResultEnvelope<TopicName[]>>`
  - `beginTopicSession(connectionId: string): Promise<string>`
  - `openTopic(connectionId: string, sessionId: string, ref: ConsoleTopicRef, confirmed: boolean): Promise<ResultEnvelope<OpenTopicResult>>`
  - `closeTopic(sessionId: string, fullName: string): Promise<void>`
  - `getTopicWorkspace(connectionId: string, sessionId: string, ref: ConsoleTopicRef, partitioned: boolean, request: WorkspaceRequest): Promise<ResultEnvelope<TopicWorkspace>>`
  - `getCreateTopicPolicy(connectionId: string, tenant: string, namespace: string): Promise<ResultEnvelope<ObserveValue<EffectiveInactivePolicy>>>`
  - `createTopic(connectionId: string, request: CreateTopicRequest): Promise<ResultEnvelope<CreateTopicResult>>`
  - `ipc-classes.ts`: `export type IpcLoadClass = "local" | "nonLoading" | "loading" | "explicitSend" | "explicitWrite"`; `export const BROKER_IPC_LOAD_CLASS: Readonly<Record<string, IpcLoadClass>>`; `export function ipcLoadClass(command: string): IpcLoadClass | "unclassified"`.
  - `console-fixtures.ts`: `NOW` (`Date.parse("2026-10-16T08:00:30Z")`), `CONNECTION: BrokerConnection` (id `c1`, `public/p1` default scope, writable, produce allowlist `public/p1`), `READ_ONLY_CONNECTION`, `SUMMARIES: TopicSummaries` (the Rust golden), `OBSERVED_WORKSPACE: TopicWorkspace` (golden), `OPEN_CONFIRM: OpenTopicResult` (golden), `V6B_POLICY: ObserveValue<EffectiveInactivePolicy>`, `envelope<T>(data: T, extra?: Partial<ResultEnvelope<T>>): ResultEnvelope<T>`, `type IpcHandlers = Record<string, (args: Record<string, unknown>) => unknown>`, `defaultHandlers(overrides?: IpcHandlers): IpcHandlers`.

- [ ] **Step 1: Write the fixtures module**

Create `src/test/console-fixtures.ts`:

```ts
// Shared Phase 1 console fixtures. Data comes from the Rust golden files so
// the UI tests render exactly what the backend serializes.
import {
  parseBrokerRuntimeSettings, parseOpenTopicResult, parseTopicSummaries, parseTopicWorkspace,
  type BrokerConnection, type CapabilitySnapshot, type EffectiveInactivePolicy, type ObserveValue,
  type OpenTopicResult, type ResultEnvelope, type TopicSummaries, type TopicWorkspace,
} from "@penguin/broker-contracts";
import summariesGolden from "../../src-tauri/tests/fixtures/broker/console-p1/topic-summaries.wire.json";
import workspaceGolden from "../../src-tauri/tests/fixtures/broker/console-p1/topic-workspace.wire.json";
import openGolden from "../../src-tauri/tests/fixtures/broker/console-p1/open-topic-results.wire.json";
import policyGolden from "../../src-tauri/tests/fixtures/broker/console-p1/effective-inactive-policy.wire.json";

export const NOW = Date.parse("2026-10-16T08:00:30Z");
export const SUMMARIES: TopicSummaries = parseTopicSummaries(structuredClone(summariesGolden));
// Both goldens are keyed by case (Plan 1b Task 8): workspace {observed, observedLowerBounds, gone,
// partitionsDeleted}; open {confirmRequired, confirmRequiredPartial, opened, notFound}.
export const OBSERVED_WORKSPACE: TopicWorkspace = parseTopicWorkspace(structuredClone(workspaceGolden.observed));
export const OPEN_CONFIRM: OpenTopicResult = parseOpenTopicResult(structuredClone(openGolden.confirmRequired));
export const V6B_POLICY: ObserveValue<EffectiveInactivePolicy> = {
  status: "known", freshness: "live", observedAt: "2026-10-16T08:00:00Z",
  value: structuredClone(policyGolden) as EffectiveInactivePolicy,
};

export const CAPABILITIES: CapabilitySnapshot = {
  probedAt: NOW - 60_000, brokerVersion: "4.2.4", clusters: ["standalone"],
  endpoints: {
    broker_version: { path: "/admin/v2/brokers/version", method: "GET", status: 200, ok: true, latencyMs: 4, reason: null },
    list_clusters: { path: "/admin/v2/clusters", method: "GET", status: 200, ok: true, latencyMs: 3, reason: null },
    binary_protocol: { path: "pulsar-binary", method: "CONNECT", status: null, ok: true, latencyMs: 12, reason: null },
  },
  canPeek: true, peekRequiresSubscription: true, peekOnPartitionedAllowed: false, batchFrameSeen: false,
  binaryProtocolReachable: true, webSocketEnabled: false, canProduce: false, canProduceProbed: false,
  canWrite: false, canWriteProbed: false, discoveryStatus: "healthy", hasMetrics: true, warnings: [], source: "pulsar-admin-rest",
  brokerSettings: {
    status: "known", freshness: "live", observedAt: "2026-10-16T07:59:30Z",
    // Parsed (Ruling F4), so this fixture fails loudly if it drifts from the
    // seven-key Rust shape instead of feeding the UI a shape Rust never sends.
    value: parseBrokerRuntimeSettings({
      statsUpdateFrequencySecs: 60, deleteInactiveTopicsEnabled: true, deleteInactiveTopicsMode: "delete_when_no_subscriptions",
      deleteInactiveTopicsFrequencySecs: 60, deleteInactiveTopicsMaxInactiveDurationSecs: 60, deleteInactivePartitionedTopicMetadataEnabled: false,
      topicLevelPoliciesEnabled: true,
    }),
  },
};

export const CONNECTION: BrokerConnection = {
  id: "c1", kind: "pulsar", environmentKind: "local", environmentFingerprint: "fp-1", configVersion: 1,
  name: "Local", color: "#4C8DFF", adminUrl: "http://localhost:8080", brokerUrl: "pulsar://localhost:6650",
  authType: "none", secretHandleId: null, produceSecretHandleId: null,
  produceNamespaceAllowlist: ["public/p1"], produceTopicAllowlist: [],
  defaultTenant: "public", defaultNamespace: "p1", readOnly: false, tlsVerify: true, tlsCaPath: null, timeoutMs: 5000,
  lastStatus: "ok", lastCheckedAt: NOW - 60_000, brokerVersion: "4.2.4", capabilities: CAPABILITIES, createdAt: 1, updatedAt: 1,
};

export const READ_ONLY_CONNECTION: BrokerConnection = { ...CONNECTION, id: "c2", name: "QAT", environmentKind: "qat", environmentFingerprint: "fp-2", readOnly: true };

export function envelope<T>(data: T, extra: Partial<ResultEnvelope<T>> = {}): ResultEnvelope<T> {
  return { data, source: "pulsar-admin-rest", observedAt: "2026-10-16T08:00:00+00:00", freshnessMs: 0, warnings: [], ...extra };
}

export type IpcHandlers = Record<string, (args: Record<string, unknown>) => unknown>;

export function defaultHandlers(overrides: IpcHandlers = {}): IpcHandlers {
  let session = 0;
  return {
    db_list_app_values: () => ({}),
    db_set_app_value: () => true,
    db_delete_app_value: () => true,
    broker_list_connections: () => [CONNECTION, READ_ONLY_CONNECTION],
    broker_test_connection: () => envelope(CAPABILITIES),
    broker_list_tenants: () => envelope([{ name: "public" }]),
    broker_list_namespaces: () => envelope([{ tenant: "public", name: "p1", full: "public/p1" }, { tenant: "public", name: "default", full: "public/default" }]),
    broker_get_topic_summaries: () => envelope(structuredClone(SUMMARIES)),
    broker_list_topic_names: () => envelope(SUMMARIES.rows.map((r) => ({ fullName: r.fullName, shortName: r.shortName, persistent: r.persistent, partitioned: r.partitioned }))),
    broker_find_topic: (args) => envelope({ fullName: `${args.persistent ? "persistent" : "non-persistent"}://${args.tenant}/${args.namespace}/${args.topic}`, exists: true, partitioned: false, partitionsListed: 0 }),
    broker_begin_topic_session: () => `session-${++session}`,
    broker_open_topic: (args) => envelope({ ...structuredClone(OPEN_CONFIRM), state: "opened", fullName: `persistent://${args.tenant}/${args.namespace}/${args.topic}`, loadState: "loaded" }),
    broker_close_topic: () => undefined,
    broker_get_topic_workspace: () => envelope(structuredClone(OBSERVED_WORKSPACE)),
    broker_get_create_topic_policy: () => envelope(structuredClone(V6B_POLICY)),
    broker_list_send_history: () => [],
    ...overrides,
  };
}
```

- [ ] **Step 2: Write the failing client and classification tests**

Create `src/lib/__tests__/broker-console-client.test.ts`:

```ts
import { beforeEach, describe, expect, it, vi } from "vitest";
import { OBSERVED_WORKSPACE, SUMMARIES, V6B_POLICY, envelope } from "@/test/console-fixtures";

const invokeMock = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...args: unknown[]) => invokeMock(...args) }));
const client = await import("../broker-console-client");

beforeEach(() => invokeMock.mockReset());

describe("broker-console-client", () => {
  it("sends the exact command names and camelCase arguments", async () => {
    invokeMock.mockResolvedValueOnce(envelope(SUMMARIES));
    await client.getTopicSummaries("c1", "public", "p1", true);
    expect(invokeMock).toHaveBeenLastCalledWith("broker_get_topic_summaries", { connectionId: "c1", tenant: "public", namespace: "p1", includeNonPersistent: true, includeSnapshot: true });
    invokeMock.mockResolvedValueOnce(envelope(SUMMARIES));
    await client.getTopicSummaries("c1", "public", "p1", true, false);
    expect(invokeMock).toHaveBeenLastCalledWith("broker_get_topic_summaries", { connectionId: "c1", tenant: "public", namespace: "p1", includeNonPersistent: true, includeSnapshot: false });
    invokeMock.mockResolvedValueOnce(envelope({ state: "notFound", fullName: "persistent://public/p1/x" }));
    await client.openTopic("c1", "s-1", { tenant: "public", namespace: "p1", topic: "x", persistent: true }, false);
    expect(invokeMock).toHaveBeenLastCalledWith("broker_open_topic", { connectionId: "c1", sessionId: "s-1", tenant: "public", namespace: "p1", topic: "x", persistent: true, confirmed: false });
    invokeMock.mockResolvedValueOnce(envelope(OBSERVED_WORKSPACE));
    const request = { ageScope: "measured" as const, internalStats: true, inactivePolicy: true, observe: {} };
    await client.getTopicWorkspace("c1", "s-1", { tenant: "public", namespace: "p1", topic: "x", persistent: true }, false, request);
    expect(invokeMock).toHaveBeenLastCalledWith("broker_get_topic_workspace", { connectionId: "c1", sessionId: "s-1", tenant: "public", namespace: "p1", topic: "x", persistent: true, partitioned: false, request });
    invokeMock.mockResolvedValueOnce(undefined);
    await client.closeTopic("s-1", "persistent://public/p1/x");
    expect(invokeMock).toHaveBeenLastCalledWith("broker_close_topic", { sessionId: "s-1", fullName: "persistent://public/p1/x" });
    invokeMock.mockResolvedValueOnce(envelope({ outcome: "created", fullName: "persistent://public/p1/new", partitioned: false, partitions: 0 }));
    await client.createTopic("c1", { tenant: "public", namespace: "p1", name: "new", persistent: true, partitions: 0 });
    expect(invokeMock).toHaveBeenLastCalledWith("broker_create_topic", { connectionId: "c1", request: { tenant: "public", namespace: "p1", name: "new", persistent: true, partitions: 0 } });
  });

  it("rejects a malformed DTO instead of rendering it", async () => {
    const broken = structuredClone(SUMMARIES);
    const idle = broken.rows.find((row) => row.loadState === "idle")!;
    idle.metrics = broken.rows.find((row) => row.metrics)!.metrics;
    invokeMock.mockResolvedValueOnce(envelope(broken));
    await expect(client.getTopicSummaries("c1", "public", "p1", true)).rejects.toThrow(/only loaded rows carry metrics/);
  });

  it("passes a failed envelope through without parsing absent data", async () => {
    invokeMock.mockResolvedValueOnce({ source: "pulsar-admin-rest", observedAt: "x", freshnessMs: 0, warnings: [], error: { code: "FORBIDDEN", message: "no", retryable: false } });
    const result = await client.getTopicSummaries("c1", "public", "p1", false);
    expect(result.data).toBeUndefined();
    expect(result.error?.code).toBe("FORBIDDEN");
  });

  it("validates the before-create policy observation", async () => {
    invokeMock.mockResolvedValueOnce(envelope(V6B_POLICY));
    expect((await client.getCreateTopicPolicy("c1", "public", "p1")).data).toEqual(V6B_POLICY);
    invokeMock.mockResolvedValueOnce(envelope({ ...V6B_POLICY, value: { ...V6B_POLICY.status === "known" ? V6B_POLICY.value : {}, ttl: 1 } }));
    await expect(client.getCreateTopicPolicy("c1", "public", "p1")).rejects.toThrow(/unknown field: ttl/);
  });
});
```

Create `src/lib/broker-console/__tests__/ipc-classes.test.ts`:

```ts
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BROKER_IPC_LOAD_CLASS, ipcLoadClass } from "../ipc-classes";

const libRs = fs.readFileSync(path.resolve(__dirname, "../../../../src-tauri/src/lib.rs"), "utf8");
const registered = [...libRs.matchAll(/broker::commands::(broker_[a-z_]+)/g)].map((m) => m[1]);

describe("IPC load classes", () => {
  it("classifies every registered broker command", () => {
    expect(registered.length).toBeGreaterThan(20);
    for (const command of registered) expect(ipcLoadClass(command), command).not.toBe("unclassified");
  });

  it("names exactly one loading read for Phase 1 consoles plus the legacy detail commands", () => {
    const loading = Object.entries(BROKER_IPC_LOAD_CLASS).filter(([, c]) => c === "loading").map(([name]) => name).sort();
    expect(loading).toEqual(["broker_get_overview", "broker_get_topic_detail", "broker_get_topic_detail_observe", "broker_get_topic_workspace"]);
  });
});
```

Run: `pnpm -F @penguin/broker-contracts build && pnpm test:ui -- src/lib/__tests__/broker-console-client.test.ts src/lib/broker-console/__tests__/ipc-classes.test.ts`
Expected: FAIL — `Failed to resolve import "../broker-console-client"` and `"../ipc-classes"`.

- [ ] **Step 3: Implement**

Create `src/lib/broker-console-client.ts`:

```ts
// Typed IPC for the Phase 1 console commands (Plans 1a/1b). Every DTO is
// parsed by the strict contract parser before a component sees it: a field
// the backend did not promise, or an idle row carrying metrics, is an error,
// never a rendered value (Invariant 6).
import { invoke } from "@tauri-apps/api/core";
import {
  parseCreateTopicResult, parseEffectiveInactivePolicy, parseObserveValue, parseOpenTopicResult,
  parseTopicExistence, parseTopicNames, parseTopicSummaries, parseTopicWorkspace,
  type CreateTopicRequest, type CreateTopicResult, type EffectiveInactivePolicy, type ObserveValue,
  type OpenTopicResult, type ResultEnvelope, type TopicExistence, type TopicName, type TopicSummaries,
  type TopicWorkspace, type WorkspaceRequest,
} from "@penguin/broker-contracts";

export interface ConsoleTopicRef { tenant: string; namespace: string; topic: string; persistent: boolean }

function parsed<T>(raw: ResultEnvelope<unknown>, parse: (value: unknown) => T): ResultEnvelope<T> {
  if (raw.data === undefined) return raw as ResultEnvelope<T>;
  return { ...raw, data: parse(raw.data) };
}

function parsePolicyObservation(value: unknown): ObserveValue<EffectiveInactivePolicy> {
  const observation = parseObserveValue<EffectiveInactivePolicy>(value);
  if (observation.status === "known") parseEffectiveInactivePolicy(observation.value);
  return observation;
}

/** `includeSnapshot: false` lists names only and issues no `broker-stats/topics`
 *  read (Ruling F1: a poller stops repeating a snapshot read that got 401/403). */
export async function getTopicSummaries(connectionId: string, tenant: string, namespace: string, includeNonPersistent: boolean, includeSnapshot = true): Promise<ResultEnvelope<TopicSummaries>> {
  return parsed(await invoke<ResultEnvelope<unknown>>("broker_get_topic_summaries", { connectionId, tenant, namespace, includeNonPersistent, includeSnapshot }), parseTopicSummaries);
}

export async function findTopic(connectionId: string, ref: ConsoleTopicRef): Promise<ResultEnvelope<TopicExistence>> {
  return parsed(await invoke<ResultEnvelope<unknown>>("broker_find_topic", { connectionId, ...ref }), parseTopicExistence);
}

export async function listTopicNames(connectionId: string, tenant: string, namespace: string, includeNonPersistent: boolean): Promise<ResultEnvelope<TopicName[]>> {
  return parsed(await invoke<ResultEnvelope<unknown>>("broker_list_topic_names", { connectionId, tenant, namespace, includeNonPersistent }), parseTopicNames);
}

export function beginTopicSession(connectionId: string): Promise<string> {
  return invoke<string>("broker_begin_topic_session", { connectionId });
}

export async function openTopic(connectionId: string, sessionId: string, ref: ConsoleTopicRef, confirmed: boolean): Promise<ResultEnvelope<OpenTopicResult>> {
  return parsed(await invoke<ResultEnvelope<unknown>>("broker_open_topic", { connectionId, sessionId, ...ref, confirmed }), parseOpenTopicResult);
}

export function closeTopic(sessionId: string, fullName: string): Promise<void> {
  return invoke<void>("broker_close_topic", { sessionId, fullName });
}

export async function getTopicWorkspace(connectionId: string, sessionId: string, ref: ConsoleTopicRef, partitioned: boolean, request: WorkspaceRequest): Promise<ResultEnvelope<TopicWorkspace>> {
  return parsed(await invoke<ResultEnvelope<unknown>>("broker_get_topic_workspace", { connectionId, sessionId, ...ref, partitioned, request }), parseTopicWorkspace);
}

export async function getCreateTopicPolicy(connectionId: string, tenant: string, namespace: string): Promise<ResultEnvelope<ObserveValue<EffectiveInactivePolicy>>> {
  return parsed(await invoke<ResultEnvelope<unknown>>("broker_get_create_topic_policy", { connectionId, tenant, namespace }), parsePolicyObservation);
}

export async function createTopic(connectionId: string, request: CreateTopicRequest): Promise<ResultEnvelope<CreateTopicResult>> {
  return parsed(await invoke<ResultEnvelope<unknown>>("broker_create_topic", { connectionId, request }), parseCreateTopicResult);
}
```

Create `src/lib/broker-console/ipc-classes.ts`:

```ts
// Which Broker IPC commands may load a topic on the broker (spec §6.1,
// Invariant 9, Phase 0 V6c). Recording-IPC tests assert that background
// paths never issue a `loading` command and that `loading` commands target
// only topics opened in this session. `explicitSend` / `explicitWrite` are
// user actions that load or create their target by design (spec §4.3, §4.6).
export type IpcLoadClass = "local" | "nonLoading" | "loading" | "explicitSend" | "explicitWrite";

export const BROKER_IPC_LOAD_CLASS: Readonly<Record<string, IpcLoadClass>> = {
  broker_list_connections: "local",
  broker_upsert_connection: "local",
  broker_delete_connection: "local",
  broker_test_connection: "nonLoading",
  broker_list_topics: "nonLoading",
  broker_list_non_persistent_topics: "nonLoading",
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
  broker_send_prepare: "explicitSend",
  broker_send_execute: "explicitSend",
  broker_cancel_send: "local",
  broker_list_send_history: "local",
  broker_preview_diagnostics: "local",
  broker_export_diagnostics: "local",
  // Legacy five-destination UI; unregistered by Plan 1f.
  broker_get_topic_detail: "loading",
  broker_get_topic_detail_observe: "loading",
  broker_get_overview: "loading",
};

export function ipcLoadClass(command: string): IpcLoadClass | "unclassified" {
  return Object.prototype.hasOwnProperty.call(BROKER_IPC_LOAD_CLASS, command) ? BROKER_IPC_LOAD_CLASS[command] : "unclassified";
}
```

- [ ] **Step 4: Run to verify pass**

Run: `pnpm test:ui -- src/lib/__tests__/broker-console-client.test.ts src/lib/broker-console/__tests__/ipc-classes.test.ts`
Expected: PASS (6 tests).

- [ ] **Step 5: Commit**

```bash
git add src/lib/broker-console-client.ts src/lib/broker-console/ipc-classes.ts src/test/console-fixtures.ts \
  src/lib/__tests__/broker-console-client.test.ts src/lib/broker-console/__tests__/ipc-classes.test.ts
git commit -m "feat(broker-ui): parsing console client and IPC load classes

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 2: Consequence sentences generated from the effective policy

**Files:**
- Create: `src/lib/broker-console/inactive-policy-copy.ts`
- Create: `src/lib/broker-console/__tests__/inactive-policy-copy.test.ts`

**Interfaces:**
- Consumes: `EffectiveInactivePolicy`, `ObserveValue`, `TopicLoadState` (contracts).
- Produces:
  - `formatDurationRange(lowSeconds: number, highSeconds: number): string` (`"about 1–2 min"`, `"about 30–60 s"`, `"about 2 h"`).
  - `gcWindow(policy: EffectiveInactivePolicy): string | null` — `maxInactiveSeconds … maxInactiveSeconds + checkFrequencySeconds`; `null` when either is unknown.
  - `openConfirmSentence(input: { loadState: TopicLoadState; policy: ObserveValue<EffectiveInactivePolicy>; partitioned: boolean }): string` — also covers the Ruling F5 confirm (a known non-deleting policy with `topicPolicyMayDiffer`): "…the namespace and broker policies do not delete it, but the topic's own policy may differ."
  - `type ConsequenceCopy = { sentence: string; tone: "amber" | "grey"; reason?: string } | null`; `createConsequence(policy: ObserveValue<EffectiveInactivePolicy> | null, partitions: number): ConsequenceCopy`.
  - `sendConsequence(input: { loadState: TopicLoadState | null; policy: ObserveValue<EffectiveInactivePolicy> | null; partitioned: boolean }): string | null` — under an unreadable policy it uses the open confirm's neutral wording, "The broker may delete this topic, and the message you send, if its inactive-topic policy deletes inactive topics (policy unknown)." (Ruling H2); a known non-deleting policy with `topicPolicyMayDiffer` gets the "…but the topic's own policy may differ." sentence (C3/F8).
  - `inactiveBadge(policy: ObserveValue<EffectiveInactivePolicy>, subscriptionCount: number | null, partitioned: boolean): { label: "Deleted when inactive"; detail: string } | null`.
  - `goneSentence(state: "gone" | "partitionsDeleted", deletedByInactivePolicy: boolean | null): string`.

- [ ] **Step 1: Write the failing tests**

Create `src/lib/broker-console/__tests__/inactive-policy-copy.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import type { EffectiveInactivePolicy, ObserveValue } from "@penguin/broker-contracts";
import { createConsequence, formatDurationRange, gcWindow, goneSentence, inactiveBadge, openConfirmSentence, sendConsequence } from "../inactive-policy-copy";

const base: EffectiveInactivePolicy = {
  deletes: true, mode: "delete_when_no_subscriptions", maxInactiveSeconds: 60, checkFrequencySeconds: 60,
  source: "broker", partitionedMetadataDeleted: false, topicPolicyMayDiffer: true,
};
const known = (overrides: Partial<EffectiveInactivePolicy> = {}): ObserveValue<EffectiveInactivePolicy> =>
  ({ status: "known", freshness: "live", observedAt: "2026-10-16T08:00:00Z", value: { ...base, ...overrides } });
const unknown: ObserveValue<EffectiveInactivePolicy> = { status: "forbidden", reason: "Namespace inactive-topic policy unreadable (Forbidden: denied)" };

describe("durations", () => {
  it("formats the GC window from max-inactive to max-inactive plus one check", () => {
    expect(formatDurationRange(60, 120)).toBe("about 1–2 min");
    expect(formatDurationRange(300, 360)).toBe("about 5–6 min");
    expect(formatDurationRange(30, 60)).toBe("about 30–60 s");
    expect(formatDurationRange(3600, 7200)).toBe("about 1–2 h");
    expect(gcWindow(base)).toBe("about 1–2 min");
  });
});

describe("open confirm (spec §4.2)", () => {
  it("reproduces the Phase 0 V6c sentence for the local default policy", () => {
    expect(openConfirmSentence({ loadState: "idle", policy: known(), partitioned: false })).toBe(
      "This topic is idle on the broker. Opening it loads it; if it has no subscriptions, the broker's inactive-topic policy then deletes it, with any messages it holds, at its next check (about 1–2 min).",
    );
  });

  it("words the condition from the mode and the time from a non-default max-inactive", () => {
    expect(openConfirmSentence({ loadState: "idle", policy: known({ mode: "delete_when_subscriptions_caught_up", maxInactiveSeconds: 300 }), partitioned: false })).toBe(
      "This topic is idle on the broker. Opening it loads it; if it has no subscriptions or all its subscriptions are caught up, the broker's inactive-topic policy then deletes it, with any messages it holds, at its next check (about 5–6 min).",
    );
  });

  it("starts with 'may be idle' for an unknown load state and says 'may delete' for an unknown policy", () => {
    expect(openConfirmSentence({ loadState: "unknown", policy: known(), partitioned: false })).toMatch(/^This topic may be idle on the broker\. /);
    expect(openConfirmSentence({ loadState: "idle", policy: unknown, partitioned: false })).toBe(
      "This topic is idle on the broker. Opening it loads it; the broker may then delete it, with any messages it holds, if its inactive-topic policy deletes inactive topics (policy unknown).",
    );
  });

  it("says the topic's own policy may differ when only the namespace/broker policy is known not to delete (Ruling F5)", () => {
    expect(openConfirmSentence({ loadState: "idle", policy: known({ deletes: false, source: "namespace" }), partitioned: false })).toBe(
      "This topic is idle on the broker. Opening it loads it; the namespace and broker policies do not delete it, but the topic's own policy may differ.",
    );
    expect(openConfirmSentence({ loadState: "unknown", policy: known({ deletes: false }), partitioned: true })).toBe(
      "This topic may be idle on the broker. Opening it loads it; the namespace and broker policies do not delete its partitions, but the topic's own policy may differ.",
    );
  });

  it("speaks about partitions and the kept name for a partitioned topic", () => {
    expect(openConfirmSentence({ loadState: "partial", policy: known(), partitioned: true })).toBe(
      "Some partitions of this topic are idle or missing on the broker. Opening it loads it; if it has no subscriptions, the broker's inactive-topic policy then deletes its partitions, with any messages they hold, at its next check (about 1–2 min); the name stays taken.",
    );
  });
});

describe("create dialog (spec §4.6)", () => {
  it("states the deletion consequence in one sentence", () => {
    expect(createConsequence(known(), 0)).toEqual({ sentence: "The broker deletes this topic about 1–2 min after it has no subscriptions and no producers.", tone: "amber" });
    expect(createConsequence(known(), 4)).toEqual({ sentence: "The broker deletes this topic's partitions about 1–2 min after they have no subscriptions and no producers; the name stays taken.", tone: "amber" });
    expect(createConsequence(known({ deletes: false }), 0)).toBeNull();
    expect(createConsequence(null, 0)).toBeNull();
  });

  it("says 'Inactive-topic policy unknown' with the reason behind the ⓘ", () => {
    expect(createConsequence(unknown, 0)).toEqual({ sentence: "Inactive-topic policy unknown", tone: "grey", reason: "Namespace inactive-topic policy unreadable (Forbidden: denied)" });
  });
});

describe("Send drawer (spec §4.3)", () => {
  it("warns for an idle or unknown target and stays silent for a loaded one", () => {
    expect(sendConsequence({ loadState: "idle", policy: known(), partitioned: false })).toBe(
      "The broker deletes this topic, and the message you send, about 1–2 min after it has no subscriptions and no producers.",
    );
    expect(sendConsequence({ loadState: null, policy: known(), partitioned: false })).not.toBeNull();
    expect(sendConsequence({ loadState: "loaded", policy: known(), partitioned: false })).toBeNull();
    expect(sendConsequence({ loadState: "idle", policy: known({ deletes: false }), partitioned: false })).toBeNull();
    expect(sendConsequence({ loadState: "unknown", policy: unknown, partitioned: false })).toBe(
      "The broker may delete this topic, and the message you send, if its inactive-topic policy deletes inactive topics (policy unknown).",
    );
  });
});

describe("unknown_policy_and_missing_timing_never_invent_a_time_range", () => {
  it("drops the time range when either timing input is unknown", () => {
    const noTiming = known({ maxInactiveSeconds: null });
    expect(gcWindow(noTiming.status === "known" ? noTiming.value : base)).toBeNull();
    expect(openConfirmSentence({ loadState: "idle", policy: noTiming, partitioned: false })).toBe(
      "This topic is idle on the broker. Opening it loads it; if it has no subscriptions, the broker's inactive-topic policy then deletes it, with any messages it holds, at its next check.",
    );
    expect(createConsequence(known({ checkFrequencySeconds: null }), 0)?.sentence).toBe("The broker deletes this topic after it has no subscriptions and no producers.");
    for (const text of [openConfirmSentence({ loadState: "idle", policy: unknown, partitioned: false }), sendConsequence({ loadState: "idle", policy: unknown, partitioned: false })]) {
      expect(text).not.toMatch(/\d/);
    }
  });
});

describe("badge and gone pages (spec §4.2)", () => {
  it("shows 'Deleted when inactive' only for a deleting policy with no subscriptions", () => {
    expect(inactiveBadge(known(), 0, false)).toEqual({ label: "Deleted when inactive", detail: "The broker deletes this topic about 1–2 min after it has no subscriptions and no producers." });
    expect(inactiveBadge(known(), 2, false)).toBeNull();
    expect(inactiveBadge(known(), null, false)).toBeNull();
    expect(inactiveBadge(unknown, 0, false)).toBeNull();
  });

  it("attributes a disappearance to the policy only when the policy deletes", () => {
    expect(goneSentence("gone", true)).toBe("Deleted by the broker's inactive-topic policy.");
    expect(goneSentence("gone", null)).toBe("This topic no longer exists on the broker.");
    expect(goneSentence("partitionsDeleted", true)).toBe("Partitions deleted by the broker's inactive-topic policy; the name stays taken.");
    expect(goneSentence("partitionsDeleted", false)).toBe("This topic's partitions no longer exist; only its partitioned metadata remains.");
  });
});
```

Run: `pnpm test:ui -- src/lib/broker-console/__tests__/inactive-policy-copy.test.ts`
Expected: FAIL — cannot resolve `../inactive-policy-copy`.

- [ ] **Step 2: Implement**

Create `src/lib/broker-console/inactive-policy-copy.ts`:

```ts
// One-sentence consequences generated from the effective inactive-topic
// policy (spec §4.2, §4.3, §4.6; Phase 0 V6b/V6c). A time range is shown only
// when both `maxInactiveSeconds` and the broker check frequency are known;
// an unreadable policy is always worded as "may delete … (policy unknown)".
import type { EffectiveInactivePolicy, InactiveTopicDeleteMode, ObserveValue, TopicLoadState } from "@penguin/broker-contracts";

function scaled(lowSeconds: number, highSeconds: number, unitSeconds: number, unit: string): string {
  const low = Math.max(1, Math.round(lowSeconds / unitSeconds));
  const high = Math.max(low, Math.round(highSeconds / unitSeconds));
  return low === high ? `about ${high} ${unit}` : `about ${low}–${high} ${unit}`;
}

export function formatDurationRange(lowSeconds: number, highSeconds: number): string {
  if (highSeconds < 120) return lowSeconds === highSeconds ? `about ${highSeconds} s` : `about ${lowSeconds}–${highSeconds} s`;
  if (highSeconds < 7200) return scaled(lowSeconds, highSeconds, 60, "min");
  return scaled(lowSeconds, highSeconds, 3600, "h");
}

export function gcWindow(policy: EffectiveInactivePolicy): string | null {
  if (policy.maxInactiveSeconds === null || policy.checkFrequencySeconds === null) return null;
  return formatDurationRange(policy.maxInactiveSeconds, policy.maxInactiveSeconds + policy.checkFrequencySeconds);
}

function knownPolicy(policy: ObserveValue<EffectiveInactivePolicy> | null | undefined): EffectiveInactivePolicy | null {
  return policy && policy.status === "known" ? policy.value : null;
}

function openCondition(mode: InactiveTopicDeleteMode | null): string {
  if (mode === "delete_when_subscriptions_caught_up") return "if it has no subscriptions or all its subscriptions are caught up";
  if (mode === "delete_when_no_subscriptions") return "if it has no subscriptions";
  return "once it is inactive";
}

export function openConfirmSentence(input: { loadState: TopicLoadState; policy: ObserveValue<EffectiveInactivePolicy>; partitioned: boolean }): string {
  const lead = input.loadState === "unknown" ? "This topic may be idle on the broker."
    : input.loadState === "partial" ? "Some partitions of this topic are idle or missing on the broker."
    : "This topic is idle on the broker.";
  const what = input.partitioned ? "its partitions, with any messages they hold" : "it, with any messages it holds";
  const policy = knownPolicy(input.policy);
  if (!policy) return `${lead} Opening it loads it; the broker may then delete ${what}, if its inactive-topic policy deletes inactive topics (policy unknown).`;
  // Ruling F5: the confirm also appears for a non-deleting namespace/broker
  // policy when a topic-level policy (unread before open) may override it.
  if (!policy.deletes) return `${lead} Opening it loads it; the namespace and broker policies do not delete ${input.partitioned ? "its partitions" : "it"}, but the topic's own policy may differ.`;
  const window = gcWindow(policy);
  const when = window ? ` at its next check (${window})` : " at its next check";
  const name = input.partitioned && policy.partitionedMetadataDeleted !== true ? "; the name stays taken" : "";
  return `${lead} Opening it loads it; ${openCondition(policy.mode)}, the broker's inactive-topic policy then deletes ${what}${when}${name}.`;
}

export type ConsequenceCopy = { sentence: string; tone: "amber" | "grey"; reason?: string } | null;

function afterCondition(mode: InactiveTopicDeleteMode | null, plural: boolean): string {
  const subject = plural ? "they have" : "it has";
  return mode === "delete_when_subscriptions_caught_up"
    ? `${subject} no producers and no subscriptions, or only caught-up subscriptions`
    : `${subject} no subscriptions and no producers`;
}

export function createConsequence(policy: ObserveValue<EffectiveInactivePolicy> | null, partitions: number): ConsequenceCopy {
  if (!policy) return null;
  if (policy.status !== "known") return { sentence: "Inactive-topic policy unknown", tone: "grey", reason: policy.reason };
  const value = policy.value;
  if (!value.deletes) return null;
  const window = gcWindow(value);
  const timing = window ? ` ${window}` : "";
  if (partitions > 0) {
    const name = value.partitionedMetadataDeleted === true ? "the name is released" : "the name stays taken";
    return { sentence: `The broker deletes this topic's partitions${timing} after ${afterCondition(value.mode, true)}; ${name}.`, tone: "amber" };
  }
  return { sentence: `The broker deletes this topic${timing} after ${afterCondition(value.mode, false)}.`, tone: "amber" };
}

export function sendConsequence(input: { loadState: TopicLoadState | null; policy: ObserveValue<EffectiveInactivePolicy> | null; partitioned: boolean }): string | null {
  const idleLike = input.loadState === null || input.loadState === "idle" || input.loadState === "partial" || input.loadState === "unknown";
  if (!idleLike) return null;
  const subject = input.partitioned ? "this topic's partitions, and the message you send," : "this topic, and the message you send,";
  const policy = knownPolicy(input.policy);
  // Ruling H2: an unread policy names no condition, as the open confirm does.
  if (!policy) return `The broker may delete ${subject} if its inactive-topic policy deletes inactive topics (policy unknown).`;
  if (!policy.deletes) return null;
  const window = gcWindow(policy);
  return `The broker deletes ${subject}${window ? ` ${window}` : ""} after ${afterCondition(policy.mode, input.partitioned)}.`;
}

export function inactiveBadge(policy: ObserveValue<EffectiveInactivePolicy>, subscriptionCount: number | null, partitioned: boolean): { label: "Deleted when inactive"; detail: string } | null {
  if (subscriptionCount !== 0) return null;
  const consequence = createConsequence(policy, partitioned ? 1 : 0);
  if (!consequence || consequence.tone !== "amber") return null;
  return { label: "Deleted when inactive", detail: consequence.sentence };
}

export function goneSentence(state: "gone" | "partitionsDeleted", deletedByInactivePolicy: boolean | null): string {
  if (state === "gone") return deletedByInactivePolicy ? "Deleted by the broker's inactive-topic policy." : "This topic no longer exists on the broker.";
  return deletedByInactivePolicy
    ? "Partitions deleted by the broker's inactive-topic policy; the name stays taken."
    : "This topic's partitions no longer exist; only its partitioned metadata remains.";
}
```

- [ ] **Step 3: Run to verify pass**

Run: `pnpm test:ui -- src/lib/broker-console/__tests__/inactive-policy-copy.test.ts`
Expected: PASS (11 tests).

- [ ] **Step 4: Commit**

```bash
git add src/lib/broker-console/inactive-policy-copy.ts src/lib/broker-console/__tests__/inactive-policy-copy.test.ts
git commit -m "feat(broker-ui): consequence sentences generated from the effective inactive-topic policy

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 3: Value states, ages, rate windows and load-state freshness

**Files:**
- Create: `src/lib/broker-console/values.ts`
- Create: `src/lib/broker-console/__tests__/values.test.ts`

**Interfaces:**
- Consumes: `SnapshotStatus`, `StatsFrequency`, `SubscriptionBacklogAge`, `TopicLoadState`, `TopicSummaryRow` (contracts).
- Produces:
  - `type DisplayValue = { kind: "measured"; text: string; approximate: boolean } | { kind: "lowerBound"; text: string; approximate: boolean } | { kind: "unavailable"; reason: string }` — `lowerBound` added by Ledger G2.
  - `lowerBoundValue(value: DisplayValue): DisplayValue` — a measured value becomes `kind: "lowerBound"` with `approximate: false` (`≥` already says "at least", so never also `≈`; C13); an unavailable value stays unavailable. Every partial-coverage value in 1d/1e goes through it.
  - `valuePrefix(value: DisplayValue): "" | "≈ " | "≥ "` — the marker `MetricValue` renders; a lower bound whose text is already a comparison (`<0.1`) gets none, so it renders `<0.1`, never `≥ <0.1` (Ruling H1).
  - `backlogValue(value: number | null | undefined, reason?: string): DisplayValue` — `0` → `"0"` exact; `> 0` → approximate (`≈`); `null` → unavailable.
  - `countValue`, `rateValue(value: number | null | undefined, reason?: string): DisplayValue`; `bytesValue(decimal: string | null | undefined, reason?: string): DisplayValue`.
  - `formatDuration(ms: number): string`; `backlogAgeValue(age: SubscriptionBacklogAge | undefined): DisplayValue`.
  - `CLOCK_SKEW_REASON`, `BACKLOG_INFO`, `NOT_MEASURED_REASON` string constants.
  - `rateWindowLabel(frequency: StatsFrequency): string` (`"60 s avg"`, `"60 s avg (assumed)"`).
  - `snapshotAgeMs(snapshot: SnapshotStatus, nowMs: number): number | null`; `effectiveLoadState(row: TopicSummaryRow, snapshot: SnapshotStatus, frequency: StatsFrequency, nowMs: number): TopicLoadState`; `carriesMetrics(state: TopicLoadState): boolean`.

- [ ] **Step 1: Write the failing tests**

Create `src/lib/broker-console/__tests__/values.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { SUMMARIES } from "@/test/console-fixtures";
import {
  BACKLOG_INFO, CLOCK_SKEW_REASON, backlogAgeValue, backlogValue, bytesValue, carriesMetrics, countValue,
  effectiveLoadState, formatDuration, rateValue, rateWindowLabel, snapshotAgeMs,
} from "../values";

describe("value states (spec §3.2, Invariant 6)", () => {
  it("renders a broker 0 as 0, a non-zero backlog with ≈, and unknown as unavailable", () => {
    expect(backlogValue(0)).toEqual({ kind: "measured", text: "0", approximate: false });
    expect(backlogValue(1400)).toEqual({ kind: "measured", text: "1,400", approximate: true });
    expect(backlogValue(null, "omitted")).toEqual({ kind: "unavailable", reason: "omitted" });
    expect(countValue(0)).toEqual({ kind: "measured", text: "0", approximate: false });
    expect(rateValue(2.25)).toEqual({ kind: "measured", text: "2.3", approximate: false });
    expect(rateValue(undefined).kind).toBe("unavailable");
    expect(BACKLOG_INFO).toMatch(/entries, not messages/);
  });

  it("formats 64-bit byte sizes without losing their magnitude", () => {
    expect(bytesValue("0")).toEqual({ kind: "measured", text: "0 B", approximate: false });
    expect(bytesValue("4096")).toEqual({ kind: "measured", text: "4.0 KiB", approximate: false });
    expect(bytesValue("18446744073709551615")).toEqual({ kind: "measured", text: "15.9 EiB", approximate: false });
    expect(bytesValue(null).kind).toBe("unavailable");
  });
});

describe("backlog ages (spec §6.1)", () => {
  it("never renders no-backlog, not-measured or clock skew as a zero age", () => {
    expect(formatDuration(500)).toBe("<1 s");
    expect(formatDuration(45_000)).toBe("45 s");
    expect(formatDuration(3 * 60_000)).toBe("3 min");
    expect(formatDuration(2 * 3_600_000 + 5 * 60_000)).toBe("2 h 5 min");
    expect(backlogAgeValue({ state: "measured", ageMs: 86_305, earliestPublishMs: 1 })).toEqual({ kind: "measured", text: "1 min", approximate: false });
    expect(backlogAgeValue({ state: "noBacklog" })).toEqual({ kind: "unavailable", reason: "No backlog" });
    expect(backlogAgeValue({ state: "notMeasured" })).toEqual({ kind: "unavailable", reason: "Not measured" });
    expect(backlogAgeValue({ state: "clockSkew", earliestPublishMs: 9 })).toEqual({ kind: "unavailable", reason: CLOCK_SKEW_REASON });
    expect(backlogAgeValue(undefined)).toEqual({ kind: "unavailable", reason: "Not measured" });
  });
});

describe("rates (spec §6.1, Phase 0 V1b)", () => {
  it("labels the broker's averaging window and flags an assumed one", () => {
    expect(rateWindowLabel({ seconds: 60, assumed: false })).toBe("60 s avg");
    expect(rateWindowLabel({ seconds: 60, assumed: true })).toBe("60 s avg (assumed)");
  });
});

describe("a_snapshot_older_than_one_stats_interval_makes_rows_unknown", () => {
  const observedAt = Date.parse("2026-10-16T08:00:00+00:00");
  const loaded = SUMMARIES.rows.find((row) => row.loadState === "loaded")!;
  const deleted = SUMMARIES.rows.find((row) => row.loadState === "partitionsDeleted")!;
  const frequency = { seconds: 60, assumed: false };

  it("keeps the row's state within one interval and degrades to unknown after it", () => {
    expect(snapshotAgeMs(SUMMARIES.snapshot, observedAt + 30_000)).toBe(30_000);
    expect(effectiveLoadState(loaded, SUMMARIES.snapshot, frequency, observedAt + 59_000)).toBe("loaded");
    expect(effectiveLoadState(loaded, SUMMARIES.snapshot, frequency, observedAt + 61_000)).toBe("unknown");
    expect(effectiveLoadState(deleted, SUMMARIES.snapshot, frequency, observedAt + 600_000)).toBe("partitionsDeleted");
    expect(effectiveLoadState(loaded, { state: "unavailable", status: "forbidden", code: "FORBIDDEN", reason: "x" }, frequency, observedAt)).toBe("unknown");
    expect(effectiveLoadState(loaded, { state: "notRequested", reason: "x" }, frequency, observedAt)).toBe("unknown");
    expect(carriesMetrics("loaded") && carriesMetrics("partial") && !carriesMetrics("idle") && !carriesMetrics("unknown")).toBe(true);
  });
});
```

Run: `pnpm test:ui -- src/lib/broker-console/__tests__/values.test.ts`
Expected: FAIL — cannot resolve `../values`.

- [ ] **Step 2: Implement**

Create `src/lib/broker-console/values.ts`:

```ts
// Display rules for every number the console shows (spec §3.2, §6.1;
// Invariant 6). A broker-reported 0 renders "0"; a non-zero backlog renders
// with ≈ (the broker's msgBacklog is an estimate that counts entries); an
// unknown renders "—" plus a reason behind an ⓘ. Nothing here returns 0 for
// a missing value.
import type { SnapshotStatus, StatsFrequency, SubscriptionBacklogAge, TopicLoadState, TopicSummaryRow } from "@penguin/broker-contracts";

export type DisplayValue =
  | { kind: "measured"; text: string; approximate: boolean }
  | { kind: "unavailable"; reason: string };

export const BACKLOG_INFO = "The broker's msgBacklog. It counts entries, not messages, for batched topics.";
export const CLOCK_SKEW_REASON = "Clock skew: the oldest backlog message's publish time is later than this computer's clock";
export const NOT_MEASURED_REASON = "Not measured";

const integer = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const oneDecimal = new Intl.NumberFormat("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 1 });

const measured = (text: string, approximate = false): DisplayValue => ({ kind: "measured", text, approximate });
const unavailable = (reason: string): DisplayValue => ({ kind: "unavailable", reason });

export function backlogValue(value: number | null | undefined, reason = "Unknown"): DisplayValue {
  if (value === null || value === undefined) return unavailable(reason);
  return value === 0 ? measured("0") : measured(integer.format(value), true);
}

export function countValue(value: number | null | undefined, reason = "Unknown"): DisplayValue {
  return value === null || value === undefined ? unavailable(reason) : measured(integer.format(value));
}

export function rateValue(value: number | null | undefined, reason = "Unknown"): DisplayValue {
  return value === null || value === undefined ? unavailable(reason) : measured(value === 0 ? "0" : oneDecimal.format(value));
}

const BYTE_UNITS = ["B", "KiB", "MiB", "GiB", "TiB", "PiB", "EiB"] as const;

export function bytesValue(decimal: string | null | undefined, reason = "Unknown"): DisplayValue {
  if (decimal === null || decimal === undefined || !/^\d+$/.test(decimal)) return unavailable(reason);
  const bytes = BigInt(decimal);
  let unit = 0;
  let divisor = 1n;
  while (unit < BYTE_UNITS.length - 1 && bytes >= divisor * 1024n) { divisor *= 1024n; unit += 1; }
  if (unit === 0) return measured(`${bytes} B`);
  const tenths = Number((bytes * 10n) / divisor) / 10;
  return measured(`${tenths.toFixed(1)} ${BYTE_UNITS[unit]}`);
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return "<1 s";
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`;
  const days = Math.floor(hours / 24);
  return hours % 24 ? `${days} d ${hours % 24} h` : `${days} d`;
}

export function backlogAgeValue(age: SubscriptionBacklogAge | undefined): DisplayValue {
  if (!age) return unavailable(NOT_MEASURED_REASON);
  switch (age.state) {
    case "measured": return measured(formatDuration(age.ageMs));
    case "noBacklog": return unavailable("No backlog");
    case "clockSkew": return unavailable(CLOCK_SKEW_REASON);
    case "notMeasured": return unavailable(NOT_MEASURED_REASON);
    default: return unavailable("Unknown");
  }
}

export function rateWindowLabel(frequency: StatsFrequency): string {
  return `${frequency.seconds} s avg${frequency.assumed ? " (assumed)" : ""}`;
}

export function snapshotAgeMs(snapshot: SnapshotStatus, nowMs: number): number | null {
  if (snapshot.state !== "available") return null;
  const at = Date.parse(snapshot.observedAt);
  return Number.isFinite(at) ? Math.max(0, nowMs - at) : null;
}

/** Spec §4.1: loaded only within one `statsUpdateFrequencyInSecs` of the
 *  snapshot; an older snapshot (or none) makes the state unknown, which
 *  counts as idle for every Invariant 9 decision. */
export function effectiveLoadState(row: TopicSummaryRow, snapshot: SnapshotStatus, frequency: StatsFrequency, nowMs: number): TopicLoadState {
  if (row.loadState === "partitionsDeleted" || row.loadState === "unknown") return row.loadState;
  const age = snapshotAgeMs(snapshot, nowMs);
  if (age === null || age > frequency.seconds * 1000) return "unknown";
  return row.loadState;
}

export function carriesMetrics(state: TopicLoadState): boolean {
  return state === "loaded" || state === "partial";
}
```

- [ ] **Step 3: Run to verify pass**

Run: `pnpm test:ui -- src/lib/broker-console/__tests__/values.test.ts`
Expected: PASS (5 tests).

- [ ] **Step 4: Commit**

```bash
git add src/lib/broker-console/values.ts src/lib/broker-console/__tests__/values.test.ts
git commit -m "feat(broker-ui): value states, backlog ages, rate windows and load-state freshness

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 4: §5 visual tokens with measured contrast

**Files:**
- Create: `src/components/broker/console/console.css`
- Create: `src/components/broker/console/__tests__/console-tokens.test.ts`

**Interfaces:**
- Consumes: the Penguin theme attribute `data-theme` (`dark` default; `light`, `penguin`, `duck`, `cat`, `black-cat`, `hamster`, `rabbit` are light themes per `src/index.css`).
- Produces: CSS custom properties on `.broker-console`: `--bc-bg`, `--bc-panel`, `--bc-raised`, `--bc-line`, `--bc-text`, `--bc-muted`, `--bc-brand`, `--bc-on-brand`, `--bc-selected`, `--bc-green`, `--bc-red`, `--bc-amber`, `--bc-grey`, `--bc-ramp-0…4`, `--bc-row` (36px; 44px with `data-density="comfortable"`), `--bc-topbar` (48px), `--bc-nav` (176px; 56px under 1100px), `--bc-gutter`, `--bc-card-pad`, `--bc-font`, `--bc-mono`; base classes `.bc-num`, `.bc-mono`, `.bc-section-label`, `.bc-badge[data-tone]`, `.bc-button[data-variant]`, `.bc-unavailable`, `.bc-infotip*`, `.bc-select*`, `.bc-drawer*`, `.bc-topbar*`, `.bc-nav*`, `.bc-shell*`, `.bc-popover`. Later plans append page sections to this file.

- [ ] **Step 1: Write the failing contrast test**

Create `src/components/broker/console/__tests__/console-tokens.test.ts`:

```ts
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const css = fs.readFileSync(path.resolve(__dirname, "../console.css"), "utf8");

function block(marker: string): Record<string, string> {
  const start = css.indexOf(marker);
  expect(start, `missing ${marker}`).toBeGreaterThanOrEqual(0);
  const body = css.slice(css.indexOf("{", start) + 1, css.indexOf("}", start));
  return Object.fromEntries([...body.matchAll(/(--bc-[a-z0-9-]+):\s*(#[0-9A-Fa-f]{6})/g)].map((m) => [m[1], m[2]]));
}

function luminance(hex: string): number {
  const channel = (offset: number) => {
    const value = parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const PAIRS: [string, string][] = [
  ["--bc-text", "--bc-bg"], ["--bc-text", "--bc-panel"], ["--bc-text", "--bc-raised"], ["--bc-text", "--bc-selected"],
  ["--bc-muted", "--bc-bg"], ["--bc-muted", "--bc-panel"], ["--bc-brand", "--bc-bg"], ["--bc-brand", "--bc-panel"],
  ["--bc-on-brand", "--bc-brand"], ["--bc-amber", "--bc-bg"], ["--bc-amber", "--bc-panel"], ["--bc-red", "--bc-bg"],
  ["--bc-red", "--bc-panel"], ["--bc-green", "--bc-bg"], ["--bc-green", "--bc-panel"],
];

describe("console tokens (spec §5)", () => {
  const dark = block(".broker-console {");
  const light = block(':is([data-theme="light"]');

  it("uses the spec's dark values and one brand hue in both themes", () => {
    expect(dark).toMatchObject({ "--bc-bg": "#15191F", "--bc-panel": "#1C222B", "--bc-raised": "#212833", "--bc-line": "#303946", "--bc-text": "#E6EDF3", "--bc-muted": "#8B97A6", "--bc-brand": "#4C8DFF" });
    const hue = (hex: string) => {
      const [r, g, b] = [1, 3, 5].map((o) => parseInt(hex.slice(o, o + 2), 16) / 255);
      const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
      const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
      return (h * 60 + 360) % 360;
    };
    expect(Math.abs(hue(dark["--bc-brand"]) - hue(light["--bc-brand"]))).toBeLessThan(6);
  });

  it.each([["dark", dark], ["light", light]] as const)("meets 4.5:1 for every text role in the %s palette", (_name, palette) => {
    for (const [fg, bg] of PAIRS) {
      expect(contrast(palette[fg], palette[bg]), `${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("maps every light Penguin theme to the light roles and sets the spec density", () => {
    for (const theme of ["light", "penguin", "duck", "cat", "black-cat", "hamster", "rabbit"]) expect(css).toContain(`[data-theme="${theme}"]`);
    // Mascot themes must not override a measured role with an unmeasured mix.
    expect(css).not.toMatch(/color-mix/);
    expect(css).toMatch(/--bc-row:\s*36px/);
    expect(css).toMatch(/data-density="comfortable"\][^{]*\{[^}]*--bc-row:\s*44px/);
    expect(css).toMatch(/--bc-topbar:\s*48px/);
    expect(css).toMatch(/--bc-nav:\s*176px/);
    expect(css).toMatch(/font-variant-numeric:\s*tabular-nums/);
  });
});
```

Run: `pnpm test:ui -- src/components/broker/console/__tests__/console-tokens.test.ts`
Expected: FAIL — `ENOENT … console.css`.

- [ ] **Step 2: Write the stylesheet**

Create `src/components/broker/console/console.css`:

```css
/* Broker console visual system (spec §5). Dark is the base palette; every
 * light Penguin theme maps into the same roles. One brand hue (#4C8DFF
 * family) in both palettes; blue is only for actions and selection. */
.broker-console {
  --bc-bg: #15191F; --bc-panel: #1C222B; --bc-raised: #212833; --bc-line: #303946;
  --bc-text: #E6EDF3; --bc-muted: #8B97A6; --bc-brand: #4C8DFF; --bc-on-brand: #0B1220; --bc-selected: #1D2F4D;
  --bc-green: #3FB950; --bc-red: #F85149; --bc-amber: #D29922; --bc-grey: #8B97A6;
  --bc-ramp-0: #1C222B; --bc-ramp-1: #1B2B45; --bc-ramp-2: #1E3A66; --bc-ramp-3: #255091; --bc-ramp-4: #3270D0;
  --bc-row: 36px; --bc-topbar: 48px; --bc-nav: 176px; --bc-gutter: 20px; --bc-card-pad: 12px;
  --bc-font: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  --bc-mono: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace;
  display: flex; flex: 1; flex-direction: column; min-width: 0; min-height: 0; overflow: hidden;
  background: var(--bc-bg); color: var(--bc-text); font: 13px/1.45 var(--bc-font);
  border: 1px solid var(--bc-line); border-radius: 10px;
}
:is([data-theme="light"], [data-theme="penguin"], [data-theme="duck"], [data-theme="cat"], [data-theme="black-cat"], [data-theme="hamster"], [data-theme="rabbit"]) .broker-console {
  --bc-bg: #F6F8FA; --bc-panel: #FFFFFF; --bc-raised: #F0F3F6; --bc-line: #D0D7DE;
  --bc-text: #1F2328; --bc-muted: #59636E; --bc-brand: #255FD6; --bc-on-brand: #FFFFFF; --bc-selected: #DCE8FF;
  --bc-green: #1A7F37; --bc-red: #CF222E; --bc-amber: #8A5A00; --bc-grey: #59636E;
  --bc-ramp-0: #FFFFFF; --bc-ramp-1: #E3ECFD; --bc-ramp-2: #C3D6FA; --bc-ramp-3: #8EB2F4; --bc-ramp-4: #4C82E8;
}
/* Mascot themes use exactly the measured light roles: no per-theme surface
 * mix, so every inherited palette is covered by the 4.5:1 test below (review M7). */
.broker-console[data-density="comfortable"] { --bc-row: 44px; }
.broker-console *:focus-visible { outline: 2px solid var(--bc-brand); outline-offset: 2px; }
.broker-console button { cursor: pointer; color: inherit; }
.broker-console button:disabled { cursor: default; opacity: .55; }

.bc-num { font-variant-numeric: tabular-nums; white-space: nowrap; }
.bc-mono { font-family: var(--bc-mono); }
.bc-section-label { font-size: 11px; font-weight: 600; letter-spacing: .05em; text-transform: uppercase; color: var(--bc-muted); }
.bc-unavailable { color: var(--bc-muted); display: inline-flex; align-items: center; gap: 2px; }
.bc-button { display: inline-flex; align-items: center; gap: 6px; height: 30px; padding: 0 12px; border-radius: 6px; border: 1px solid var(--bc-line); background: var(--bc-raised); font-size: 13px; }
.bc-button[data-variant="primary"] { background: var(--bc-brand); border-color: var(--bc-brand); color: var(--bc-on-brand); font-weight: 600; }
.bc-button[data-variant="ghost"] { background: transparent; border-color: transparent; }

.bc-badge { display: inline-flex; align-items: center; gap: 4px; height: 20px; padding: 0 6px; border-radius: 4px; font-size: 11px; font-weight: 600; border: 1px solid currentColor; white-space: nowrap; }
.bc-badge[data-tone="green"] { color: var(--bc-green); }
.bc-badge[data-tone="red"] { color: var(--bc-red); }
.bc-badge[data-tone="amber"] { color: var(--bc-amber); }
.bc-badge[data-tone="grey"] { color: var(--bc-grey); }
.bc-badge[data-tone="blue"] { color: var(--bc-brand); }

.bc-infotip { position: relative; display: inline-flex; }
.bc-infotip-trigger { width: 16px; height: 16px; border-radius: 50%; font-size: 11px; line-height: 1; color: var(--bc-muted); background: transparent; border: 0; }
.bc-infotip-panel, .bc-popover { position: absolute; z-index: 40; top: calc(100% + 4px); left: 0; min-width: 220px; max-width: 360px; padding: 8px 10px; border-radius: 6px; border: 1px solid var(--bc-line); background: var(--bc-raised); color: var(--bc-text); font-size: 12px; font-weight: 400; text-transform: none; letter-spacing: 0; white-space: normal; overflow-wrap: anywhere; box-shadow: 0 8px 24px rgb(0 0 0 / .25); }

.bc-select { position: relative; min-width: 0; }
.bc-select-trigger { display: inline-flex; align-items: center; justify-content: space-between; gap: 6px; height: 28px; min-width: 120px; max-width: 260px; padding: 0 8px; border-radius: 6px; border: 1px solid var(--bc-line); background: var(--bc-raised); font-size: 13px; }
.bc-select-trigger span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.bc-select-list { position: absolute; z-index: 45; top: calc(100% + 4px); left: 0; min-width: 100%; max-height: 320px; overflow: auto; margin: 0; padding: 4px; list-style: none; border-radius: 6px; border: 1px solid var(--bc-line); background: var(--bc-raised); }
.bc-select-list li { display: flex; justify-content: space-between; gap: 12px; padding: 5px 8px; border-radius: 4px; white-space: nowrap; }
.bc-select-list li[data-active="true"] { background: var(--bc-selected); }
.bc-select-list li small { color: var(--bc-muted); }

.bc-drawer { position: absolute; top: 0; right: 0; bottom: 0; z-index: 30; width: min(640px, 100%); display: flex; flex-direction: column; background: var(--bc-panel); border-left: 1px solid var(--bc-line); box-shadow: -12px 0 32px rgb(0 0 0 / .25); }
.bc-drawer[data-expanded="true"] { width: 100%; }
.bc-drawer-header { display: flex; align-items: flex-start; gap: 8px; padding: 14px var(--bc-gutter); border-bottom: 1px solid var(--bc-line); }
.bc-drawer-header > div { flex: 1; min-width: 0; }
.bc-drawer-header h2 { font-size: 15px; font-weight: 600; margin: 0; }
.bc-drawer-header p { margin: 2px 0 0; color: var(--bc-muted); font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.bc-drawer-body { flex: 1; min-height: 0; overflow: auto; padding: 14px var(--bc-gutter); }
.bc-drawer-footer { padding: 10px var(--bc-gutter); border-top: 1px solid var(--bc-line); display: flex; justify-content: flex-end; gap: 8px; }

.bc-topbar { height: var(--bc-topbar); flex-shrink: 0; display: flex; align-items: center; gap: 12px; padding: 0 16px; border-bottom: 1px solid var(--bc-line); background: var(--bc-panel); }
.bc-product { font-size: 15px; font-weight: 600; padding-right: 12px; border-right: 1px solid var(--bc-line); }
.bc-connection { display: flex; align-items: center; gap: 6px; min-width: 0; }
.bc-env-chip { font-size: 11px; padding: 1px 6px; border-radius: 4px; border: 1px solid var(--bc-line); color: var(--bc-muted); text-transform: uppercase; letter-spacing: .05em; }
.bc-env-chip[data-env="production"], .bc-env-chip[data-env="qat"], .bc-env-chip[data-env="staging"] { color: var(--bc-amber); border-color: currentColor; }
.bc-lock { color: var(--bc-amber); display: inline-flex; }
.bc-status { position: relative; display: flex; gap: 4px; }
.bc-status-item { display: inline-flex; align-items: center; gap: 6px; height: 26px; padding: 0 8px; border-radius: 6px; border: 1px solid transparent; background: transparent; font-size: 12px; color: var(--bc-muted); }
.bc-status-item:hover, .bc-status-item[aria-expanded="true"] { border-color: var(--bc-line); background: var(--bc-raised); }
.bc-status-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--bc-grey); }
.bc-status-item[data-state="ok"] .bc-status-dot, .bc-status-item[data-state="allowed"] .bc-status-dot { background: var(--bc-green); }
.bc-status-item[data-state="failed"] .bc-status-dot { background: var(--bc-red); }
.bc-status-item[data-state="locked"] .bc-status-dot { background: var(--bc-amber); }
.bc-topbar-actions { display: flex; gap: 4px; margin-left: auto; }

.bc-shell { flex: 1; min-height: 0; display: grid; grid-template-columns: var(--bc-nav) minmax(0, 1fr); }
.bc-nav { display: flex; flex-direction: column; gap: 2px; padding: 10px 8px; border-right: 1px solid var(--bc-line); background: var(--bc-panel); }
.bc-nav button { display: flex; align-items: center; gap: 10px; height: 32px; padding: 0 10px; border: 0; border-radius: 6px; background: transparent; color: var(--bc-muted); text-align: left; font-size: 13px; }
.bc-nav button:hover { background: var(--bc-raised); color: var(--bc-text); }
.bc-nav button[aria-current="page"] { background: var(--bc-selected); color: var(--bc-text); font-weight: 600; }
.bc-shell-main { position: relative; min-width: 0; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }

@media (max-width: 1100px) {
  .broker-console { --bc-nav: 56px; --bc-gutter: 16px; }
  .bc-nav-label { display: none; }
  .bc-drawer { width: 100%; }
  .bc-topbar { gap: 8px; padding: 0 12px; }
  .bc-topbar-actions .bc-action-label { display: none; }
}
@media (prefers-reduced-motion: reduce) { .broker-console * { transition: none !important; animation: none !important; } }
```

- [ ] **Step 3: Run to verify pass**

Run: `pnpm test:ui -- src/components/broker/console/__tests__/console-tokens.test.ts`
Expected: PASS (4 tests).

- [ ] **Step 4: Commit**

```bash
git add src/components/broker/console/console.css src/components/broker/console/__tests__/console-tokens.test.ts
git commit -m "feat(broker-ui): console visual tokens with measured 4.5:1 contrast

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 5: Shared primitives — ⓘ tips, value cells, badges, styled select, the single drawer

**Files:**
- Create: `src/components/broker/console/primitives/InfoTip.tsx`, `MetricValue.tsx`, `StateBadge.tsx`, `ConsoleSelect.tsx`, `ConsoleDrawer.tsx`
- Create: `src/components/broker/console/__tests__/primitives.test.tsx`

**Interfaces:**
- Consumes: `DisplayValue` (Task 3); `cn` from `@/lib/utils`; lucide icons.
- Produces:
  - `InfoTip({ label: string; children: ReactNode })` — button `aria-label="<label>: details"`, panel `role="note"`; Escape closes it without reaching outer handlers.
  - `MetricValue({ value: DisplayValue; label: string; className?: string })` — `data-value-state="measured" | "approximate" | "lowerBound" | "unavailable"`; the prefix comes from `valuePrefix` (`≈ `, `≥ `, or none for `<0.1`); unavailable renders `—` + `InfoTip` with the reason.
  - `type BadgeTone = "green" | "red" | "amber" | "grey" | "blue"`; `StateBadge({ tone: BadgeTone; children: ReactNode; info?: string; infoLabel?: string })`.
  - `interface ConsoleSelectOption { value: string; label: string; detail?: string }`; `ConsoleSelect({ label: string; value: string; options: ConsoleSelectOption[]; onChange(value: string): void; disabled?: boolean; placeholder?: string })` — trigger `role="combobox"`.
  - `ConsoleDrawer({ open: boolean; title: string; subtitle?: string; expanded: boolean; onExpandedChange(next: boolean): void; onClose(): void; footer?: ReactNode; children: ReactNode })` — `role="complementary"`, `aria-label=title`, `data-expanded`; non-modal (Ruling C15): focus moves to its heading on open and back to the opener (or the workspace main region) on close; Escape calls `onClose` unless an inner layer claimed it (`defaultPrevented`) or a modal dialog (`[aria-modal="true"]`: ⌘K, Create topic, Switch connection, Export) is open (final review I2).

- [ ] **Step 1: Write the failing tests**

Create `src/components/broker/console/__tests__/primitives.test.tsx`:

```tsx
import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { InfoTip } from "../primitives/InfoTip";
import { MetricValue } from "../primitives/MetricValue";
import { StateBadge } from "../primitives/StateBadge";
import { ConsoleSelect } from "../primitives/ConsoleSelect";
import { ConsoleDrawer } from "../primitives/ConsoleDrawer";

describe("InfoTip", () => {
  it("reveals its reason and closes on Escape without reaching outer handlers", () => {
    const outer = vi.fn();
    document.addEventListener("keydown", outer);
    render(<InfoTip label="Backlog">Counts entries.</InfoTip>);
    fireEvent.click(screen.getByRole("button", { name: "Backlog: details" }));
    expect(screen.getByRole("note")).toHaveTextContent("Counts entries.");
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    expect(screen.queryByRole("note")).toBeNull();
    expect(outer).not.toHaveBeenCalled();
    document.removeEventListener("keydown", outer);
  });
});

describe("MetricValue", () => {
  it("keeps measured, approximate and unavailable visibly different", () => {
    const { rerender, container } = render(<MetricValue label="Backlog" value={{ kind: "measured", text: "0", approximate: false }} />);
    expect(container.firstChild).toHaveAttribute("data-value-state", "measured");
    expect(container).toHaveTextContent(/^0$/);
    rerender(<MetricValue label="Backlog" value={{ kind: "measured", text: "1,400", approximate: true }} />);
    expect(container.firstChild).toHaveAttribute("data-value-state", "approximate");
    expect(container).toHaveTextContent("≈ 1,400");
    rerender(<MetricValue label="Backlog" value={{ kind: "unavailable", reason: "Not loaded on the broker" }} />);
    expect(container.firstChild).toHaveAttribute("data-value-state", "unavailable");
    expect(container).toHaveTextContent("—");
    expect(container).not.toHaveTextContent("0");
    fireEvent.click(screen.getByRole("button", { name: "Backlog: details" }));
    expect(screen.getByRole("note")).toHaveTextContent("Not loaded on the broker");
  });
});

describe("StateBadge", () => {
  it("carries its tone and optional reason", () => {
    render(<StateBadge tone="amber" info="The broker deletes this topic about 1–2 min after it has no subscriptions and no producers.">Deleted when inactive</StateBadge>);
    expect(screen.getByText("Deleted when inactive").closest(".bc-badge")).toHaveAttribute("data-tone", "amber");
    fireEvent.click(screen.getByRole("button", { name: "Deleted when inactive: details" }));
    expect(screen.getByRole("note")).toHaveTextContent(/1–2 min/);
  });
});

describe("ConsoleSelect", () => {
  function Harness({ onChange }: { onChange(value: string): void }) {
    const [value, setValue] = useState("public/p 1");
    const options = [
      { value: "public/p 1", label: "p 1" },
      { value: "public/a%2Fb", label: "a%2Fb" },
      { value: "public/billing", label: "billing" },
    ];
    return <ConsoleSelect label="Namespace" value={value} options={options} onChange={(next) => { setValue(next); onChange(next); }} />;
  }

  it("keyboard_selection_round_trips_exact_values", () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    const trigger = screen.getByRole("combobox", { name: "Namespace" });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    expect(screen.getByRole("listbox", { name: "Namespace" })).toBeInTheDocument();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    fireEvent.keyDown(trigger, { key: "Enter" });
    expect(onChange).toHaveBeenLastCalledWith("public/a%2Fb");
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    fireEvent.keyDown(trigger, { key: "End" });
    fireEvent.keyDown(trigger, { key: "Enter" });
    expect(onChange).toHaveBeenLastCalledWith("public/billing");
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    fireEvent.keyDown(trigger, { key: "Home" });
    fireEvent.keyDown(trigger, { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(onChange).toHaveBeenCalledTimes(2);
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    fireEvent.keyDown(trigger, { key: "p" });
    fireEvent.keyDown(trigger, { key: "Enter" });
    expect(onChange).toHaveBeenLastCalledWith("public/p 1");
    expect(trigger).toHaveTextContent("p 1");
  });
});

describe("ConsoleDrawer", () => {
  it("is one labelled region that expands and closes on Escape", () => {
    const onClose = vi.fn();
    const onExpandedChange = vi.fn();
    render(<ConsoleDrawer open title="Send to orders" subtitle="persistent://public/p1/orders" expanded={false} onExpandedChange={onExpandedChange} onClose={onClose}>Body</ConsoleDrawer>);
    const drawer = screen.getByRole("complementary", { name: "Send to orders" });
    expect(drawer).toHaveAttribute("data-expanded", "false");
    expect(drawer).toHaveTextContent("persistent://public/p1/orders");
    fireEvent.click(screen.getByRole("button", { name: "Expand drawer" }));
    expect(onExpandedChange).toHaveBeenCalledWith(true);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
  });
});
```

Run: `pnpm test:ui -- src/components/broker/console/__tests__/primitives.test.tsx`
Expected: FAIL — cannot resolve the primitive modules.

- [ ] **Step 2: Implement the primitives**

`src/components/broker/console/primitives/InfoTip.tsx`:

```tsx
import { useEffect, useId, useRef, useState, type ReactNode } from "react";

/** Raw evidence and reasons live behind ⓘ (spec §3.2), never inline. */
export function InfoTip({ label, children }: { label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const root = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
    };
    const onPointer = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("pointerdown", onPointer);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("pointerdown", onPointer);
    };
  }, [open]);
  return (
    <span className="bc-infotip" ref={root}>
      <button type="button" className="bc-infotip-trigger" aria-label={`${label}: details`} aria-expanded={open} aria-controls={id} onClick={() => setOpen((value) => !value)}>ⓘ</button>
      {open && <span role="note" id={id} className="bc-infotip-panel">{children}</span>}
    </span>
  );
}
```

`src/components/broker/console/primitives/MetricValue.tsx`:

```tsx
import { cn } from "@/lib/utils";
import type { DisplayValue } from "@/lib/broker-console/values";
import { InfoTip } from "./InfoTip";

/** Measured, approximate (≈) and unavailable (— + ⓘ) never look alike (spec §3.2). */
export function MetricValue({ value, label, className }: { value: DisplayValue; label: string; className?: string }) {
  if (value.kind === "measured") {
    return (
      <span className={cn("bc-num", className)} data-value-state={value.approximate ? "approximate" : "measured"}>
        {value.approximate ? "≈ " : ""}{value.text}
      </span>
    );
  }
  return (
    <span className={cn("bc-num bc-unavailable", className)} data-value-state="unavailable">
      <span aria-hidden="true">—</span>
      <span className="sr-only">Unavailable</span>
      <InfoTip label={label}>{value.reason}</InfoTip>
    </span>
  );
}
```

`src/components/broker/console/primitives/StateBadge.tsx`:

```tsx
import type { ReactNode } from "react";
import { InfoTip } from "./InfoTip";

export type BadgeTone = "green" | "red" | "amber" | "grey" | "blue";

export function StateBadge({ tone, children, info, infoLabel }: { tone: BadgeTone; children: ReactNode; info?: string; infoLabel?: string }) {
  return (
    <span className="bc-badge" data-tone={tone}>
      {children}
      {info && <InfoTip label={infoLabel ?? (typeof children === "string" ? children : "Status")}>{info}</InfoTip>}
    </span>
  );
}
```

`src/components/broker/console/primitives/ConsoleSelect.tsx`:

```tsx
import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { ChevronDown } from "lucide-react";

export interface ConsoleSelectOption { value: string; label: string; detail?: string }

/** Styled select-only combobox (spec §5): exact values, full keyboard
 *  behaviour (arrows, Home/End, type-ahead, Enter, Escape, Tab). */
export function ConsoleSelect({ label, value, options, onChange, disabled = false, placeholder = "Select…" }: {
  label: string; value: string; options: ConsoleSelectOption[]; onChange(value: string): void; disabled?: boolean; placeholder?: string;
}) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const typed = useRef({ text: "", at: 0 });
  const selected = options.findIndex((option) => option.value === value);

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener("pointerdown", onPointer);
    return () => document.removeEventListener("pointerdown", onPointer);
  }, [open]);

  const openList = () => {
    if (disabled || options.length === 0) return;
    setActive(Math.max(0, selected));
    setOpen(true);
  };
  const choose = (index: number) => {
    const option = options[index];
    setOpen(false);
    if (option && option.value !== value) onChange(option.value);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (!open) {
      if (["ArrowDown", "ArrowUp", "Enter", " "].includes(event.key)) { event.preventDefault(); openList(); }
      return;
    }
    switch (event.key) {
      case "Escape": event.preventDefault(); event.stopPropagation(); setOpen(false); return;
      case "ArrowDown": event.preventDefault(); setActive((i) => Math.min(options.length - 1, i + 1)); return;
      case "ArrowUp": event.preventDefault(); setActive((i) => Math.max(0, i - 1)); return;
      case "Home": event.preventDefault(); setActive(0); return;
      case "End": event.preventDefault(); setActive(options.length - 1); return;
      case "Enter": case " ": event.preventDefault(); choose(active); return;
      case "Tab": setOpen(false); return;
      default:
        if (event.key.length === 1) {
          const now = Date.now();
          typed.current = { text: (now - typed.current.at < 700 ? typed.current.text : "") + event.key.toLowerCase(), at: now };
          const match = options.findIndex((option) => option.label.toLowerCase().startsWith(typed.current.text));
          if (match >= 0) setActive(match);
        }
    }
  };

  return (
    <div className="bc-select" ref={root}>
      <button type="button" role="combobox" className="bc-select-trigger" aria-label={label} aria-haspopup="listbox"
        aria-expanded={open} aria-controls={`${id}-list`} aria-activedescendant={open ? `${id}-${active}` : undefined}
        disabled={disabled} onKeyDown={onKeyDown} onClick={() => (open ? setOpen(false) : openList())}>
        <span>{selected >= 0 ? options[selected].label : placeholder}</span>
        <ChevronDown size={14} aria-hidden="true" />
      </button>
      {open && (
        <ul role="listbox" id={`${id}-list`} aria-label={label} className="bc-select-list">
          {options.map((option, index) => (
            <li key={option.value} id={`${id}-${index}`} role="option" aria-selected={option.value === value}
              data-active={index === active} onPointerDown={(event) => event.preventDefault()} onClick={() => choose(index)}>
              <span>{option.label}</span>{option.detail && <small>{option.detail}</small>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
```

`src/components/broker/console/primitives/ConsoleDrawer.tsx`:

```tsx
import { useEffect, type ReactNode } from "react";
import { Maximize2, Minimize2, X } from "lucide-react";

/** The single shared right drawer (spec §4.3): Send, message detail and
 *  consumer detail reuse it; its owner holds one content value, so drawers
 *  never stack. 640px by default, full width when expanded or narrow. */
export function ConsoleDrawer({ open, title, subtitle, expanded, onExpandedChange, onClose, footer, children }: {
  open: boolean; title: string; subtitle?: string; expanded: boolean; onExpandedChange(next: boolean): void;
  onClose(): void; footer?: ReactNode; children: ReactNode;
}) {
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, onClose]);
  if (!open) return null;
  return (
    <aside className="bc-drawer" role="complementary" aria-label={title} data-expanded={expanded}>
      <header className="bc-drawer-header">
        <div><h2>{title}</h2>{subtitle && <p className="bc-mono" title={subtitle}>{subtitle}</p>}</div>
        <button type="button" className="bc-button" data-variant="ghost" aria-label={expanded ? "Collapse drawer" : "Expand drawer"} onClick={() => onExpandedChange(!expanded)}>
          {expanded ? <Minimize2 size={15} aria-hidden="true" /> : <Maximize2 size={15} aria-hidden="true" />}
        </button>
        <button type="button" className="bc-button" data-variant="ghost" aria-label="Close drawer" onClick={onClose}><X size={15} aria-hidden="true" /></button>
      </header>
      <div className="bc-drawer-body">{children}</div>
      {footer && <footer className="bc-drawer-footer">{footer}</footer>}
    </aside>
  );
}
```

- [ ] **Step 3: Run to verify pass**

Run: `pnpm test:ui -- src/components/broker/console/__tests__/primitives.test.tsx`
Expected: PASS (5 tests).

- [ ] **Step 4: Commit**

```bash
git add src/components/broker/console/primitives/InfoTip.tsx src/components/broker/console/primitives/MetricValue.tsx \
  src/components/broker/console/primitives/StateBadge.tsx src/components/broker/console/primitives/ConsoleSelect.tsx \
  src/components/broker/console/primitives/ConsoleDrawer.tsx src/components/broker/console/__tests__/primitives.test.tsx
git commit -m "feat(broker-ui): console primitives — info tips, value cells, badges, select, drawer

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 6: Top bar — connection switcher and separate Admin / Binary / Produce status

**Files:**
- Create: `src/lib/broker-console/status-indicators.ts`
- Create: `src/components/broker/console/shell/StatusIndicators.tsx`, `src/components/broker/console/shell/ConsoleTopBar.tsx`
- Create: `src/lib/broker-console/__tests__/status-indicators.test.ts`, `src/components/broker/console/__tests__/top-bar.test.tsx`

**Interfaces:**
- Consumes: `BrokerConnection`, `CapabilitySnapshot`, `EndpointProbe` (contracts); `UseBrokerConnectionsResult` (`@/hooks/useBrokerConnections`); `ConsoleSelect`, `formatDuration`. (As shipped, Ruling C7: the TTL is a local `EVIDENCE_TTL_MS`, tied to `broker-phase-d`'s `CAPABILITY_EVIDENCE_TTL_MS` by a test; Plan 1f's cutover makes the old constant re-export it — final review M9.)
- Produces:
  - `EVIDENCE_TTL_MS = 15 * 60 * 1000` (evidence older than this is stale).
  - `type TransportState = "ok" | "failed" | "unknown"`; `interface TransportIndicator { state: TransportState; latencyMs: number | null; checkedAt: number | null; stale: boolean; reason: string | null; evidence?: string }`; `interface ProduceIndicator { state: "allowed" | "locked" | "unknown"; reason: string; evidence?: string; stale?: boolean }` — `reason` is one short sentence, `evidence` the raw broker text behind an "Evidence" disclosure; a stale Produce probe gives `unknown` with `stale: true`, never a current allowed/locked (Ruling C16); `interface ConnectionIndicators { admin: TransportIndicator; binary: TransportIndicator; produce: ProduceIndicator }`.
  - `deriveIndicators(connection: BrokerConnection | null, nowMs: number): ConnectionIndicators`.
  - `StatusIndicators({ indicators: ConnectionIndicators; nowMs: number; onRetry(): void; onDiagnostics(): void })` — three buttons named `Admin status`, `Binary status`, `Produce status`; one popover at a time (`role="dialog"`, `aria-label="<Name> status"`).
  - `ConsoleTopBar({ controller: UseBrokerConnectionsResult; connection: BrokerConnection | null; nowMs: number; onSelectConnection(id: string): void; onRetry(): void; onDiagnostics(): void; onPalette(): void; onHome(): void })`.

- [ ] **Step 1: Write the failing tests**

Create `src/lib/broker-console/__tests__/status-indicators.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { CAPABILITIES, CONNECTION, NOW, READ_ONLY_CONNECTION } from "@/test/console-fixtures";
import { deriveIndicators } from "../status-indicators";

describe("status indicators (spec §3.1): three states that never collapse", () => {
  it("reports Admin and Binary from their own probes", () => {
    const indicators = deriveIndicators(CONNECTION, NOW);
    expect(indicators.admin).toMatchObject({ state: "ok", latencyMs: 4, stale: false });
    expect(indicators.binary).toMatchObject({ state: "ok", latencyMs: 12 });
    const binaryDown = { ...CONNECTION, capabilities: { ...CAPABILITIES, endpoints: { ...CAPABILITIES.endpoints, binary_protocol: { ...CAPABILITIES.endpoints.binary_protocol, ok: false, reason: "connection refused" } } } };
    const split = deriveIndicators(binaryDown, NOW);
    expect(split.admin.state).toBe("ok");
    expect(split.binary).toMatchObject({ state: "failed", reason: "connection refused" });
  });

  it("never grants Produce from writable configuration alone", () => {
    expect(deriveIndicators(CONNECTION, NOW).produce).toEqual({ state: "unknown", reason: "Produce permission is not measured; writable configuration alone never grants it." });
    expect(deriveIndicators(READ_ONLY_CONNECTION, NOW).produce).toEqual({ state: "locked", reason: "This connection is read-only." });
    expect(deriveIndicators({ ...CONNECTION, produceNamespaceAllowlist: [], produceTopicAllowlist: [] }, NOW).produce.reason).toBe("No Produce scope is configured for this connection.");
    expect(deriveIndicators({ ...CONNECTION, authType: "jwt", produceSecretHandleId: null }, NOW).produce.reason).toBe("A separate Produce credential is required.");
    const probed = { ...CONNECTION, capabilities: { ...CAPABILITIES, canProduceProbed: true, canProduce: true } };
    expect(deriveIndicators(probed, NOW).produce.state).toBe("allowed");
  });

  it("marks old evidence stale and missing evidence unknown", () => {
    expect(deriveIndicators(CONNECTION, NOW + 16 * 60_000).admin.stale).toBe(true);
    const never = deriveIndicators({ ...CONNECTION, lastStatus: "unknown", lastCheckedAt: null }, NOW);
    expect(never.admin.state).toBe("unknown");
    expect(never.binary.state).toBe("unknown");
    expect(deriveIndicators(null, NOW).admin.reason).toBe("No active connection.");
  });
});
```

Create `src/components/broker/console/__tests__/top-bar.test.tsx`:

```tsx
import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { UseBrokerConnectionsResult } from "@/hooks/useBrokerConnections";
import { CONNECTION, NOW, READ_ONLY_CONNECTION } from "@/test/console-fixtures";
import { ConsoleTopBar } from "../shell/ConsoleTopBar";

const controller: UseBrokerConnectionsResult = {
  connections: [CONNECTION, READ_ONLY_CONNECTION], activeId: "c2", state: "ready",
  setActive: vi.fn(), save: vi.fn(), remove: vi.fn(), test: vi.fn(),
};

describe("ConsoleTopBar", () => {
  it("shows the environment chip, the read-only lock and three separate statuses", () => {
    const handlers = { onSelectConnection: vi.fn(), onRetry: vi.fn(), onDiagnostics: vi.fn(), onPalette: vi.fn(), onHome: vi.fn() };
    render(<ConsoleTopBar controller={controller} connection={READ_ONLY_CONNECTION} nowMs={NOW} {...handlers} />);
    expect(screen.getByRole("combobox", { name: "Active Broker connection" })).toHaveTextContent("QAT");
    expect(screen.getByText("qat")).toBeInTheDocument();
    expect(screen.getByLabelText("Read-only connection")).toBeInTheDocument();
    for (const name of ["Admin status", "Binary status", "Produce status"]) expect(screen.getByRole("button", { name })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Produce status" })).toHaveAttribute("data-state", "locked");

    fireEvent.click(screen.getByRole("button", { name: "Admin status" }));
    const popover = screen.getByRole("dialog", { name: "Admin status" });
    expect(popover).toHaveTextContent("4 ms");
    expect(popover).toHaveTextContent("Checked 1 min ago");
    fireEvent.click(within(popover).getByRole("button", { name: "Retry" }));
    expect(handlers.onRetry).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "Produce status" }));
    expect(screen.queryByRole("dialog", { name: "Admin status" })).toBeNull();
    const produce = screen.getByRole("dialog", { name: "Produce status" });
    expect(produce).toHaveTextContent("This connection is read-only.");
    fireEvent.click(within(produce).getByRole("button", { name: "Diagnostics" }));
    expect(handlers.onDiagnostics).toHaveBeenCalledOnce();

    fireEvent.click(screen.getByRole("button", { name: /Search topics and commands/ }));
    expect(handlers.onPalette).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "Home" }));
    expect(handlers.onHome).toHaveBeenCalledOnce();
  });
});
```

Run: `pnpm test:ui -- src/lib/broker-console/__tests__/status-indicators.test.ts src/components/broker/console/__tests__/top-bar.test.tsx`
Expected: FAIL — modules not found.

- [ ] **Step 2: Implement**

Create `src/lib/broker-console/status-indicators.ts`:

```ts
// Spec §3.1: Admin, Binary and Produce are three separate indicators and
// never collapse into one "healthy" dot. Produce is "allowed" only after an
// explicit Producer-permission measurement; writable configuration alone
// never grants it.
import type { BrokerConnection, EndpointProbe } from "@penguin/broker-contracts";
import { CAPABILITY_EVIDENCE_TTL_MS } from "@/lib/broker-phase-d";

export type TransportState = "ok" | "failed" | "unknown";
export interface TransportIndicator { state: TransportState; latencyMs: number | null; checkedAt: number | null; stale: boolean; reason: string | null }
export interface ProduceIndicator { state: "allowed" | "locked" | "unknown"; reason: string }
export interface ConnectionIndicators { admin: TransportIndicator; binary: TransportIndicator; produce: ProduceIndicator }

const unknownTransport = (reason: string): TransportIndicator => ({ state: "unknown", latencyMs: null, checkedAt: null, stale: false, reason });

function transport(probes: Array<EndpointProbe | undefined>, checkedAt: number, nowMs: number): TransportIndicator {
  const observed = probes.filter((probe): probe is EndpointProbe => Boolean(probe));
  if (observed.length === 0) return unknownTransport("Not measured.");
  const failed = observed.find((probe) => !probe.ok);
  const latencies = observed.map((probe) => probe.latencyMs).filter((value): value is number => value !== null);
  return {
    state: failed ? "failed" : "ok",
    latencyMs: latencies.length ? Math.max(...latencies) : null,
    checkedAt,
    stale: nowMs - checkedAt > CAPABILITY_EVIDENCE_TTL_MS,
    reason: failed ? failed.reason ?? "The request failed." : null,
  };
}

function produce(connection: BrokerConnection): ProduceIndicator {
  if (connection.readOnly) return { state: "locked", reason: "This connection is read-only." };
  if (!["none", "jwt"].includes(connection.authType)) return { state: "locked", reason: "This authentication type cannot produce." };
  if (connection.authType === "jwt" && !connection.produceSecretHandleId) return { state: "locked", reason: "A separate Produce credential is required." };
  if (!(connection.produceNamespaceAllowlist ?? []).length && !(connection.produceTopicAllowlist ?? []).length) {
    return { state: "locked", reason: "No Produce scope is configured for this connection." };
  }
  const probe = connection.capabilities;
  if (probe?.canProduceProbed) return probe.canProduce ? { state: "allowed", reason: "Produce permission was measured." } : { state: "locked", reason: "The broker denied Produce." };
  return { state: "unknown", reason: "Produce permission is not measured; writable configuration alone never grants it." };
}

export function deriveIndicators(connection: BrokerConnection | null, nowMs: number): ConnectionIndicators {
  if (!connection) {
    return { admin: unknownTransport("No active connection."), binary: unknownTransport("No active connection."), produce: { state: "unknown", reason: "No active connection." } };
  }
  const probe = connection.lastStatus !== "unknown" && connection.lastCheckedAt !== null ? connection.capabilities : null;
  if (!probe) return { admin: unknownTransport("Not measured."), binary: unknownTransport("Not measured."), produce: produce(connection) };
  return {
    admin: transport([probe.endpoints.broker_version, probe.endpoints.list_clusters], probe.probedAt, nowMs),
    binary: transport([probe.endpoints.binary_protocol], probe.probedAt, nowMs),
    produce: produce(connection),
  };
}
```

Create `src/components/broker/console/shell/StatusIndicators.tsx`:

```tsx
import { useEffect, useState } from "react";
import type { ConnectionIndicators, ProduceIndicator, TransportIndicator } from "@/lib/broker-console/status-indicators";
import { formatDuration } from "@/lib/broker-console/values";
import { StateBadge } from "../primitives/StateBadge";

type Name = "Admin" | "Binary" | "Produce";
const LABEL: Record<string, string> = { ok: "Reachable", failed: "Failed", unknown: "Not measured", allowed: "Allowed", locked: "Locked" };

export function StatusIndicators({ indicators, nowMs, onRetry, onDiagnostics }: { indicators: ConnectionIndicators; nowMs: number; onRetry(): void; onDiagnostics(): void }) {
  const [open, setOpen] = useState<Name | null>(null);
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") setOpen(null); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open]);
  const items: Array<[Name, TransportIndicator | ProduceIndicator]> = [["Admin", indicators.admin], ["Binary", indicators.binary], ["Produce", indicators.produce]];
  return (
    <div className="bc-status">
      {items.map(([name, indicator]) => (
        <button key={name} type="button" className="bc-status-item" data-state={indicator.state} aria-label={`${name} status`} aria-expanded={open === name}
          onClick={() => setOpen(open === name ? null : name)}>
          <span className="bc-status-dot" aria-hidden="true" />{name}
        </button>
      ))}
      {open && <StatusPopover name={open} indicator={items.find(([name]) => name === open)![1]} nowMs={nowMs}
        onRetry={() => { setOpen(null); onRetry(); }} onDiagnostics={() => { setOpen(null); onDiagnostics(); }} />}
    </div>
  );
}

function StatusPopover({ name, indicator, nowMs, onRetry, onDiagnostics }: { name: Name; indicator: TransportIndicator | ProduceIndicator; nowMs: number; onRetry(): void; onDiagnostics(): void }) {
  const transport = "latencyMs" in indicator ? indicator : null;
  return (
    <div className="bc-popover" role="dialog" aria-label={`${name} status`}>
      <strong>{name}: {LABEL[indicator.state]}</strong>
      {transport?.latencyMs !== null && transport?.latencyMs !== undefined && <div className="bc-num">{transport.latencyMs} ms</div>}
      {transport?.checkedAt !== null && transport?.checkedAt !== undefined && (
        <div>Checked {formatDuration(Math.max(0, nowMs - transport.checkedAt))} ago {transport.stale && <StateBadge tone="amber">Stale</StateBadge>}</div>
      )}
      {indicator.reason && <p>{indicator.reason}</p>}
      <div style={{ display: "flex", gap: 6, marginTop: 6 }}>
        <button type="button" className="bc-button" onClick={onRetry}>Retry</button>
        <button type="button" className="bc-button" data-variant="ghost" onClick={onDiagnostics}>Diagnostics</button>
      </div>
    </div>
  );
}
```

Create `src/components/broker/console/shell/ConsoleTopBar.tsx`:

```tsx
import { ArrowLeft, Lock, Search } from "lucide-react";
import type { BrokerConnection } from "@penguin/broker-contracts";
import type { UseBrokerConnectionsResult } from "@/hooks/useBrokerConnections";
import { deriveIndicators } from "@/lib/broker-console/status-indicators";
import { ConsoleSelect } from "../primitives/ConsoleSelect";
import { StatusIndicators } from "./StatusIndicators";

export function ConsoleTopBar({ controller, connection, nowMs, onSelectConnection, onRetry, onDiagnostics, onPalette, onHome }: {
  controller: UseBrokerConnectionsResult; connection: BrokerConnection | null; nowMs: number;
  onSelectConnection(id: string): void; onRetry(): void; onDiagnostics(): void; onPalette(): void; onHome(): void;
}) {
  const options = controller.connections.map((row) => ({ value: row.id, label: row.name, detail: row.environmentKind }));
  return (
    <header className="bc-topbar">
      <span className="bc-product">Broker</span>
      <div className="bc-connection">
        <ConsoleSelect label="Active Broker connection" value={controller.activeId ?? ""} options={options} onChange={onSelectConnection}
          disabled={controller.state === "loading"} placeholder={controller.state === "loading" ? "Loading…" : "Select connection"} />
        {connection && <span className="bc-env-chip" data-env={connection.environmentKind}>{connection.environmentKind}</span>}
        {connection?.readOnly && <span className="bc-lock" role="img" aria-label="Read-only connection" title="Read-only connection"><Lock size={13} aria-hidden="true" /></span>}
      </div>
      <StatusIndicators indicators={deriveIndicators(connection, nowMs)} nowMs={nowMs} onRetry={onRetry} onDiagnostics={onDiagnostics} />
      <div className="bc-topbar-actions">
        <button type="button" className="bc-button" data-variant="ghost" aria-label="Search topics and commands (⌘K)" onClick={onPalette}>
          <Search size={14} aria-hidden="true" /><span className="bc-action-label">⌘K</span>
        </button>
        <button type="button" className="bc-button" data-variant="ghost" aria-label="Home" onClick={onHome}>
          <ArrowLeft size={14} aria-hidden="true" /><span className="bc-action-label">Home</span>
        </button>
      </div>
    </header>
  );
}
```

Both action buttons carry an explicit `aria-label`, so their accessible names survive the narrow-width rule that hides `.bc-action-label`.

- [ ] **Step 3: Run to verify pass**

Run: `pnpm test:ui -- src/lib/broker-console/__tests__/status-indicators.test.ts src/components/broker/console/__tests__/top-bar.test.tsx`
Expected: PASS (4 tests).

- [ ] **Step 4: Commit**

```bash
git add src/lib/broker-console/status-indicators.ts src/lib/broker-console/__tests__/status-indicators.test.ts \
  src/components/broker/console/shell/StatusIndicators.tsx src/components/broker/console/shell/ConsoleTopBar.tsx \
  src/components/broker/console/__tests__/top-bar.test.tsx
git commit -m "feat(broker-ui): top bar with separate Admin, Binary and Produce status

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 7: Persisted workspace state v2 with a v1 migration

**Files:**
- Create: `src/lib/broker-console/workspace-state.ts`
- Create: `src/lib/broker-console/__tests__/workspace-state.test.ts`

**Interfaces:**
- Consumes: `BrokerTopicRef`, `BrokerRecentResource`, `parseBrokerTopicRef`, `brokerTargetKey`, `parseBrokerWorkspace`, `BROKER_WORKSPACE_KEY` from `@/lib/broker-workspace` (kept by Plan 1f for these types and parsers).
- Produces:
  - `type ConsoleDestination = "topics" | "subscriptions" | "connections"`; `type WorkspaceTab = "overview" | "messages" | "subscriptions" | "producers" | "config"`; `WORKSPACE_TABS`.
  - `type TopicsSortColumn = "name" | "partitions" | "backlog" | "rateIn" | "rateOut" | "subscriptions" | "producers" | "consumers" | "storage"`; `interface TopicsFilters { text: string; problemsOnly: boolean; kind: "all" | "persistent" | "non-persistent"; favoritesOnly: boolean; sort: { column: TopicsSortColumn; direction: "asc" | "desc" } }`; `DEFAULT_TOPICS_FILTERS`.
  - `interface ConsoleScope { connectionId: string; tenant: string; namespace: string; filters: TopicsFilters; subscriptionsProblemsOnly: boolean }`.
  - `interface ConsoleTopicTab { target: BrokerTopicRef; tab: WorkspaceTab; scrollTop: number }`.
  - `interface ConsoleWorkspaceMetadata { version: 2; destination: ConsoleDestination; scopes: ConsoleScope[]; tabs: ConsoleTopicTab[]; activeTabKey: string | null; favorites: BrokerTopicRef[]; recents: BrokerRecentResource[]; density: "compact" | "comfortable"; ageThresholdMs: Record<string, number> }`.
  - `CONSOLE_WORKSPACE_KEY = "broker.console.v2"`, `MAX_CONSOLE_TABS = 12`, `DEFAULT_AGE_THRESHOLD_MS = 300_000`, `MIN_AGE_THRESHOLD_MS = 30_000`, `MAX_AGE_THRESHOLD_MS = 86_400_000`.
  - `emptyConsoleWorkspace(): ConsoleWorkspaceMetadata`; `parseConsoleWorkspace(serialized: string | null | undefined, legacy?: string | null): ConsoleWorkspaceMetadata` (a missing, corrupt, oversize or wrong-version v2 value falls back to the v1 migration, Ruling C17); `serializeConsoleWorkspace(metadata: ConsoleWorkspaceMetadata, maxLength?: number): string` (oversize output trims least-recently-saved scopes, then the oldest tabs, never the whole workspace); `scopeFor(metadata, connection: { id: string; defaultTenant: string; defaultNamespace: string }): ConsoleScope`; `withScope(metadata, scope: ConsoleScope): ConsoleWorkspaceMetadata` (the saved scope moves to the end; overflow beyond 32 evicts the least recently saved); `ageThresholdFor(metadata, connectionId: string): number` (own-property lookup).
  - As shipped (Rulings C17, C18a, H1): `WORKSPACE_WRITE_DELAY_MS = 400`, `SCROLL_SETTLE_MS = 1000`, `WORKSPACE_MAX_WAIT_MS = 5000`; `interface WorkspaceWriter { save(metadata): void; saveScroll(metadata): void; flush(): void; cancel(): void }`; `createWorkspaceWriter(write: (key: string, value: string) => void | Promise<unknown>): WorkspaceWriter` (debounced, never postponed past the max wait, keeps the state pending after a failed write); `interface ConsoleConnectionRevision { id: string; configVersion: number; environmentFingerprint: string }`; `reconcileConsoleWorkspace(metadata, connections: readonly ConsoleConnectionRevision[]): ConsoleWorkspaceMetadata` — drops tabs of a deleted connection or another revision; keeps favourites and recents while their connection exists and, when its environment is unchanged, re-stamps them to its current `configVersion` and merges duplicates (I1); returns the same object when nothing changes; `topicIdentityKey(ref: BrokerTopicRef): string` — `[connectionId, environmentFingerprint, fullName]`, the identity favourites and recents match on (tabs stay on the revision-bound `brokerTargetKey`).
  - Shared with v1 (`src/lib/broker-validate.ts`, Ruling C7): `MAX_BROKER_TABS = 12` (`MAX_CONSOLE_TABS` re-exports it), `object`, `text`, `boundedNumber`, `unique`.

- [ ] **Step 1: Write the failing tests**

Create `src/lib/broker-console/__tests__/workspace-state.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import type { BrokerTopicRef } from "@/lib/broker-workspace";
import {
  DEFAULT_AGE_THRESHOLD_MS, DEFAULT_TOPICS_FILTERS, MAX_CONSOLE_TABS, ageThresholdFor, emptyConsoleWorkspace,
  parseConsoleWorkspace, scopeFor, serializeConsoleWorkspace, withScope,
} from "../workspace-state";

const ref = (shortName: string, connectionId = "c1"): BrokerTopicRef => ({
  connectionId, configVersion: 1, environmentFingerprint: "fp-1", fullName: `persistent://public/p1/${shortName}`,
  tenant: "public", namespace: "p1", shortName, persistent: true,
});

describe("console workspace metadata v2", () => {
  it("round-trips through the whitelist parser and drops unknown fields", () => {
    const metadata = { ...emptyConsoleWorkspace(), destination: "subscriptions" as const, tabs: [{ target: ref("orders"), tab: "config" as const, scrollTop: 40 }], activeTabKey: null, extra: "dropped" };
    const parsed = parseConsoleWorkspace(JSON.stringify(metadata));
    expect(parsed.destination).toBe("subscriptions");
    expect(parsed.tabs).toEqual([{ target: ref("orders"), tab: "config", scrollTop: 40 }]);
    expect(JSON.parse(serializeConsoleWorkspace(parsed))).not.toHaveProperty("extra");
  });

  it("caps tabs and rejects malformed rows", () => {
    const tabs = Array.from({ length: 20 }, (_, i) => ({ target: ref(`t${i}`), tab: "overview", scrollTop: 0 }));
    tabs.push({ target: { ...ref("bad"), fullName: "persistent://other/x/bad" }, tab: "overview", scrollTop: 0 });
    const parsed = parseConsoleWorkspace(JSON.stringify({ ...emptyConsoleWorkspace(), tabs }));
    expect(parsed.tabs).toHaveLength(MAX_CONSOLE_TABS);
    expect(parsed.tabs.some((tab) => tab.target.shortName === "bad")).toBe(false);
    expect(parseConsoleWorkspace("{not json").version).toBe(2);
  });

  it("v1_metadata_migrates_tabs_as_restored_name_only_tabs", () => {
    const v1 = JSON.stringify({ version: 1, destination: "explorer", tabs: [{ target: ref("orders"), section: "consumers", scrollTop: 10 }, { target: ref("audit"), section: "configuration", scrollTop: 0 }], activeTabKey: null, favorites: [ref("orders")], recents: [{ target: ref("audit"), lastOpenedAt: 5 }], explorerWidth: 236, playgroundTarget: null, explorers: [] });
    const migrated = parseConsoleWorkspace(null, v1);
    expect(migrated.destination).toBe("topics");
    expect(migrated.tabs.map((tab) => [tab.target.shortName, tab.tab])).toEqual([["orders", "subscriptions"], ["audit", "config"]]);
    expect(migrated.favorites).toEqual([ref("orders")]);
    expect(migrated.recents).toEqual([{ target: ref("audit"), lastOpenedAt: 5 }]);
    expect(parseConsoleWorkspace(serializeConsoleWorkspace({ ...emptyConsoleWorkspace(), destination: "connections" }), v1).destination).toBe("connections");
  });

  it("keeps one scope per connection with its filters", () => {
    const connection = { id: "c1", defaultTenant: "public", defaultNamespace: "p1" };
    const empty = emptyConsoleWorkspace();
    expect(scopeFor(empty, connection)).toEqual({ connectionId: "c1", tenant: "public", namespace: "p1", filters: DEFAULT_TOPICS_FILTERS, subscriptionsProblemsOnly: true });
    const changed = withScope(empty, { ...scopeFor(empty, connection), namespace: "default", filters: { ...DEFAULT_TOPICS_FILTERS, problemsOnly: true } });
    const reparsed = parseConsoleWorkspace(serializeConsoleWorkspace(changed));
    expect(scopeFor(reparsed, connection)).toMatchObject({ namespace: "default", filters: { problemsOnly: true } });
  });

  it("bounds the per-connection backlog-age threshold", () => {
    const parsed = parseConsoleWorkspace(JSON.stringify({ ...emptyConsoleWorkspace(), ageThresholdMs: { c1: 120_000, c2: 5, c3: 10 ** 12 } }));
    expect(ageThresholdFor(parsed, "c1")).toBe(120_000);
    expect(ageThresholdFor(parsed, "c2")).toBe(DEFAULT_AGE_THRESHOLD_MS);
    expect(ageThresholdFor(parsed, "c3")).toBe(DEFAULT_AGE_THRESHOLD_MS);
    expect(ageThresholdFor(parsed, "missing")).toBe(DEFAULT_AGE_THRESHOLD_MS);
  });
});
```

Run: `pnpm test:ui -- src/lib/broker-console/__tests__/workspace-state.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 2: Implement**

Create `src/lib/broker-console/workspace-state.ts`:

```ts
// Persisted console UI metadata (spec §3: tabs keep their tab, scroll and
// filters; restored tabs are name-only until activated). Only bounded UI
// metadata is stored — never observations, payloads, credentials or a
// session id. Version 1 (the five-destination workspace) is migrated once.
import {
  BROKER_WORKSPACE_KEY, brokerTargetKey, parseBrokerTopicRef, parseBrokerWorkspace,
  type BrokerRecentResource, type BrokerTopicRef,
} from "@/lib/broker-workspace";

export type ConsoleDestination = "topics" | "subscriptions" | "connections";
export type WorkspaceTab = "overview" | "messages" | "subscriptions" | "producers" | "config";
export const WORKSPACE_TABS: readonly WorkspaceTab[] = ["overview", "messages", "subscriptions", "producers", "config"];
export type TopicsSortColumn = "name" | "partitions" | "backlog" | "rateIn" | "rateOut" | "subscriptions" | "producers" | "consumers" | "storage";
const SORT_COLUMNS: readonly TopicsSortColumn[] = ["name", "partitions", "backlog", "rateIn", "rateOut", "subscriptions", "producers", "consumers", "storage"];

export interface TopicsFilters { text: string; problemsOnly: boolean; kind: "all" | "persistent" | "non-persistent"; favoritesOnly: boolean; sort: { column: TopicsSortColumn; direction: "asc" | "desc" } }
export interface ConsoleScope { connectionId: string; tenant: string; namespace: string; filters: TopicsFilters; subscriptionsProblemsOnly: boolean }
export interface ConsoleTopicTab { target: BrokerTopicRef; tab: WorkspaceTab; scrollTop: number }
export interface ConsoleWorkspaceMetadata {
  version: 2; destination: ConsoleDestination; scopes: ConsoleScope[]; tabs: ConsoleTopicTab[]; activeTabKey: string | null;
  favorites: BrokerTopicRef[]; recents: BrokerRecentResource[]; density: "compact" | "comfortable"; ageThresholdMs: Record<string, number>;
}

export const CONSOLE_WORKSPACE_KEY = "broker.console.v2";
export const LEGACY_WORKSPACE_KEY = BROKER_WORKSPACE_KEY;
export const MAX_CONSOLE_TABS = 12;
export const DEFAULT_AGE_THRESHOLD_MS = 300_000;
export const MIN_AGE_THRESHOLD_MS = 30_000;
export const MAX_AGE_THRESHOLD_MS = 86_400_000;
export const DEFAULT_TOPICS_FILTERS: TopicsFilters = { text: "", problemsOnly: false, kind: "all", favoritesOnly: false, sort: { column: "name", direction: "asc" } };
const DESTINATIONS: readonly ConsoleDestination[] = ["topics", "subscriptions", "connections"];

export function emptyConsoleWorkspace(): ConsoleWorkspaceMetadata {
  return { version: 2, destination: "topics", scopes: [], tabs: [], activeTabKey: null, favorites: [], recents: [], density: "compact", ageThresholdMs: {} };
}

const object = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
const text = (value: unknown, max: number): value is string => typeof value === "string" && value.length > 0 && value.length <= max;
const bounded = (value: unknown, max: number) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.min(value, max) : 0);
function unique<T>(rows: T[], key: (row: T) => string, limit: number): T[] {
  const seen = new Set<string>();
  return rows.filter((row) => { const id = key(row); if (seen.has(id) || seen.size >= limit) return false; seen.add(id); return true; });
}

function parseFilters(value: unknown): TopicsFilters {
  const row = object(value);
  if (!row) return { ...DEFAULT_TOPICS_FILTERS };
  const sort = object(row.sort);
  return {
    text: typeof row.text === "string" ? row.text.slice(0, 512) : "",
    problemsOnly: row.problemsOnly === true,
    kind: row.kind === "persistent" || row.kind === "non-persistent" ? row.kind : "all",
    favoritesOnly: row.favoritesOnly === true,
    sort: {
      column: SORT_COLUMNS.includes(sort?.column as TopicsSortColumn) ? (sort!.column as TopicsSortColumn) : "name",
      direction: sort?.direction === "desc" ? "desc" : "asc",
    },
  };
}

function parseTabs(value: unknown): ConsoleTopicTab[] {
  const rows = Array.isArray(value) ? value.slice(0, 200) : [];
  return unique(rows.flatMap((item): ConsoleTopicTab[] => {
    const row = object(item);
    const target = parseBrokerTopicRef(row?.target);
    if (!row || !target) return [];
    return [{ target, tab: WORKSPACE_TABS.includes(row.tab as WorkspaceTab) ? (row.tab as WorkspaceTab) : "overview", scrollTop: bounded(row.scrollTop, 10_000_000) }];
  }), (tab) => brokerTargetKey(tab.target), MAX_CONSOLE_TABS);
}

const V1_SECTION_TO_TAB: Record<string, WorkspaceTab> = {
  overview: "overview", messages: "messages", subscriptions: "subscriptions", consumers: "subscriptions", metrics: "overview", configuration: "config",
};

function migrateV1(legacy: string): ConsoleWorkspaceMetadata {
  const v1 = parseBrokerWorkspace(legacy);
  return {
    ...emptyConsoleWorkspace(),
    tabs: v1.tabs.slice(0, MAX_CONSOLE_TABS).map((tab) => ({ target: tab.target, tab: V1_SECTION_TO_TAB[tab.section] ?? "overview", scrollTop: tab.scrollTop })),
    favorites: v1.favorites,
    recents: v1.recents,
  };
}

export function parseConsoleWorkspace(serialized: string | null | undefined, legacy: string | null = null): ConsoleWorkspaceMetadata {
  if (!serialized) return legacy ? migrateV1(legacy) : emptyConsoleWorkspace();
  let row: Record<string, unknown> | null = null;
  try { row = serialized.length <= 2_000_000 ? object(JSON.parse(serialized)) : null; } catch { row = null; }
  if (!row || row.version !== 2) return emptyConsoleWorkspace();
  const tabs = parseTabs(row.tabs);
  const refs = (value: unknown) => (Array.isArray(value) ? value.slice(0, 200).map(parseBrokerTopicRef).filter((r): r is BrokerTopicRef => r !== null) : []);
  const scopes = unique((Array.isArray(row.scopes) ? row.scopes.slice(0, 64) : []).flatMap((item): ConsoleScope[] => {
    const scope = object(item);
    if (!scope || !text(scope.connectionId, 512) || !text(scope.tenant, 1024) || !text(scope.namespace, 1024)) return [];
    return [{ connectionId: scope.connectionId, tenant: scope.tenant, namespace: scope.namespace, filters: parseFilters(scope.filters), subscriptionsProblemsOnly: scope.subscriptionsProblemsOnly !== false }];
  }), (scope) => scope.connectionId, 32);
  const thresholds = object(row.ageThresholdMs) ?? {};
  return {
    version: 2,
    destination: DESTINATIONS.includes(row.destination as ConsoleDestination) ? (row.destination as ConsoleDestination) : "topics",
    scopes,
    tabs,
    activeTabKey: typeof row.activeTabKey === "string" && tabs.some((tab) => brokerTargetKey(tab.target) === row!.activeTabKey) ? row.activeTabKey : null,
    favorites: unique(refs(row.favorites), brokerTargetKey, 100),
    recents: unique((Array.isArray(row.recents) ? row.recents.slice(0, 200) : []).flatMap((item): BrokerRecentResource[] => {
      const recent = object(item);
      const target = parseBrokerTopicRef(recent?.target);
      return recent && target ? [{ target, lastOpenedAt: bounded(recent.lastOpenedAt, Number.MAX_SAFE_INTEGER) }] : [];
    }), (recent) => brokerTargetKey(recent.target), 50),
    density: row.density === "comfortable" ? "comfortable" : "compact",
    ageThresholdMs: Object.fromEntries(Object.entries(thresholds).filter(([key, value]) =>
      text(key, 512) && typeof value === "number" && value >= MIN_AGE_THRESHOLD_MS && value <= MAX_AGE_THRESHOLD_MS).slice(0, 64)) as Record<string, number>,
  };
}

export function serializeConsoleWorkspace(metadata: ConsoleWorkspaceMetadata): string {
  return JSON.stringify(parseConsoleWorkspace(JSON.stringify(metadata)));
}

export function scopeFor(metadata: ConsoleWorkspaceMetadata, connection: { id: string; defaultTenant: string; defaultNamespace: string }): ConsoleScope {
  return metadata.scopes.find((scope) => scope.connectionId === connection.id)
    ?? { connectionId: connection.id, tenant: connection.defaultTenant, namespace: connection.defaultNamespace, filters: { ...DEFAULT_TOPICS_FILTERS }, subscriptionsProblemsOnly: true };
}

export function withScope(metadata: ConsoleWorkspaceMetadata, scope: ConsoleScope): ConsoleWorkspaceMetadata {
  return { ...metadata, scopes: [...metadata.scopes.filter((row) => row.connectionId !== scope.connectionId), scope] };
}

export function ageThresholdFor(metadata: ConsoleWorkspaceMetadata, connectionId: string): number {
  return metadata.ageThresholdMs[connectionId] ?? DEFAULT_AGE_THRESHOLD_MS;
}
```

- [ ] **Step 3: Run to verify pass**

Run: `pnpm test:ui -- src/lib/broker-console/__tests__/workspace-state.test.ts`
Expected: PASS (5 tests).

- [ ] **Step 4: Commit**

```bash
git add src/lib/broker-console/workspace-state.ts src/lib/broker-console/__tests__/workspace-state.test.ts
git commit -m "feat(broker-ui): persisted console workspace state v2 with v1 migration

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 8: `useConsoleWorkspace` — navigation, restored tabs and the §4.2 open flow

**Files:**
- Create: `src/hooks/useConsoleWorkspace.ts`
- Create: `src/hooks/__tests__/useConsoleWorkspace.test.tsx`

**Interfaces:**
- Consumes: `beginTopicSession`, `openTopic`, `closeTopic` (Task 1); workspace-state (Task 7); `getPersistedValue`/`setPersistedValue` (`@/lib/app-persistence`); `UseBrokerConnectionsResult`.
- Produces:
  - `type TabStatus = { state: "restored" } | { state: "opening" } | { state: "confirm"; result: ConfirmResult } | { state: "opened"; result: OpenedResult } | { state: "notFound" } | { state: "failed"; message: string } | { state: "gone"; sentence: string }` with, as shipped (Ruling C1: Rust's `OpenTopicResult` keeps `opened` and `confirmRequired` in one member, so `Extract` by `state` would be `never`), `OpenedResult = Extract<OpenTopicResult, { loadState: unknown }> & { state: "opened" }` and `ConfirmResult = Extract<OpenTopicResult, { loadState: unknown }> & { state: "confirmRequired" }`.
  - `interface ConsoleTabView { key: string; target: BrokerTopicRef; tab: WorkspaceTab; scrollTop: number; status: TabStatus }`.
  - `isUsableConnection(connection: BrokerConnection | null): boolean`.
  - `useConsoleWorkspace(controller: UseBrokerConnectionsResult, options?: { persist?: boolean; initialMetadata?: ConsoleWorkspaceMetadata })` returning `{ connection, sessionId, metadata, destination, setDestination(d), scope: ConsoleScope | null, setScope(patch: Partial<Omit<ConsoleScope, "connectionId">>), tabs: ConsoleTabView[], activeTab: ConsoleTabView | null, workspaceVisible: boolean, showTopicList(), openTopic(ref: BrokerTopicRef, options?: { confirmed?: boolean; tab?: WorkspaceTab }): Promise<void>, activateTab(key: string): Promise<void>, confirmOpen(key: string): Promise<void>, cancelOpen(key: string): void, pendingConfirm: ConsoleTabView | null, closeTab(key: string): void, setTabSection(key: string, tab: WorkspaceTab): void, setScrollTop(key: string, scrollTop: number): void, markGone(key: string, sentence: string): void, reconnect(): Promise<void>, favorites: BrokerTopicRef[], toggleFavorite(ref: BrokerTopicRef): void, recents, density, setDensity(d), ageThresholdMs: number, setAgeThresholdMs(ms: number): void }`. `metadata` is the committed `ConsoleWorkspaceMetadata`; every returned function is stable (`useCallback`, Ruling C18d). `markRestored(key: string): void` is added by Plan 1e Task 2 (via `setStatus`, also dropping the tab's pending confirm).
  - Session rules: `broker_begin_topic_session` on every change of `[id, configVersion, environmentFingerprint]` and on `reconnect()`; every tab is `restored` afterwards; results that arrive for an older session, or for an open the user superseded or abandoned, are ignored (an abandoned opened tab is closed in Rust); opens and closes of one topic run in call order; at the 12-tab cap the first non-active tab is evicted (closing it in Rust when opened); a stale-session answer starts a new session and re-issues that user open once, unconfirmed, only while its tab is still selected in Topics, keeping its "newly created" mark (final review must-fix minors); reconcile runs whenever the connection list is ready.
  - Favourites and recents (I1, Ruling H1): matched on connection + environment + full name (`topicIdentityKey`), shown at the connection's current `configVersion`, so editing a connection never hides them; `toggleFavorite` and the recents update use the same identity.
  - As shipped (Rulings C17, C18): `src/hooks/console-workspace-store.ts` — `type MetadataChange = "change" | "scroll"`; `interface ConsoleWorkspaceStore { metadata; metadataRef: MutableRefObject<ConsoleWorkspaceMetadata>; commit(update: (current) => ConsoleWorkspaceMetadata, kind?: MetadataChange): void }`; `useConsoleWorkspaceStore(persist: boolean, initial?: ConsoleWorkspaceMetadata): ConsoleWorkspaceStore` (reads `broker.console.v2`, falling back to the v1 value; flushes on pagehide, visibility hidden and unmount). `src/lib/broker-console/per-key-queue.ts` — `interface PerKeyQueue { run<T>(key: string, task: () => Promise<T>): Promise<T> }`; `createPerKeyQueue(): PerKeyQueue`. `src/lib/broker-console/topic-session-refusals.ts` — `TOPIC_SESSION_REFUSALS = { staleSession: "Stale topic session:", notOpened: "Not opened in this session:", layoutChanged: "Partition layout changed:" }`; `type TopicSessionRefusal`; `topicSessionRefusal(message: string): TopicSessionRefusal | null` (Plan 1e's workspace reads use it, never a local regex).

- [ ] **Step 1: Write the failing tests**

Create `src/hooks/__tests__/useConsoleWorkspace.test.tsx`:

```tsx
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { UseBrokerConnectionsResult } from "@/hooks/useBrokerConnections";
import { brokerTargetKey, type BrokerTopicRef } from "@/lib/broker-workspace";
import { emptyConsoleWorkspace, type ConsoleWorkspaceMetadata } from "@/lib/broker-console/workspace-state";
import { ipcLoadClass } from "@/lib/broker-console/ipc-classes";
import { CONNECTION, OPEN_CONFIRM, READ_ONLY_CONNECTION, defaultHandlers, envelope } from "@/test/console-fixtures";

const ipc = vi.hoisted(() => ({ calls: [] as Array<{ command: string; args: Record<string, unknown> }>, handlers: {} as Record<string, (args: Record<string, unknown>) => unknown> }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: async (command: string, args: Record<string, unknown> = {}) => {
    ipc.calls.push({ command, args });
    const handler = ipc.handlers[command];
    if (!handler) throw new Error(`unhandled IPC ${command}`);
    return handler(args);
  },
}));
const { useConsoleWorkspace } = await import("../useConsoleWorkspace");

const ref = (shortName: string): BrokerTopicRef => ({ connectionId: "c1", configVersion: 1, environmentFingerprint: "fp-1", fullName: `persistent://public/p1/${shortName}`, tenant: "public", namespace: "p1", shortName, persistent: true });
const key = (shortName: string) => brokerTargetKey(ref(shortName));
const controller = (activeId: string | null, connections = [CONNECTION, READ_ONLY_CONNECTION]): UseBrokerConnectionsResult =>
  ({ connections, activeId, state: "ready", setActive: vi.fn(), save: vi.fn(), remove: vi.fn(), test: vi.fn(async () => undefined) });
const persisted: ConsoleWorkspaceMetadata = { ...emptyConsoleWorkspace(), tabs: [{ target: ref("orders"), tab: "overview", scrollTop: 0 }, { target: ref("idle"), tab: "config", scrollTop: 0 }], activeTabKey: key("orders") };
const confirmFor = (args: Record<string, unknown>) => envelope({ ...OPEN_CONFIRM, fullName: `persistent://public/p1/${args.topic}` });
const openedFor = (args: Record<string, unknown>) => envelope({ ...OPEN_CONFIRM, state: "opened", loadState: "loaded", fullName: `persistent://public/p1/${args.topic}` });

beforeEach(() => {
  ipc.calls.length = 0;
  ipc.handlers = defaultHandlers();
});

describe("useConsoleWorkspace", () => {
  it("debounces app_kv writes and flushes the last state on unmount (P6)", async () => {
    const writes = () => ipc.calls.filter((call) => call.command === "db_set_app_value" && JSON.stringify(call.args).includes("broker.console.v2")).length;
    const { result, unmount } = renderHook(() => useConsoleWorkspace(controller("c1"), { initialMetadata: persisted }));
    await waitFor(() => expect(result.current.sessionId).toBe("session-1"));
    act(() => { for (let top = 1; top <= 20; top += 1) result.current.setScrollTop(key("orders"), top * 10); });
    expect(writes()).toBe(0);
    await waitFor(() => expect(writes()).toBe(1), { timeout: 2_000 });
    act(() => result.current.setScrollTop(key("orders"), 999));
    unmount();
    await waitFor(() => expect(writes()).toBe(2));
    expect(JSON.stringify(ipc.calls.filter((call) => call.command === "db_set_app_value").at(-1)!.args)).toContain("999");
  });

  it("restored_tabs_issue_no_topic_ipc_until_activated", async () => {
    const { result } = renderHook(() => useConsoleWorkspace(controller("c1"), { persist: false, initialMetadata: persisted }));
    await waitFor(() => expect(result.current.sessionId).toBe("session-1"));
    expect(result.current.tabs.map((tab) => tab.status.state)).toEqual(["restored", "restored"]);
    expect(ipc.calls.map((call) => call.command)).toEqual(["broker_begin_topic_session"]);
    expect(ipc.calls.filter((call) => ipcLoadClass(call.command) === "loading")).toEqual([]);
    await act(() => result.current.activateTab(key("orders")));
    expect(ipc.calls.at(-1)).toEqual({ command: "broker_open_topic", args: { connectionId: "c1", sessionId: "session-1", tenant: "public", namespace: "p1", topic: "orders", persistent: true, confirmed: false } });
    expect(result.current.tabs[0].status.state).toBe("opened");
    expect(result.current.tabs[1].status.state).toBe("restored");
  });

  it("asks for a confirm before the first read and opens only on Open anyway", async () => {
    ipc.handlers.broker_open_topic = (args) => (args.confirmed ? openedFor(args) : confirmFor(args));
    const { result } = renderHook(() => useConsoleWorkspace(controller("c1"), { persist: false }));
    await waitFor(() => expect(result.current.sessionId).not.toBeNull());
    await act(() => result.current.openTopic(ref("idle")));
    expect(result.current.activeTab?.status.state).toBe("confirm");
    expect(result.current.pendingConfirm?.key).toBe(key("idle"));
    expect(ipc.calls.filter((call) => call.command === "broker_open_topic")).toHaveLength(1);
    await act(() => result.current.confirmOpen(key("idle")));
    expect(ipc.calls.at(-1)?.args.confirmed).toBe(true);
    expect(result.current.activeTab?.status.state).toBe("opened");
    expect(result.current.pendingConfirm).toBeNull();
  });

  it("cancel removes a tab created by that open but keeps a restored tab name-only", async () => {
    ipc.handlers.broker_open_topic = confirmFor;
    const { result } = renderHook(() => useConsoleWorkspace(controller("c1"), { persist: false, initialMetadata: persisted }));
    await waitFor(() => expect(result.current.sessionId).not.toBeNull());
    await act(() => result.current.openTopic(ref("fresh")));
    act(() => result.current.cancelOpen(key("fresh")));
    expect(result.current.tabs.map((tab) => tab.target.shortName)).toEqual(["orders", "idle"]);
    await act(() => result.current.activateTab(key("idle")));
    act(() => result.current.cancelOpen(key("idle")));
    expect(result.current.tabs.find((tab) => tab.key === key("idle"))?.status.state).toBe("restored");
  });

  it("starts a new session on every connection switch and restores the tabs", async () => {
    const { result, rerender } = renderHook(({ active }) => useConsoleWorkspace(controller(active), { persist: false, initialMetadata: persisted }), { initialProps: { active: "c1" } });
    await waitFor(() => expect(result.current.sessionId).toBe("session-1"));
    await act(() => result.current.activateTab(key("orders")));
    rerender({ active: "c2" });
    await waitFor(() => expect(result.current.sessionId).toBe("session-2"));
    expect(result.current.tabs).toEqual([]);
    rerender({ active: "c1" });
    await waitFor(() => expect(result.current.sessionId).toBe("session-3"));
    expect(result.current.tabs.map((tab) => tab.status.state)).toEqual(["restored", "restored"]);
    expect(ipc.calls.filter((call) => call.command === "broker_begin_topic_session").map((call) => call.args.connectionId)).toEqual(["c1", "c2", "c1"]);
  });

  it("a_late_open_result_from_an_older_session_is_ignored", async () => {
    let release: (value: unknown) => void = () => undefined;
    ipc.handlers.broker_open_topic = (args) => new Promise((resolve) => { release = () => resolve(openedFor(args)); });
    const { result, rerender } = renderHook(({ active }) => useConsoleWorkspace(controller(active), { persist: false, initialMetadata: persisted }), { initialProps: { active: "c1" } });
    await waitFor(() => expect(result.current.sessionId).toBe("session-1"));
    let pending: Promise<void> = Promise.resolve();
    act(() => { pending = result.current.activateTab(key("orders")); });
    rerender({ active: "c2" });
    await waitFor(() => expect(result.current.sessionId).toBe("session-2"));
    rerender({ active: "c1" });
    await waitFor(() => expect(result.current.sessionId).toBe("session-3"));
    await act(async () => { release(undefined); await pending; });
    expect(result.current.tabs.find((tab) => tab.key === key("orders"))?.status.state).toBe("restored");
  });

  it("closing an opened tab ends its reads and reconnect restores the rest", async () => {
    const test = vi.fn(async () => undefined);
    const ctrl = { ...controller("c1"), test };
    const { result } = renderHook(() => useConsoleWorkspace(ctrl, { persist: false, initialMetadata: persisted }));
    await waitFor(() => expect(result.current.sessionId).toBe("session-1"));
    await act(() => result.current.activateTab(key("orders")));
    await act(() => result.current.activateTab(key("idle")));
    act(() => result.current.closeTab(key("orders")));
    await waitFor(() => expect(ipc.calls.at(-1)).toEqual({ command: "broker_close_topic", args: { sessionId: "session-1", fullName: "persistent://public/p1/orders" } }));
    await act(() => result.current.reconnect());
    expect(test).toHaveBeenCalledWith("c1");
    await waitFor(() => expect(result.current.sessionId).toBe("session-2"));
    expect(result.current.tabs.map((tab) => [tab.target.shortName, tab.status.state])).toEqual([["idle", "restored"]]);
  });

  it("lands on Connections when the active connection is not usable", async () => {
    const broken = { ...CONNECTION, lastStatus: "unreachable" as const };
    const { result } = renderHook(() => useConsoleWorkspace(controller("c1", [broken]), { persist: false }));
    await waitFor(() => expect(result.current.destination).toBe("connections"));
  });
});
```

Run: `pnpm test:ui -- src/hooks/__tests__/useConsoleWorkspace.test.tsx`
Expected: FAIL — cannot resolve `../useConsoleWorkspace`.

- [ ] **Step 2: Implement**

Create `src/hooks/useConsoleWorkspace.ts`:

```ts
// Console navigation, persisted UI metadata and the topic-session lifecycle
// (spec §3, §4.2; Invariant 9). A new Rust topic session starts on every
// change of the active connection identity and on reconnect; every tab is
// then `restored` — shown by name only — and issues no topic read until it
// is activated through `broker_open_topic` (with its confirm when needed).
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { BrokerConnection, OpenTopicResult } from "@penguin/broker-contracts";
import { getPersistedValue, setPersistedValue } from "@/lib/app-persistence";
import { beginTopicSession, closeTopic, openTopic as openTopicIpc } from "@/lib/broker-console-client";
import { brokerTargetKey, parseBrokerTopicRef, type BrokerTopicRef } from "@/lib/broker-workspace";
import {
  CONSOLE_WORKSPACE_KEY, LEGACY_WORKSPACE_KEY, MAX_AGE_THRESHOLD_MS, MAX_CONSOLE_TABS, MIN_AGE_THRESHOLD_MS,
  ageThresholdFor, parseConsoleWorkspace, scopeFor, serializeConsoleWorkspace, withScope,
  type ConsoleDestination, type ConsoleScope, type ConsoleWorkspaceMetadata, type WorkspaceTab,
} from "@/lib/broker-console/workspace-state";
import type { UseBrokerConnectionsResult } from "./useBrokerConnections";

export type OpenedResult = Extract<OpenTopicResult, { state: "opened" }>;
export type ConfirmResult = Extract<OpenTopicResult, { state: "confirmRequired" }>;
export type TabStatus =
  | { state: "restored" } | { state: "opening" } | { state: "confirm"; result: ConfirmResult } | { state: "opened"; result: OpenedResult }
  | { state: "notFound" } | { state: "failed"; message: string } | { state: "gone"; sentence: string };
export interface ConsoleTabView { key: string; target: BrokerTopicRef; tab: WorkspaceTab; scrollTop: number; status: TabStatus }

const FAILED = new Set(["unreachable", "unauthorized", "forbidden", "tls_error"]);
export function isUsableConnection(connection: BrokerConnection | null): boolean {
  return !!connection && !FAILED.has(connection.lastStatus);
}

const matchesConnection = (ref: BrokerTopicRef, connection: BrokerConnection | null) =>
  !!connection && ref.connectionId === connection.id && ref.configVersion === connection.configVersion && ref.environmentFingerprint === connection.environmentFingerprint;

interface SessionSlot { identity: string | null; started: Promise<string> | null; value: string | null }

/** Debounce for console metadata writes to app_kv (P6). */
export const PERSIST_DEBOUNCE_MS = 400;

export function useConsoleWorkspace(controller: UseBrokerConnectionsResult, options: { persist?: boolean; initialMetadata?: ConsoleWorkspaceMetadata } = {}) {
  const persist = options.persist !== false;
  const [metadata, setMetadata] = useState<ConsoleWorkspaceMetadata>(() => options.initialMetadata
    ?? parseConsoleWorkspace(persist ? getPersistedValue(CONSOLE_WORKSPACE_KEY) : null, persist ? getPersistedValue(LEGACY_WORKSPACE_KEY) : null));
  const [statuses, setStatuses] = useState<Record<string, TabStatus>>({});
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [sessionEpoch, setSessionEpoch] = useState(0);
  const [workspaceVisible, setWorkspaceVisible] = useState(false);
  const [pendingConfirmKey, setPendingConfirmKey] = useState<string | null>(null);
  const session = useRef<SessionSlot>({ identity: null, started: null, value: null });
  const created = useRef(new Set<string>());
  const landed = useRef(false);

  const connection = controller.connections.find((row) => row.id === controller.activeId) ?? null;
  const identity = connection ? JSON.stringify([connection.id, connection.configVersion, connection.environmentFingerprint]) : null;

  // app_kv writes are debounced (P6): scrolling, typing a filter or
  // switching tabs changes metadata many times a second; one write after the
  // burst, and a final flush on unmount, keep the persisted state exact
  // without a database write per event.
  const latestMetadata = useRef(metadata);
  latestMetadata.current = metadata;
  const pendingWrite = useRef<number | null>(null);
  useEffect(() => {
    if (!persist) return;
    if (pendingWrite.current !== null) window.clearTimeout(pendingWrite.current);
    pendingWrite.current = window.setTimeout(() => {
      pendingWrite.current = null;
      setPersistedValue(CONSOLE_WORKSPACE_KEY, serializeConsoleWorkspace(latestMetadata.current));
    }, PERSIST_DEBOUNCE_MS);
  }, [metadata, persist]);
  useEffect(() => () => {
    if (pendingWrite.current === null) return;
    window.clearTimeout(pendingWrite.current);
    pendingWrite.current = null;
    setPersistedValue(CONSOLE_WORKSPACE_KEY, serializeConsoleWorkspace(latestMetadata.current));
  }, []);

  useEffect(() => {
    if (landed.current || (controller.state !== "ready" && controller.state !== "empty")) return;
    landed.current = true;
    if (!isUsableConnection(connection)) setMetadata((current) => ({ ...current, destination: "connections" }));
  }, [controller.state, connection]);

  useEffect(() => {
    setStatuses({});
    setPendingConfirmKey(null);
    setWorkspaceVisible(false);
    setSessionId(null);
    created.current.clear();
    if (!connection || !identity) { session.current = { identity: null, started: null, value: null }; return; }
    const started = beginTopicSession(connection.id);
    session.current = { identity, started, value: null };
    started.then((id) => {
      if (session.current.started !== started) return;
      session.current.value = id;
      setSessionId(id);
    }, () => undefined);
  }, [identity, sessionEpoch]);

  const tabs = useMemo<ConsoleTabView[]>(() => metadata.tabs
    .filter((tab) => matchesConnection(tab.target, connection))
    .map((tab) => { const key = brokerTargetKey(tab.target); return { key, target: tab.target, tab: tab.tab, scrollTop: tab.scrollTop, status: statuses[key] ?? { state: "restored" } }; }),
  [metadata.tabs, statuses, identity]);
  const activeTab = tabs.find((tab) => tab.key === metadata.activeTabKey) ?? null;

  const runOpen = useCallback(async (target: BrokerTopicRef, confirmed: boolean) => {
    const key = brokerTargetKey(target);
    const slot = session.current;
    if (!connection || !slot.started) return;
    setStatuses((current) => ({ ...current, [key]: { state: "opening" } }));
    let status: TabStatus;
    try {
      const id = slot.value ?? await slot.started;
      const result = await openTopicIpc(connection.id, id, { tenant: target.tenant, namespace: target.namespace, topic: target.shortName, persistent: target.persistent }, confirmed);
      const data = result.data;
      status = !data ? { state: "failed", message: result.error?.message ?? "The topic could not be opened." }
        : data.state === "opened" ? { state: "opened", result: data }
        : data.state === "confirmRequired" ? { state: "confirm", result: data }
        : { state: "notFound" };
    } catch (error) {
      status = { state: "failed", message: error instanceof Error ? error.message : String(error) };
    }
    if (session.current.started !== slot.started) return;
    setStatuses((current) => ({ ...current, [key]: status }));
    setPendingConfirmKey((current) => (status.state === "confirm" ? key : current === key ? null : current));
    if (status.state === "opened") created.current.delete(key);
  }, [connection]);

  const openTopic = useCallback(async (topic: BrokerTopicRef, opts: { confirmed?: boolean; tab?: WorkspaceTab } = {}) => {
    const target = parseBrokerTopicRef(topic);
    if (!target || !matchesConnection(target, connection)) return;
    const key = brokerTargetKey(target);
    const exists = metadata.tabs.some((tab) => brokerTargetKey(tab.target) === key);
    let evicted: BrokerTopicRef | null = null;
    let nextTabs = metadata.tabs;
    if (!exists) {
      created.current.add(key);
      if (nextTabs.length >= MAX_CONSOLE_TABS) {
        const victim = nextTabs.findIndex((tab) => brokerTargetKey(tab.target) !== metadata.activeTabKey);
        evicted = nextTabs[victim]?.target ?? null;
        nextTabs = nextTabs.filter((_, index) => index !== victim);
      }
      nextTabs = [...nextTabs, { target, tab: opts.tab ?? "overview", scrollTop: 0 }];
    } else if (opts.tab) {
      nextTabs = nextTabs.map((tab) => (brokerTargetKey(tab.target) === key ? { ...tab, tab: opts.tab! } : tab));
    }
    setMetadata((current) => ({
      ...current, destination: "topics", tabs: nextTabs, activeTabKey: key,
      recents: [{ target, lastOpenedAt: Date.now() }, ...current.recents.filter((row) => brokerTargetKey(row.target) !== key)].slice(0, 50),
    }));
    if (evicted && statuses[brokerTargetKey(evicted)]?.state === "opened" && session.current.value) void closeTopic(session.current.value, evicted.fullName).catch(() => undefined);
    setWorkspaceVisible(true);
    if (statuses[key]?.state === "opened" && !opts.confirmed) return;
    await runOpen(target, opts.confirmed ?? false);
  }, [connection, metadata.tabs, metadata.activeTabKey, statuses, runOpen]);

  const activateTab = useCallback(async (key: string) => {
    const tab = tabs.find((row) => row.key === key);
    if (!tab) return;
    setMetadata((current) => ({ ...current, destination: "topics", activeTabKey: key }));
    setWorkspaceVisible(true);
    if (tab.status.state === "restored" || tab.status.state === "failed") await runOpen(tab.target, false);
  }, [tabs, runOpen]);

  const confirmOpen = useCallback(async (key: string) => {
    const tab = tabs.find((row) => row.key === key);
    if (tab) await runOpen(tab.target, true);
  }, [tabs, runOpen]);

  const removeTab = useCallback((key: string) => {
    setMetadata((current) => {
      const index = current.tabs.findIndex((tab) => brokerTargetKey(tab.target) === key);
      const remaining = current.tabs.filter((tab) => brokerTargetKey(tab.target) !== key);
      const neighbour = remaining[Math.min(index, remaining.length - 1)];
      return { ...current, tabs: remaining, activeTabKey: current.activeTabKey === key ? (neighbour ? brokerTargetKey(neighbour.target) : null) : current.activeTabKey };
    });
    setStatuses((current) => { const next = { ...current }; delete next[key]; return next; });
  }, []);

  const cancelOpen = useCallback((key: string) => {
    setPendingConfirmKey(null);
    if (created.current.has(key)) {
      created.current.delete(key);
      removeTab(key);
      if (metadata.activeTabKey === key) setWorkspaceVisible(false);
    } else {
      setStatuses((current) => ({ ...current, [key]: { state: "restored" } }));
    }
  }, [removeTab, metadata.activeTabKey]);

  const closeTab = useCallback((key: string) => {
    const tab = tabs.find((row) => row.key === key);
    if (!tab) return;
    if (tab.status.state === "opened" && session.current.value) void closeTopic(session.current.value, tab.target.fullName).catch(() => undefined);
    created.current.delete(key);
    removeTab(key);
    if (tabs.length <= 1) setWorkspaceVisible(false);
  }, [tabs, removeTab]);

  const updateTab = useCallback((key: string, patch: { tab?: WorkspaceTab; scrollTop?: number }) => {
    setMetadata((current) => ({ ...current, tabs: current.tabs.map((tab) => (brokerTargetKey(tab.target) === key ? { ...tab, ...patch } : tab)) }));
  }, []);

  const scope = connection ? scopeFor(metadata, connection) : null;
  const setScope = useCallback((patch: Partial<Omit<ConsoleScope, "connectionId">>) => {
    if (!connection) return;
    setMetadata((current) => withScope(current, { ...scopeFor(current, connection), ...patch }));
  }, [connection]);

  const toggleFavorite = useCallback((topic: BrokerTopicRef) => {
    const target = parseBrokerTopicRef(topic);
    if (!target) return;
    const key = brokerTargetKey(target);
    setMetadata((current) => ({ ...current, favorites: current.favorites.some((row) => brokerTargetKey(row) === key)
      ? current.favorites.filter((row) => brokerTargetKey(row) !== key) : [...current.favorites, target].slice(-100) }));
  }, []);

  return {
    connection, sessionId, metadata,
    destination: metadata.destination,
    setDestination: (destination: ConsoleDestination) => setMetadata((current) => ({ ...current, destination })),
    scope, setScope,
    tabs, activeTab, workspaceVisible,
    showTopicList: () => setWorkspaceVisible(false),
    openTopic, activateTab, confirmOpen, cancelOpen,
    pendingConfirm: tabs.find((tab) => tab.key === pendingConfirmKey && tab.status.state === "confirm") ?? null,
    closeTab,
    setTabSection: (key: string, tab: WorkspaceTab) => updateTab(key, { tab }),
    setScrollTop: (key: string, scrollTop: number) => updateTab(key, { scrollTop }),
    markGone: (key: string, sentence: string) => setStatuses((current) => ({ ...current, [key]: { state: "gone", sentence } })),
    reconnect: async () => {
      if (!connection) return;
      try { await controller.test(connection.id); } finally { setSessionEpoch((value) => value + 1); }
    },
    favorites: metadata.favorites.filter((row) => matchesConnection(row, connection)),
    toggleFavorite,
    recents: metadata.recents.filter((row) => matchesConnection(row.target, connection)),
    density: metadata.density,
    setDensity: (density: "compact" | "comfortable") => setMetadata((current) => ({ ...current, density })),
    ageThresholdMs: connection ? ageThresholdFor(metadata, connection.id) : ageThresholdFor(metadata, ""),
    setAgeThresholdMs: (ms: number) => {
      if (!connection || ms < MIN_AGE_THRESHOLD_MS || ms > MAX_AGE_THRESHOLD_MS) return;
      setMetadata((current) => ({ ...current, ageThresholdMs: { ...current.ageThresholdMs, [connection.id]: ms } }));
    },
  };
}
export type UseConsoleWorkspaceResult = ReturnType<typeof useConsoleWorkspace>;
```

- [ ] **Step 3: Run to verify pass**

Run: `pnpm test:ui -- src/hooks/__tests__/useConsoleWorkspace.test.tsx`
Expected: PASS (8 tests).

- [ ] **Step 4: Commit**

```bash
git add src/hooks/useConsoleWorkspace.ts src/hooks/__tests__/useConsoleWorkspace.test.tsx
git commit -m "feat(broker-ui): console workspace hook with session-aware restored tabs and the open rule

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 9: Console shell and the three-destination navigation

**Files:**
- Create: `src/components/broker/console/shell/ConsoleNav.tsx`, `src/components/broker/console/shell/ConsoleShell.tsx`
- Create (as shipped, Ruling C19 and final review I2): `src/components/broker/console/shell/ConsoleWorkspaceTabs.tsx`, `src/components/broker/console/shell/OpenConfirmDialog.tsx`
- Create: `src/components/broker/console/__tests__/shell.test.tsx`, `src/components/broker/console/__tests__/shell-wiring.test.tsx`, `src/components/broker/console/__tests__/escape-layering.test.tsx`

**Interfaces:**
- Consumes: `ConsoleDestination` (Task 7); `console.css` (Task 4); `ConsoleTabView`, `UseConsoleWorkspaceResult` (Task 8); `openConfirmSentence` (Task 2); `InfoTip` (Task 5).
- Produces: `ConsoleNav({ destination: ConsoleDestination; onNavigate(destination: ConsoleDestination): void })` (`nav` named `Broker destinations`, buttons `Topics`, `Subscriptions`, `Connections`); `ConsoleShell({ topBar: ReactNode; destination: ConsoleDestination; onNavigate(destination: ConsoleDestination): void; density: "compact" | "comfortable"; drawer?: ReactNode; children: ReactNode })` (`section` named `Broker console`, `.bc-shell-main[data-destination]` hosting the page and the single drawer).
- Produces, as shipped (Ruling C19; Plans 1e/1f reuse these and create no second tab strip or confirm, final review M1/M2):
  - `WORKSPACE_PANEL_ID = "bc-workspace-panel"`; `ConsoleWorkspaceTabs({ tabs: ConsoleTabView[]; activeKey: string | null; onActivate(key: string): void; onClose(key: string): void })` — WAI-ARIA tabs with manual activation: `tablist` named `Open topics`; each child is a `role="none"` group `.bc-tab` (`data-selected`, `data-status`) holding the `tab` and its close button `.bc-tab-close` beside it; roving tabindex with ←/→/Home/End that only moves focus; activation (click, Enter, Space) calls `onActivate`, which is what opens a restored tab (Invariant 9); the selected tab has `aria-controls={WORKSPACE_PANEL_ID}`. (Plan 1e Task 5 adds `onShowList` with an `All topics` button, the restored-tab title and full-name accessible names.)
  - `ConsoleWorkspacePanel({ activeKey: string | null; children?: ReactNode })` — `role="tabpanel"`, `id={WORKSPACE_PANEL_ID}`, labelled by the selected tab; role-less with no active tab.
  - `OpenConfirmDialog({ pending: ConsoleTabView | null; onConfirm(key: string): void; onCancel(key: string): void })` — renders only for `pending.status.state === "confirm"`: a non-modal `alertdialog` `.bc-confirm` named `Open <shortName>?`, described (`aria-describedby="bc-confirm-text"`) by the one `openConfirmSentence`; `Cancel` focused first, then `Open anyway`; while mounted it claims Escape in the capture phase unless an inner layer is open (`.bc-popover`, `.bc-select-list`, an expanded ⓘ, or a modal dialog `[aria-modal="true"]` — final review I2), so it closes before the drawer and never under ⌘K; focus returns to the opener or the selected tab. (Plan 1e Task 6 adds the unknown-policy ⓘ.)
  - CSS (appended to `console.css`): `.bc-tabs`, `.bc-tab`, `.bc-tab-close`, `.bc-tabpanel`, `.bc-confirm`, `.bc-confirm p`, `.bc-confirm-actions`; and from Task 6: `.bc-status`, `.bc-status-item`, `.bc-status-dot`, `.bc-ramp-cell`, `.bc-env-chip`, `.bc-lock`. `.bc-confirm` is the non-modal open confirm only: modal dialogs use their own class (Plan 1f `.bc-modal`, final review M12).

- [ ] **Step 1: Write the failing test**

Create `src/components/broker/console/__tests__/shell.test.tsx`:

```tsx
import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ConsoleShell } from "../shell/ConsoleShell";

describe("ConsoleShell (spec §3)", () => {
  it("offers exactly Topics, Subscriptions and Connections and hosts one drawer", () => {
    const onNavigate = vi.fn();
    render(
      <ConsoleShell topBar={<header>Top</header>} destination="subscriptions" onNavigate={onNavigate} density="comfortable"
        drawer={<aside role="complementary" aria-label="Send to orders">Drawer</aside>}>
        Page
      </ConsoleShell>,
    );
    const console = screen.getByRole("region", { name: "Broker console" });
    expect(console).toHaveAttribute("data-density", "comfortable");
    const nav = screen.getByRole("navigation", { name: "Broker destinations" });
    expect(within(nav).getAllByRole("button").map((button) => button.getAttribute("aria-label"))).toEqual(["Topics", "Subscriptions", "Connections"]);
    expect(within(nav).getByRole("button", { name: "Subscriptions" })).toHaveAttribute("aria-current", "page");
    for (const removed of ["Dashboard", "Explorer", "Playground", "Diagnostics"]) expect(within(nav).queryByRole("button", { name: removed })).toBeNull();
    fireEvent.click(within(nav).getByRole("button", { name: "Connections" }));
    expect(onNavigate).toHaveBeenCalledWith("connections");
    const main = screen.getByRole("main");
    expect(main).toHaveAttribute("data-destination", "subscriptions");
    expect(within(main).getAllByRole("complementary")).toHaveLength(1);
  });
});
```

Run: `pnpm test:ui -- src/components/broker/console/__tests__/shell.test.tsx`
Expected: FAIL — module not found.

- [ ] **Step 2: Implement**

`src/components/broker/console/shell/ConsoleNav.tsx`:

```tsx
import { Cable, ListTree, Users, type LucideIcon } from "lucide-react";
import type { ConsoleDestination } from "@/lib/broker-console/workspace-state";

const ITEMS: Array<[ConsoleDestination, string, LucideIcon]> = [
  ["topics", "Topics", ListTree],
  ["subscriptions", "Subscriptions", Users],
  ["connections", "Connections", Cable],
];

export function ConsoleNav({ destination, onNavigate }: { destination: ConsoleDestination; onNavigate(destination: ConsoleDestination): void }) {
  return (
    <nav className="bc-nav" aria-label="Broker destinations">
      {ITEMS.map(([value, label, Icon]) => (
        <button key={value} type="button" aria-label={label} title={label} aria-current={destination === value ? "page" : undefined} onClick={() => onNavigate(value)}>
          <Icon size={16} aria-hidden="true" /><span className="bc-nav-label">{label}</span>
        </button>
      ))}
    </nav>
  );
}
```

`src/components/broker/console/shell/ConsoleShell.tsx`:

```tsx
import type { ReactNode } from "react";
import type { ConsoleDestination } from "@/lib/broker-console/workspace-state";
import { ConsoleNav } from "./ConsoleNav";
import "../console.css";

/** Top bar (48px) + nav (176px, icons under 1100px) + page, with the single
 *  shared right drawer layered inside the page area (spec §3, §5). */
export function ConsoleShell({ topBar, destination, onNavigate, density, drawer, children }: {
  topBar: ReactNode; destination: ConsoleDestination; onNavigate(destination: ConsoleDestination): void;
  density: "compact" | "comfortable"; drawer?: ReactNode; children: ReactNode;
}) {
  return (
    <section className="broker-console" aria-label="Broker console" data-density={density}>
      {topBar}
      <div className="bc-shell">
        <ConsoleNav destination={destination} onNavigate={onNavigate} />
        <main className="bc-shell-main" data-destination={destination}>
          {children}
          {drawer}
        </main>
      </div>
    </section>
  );
}
```

- [ ] **Step 3: Run to verify pass**

Run: `pnpm test:ui -- src/components/broker/console/__tests__/shell.test.tsx`
Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add src/components/broker/console/shell/ConsoleNav.tsx src/components/broker/console/shell/ConsoleShell.tsx \
  src/components/broker/console/__tests__/shell.test.tsx
git commit -m "feat(broker-ui): console shell with Topics, Subscriptions and Connections navigation

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

## Plan 1c exit check

- [ ] Run:

```bash
pnpm -F @penguin/broker-contracts build
pnpm test:ui -- src/lib/broker-console src/lib/__tests__/broker-console-client.test.ts src/components/broker/console src/hooks/__tests__/useConsoleWorkspace.test.tsx
pnpm test:ui 2>&1 | tail -5
npx tsc -p tsconfig.json --noEmit 2>&1 | tail -5
```

Expected: all console suites pass, the full UI suite still passes (the old UI is untouched), and the TypeScript check reports no errors in `src/lib/broker-console*`, `src/hooks/useConsoleWorkspace.ts` or `src/components/broker/console/**`.

## Self-review record (plan author)

- **Spec coverage:** §3 navigation (three destinations, removed destinations absent), restored tabs and activation through the open rule, multiple tabs restore tab/scroll/filters (Tasks 7–9); §3.1 top bar: switcher with environment chip and amber lock, three status indicators with latency, last-check age, retry and diagnostics link (Task 6); §3.2 value states incl. `≈`, `—`+ⓘ, idle, unknown, stale (Tasks 3, 5); §4.2/§4.3/§4.6 sentences generated from the policy (Task 2); §5 tokens, density, type, controls, responsiveness (Tasks 4, 5, 9); §9 Invariant 9 webview side (Task 8). Pages are Plans 1d–1f.
- **Placeholder scan:** none.
- **Type consistency:** `TabStatus`, `ConsoleTabView`, `UseConsoleWorkspaceResult` are the names Plans 1d–1f consume; `DisplayValue` and `MetricValue` props match; client function names match Plan 1a/1b command names.
- **As-shipped reconciliation (final review M13, 2026-10-17):** the Interfaces blocks of Tasks 2, 3, 5–9 and the File Structure now name what 1c shipped after its review rounds — `lowerBound`/`lowerBoundValue`/`valuePrefix` (G2, C13, H1), the indicator `evidence`/`stale` fields and `EVIDENCE_TTL_MS` (C16, C7), the store, per-key queue, refusal prefixes, writer and reconcile modules (C17, C18), `topicIdentityKey` and the favourites/recents identity rule (I1), the shell tabs, panel and open confirm with Escape yielding to modal dialogs (C19, I2), and the neutral unknown-policy Send sentence (H2). The step-by-step code blocks of the tasks are the original drafts; where they differ from these Interfaces, the shipped source and these Interfaces are authoritative.
