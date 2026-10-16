# Penguin Broker Console Phase 1a — Non-loading Backend Reads Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give the Rust backend every non-loading read the Phase 1 console needs — the registry entries, a Rust-enforced per-connection Admin pool, the broker runtime settings, the inactive-topic policy model, the `broker-stats/topics` snapshot, and the `broker_get_topic_summaries` / `broker_find_topic` / `broker_list_topic_names` commands — proven by a recording transport to issue only topic-list and `broker-stats/topics` requests.

**Architecture:** New reads are registered in the fail-closed `observe.rs` registry, each tagged with a `TopicLoadClass` (non-loading / loading / write) that tests use to classify every request a recording HTTP server sees. Pure modules (`runtime_settings.rs`, `inactive_policy.rs`, `stats_snapshot.rs`, `topic_summary.rs`) turn raw responses into DTOs with explicit unknowns; thin commands in `commands/summaries.rs` wire them to the `BrokerAdmin` port. TypeScript mirrors live in `packages/broker-contracts/src/console.ts` with strict parsers.

**Tech Stack:** Rust (Tauri 2 commands, reqwest 0.12, tokio, serde, `serde_path_to_error`), TypeScript (`@penguin/broker-contracts`), `node:test`.

**Spec:** `docs/superpowers/specs/2026-10-16-penguin-broker-console-redesign-design.md` (binding; amended by Phase 0) and `docs/broker/console-redesign-phase0-report.md` ("Phase 1 requirements discovered", "Open items for Phase 1"). Executors read both.

## Phase 1 plan set

Phase 1 is too large for one plan. It is split into six plans; each one ends with working, tested software and is executed in order.

| Plan | File | Delivers |
|---|---|---|
| 1a | `2026-10-16-penguin-broker-console-phase1a.md` (this file) | Non-loading backend reads, Admin pool, settings, policy model, snapshot, summaries, existence/name commands, contracts |
| 1b | `2026-10-16-penguin-broker-console-phase1b.md` | Age-scoped stats, single write verb, session gate (Invariant 9 in Rust), open rule, workspace query, create topic, live Pulsar tests |
| 1c | `2026-10-16-penguin-broker-console-phase1c.md` | Console client, pure presentation libs, visual tokens, primitives, top bar status, workspace state v2 + session hook, shell, browser harness |
| 1d | `2026-10-16-penguin-broker-console-phase1d.md` | Topics home (KPI row, virtualised table, filters), Subscriptions ranking page, ⌘K |
| 1e | `2026-10-16-penguin-broker-console-phase1e.md` | Topic workspace: open confirm, Overview/Messages shell/Subscriptions/Producers/Config, charts, gone states |
| 1f | `2026-10-16-penguin-broker-console-phase1f.md` | Send drawer, Create Topic, Connections, cutover + retirement of old destinations/commands, browser and native verification, docs |

## Global Constraints

These apply to every task in every Phase 1 plan (1a–1f).

- **Invariant 9 (spec §9):** "A background read never loads a topic the user has not opened in this session." Table, summary row, Subscriptions page, ⌘K, Send target chooser and every periodic refresh outside an opened topic's workspace use only the namespace topic lists and `broker-stats/topics`. Loading reads (`/stats`, `partitioned-stats`, `internalStats`, `examinemessage`, `messageid`, `ledger/…`, `inactiveTopicPolicies?applied=true`, and any read not proven non-loading by Phase 0 V6c) are issued only for a topic opened in this session through the §4.2 rule.
- **A read not proven non-loading by V6c is treated as loading** (spec §6.1). In this plan set that classifies `topicPartitions`, `latestSchema` and `schemaVersion` as loading too.
- **Invariant 7:** the admin allowlist contains exactly one write verb (`PUT`, create topic). Tests assert the full allowlist. **Invariant 8:** no `subscription/*/position/*` route is ever registered.
- **Invariant 6:** unknown is never rendered as zero; partial coverage is never presented as complete. A measured `0` renders `0`; unavailable renders `—` plus an ⓘ reason.
- **Backlog wording (spec §3.2, §6.1):** the broker's `msgBacklog` is labelled "Backlog" with an ⓘ tooltip saying it counts entries for batched topics; never "messages". A non-zero backlog renders with `≈`; a broker-reported `0` renders `0` without `≈`.
- **Rates (spec §6.1, Phase 0 V1b):** rates are periodic broker averages over `statsUpdateFrequencyInSecs` (60 s locally, 60 s assumed and shown as assumed when unreadable); the rate series is never sampled faster than that.
- **Runtime configuration (spec §6.1):** `GET /admin/v2/brokers/configuration/runtime` is reduced in Rust to exactly `statsUpdateFrequencyInSecs`, `brokerDeleteInactiveTopicsEnabled`, `brokerDeleteInactiveTopicsMode`, `brokerDeleteInactiveTopicsFrequencySeconds`, `brokerDeleteInactiveTopicsMaxInactiveDurationSeconds`, `brokerDeleteInactivePartitionedTopicMetadataEnabled`; the full response is never logged, cached or exported.
- **Concurrency:** at most **4** in-flight Admin requests per connection, enforced in Rust (`ADMIN_MAX_IN_FLIGHT_PER_CONNECTION = 4`).
- **Redirects:** the adapter never follows a 3xx (existing allowlist policy); a 307 is `READ_ONLY_BLOCKED`.
- **Source-scan rule (existing test `tests/broker-phase-b-docs.test.mjs`):** `observe.rs`, `adapters/pulsar/admin_rest.rs`, `ports.rs`, `commands/topic_detail.rs`, `commands/cache_read.rs` and `capability.rs` must contain no `.post(`/`.put(`/`.delete(`/`.patch(` call and no standalone `consumer` token (so no identifier such as `consumer_count` in those six files; `consumers` is allowed). New write code lives only in `adapters/pulsar/admin_write.rs` (Plan 1b).
- **File size:** every new source file stays at or under 400 lines (convention stated in `src-tauri/src/broker/commands/mod.rs`); split by responsibility when a file would grow past it.
- **Live tests** run only inside a run-scoped scratch namespace `public/penguin-p1-rs-<tag>-<pid>-<ms>` on local Pulsar 4.2.4 (container `broker-pulsar-local`, admin `http://localhost:8080`, which holds real business topics), guarded exactly like `scratch_guard` in `src-tauri/tests/broker_console_p0.rs`, with panic-safe cleanup; they are `#[ignore]` and run with `rtk proxy cargo test …`.
- **Working tree:** ~400 pre-existing uncommitted changes exist from earlier work. Treat them as current reality. **Stage only the files your task lists, by explicit path. Never `git add -A`, `git add .` or `git commit -a`.** Commit messages end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- **Commands:** Rust unit tests `cd src-tauri && rtk proxy cargo test --lib <filter>`; Rust integration tests `cd src-tauri && rtk proxy cargo test --test <file>`; contracts `pnpm -F @penguin/broker-contracts build` before any `node --test` or `pnpm test:ui` run that imports `@penguin/broker-contracts` (both resolve its `dist/`); Vitest `pnpm test:ui -- <path>`.
- **UI copy (spec §3.2):** primary UI has no explanatory sentences; errors, partial coverage and consequences keep exactly one short sentence; raw evidence lives behind ⓘ or an "Evidence" disclosure.

## Review Focus

1. **Oversized `broker-stats/topics` on a large cluster** (> the 16 MiB registry budget) → the snapshot is unavailable, the table is names-only with one sentence, and no `/stats` fallback is ever attempted. Pinned by `an_oversized_snapshot_degrades_to_names_only_without_a_stats_fallback` (Task 7).
2. **Multi-broker cluster:** topics owned by another broker are absent from the connection broker's snapshot and so show as idle (the safe direction: an extra confirm, never a missed one); the DTO says the snapshot covers only the connection's broker. Pinned by `snapshot_scope_is_reported_as_the_connection_broker_only` (Task 6).
3. **Exotic topic names** (`%`, spaces, non-ASCII, `-partition-` inside a plain name) must join the list entries to snapshot keys by exact full name, never decoded or pattern-guessed. Pinned by `exotic_names_join_lists_and_snapshot_by_exact_full_name` (Task 6).
4. **Secured broker denies `brokers/configuration/runtime` (401/403):** settings become `unauthorized`/`forbidden`, the stats frequency is 60 s **assumed** (flagged), and the before-open policy is unknown — never a guessed fact. Pinned by `settings_observation_keeps_401_and_403_distinct` (Task 3), `denied_runtime_settings_make_the_policy_unknown` (Task 4) and `denied_runtime_settings_make_the_stats_frequency_assumed` (Task 7).
5. **A subscription spread over partitions where one partition omits `consumers`:** the logical subscription's consumer count is unknown (`null` + reason), never a partial sum shown as complete. Pinned by `a_partition_without_consumers_makes_the_consumer_count_unknown` (Task 6).

## File Structure

| File | Status | Responsibility |
|---|---|---|
| `src-tauri/src/broker/observe.rs` | Modify | Registry: 4 new read ops, `TopicLoadClass`, `InactivePoliciesApplied` profile, typed builders, `classify_request_target` |
| `src-tauri/src/broker/observe_tests.rs` | Modify | Registry tests incl. checked-in fixture parity |
| `src-tauri/tests/fixtures/broker/admin-operation-registry.json` | Create | Golden list `{id, method, pathTemplate, loadClass}` shared with TS |
| `src-tauri/src/broker/admin_pool.rs` | Create | Per-connection `Semaphore(4)` registry |
| `src-tauri/src/broker/adapters/pulsar/admin_rest.rs` | Modify | `with_pool`, permit in `get_raw`, `get_optional_json`, new port methods |
| `src-tauri/src/broker/adapters/pulsar/admin_rest_tests.rs` | Modify | Pool, request-line, 307 fixture tests |
| `src-tauri/src/broker/ports.rs` | Modify | New `BrokerAdmin` methods with fail-closed defaults; `port_not_implemented` |
| `src-tauri/src/broker/runtime_settings.rs` | Create | Six-key reduction, `settings_observation` |
| `src-tauri/src/broker/inactive_policy.rs` | Create | Policy parsing and effective-policy resolution |
| `src-tauri/src/broker/stats_snapshot.rs` | Create | Parse `broker-stats/topics` for one namespace |
| `src-tauri/src/broker/topic_summary.rs` | Create | Pure aggregation: lists + snapshot → rows, coverage |
| `src-tauri/src/broker/topic_summary_tests.rs` | Create | Aggregation tests (kept separate for the 400-line cap) |
| `src-tauri/src/broker/commands/summaries.rs` | Create | `build_topic_summaries`, `find_topic_in_lists`, `list_topic_names` + commands |
| `src-tauri/src/broker/commands/mod.rs` | Modify | `admin_for_row`, `stored_runtime_settings`, `pub use summaries::*` |
| `src-tauri/src/broker/capability.rs` | Modify | `broker_settings` on `CapabilitySnapshot` |
| `src-tauri/src/broker/commands/connection.rs` | Modify | Struct literals gain `broker_settings: None` |
| `src-tauri/src/broker/mod.rs` | Modify | Register new modules |
| `src-tauri/src/lib.rs` | Modify | Register 3 commands |
| `src-tauri/tests/support/mod.rs`, `src-tauri/tests/support/recording_broker.rs` | Create | Recording HTTP broker (canned + proxy modes) |
| `src-tauri/tests/broker_console_p1_summaries.rs` | Create | Command-level + Invariant 9 recording tests, 307 summary behaviour |
| `src-tauri/tests/fixtures/broker/console-p1/*.json`, `admin-307-redirect.http` | Create | Snapshot fixture, golden wire fixtures, recorded-307 fixture |
| `packages/broker-contracts/src/observe.ts` | Modify | IDs + `ADMIN_OPERATION_LOAD_CLASS` |
| `packages/broker-contracts/src/console.ts` | Create | Phase 1 DTO types + strict parsers |
| `packages/broker-contracts/src/capability.ts`, `index.ts` | Modify | `brokerSettings`, export |
| `tests/broker-console-registry.test.mjs`, `tests/broker-console-contracts.test.mjs` | Create | Node contract tests |
| `docs/api-allowlist.md` | Modify | Phase 1 read rows (additive section) |

---

### Pre-flight: record the clippy baseline (before Task 1)

The Phase 1 clippy gates (1a/1b exit checks, 1f Task 7 and the Phase 1 exit check) measure only what Phase 1 adds: the existing tree has never been held to `-D warnings`, and Task 2 moves an existing 8-argument function. Record the baseline **before any Phase 1 change** (re-review R1). Lines are normalised to `file: level: message` (line and column dropped, so later edits that only shift lines do not count as new lints).

Run (from the repository root):

```bash
mkdir -p evidence/broker-console-p1
(cd src-tauri && rtk proxy cargo clippy --lib --tests --message-format=short 2>&1) | rtk proxy grep -E '^(src|tests)/[^ ]+: (warning|error)' | sed -E 's/:[0-9]+:[0-9]+:/:/' | sort -u > evidence/broker-console-p1/clippy-baseline.txt
wc -l evidence/broker-console-p1/clippy-baseline.txt
```

Expected: the file exists (it may be empty). It is local evidence for the gates below and is not committed. Every later clippy gate is:

```bash
(cd src-tauri && rtk proxy cargo clippy --lib --tests --message-format=short 2>&1) | rtk proxy grep -E '^(src|tests)/[^ ]+: (warning|error)' | sed -E 's/:[0-9]+:[0-9]+:/:/' | sort -u > evidence/broker-console-p1/clippy-now.txt && comm -13 evidence/broker-console-p1/clippy-baseline.txt evidence/broker-console-p1/clippy-now.txt
```

Expected: **no output** — no lint that the baseline did not already have. A line printed here is a lint introduced by Phase 1; fix the code, never the baseline.

---

### Task 1: Register the Phase 1 non-loading reads and classify every operation

**Files:**
- Modify: `src-tauri/src/broker/observe.rs` (constants near line 296, `AdminQueryProfile` ~334, `AdminOperationId` ~364–462, `spec()` ~464–562, `AdminRequest` builders ~565–866, `expected_query_profile` ~918, `request_matches_cache_identity` ~1132–1238)
- Modify: `src-tauri/src/broker/observe_tests.rs`
- Create: `src-tauri/tests/fixtures/broker/admin-operation-registry.json`
- Modify: `packages/broker-contracts/src/observe.ts:46-63`
- Create: `tests/broker-console-registry.test.mjs`
- Modify: `docs/api-allowlist.md` (append a section)

**Interfaces:**
- Consumes: existing `AdminOperationId`, `AdminRequest::build`, `validate_registered_request`.
- Produces:
  - `AdminOperationId::{BrokerStatsTopics, BrokerRuntimeConfiguration, NamespaceInactiveTopicPolicies, TopicInactiveTopicPoliciesApplied}` with ids `"brokerStatsTopics"`, `"brokerRuntimeConfiguration"`, `"namespaceInactiveTopicPolicies"`, `"topicInactiveTopicPoliciesApplied"`.
  - `pub enum TopicLoadClass { NonLoading, Loading, Write }` with `pub const fn as_str(self) -> &'static str` (`"nonLoading" | "loading" | "write"`), and `AdminOperationId::load_class(self) -> TopicLoadClass`.
  - `impl AdminHttpMethod { pub const fn as_str(self) -> &'static str }` (`"GET"`, `"PUT"`, …).
  - `AdminQueryProfile::InactivePoliciesApplied` (`"applied=true"`).
  - `pub(crate) fn AdminRequest::{broker_stats_topics() , broker_runtime_configuration(), namespace_inactive_topic_policies(tenant: &str, namespace: &str), topic_inactive_topic_policies_applied(topic: &TopicRef)} -> Result<AdminRequest, BrokerError>`.
  - `pub fn classify_request_target(method: &str, target: &str) -> Option<AdminOperationId>`.
  - TS: `ADMIN_OPERATION_IDS` gains `"listNonPersistentPartitionedTopics"` (already in Rust, missing in TS) and the four new ids; `export type TopicLoadClass = "nonLoading" | "loading" | "write"`; `export const ADMIN_OPERATION_LOAD_CLASS: Readonly<Record<AdminOperationId, TopicLoadClass>>`.

- [ ] **Step 1: Write the golden registry fixture**

Create `src-tauri/tests/fixtures/broker/admin-operation-registry.json` (order = `AdminOperationId::all()` order):

```json
[
  {"id":"brokerVersion","method":"GET","pathTemplate":"/admin/v2/brokers/version","loadClass":"nonLoading"},
  {"id":"listClusters","method":"GET","pathTemplate":"/admin/v2/clusters","loadClass":"nonLoading"},
  {"id":"listTenants","method":"GET","pathTemplate":"/admin/v2/tenants","loadClass":"nonLoading"},
  {"id":"listNamespaces","method":"GET","pathTemplate":"/admin/v2/namespaces/{tenant}","loadClass":"nonLoading"},
  {"id":"listPersistentTopics","method":"GET","pathTemplate":"/admin/v2/persistent/{tenant}/{namespace}","loadClass":"nonLoading"},
  {"id":"listPersistentPartitionedTopics","method":"GET","pathTemplate":"/admin/v2/persistent/{tenant}/{namespace}/partitioned","loadClass":"nonLoading"},
  {"id":"listNonPersistentTopics","method":"GET","pathTemplate":"/admin/v2/non-persistent/{tenant}/{namespace}","loadClass":"nonLoading"},
  {"id":"listNonPersistentPartitionedTopics","method":"GET","pathTemplate":"/admin/v2/non-persistent/{tenant}/{namespace}/partitioned","loadClass":"nonLoading"},
  {"id":"topicStats","method":"GET","pathTemplate":"/admin/v2/{domain}/{tenant}/{namespace}/{topic}/stats","loadClass":"loading"},
  {"id":"topicInternalStats","method":"GET","pathTemplate":"/admin/v2/{domain}/{tenant}/{namespace}/{topic}/internalStats","loadClass":"loading"},
  {"id":"topicPartitions","method":"GET","pathTemplate":"/admin/v2/persistent/{tenant}/{namespace}/{topic}/partitions","loadClass":"loading"},
  {"id":"topicPartitionedStats","method":"GET","pathTemplate":"/admin/v2/persistent/{tenant}/{namespace}/{topic}/partitioned-stats","loadClass":"loading"},
  {"id":"latestSchema","method":"GET","pathTemplate":"/admin/v2/schemas/{tenant}/{namespace}/{topic}/schema","loadClass":"loading"},
  {"id":"schemaVersion","method":"GET","pathTemplate":"/admin/v2/schemas/{tenant}/{namespace}/{topic}/schema/{version}","loadClass":"loading"},
  {"id":"namespaceRetention","method":"GET","pathTemplate":"/admin/v2/namespaces/{tenant}/{namespace}/retention","loadClass":"nonLoading"},
  {"id":"namespaceMessageTtl","method":"GET","pathTemplate":"/admin/v2/namespaces/{tenant}/{namespace}/messageTTL","loadClass":"nonLoading"},
  {"id":"namespaceBacklogQuotaMap","method":"GET","pathTemplate":"/admin/v2/namespaces/{tenant}/{namespace}/backlogQuotaMap","loadClass":"nonLoading"},
  {"id":"brokerStatsTopics","method":"GET","pathTemplate":"/admin/v2/broker-stats/topics","loadClass":"nonLoading"},
  {"id":"brokerRuntimeConfiguration","method":"GET","pathTemplate":"/admin/v2/brokers/configuration/runtime","loadClass":"nonLoading"},
  {"id":"namespaceInactiveTopicPolicies","method":"GET","pathTemplate":"/admin/v2/namespaces/{tenant}/{namespace}/inactiveTopicPolicies","loadClass":"nonLoading"},
  {"id":"topicInactiveTopicPoliciesApplied","method":"GET","pathTemplate":"/admin/v2/{domain}/{tenant}/{namespace}/{topic}/inactiveTopicPolicies","loadClass":"loading"}
]
```

- [ ] **Step 2: Write the failing Rust tests**

Append to `src-tauri/src/broker/observe_tests.rs` (extend the `use super::observe::{…}` list with `classify_request_target, TopicLoadClass`):

```rust
#[test]
fn registry_matches_the_checked_in_operation_fixture() {
    let fixture: Vec<serde_json::Value> = serde_json::from_str(include_str!(
        "../../tests/fixtures/broker/admin-operation-registry.json"
    ))
    .expect("registry fixture is JSON");
    let actual: Vec<serde_json::Value> = AdminOperationId::all()
        .iter()
        .map(|operation| {
            let spec = operation.spec();
            serde_json::json!({
                "id": spec.id,
                "method": spec.method.as_str(),
                "pathTemplate": spec.path_template,
                "loadClass": operation.load_class().as_str(),
            })
        })
        .collect();
    assert_eq!(actual, fixture, "update the fixture and the TS ids together");
}

#[test]
fn phase1_reads_build_exact_get_requests() {
    assert_eq!(
        AdminRequest::broker_stats_topics().unwrap().path_and_query(),
        "/admin/v2/broker-stats/topics"
    );
    assert_eq!(
        AdminRequest::broker_runtime_configuration().unwrap().path_and_query(),
        "/admin/v2/brokers/configuration/runtime"
    );
    assert_eq!(
        AdminRequest::namespace_inactive_topic_policies("public", "p 1")
            .unwrap()
            .path_and_query(),
        "/admin/v2/namespaces/public/p%201/inactiveTopicPolicies"
    );
    assert_eq!(
        AdminRequest::topic_inactive_topic_policies_applied(&topic())
            .unwrap()
            .path_and_query(),
        "/admin/v2/persistent/public/default/orders/inactiveTopicPolicies?applied=true"
    );
    let non_persistent = topic_named("public", "default", "np", false);
    assert_eq!(
        AdminRequest::topic_inactive_topic_policies_applied(&non_persistent)
            .unwrap()
            .path_and_query(),
        "/admin/v2/non-persistent/public/default/np/inactiveTopicPolicies?applied=true"
    );
}

#[test]
fn applied_policy_query_cannot_be_dropped_or_changed() {
    let path = "/admin/v2/persistent/public/default/orders/inactiveTopicPolicies";
    for query in ["", "applied=false", "applied=true&applied=true", "applied=true&isGlobal=true"] {
        assert!(
            validate_registered_request(
                AdminOperationId::TopicInactiveTopicPoliciesApplied,
                AdminHttpMethod::Get,
                path,
                query
            )
            .is_err(),
            "query {query:?} must be rejected"
        );
    }
}

#[test]
fn classify_request_target_recognises_every_typed_request() {
    let samples = [
        AdminRequest::broker_version().unwrap(),
        AdminRequest::list_persistent_topics("public", "default").unwrap(),
        AdminRequest::list_persistent_partitioned_topics("public", "default").unwrap(),
        AdminRequest::list_non_persistent_topics("public", "default").unwrap(),
        AdminRequest::list_non_persistent_partitioned_topics("public", "default").unwrap(),
        AdminRequest::topic_stats(&topic()).unwrap(),
        AdminRequest::topic_internal_stats(&topic()).unwrap(),
        AdminRequest::broker_stats_topics().unwrap(),
        AdminRequest::broker_runtime_configuration().unwrap(),
        AdminRequest::namespace_inactive_topic_policies("public", "default").unwrap(),
        AdminRequest::topic_inactive_topic_policies_applied(&topic()).unwrap(),
    ];
    for request in samples {
        assert_eq!(
            classify_request_target("GET", &request.path_and_query()),
            Some(request.operation()),
            "{}",
            request.path_and_query()
        );
    }
    assert_eq!(classify_request_target("GET", "/admin/v2/persistent/public/default/orders/subscription/s/position/1"), None);
    assert_eq!(classify_request_target("DELETE", "/admin/v2/tenants"), None);
}

#[test]
fn only_list_snapshot_and_namespace_reads_are_non_loading() {
    let non_loading: Vec<&str> = AdminOperationId::all()
        .iter()
        .filter(|operation| operation.load_class() == TopicLoadClass::NonLoading)
        .map(|operation| operation.as_str())
        .collect();
    for id in &non_loading {
        assert!(
            !id.starts_with("topic") && !id.contains("Schema") && *id != "schemaVersion",
            "{id} is a per-topic read and must be classified loading"
        );
    }
    assert_eq!(
        AdminOperationId::TopicInactiveTopicPoliciesApplied.load_class(),
        TopicLoadClass::Loading
    );
}
```

- [ ] **Step 3: Run the tests to verify they fail**

Run: `cd src-tauri && rtk proxy cargo test --lib broker::observe_tests 2>&1 | tail -20`
Expected: compile errors `no variant or associated item named 'broker_stats_topics'`, `cannot find function 'classify_request_target'`, `no method named 'load_class'`.

- [ ] **Step 4: Implement the registry additions**

In `src-tauri/src/broker/observe.rs`:

Add after `const PARTITIONED_STATS_QUERY …;`:

```rust
const INACTIVE_POLICIES_APPLIED_QUERY: &[&str] = &["applied"];
```

Add a method to `AdminHttpMethod`:

```rust
impl AdminHttpMethod {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Get => "GET",
            Self::Post => "POST",
            Self::Put => "PUT",
            Self::Patch => "PATCH",
            Self::Delete => "DELETE",
        }
    }
}
```

Add after `AdminOperationSafety`:

```rust
/// Phase 0 V6c split every topic read into two classes. A *non-loading*
/// read leaves the broker's set of loaded topics unchanged (topic lists,
/// `broker-stats/topics`, broker- and namespace-level reads); a *loading*
/// read can load an idle topic and expose a subscription-less one to
/// inactive-topic GC. A per-topic read V6c did not prove non-loading is
/// loading (spec §6.1). `Write` is the create-topic family (Plan 1b).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TopicLoadClass {
    NonLoading,
    Loading,
    Write,
}

impl TopicLoadClass {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::NonLoading => "nonLoading",
            Self::Loading => "loading",
            Self::Write => "write",
        }
    }
}
```

`AdminQueryProfile`: add the variant `InactivePoliciesApplied`, `as_str` arm `Self::InactivePoliciesApplied => "inactive-policies-applied"`, `query_string` arm `Self::InactivePoliciesApplied => "applied=true"`.

`AdminOperationId`: append the four variants after `NamespaceBacklogQuotaMap` in the enum and in `all()`; `as_str` arms:

```rust
            Self::BrokerStatsTopics => "brokerStatsTopics",
            Self::BrokerRuntimeConfiguration => "brokerRuntimeConfiguration",
            Self::NamespaceInactiveTopicPolicies => "namespaceInactiveTopicPolicies",
            Self::TopicInactiveTopicPoliciesApplied => "topicInactiveTopicPoliciesApplied",
```

`spec()` arms:

```rust
            Self::BrokerStatsTopics => (
                "/admin/v2/broker-stats/topics",
                NO_QUERY,
                AdminResourceScope::Broker,
            ),
            Self::BrokerRuntimeConfiguration => (
                "/admin/v2/brokers/configuration/runtime",
                NO_QUERY,
                AdminResourceScope::Broker,
            ),
            Self::NamespaceInactiveTopicPolicies => (
                "/admin/v2/namespaces/{tenant}/{namespace}/inactiveTopicPolicies",
                NO_QUERY,
                AdminResourceScope::NamespacePolicy,
            ),
            Self::TopicInactiveTopicPoliciesApplied => (
                "/admin/v2/{domain}/{tenant}/{namespace}/{topic}/inactiveTopicPolicies",
                INACTIVE_POLICIES_APPLIED_QUERY,
                AdminResourceScope::Topic,
            ),
```

Add the classification method inside `impl AdminOperationId`:

```rust
    pub const fn load_class(self) -> TopicLoadClass {
        match self {
            Self::BrokerVersion
            | Self::ListClusters
            | Self::ListTenants
            | Self::ListNamespaces
            | Self::ListPersistentTopics
            | Self::ListPersistentPartitionedTopics
            | Self::ListNonPersistentTopics
            | Self::ListNonPersistentPartitionedTopics
            | Self::NamespaceRetention
            | Self::NamespaceMessageTtl
            | Self::NamespaceBacklogQuotaMap
            | Self::BrokerStatsTopics
            | Self::BrokerRuntimeConfiguration
            | Self::NamespaceInactiveTopicPolicies => TopicLoadClass::NonLoading,
            Self::TopicStats
            | Self::TopicInternalStats
            | Self::TopicPartitions
            | Self::TopicPartitionedStats
            | Self::LatestSchema
            | Self::SchemaVersion
            | Self::TopicInactiveTopicPoliciesApplied => TopicLoadClass::Loading,
        }
    }
```

Builders inside `impl AdminRequest`:

```rust
    pub(crate) fn broker_stats_topics() -> Result<Self, BrokerError> {
        Self::build(
            AdminOperationId::BrokerStatsTopics,
            "/admin/v2/broker-stats/topics".to_string(),
            AdminQueryProfile::None,
        )
    }

    pub(crate) fn broker_runtime_configuration() -> Result<Self, BrokerError> {
        Self::build(
            AdminOperationId::BrokerRuntimeConfiguration,
            "/admin/v2/brokers/configuration/runtime".to_string(),
            AdminQueryProfile::None,
        )
    }

    pub(crate) fn namespace_inactive_topic_policies(
        tenant: &str,
        namespace: &str,
    ) -> Result<Self, BrokerError> {
        Self::build(
            AdminOperationId::NamespaceInactiveTopicPolicies,
            format!(
                "/admin/v2/namespaces/{}/{}/inactiveTopicPolicies",
                encode_rest_path_segment(tenant),
                encode_rest_path_segment(namespace)
            ),
            AdminQueryProfile::None,
        )
    }

    pub(crate) fn topic_inactive_topic_policies_applied(
        topic: &TopicRef,
    ) -> Result<Self, BrokerError> {
        Self::build(
            AdminOperationId::TopicInactiveTopicPoliciesApplied,
            format!("/admin/v2/{}/inactiveTopicPolicies", topic.rest_path()),
            AdminQueryProfile::InactivePoliciesApplied,
        )
    }
```

`expected_query_profile`: add the arm `AdminOperationId::TopicInactiveTopicPoliciesApplied => AdminQueryProfile::InactivePoliciesApplied.query_string(),`.

`request_matches_cache_identity`: add arms (the match is exhaustive, so the compiler enforces this):

```rust
        AdminOperationId::BrokerStatsTopics => {
            segments == ["broker-stats", "topics"]
                && tenant.is_empty()
                && namespace.is_empty()
                && topic.is_none()
                && domain == ObserveDomain::Broker
        }
        AdminOperationId::BrokerRuntimeConfiguration => {
            segments == ["brokers", "configuration", "runtime"]
                && tenant.is_empty()
                && namespace.is_empty()
                && topic.is_none()
                && domain == ObserveDomain::Broker
        }
```

and extend the namespace-policy arm to `AdminOperationId::NamespaceRetention | AdminOperationId::NamespaceMessageTtl | AdminOperationId::NamespaceBacklogQuotaMap | AdminOperationId::NamespaceInactiveTopicPolicies`, and the topic arm to include `AdminOperationId::TopicInactiveTopicPoliciesApplied` with `AdminOperationId::TopicInactiveTopicPoliciesApplied => "inactiveTopicPolicies",` in its `expected_suffix` match.

Add the classifier after `validate_registered_request`:

```rust
/// Maps an HTTP method + request target (path and optional query) back to
/// the registered operation it is, or `None` when it is not a registered
/// request. Used by recording-transport tests to prove which load class every
/// request a command issued belongs to.
pub fn classify_request_target(method: &str, target: &str) -> Option<AdminOperationId> {
    let method = match method {
        "GET" => AdminHttpMethod::Get,
        "PUT" => AdminHttpMethod::Put,
        "POST" => AdminHttpMethod::Post,
        "PATCH" => AdminHttpMethod::Patch,
        "DELETE" => AdminHttpMethod::Delete,
        _ => return None,
    };
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    AdminOperationId::all()
        .iter()
        .copied()
        .find(|operation| validate_registered_request(*operation, method, path, query).is_ok())
}
```

- [ ] **Step 5: Run the Rust tests to verify they pass**

Run: `cd src-tauri && rtk proxy cargo test --lib broker::observe 2>&1 | tail -5`
Expected: `test result: ok.` with the five new tests listed and every pre-existing `observe_tests` test still passing.

- [ ] **Step 6: Write the failing TS parity test**

Create `tests/broker-console-registry.test.mjs`:

```js
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { ADMIN_OPERATION_IDS, ADMIN_OPERATION_LOAD_CLASS } from "@penguin/broker-contracts";

const fixture = JSON.parse(
  fs.readFileSync(
    path.join(import.meta.dirname, "../src-tauri/tests/fixtures/broker/admin-operation-registry.json"),
    "utf8",
  ),
);

test("TypeScript operation ids equal the Rust registry fixture", () => {
  assert.deepEqual([...ADMIN_OPERATION_IDS].sort(), fixture.map((row) => row.id).sort());
});

test("TypeScript load classes equal the Rust registry fixture", () => {
  for (const row of fixture) {
    assert.equal(ADMIN_OPERATION_LOAD_CLASS[row.id], row.loadClass, row.id);
  }
});
```

Run: `pnpm -F @penguin/broker-contracts build && node --test tests/broker-console-registry.test.mjs`
Expected: FAIL — `ADMIN_OPERATION_LOAD_CLASS` is `undefined` and the id sets differ.

- [ ] **Step 7: Update the TS registry**

In `packages/broker-contracts/src/observe.ts`, replace `ADMIN_OPERATION_IDS` and add the load-class map:

```ts
export const ADMIN_OPERATION_IDS = [
  "brokerVersion",
  "listClusters",
  "listTenants",
  "listNamespaces",
  "listPersistentTopics",
  "listPersistentPartitionedTopics",
  "listNonPersistentTopics",
  "listNonPersistentPartitionedTopics",
  "topicStats",
  "topicInternalStats",
  "topicPartitions",
  "topicPartitionedStats",
  "latestSchema",
  "schemaVersion",
  "namespaceRetention",
  "namespaceMessageTtl",
  "namespaceBacklogQuotaMap",
  "brokerStatsTopics",
  "brokerRuntimeConfiguration",
  "namespaceInactiveTopicPolicies",
  "topicInactiveTopicPoliciesApplied",
] as const;

export type AdminOperationId = (typeof ADMIN_OPERATION_IDS)[number];

/** Phase 0 V6c read classes; mirrors `AdminOperationId::load_class` in Rust
 *  and `src-tauri/tests/fixtures/broker/admin-operation-registry.json`. */
export type TopicLoadClass = "nonLoading" | "loading" | "write";

export const ADMIN_OPERATION_LOAD_CLASS: Readonly<Record<AdminOperationId, TopicLoadClass>> = {
  brokerVersion: "nonLoading",
  listClusters: "nonLoading",
  listTenants: "nonLoading",
  listNamespaces: "nonLoading",
  listPersistentTopics: "nonLoading",
  listPersistentPartitionedTopics: "nonLoading",
  listNonPersistentTopics: "nonLoading",
  listNonPersistentPartitionedTopics: "nonLoading",
  topicStats: "loading",
  topicInternalStats: "loading",
  topicPartitions: "loading",
  topicPartitionedStats: "loading",
  latestSchema: "loading",
  schemaVersion: "loading",
  namespaceRetention: "nonLoading",
  namespaceMessageTtl: "nonLoading",
  namespaceBacklogQuotaMap: "nonLoading",
  brokerStatsTopics: "nonLoading",
  brokerRuntimeConfiguration: "nonLoading",
  namespaceInactiveTopicPolicies: "nonLoading",
  topicInactiveTopicPoliciesApplied: "loading",
};
```

- [ ] **Step 8: Document the additions**

Append to `docs/api-allowlist.md` (additive; existing sections untouched because `tests/broker-phase-b*-docs.test.mjs` pin them):

```markdown
## Phase 1 console registry additions (2026-10-16)

Spec: `docs/superpowers/specs/2026-10-16-penguin-broker-console-redesign-design.md` §6.1–§6.2, §9 Invariant 9.
Every operation now carries a load class (Phase 0 V6c). Non-loading reads leave the broker's set of
loaded topics unchanged; loading reads are issued only for a topic opened in this session. A per-topic
read V6c did not prove non-loading is classified loading. The golden list is
`src-tauri/tests/fixtures/broker/admin-operation-registry.json`, mirrored by `ADMIN_OPERATION_LOAD_CLASS`.

| Operation ID | Method | Path template | Query profile | Load class |
|---|---|---|---|---|
| `brokerStatsTopics` | GET | `/admin/v2/broker-stats/topics` | none | non-loading (V6c) |
| `brokerRuntimeConfiguration` | GET | `/admin/v2/brokers/configuration/runtime` | none; reduced in Rust to six named keys, never logged, cached or exported | non-loading |
| `namespaceInactiveTopicPolicies` | GET | `/admin/v2/namespaces/{tenant}/{namespace}/inactiveTopicPolicies` | none; 200 with an empty body means unset | non-loading |
| `topicInactiveTopicPoliciesApplied` | GET | `/admin/v2/{domain}/{tenant}/{namespace}/{topic}/inactiveTopicPolicies` | `applied=true` | loading (unprobed) |
```

- [ ] **Step 9: Run every affected suite**

Run: `pnpm -F @penguin/broker-contracts build && node --test tests/broker-console-registry.test.mjs tests/broker-phase-b-docs.test.mjs tests/broker-phase-b-b1-docs.test.mjs`
Expected: all pass (`# fail 0`).

Run: `cd src-tauri && rtk proxy cargo test --lib broker:: 2>&1 | tail -3`
Expected: `test result: ok.`

- [ ] **Step 10: Commit**

```bash
git add src-tauri/src/broker/observe.rs src-tauri/src/broker/observe_tests.rs \
  src-tauri/tests/fixtures/broker/admin-operation-registry.json \
  packages/broker-contracts/src/observe.ts tests/broker-console-registry.test.mjs docs/api-allowlist.md
git commit -m "feat(broker): register Phase 1 non-loading reads and classify every Admin operation

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 2: Enforce four in-flight Admin requests per connection in Rust

**Files:**
- Create: `src-tauri/src/broker/admin_pool.rs`
- Modify: `src-tauri/src/broker/mod.rs`
- Modify: `src-tauri/src/broker/adapters/pulsar/admin_rest.rs` (struct ~22–28, `new_with_ca` return ~133–139, `get_raw` ~171)
- Modify: `src-tauri/src/broker/adapters/pulsar/admin_rest_tests.rs`
- Modify: `src-tauri/src/broker/commands/mod.rs`
- Modify (route every existing adapter through the pool — review M4): `src-tauri/src/broker/commands/topic.rs` (~60, ~174), `src-tauri/src/broker/commands/topic_detail.rs` (~533, ~565, ~690), `src-tauri/src/broker/commands/topology.rs` (~169, ~184), `src-tauri/src/broker/commands/send.rs` (~421, ~466), `src-tauri/src/broker/capability.rs` (`discover_with_config` ~268), `src-tauri/src/broker/commands/connection.rs` (`broker_test_connection` ~454)

**Interfaces:**
- Consumes: `PulsarAdminRest::new_with_ca`; `ADMIN_OPERATION_TIMEOUT_MS` (`observe.rs`, 10 s).
- Produces:
  - `pub const ADMIN_MAX_IN_FLIGHT_PER_CONNECTION: usize = 4;`
  - `pub fn connection_admin_pool(connection_id: &str) -> std::sync::Arc<tokio::sync::Semaphore>` (same `Arc` for the same id for the process lifetime).
  - `impl PulsarAdminRest { pub fn with_pool(self, pool: Arc<Semaphore>) -> Self }`.
  - In `commands/mod.rs`: `pub(crate) fn admin_for_row(row: &ConnectionRow, token: Option<String>) -> Result<PulsarAdminRest, BrokerError>` — every command (Phase 1 and the existing topic, detail, topology and send commands) builds its adapter through this, so the four-request bound holds while both UIs coexist.
  - `capability.rs`: `pub async fn discover_with_config_pooled(pool: Option<Arc<Semaphore>>, admin_url: &str, broker_url: &str, timeout_ms: u64, tls_verify: bool, auth_type: &str, token: Option<String>, tls_ca_path: Option<&str>, read_only: bool) -> Result<CapabilitySnapshot, BrokerError>` (the body of `discover_with_config`, which becomes a `None`-pool wrapper so its existing callers and tests are unchanged); `broker_test_connection` calls the pooled variant with the connection's pool.
  - A permit wait is bounded: `acquire_admin_permit` gives up after `ADMIN_OPERATION_TIMEOUT_MS` with `BrokerErrorCode::Timeout`.

- [ ] **Step 1: Write the failing tests**

Append to `src-tauri/src/broker/adapters/pulsar/admin_rest_tests.rs`:

```rust
#[tokio::test]
async fn a_shared_pool_never_lets_more_than_four_requests_in_flight() {
    use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
    use std::sync::Arc;
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let url = local_http_url(&listener);
    let in_flight = Arc::new(AtomicUsize::new(0));
    let peak = Arc::new(AtomicUsize::new(0));
    let server = {
        let (in_flight, peak) = (in_flight.clone(), peak.clone());
        tokio::spawn(async move {
            let mut handlers = Vec::new();
            for _ in 0..10 {
                let (mut stream, _) = listener.accept().await.expect("accept");
                let (in_flight, peak) = (in_flight.clone(), peak.clone());
                handlers.push(tokio::spawn(async move {
                    let now = in_flight.fetch_add(1, SeqCst) + 1;
                    peak.fetch_max(now, SeqCst);
                    let _ = read_request(&mut stream).await;
                    tokio::time::sleep(Duration::from_millis(150)).await;
                    in_flight.fetch_sub(1, SeqCst);
                    let _ = stream
                        .write_all(&response("200 OK", "Content-Type: application/json\r\n", b"[\"standalone\"]"))
                        .await;
                }));
            }
            for handler in handlers {
                handler.await.expect("handler");
            }
        })
    };
    let pool = Arc::new(tokio::sync::Semaphore::new(
        crate::broker::admin_pool::ADMIN_MAX_IN_FLIGHT_PER_CONNECTION,
    ));
    let adapter = Arc::new(
        PulsarAdminRest::new(url, 5_000, true, None)
            .expect("adapter")
            .with_pool(pool),
    );
    let calls: Vec<_> = (0..10)
        .map(|_| {
            let adapter = adapter.clone();
            tokio::spawn(async move { adapter.list_clusters().await })
        })
        .collect();
    for call in calls {
        assert_eq!(call.await.expect("join").expect("ok"), vec!["standalone".to_string()]);
    }
    server.await.expect("server");
    let peak = peak.load(SeqCst);
    assert!(peak <= 4, "peak in-flight was {peak}");
    assert!(peak >= 2, "the fixture must overlap requests to prove anything (peak {peak})");
}

#[test]
fn the_pool_is_one_semaphore_per_connection_id() {
    use crate::broker::admin_pool::{connection_admin_pool, ADMIN_MAX_IN_FLIGHT_PER_CONNECTION};
    let a1 = connection_admin_pool("pool-test-a");
    let a2 = connection_admin_pool("pool-test-a");
    let b = connection_admin_pool("pool-test-b");
    assert!(std::sync::Arc::ptr_eq(&a1, &a2));
    assert!(!std::sync::Arc::ptr_eq(&a1, &b));
    assert_eq!(a1.available_permits(), ADMIN_MAX_IN_FLIGHT_PER_CONNECTION);
}

#[tokio::test]
async fn waiting_for_a_permit_is_bounded_by_the_admin_timeout() {
    let pool = std::sync::Arc::new(tokio::sync::Semaphore::new(1));
    let _held = pool.clone().acquire_owned().await.unwrap();
    let adapter = PulsarAdminRest::new("http://127.0.0.1:9".to_string(), 5_000, true, None).expect("adapter").with_pool(pool);
    // The production wait is ADMIN_OPERATION_TIMEOUT_MS (10 s); the bound
    // itself is what is under test, so use a short one.
    let error = adapter
        .acquire_admin_permit_within(std::time::Duration::from_millis(50))
        .await
        .expect_err("must time out, not wait forever");
    assert_eq!(error.code, crate::broker::envelope::BrokerErrorCode::Timeout);
}
```

Add to `src-tauri/src/broker/commands/mod.rs`'s test module (or `commands/summaries_tests.rs` once it exists — here, a new `#[cfg(test)] mod admin_pool_routing_tests` at the end of `commands/mod.rs`):

```rust
#[cfg(test)]
mod admin_pool_routing_tests {
    /// Review M4: no command builds an unpooled adapter. Every constructor
    /// outside `admin_for_row` would bypass the four-request bound.
    #[test]
    fn every_command_builds_its_admin_adapter_through_the_pool() {
        for (file, source) in [
            ("topic.rs", include_str!("topic.rs")),
            ("topic_detail.rs", include_str!("topic_detail.rs")),
            ("topology.rs", include_str!("topology.rs")),
            ("send.rs", include_str!("send.rs")),
        ] {
            let production = source.split("#[cfg(test)]").next().unwrap();
            assert!(!production.contains("PulsarAdminRest::new_with_ca("), "{file} builds an unpooled adapter");
        }
    }
}
```

- [ ] **Step 2: Run to verify failure**

Run: `cd src-tauri && rtk proxy cargo test --lib admin_rest::tests::a_shared_pool 2>&1 | tail -8`
Expected: compile error `could not find 'admin_pool' in 'broker'` / `no method named 'with_pool'`.

- [ ] **Step 3: Implement the pool**

Create `src-tauri/src/broker/admin_pool.rs`:

```rust
//! Per-connection Admin REST concurrency budget (spec §6.1: "Bounded
//! concurrency is enforced in Rust (4 in-flight Admin requests per
//! connection)"). The webview's polling slots (`src/lib/broker-polling.ts`)
//! bound IPC calls; one IPC call can issue several HTTP requests, so the real
//! bound must live where the HTTP requests are made. One semaphore per
//! connection id for the process lifetime; Phase 2's message read shares it.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use tokio::sync::Semaphore;

pub const ADMIN_MAX_IN_FLIGHT_PER_CONNECTION: usize = 4;

fn pools() -> &'static Mutex<HashMap<String, Arc<Semaphore>>> {
    static POOLS: OnceLock<Mutex<HashMap<String, Arc<Semaphore>>>> = OnceLock::new();
    POOLS.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn connection_admin_pool(connection_id: &str) -> Arc<Semaphore> {
    let mut map = pools().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    map.entry(connection_id.to_string())
        .or_insert_with(|| Arc::new(Semaphore::new(ADMIN_MAX_IN_FLIGHT_PER_CONNECTION)))
        .clone()
}
```

Register in `src-tauri/src/broker/mod.rs`: add `pub mod admin_pool;` (alphabetical, before `pub mod adapters;`).

In `admin_rest.rs`: add `pool: Option<std::sync::Arc<tokio::sync::Semaphore>>,` to the struct, `pool: None,` in `new_with_ca`'s `Ok(Self { … })`, and:

```rust
    /// Shares the connection's Admin budget (`broker::admin_pool`). Every
    /// request holds one permit from before it is sent until its body has
    /// been read, so at most `ADMIN_MAX_IN_FLIGHT_PER_CONNECTION` requests
    /// for one connection are ever in flight.
    pub fn with_pool(mut self, pool: std::sync::Arc<tokio::sync::Semaphore>) -> Self {
        self.pool = Some(pool);
        self
    }

    pub(crate) async fn acquire_admin_permit(
        &self,
    ) -> Result<Option<tokio::sync::OwnedSemaphorePermit>, BrokerError> {
        self.acquire_admin_permit_within(std::time::Duration::from_millis(
            crate::broker::observe::ADMIN_OPERATION_TIMEOUT_MS,
        ))
        .await
    }

    pub(crate) async fn acquire_admin_permit_within(
        &self,
        wait: std::time::Duration,
    ) -> Result<Option<tokio::sync::OwnedSemaphorePermit>, BrokerError> {
        match &self.pool {
            None => Ok(None),
            Some(pool) => {
                match tokio::time::timeout(wait, pool.clone().acquire_owned()).await {
                    Ok(Ok(permit)) => Ok(Some(permit)),
                    Ok(Err(_)) => Err(BrokerError {
                        code: BrokerErrorCode::SourceUnavailable,
                        message: "Admin request pool is closed".to_string(),
                        retryable: true,
                    }),
                    Err(_) => Err(BrokerError {
                        code: BrokerErrorCode::Timeout,
                        message: format!(
                            "No Admin request slot freed within {} ms (4 requests already in flight for this connection)",
                            wait.as_millis()
                        ),
                        retryable: true,
                    }),
                }
            }
        }
    }
```

At the top of `get_raw`, before building the URL: `let _permit = self.acquire_admin_permit().await?;`

In `commands/mod.rs` add:

```rust
use crate::broker::adapters::pulsar::admin_rest::PulsarAdminRest;
use crate::broker::envelope::BrokerError;

/// Builds the Admin adapter for a stored connection, sharing that
/// connection's Rust-enforced four-request budget.
pub(crate) fn admin_for_row(
    row: &ConnectionRow,
    token: Option<String>,
) -> Result<PulsarAdminRest, BrokerError> {
    Ok(PulsarAdminRest::new_with_ca(
        row.admin_url.clone(),
        row.timeout_ms as u64,
        row.tls_verify,
        token,
        row.tls_ca_path.as_deref(),
    )?
    .with_pool(crate::broker::admin_pool::connection_admin_pool(&row.id)))
}
```

Route the existing adapters through it. In `commands/topic.rs` (two sites), `commands/topic_detail.rs` (three sites), `commands/topology.rs` (two sites) and `commands/send.rs` (two sites), replace each block of the form

```rust
PulsarAdminRest::new_with_ca(
        row.admin_url.clone(),
        row.timeout_ms as u64,
        row.tls_verify,
        token,
        row.tls_ca_path.as_deref(),
    )
```

(written either as `PulsarAdminRest::new_with_ca(` or `crate::broker::adapters::pulsar::admin_rest::PulsarAdminRest::new_with_ca(`; the trailing `?` or `.map_err(…)` stays as it is) with `super::admin_for_row(&row, token)` — in `send.rs` `row` is already a `&ConnectionRow`, so write `super::admin_for_row(row, token)`. Remove any `use … PulsarAdminRest;` import that becomes unused.

In `capability.rs`, rename `pub async fn discover_with_config(` to `pub async fn discover_with_config_pooled(`, put `#[allow(clippy::too_many_arguments)]` directly above it (it now takes 9 parameters; the original had 8 with no allow — re-review R1), and give it a first parameter `pool: Option<std::sync::Arc<tokio::sync::Semaphore>>,`; in its body change the `match crate::broker::adapters::pulsar::admin_rest::PulsarAdminRest::new_with_ca(…) {` scrutinee to `match crate::broker::adapters::pulsar::admin_rest::PulsarAdminRest::new_with_ca(…).map(|admin| match &pool { Some(pool) => admin.with_pool(pool.clone()), None => admin }) {`. Then add the unchanged-signature wrapper:

```rust
/// Unpooled discovery for callers without a stored connection (tests,
/// the add-connection form). Stored connections use the pooled variant.
#[allow(clippy::too_many_arguments)]
pub async fn discover_with_config(
    admin_url: &str,
    broker_url: &str,
    timeout_ms: u64,
    tls_verify: bool,
    auth_type: &str,
    token: Option<String>,
    tls_ca_path: Option<&str>,
    read_only: bool,
) -> Result<CapabilitySnapshot, BrokerError> {
    discover_with_config_pooled(None, admin_url, broker_url, timeout_ms, tls_verify, auth_type, token, tls_ca_path, read_only).await
}
```

In `commands/connection.rs` `broker_test_connection`, call `capability::discover_with_config_pooled(Some(crate::broker::admin_pool::connection_admin_pool(&row.id)), &row.admin_url, …)` with the same remaining arguments.

- [ ] **Step 4: Run to verify pass**

Run: `cd src-tauri && rtk proxy cargo test --lib -- admin_rest::tests admin_pool_routing_tests 2>&1 | tail -4 && rtk proxy cargo test --test broker_capability_discovery 2>&1 | tail -2`
Expected: `test result: ok.` including `a_shared_pool_never_lets_more_than_four_requests_in_flight`, `the_pool_is_one_semaphore_per_connection_id`, `waiting_for_a_permit_is_bounded_by_the_admin_timeout` and `every_command_builds_its_admin_adapter_through_the_pool`; the capability discovery suite is unchanged and passes.

- [ ] **Step 5: Commit**

```bash
git add src-tauri/src/broker/admin_pool.rs src-tauri/src/broker/mod.rs \
  src-tauri/src/broker/adapters/pulsar/admin_rest.rs src-tauri/src/broker/adapters/pulsar/admin_rest_tests.rs \
  src-tauri/src/broker/commands/mod.rs src-tauri/src/broker/commands/topic.rs src-tauri/src/broker/commands/topic_detail.rs \
  src-tauri/src/broker/commands/topology.rs src-tauri/src/broker/commands/send.rs src-tauri/src/broker/capability.rs \
  src-tauri/src/broker/commands/connection.rs
git commit -m "feat(broker): enforce four in-flight Admin requests per connection in Rust

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 3: Read the six broker runtime settings with the capability probe

**Files:**
- Create: `src-tauri/src/broker/runtime_settings.rs`
- Modify: `src-tauri/src/broker/mod.rs`, `src-tauri/src/broker/ports.rs`, `src-tauri/src/broker/adapters/pulsar/admin_rest.rs`, `src-tauri/src/broker/adapters/pulsar/admin_rest_tests.rs`
- Modify: `src-tauri/src/broker/capability.rs` (struct ~100–128, discover ~355–380 and ~467–486), `src-tauri/src/broker/commands/connection.rs` (literals ~763, ~816)
- Create: `packages/broker-contracts/src/console.ts`
- Modify: `packages/broker-contracts/src/capability.ts`, `packages/broker-contracts/src/index.ts`

**Interfaces:**
- Consumes: `AdminRequest::broker_runtime_configuration()` (Task 1), `observe_status_for_error`.
- Produces:
  - `pub enum InactiveTopicDeleteMode { DeleteWhenNoSubscriptions, DeleteWhenSubscriptionsCaughtUp }` (wire `"delete_when_no_subscriptions"`, `"delete_when_subscriptions_caught_up"`), `pub fn InactiveTopicDeleteMode::parse(&str) -> Option<Self>`.
  - `pub struct BrokerRuntimeSettings { stats_update_frequency_secs: Option<u64>, delete_inactive_topics_enabled: Option<bool>, delete_inactive_topics_mode: Option<InactiveTopicDeleteMode>, delete_inactive_topics_frequency_secs: Option<u64>, delete_inactive_topics_max_inactive_duration_secs: Option<u64>, delete_inactive_partitioned_topic_metadata_enabled: Option<bool> }` (camelCase wire, `deny_unknown_fields`).
  - `pub fn reduce_runtime_configuration(raw: &serde_json::Value) -> Result<BrokerRuntimeSettings, BrokerError>`.
  - `pub fn settings_observation(result: Result<BrokerRuntimeSettings, BrokerError>) -> ObserveValue<BrokerRuntimeSettings>`.
  - `BrokerAdmin::get_broker_runtime_settings(&self) -> Result<BrokerRuntimeSettings, BrokerError>` (default: `Err(port_not_implemented("brokerRuntimeConfiguration"))`).
  - `pub fn port_not_implemented(operation: &str) -> BrokerError` in `ports.rs`.
  - `CapabilitySnapshot.broker_settings: Option<ObserveValue<BrokerRuntimeSettings>>` (wire `brokerSettings`, omitted when `None`).
  - TS (`console.ts`): `InactiveTopicDeleteMode`, `BrokerRuntimeSettings`, `parseBrokerRuntimeSettings(input: unknown): BrokerRuntimeSettings`; `CapabilitySnapshot.brokerSettings?: ObserveValue<BrokerRuntimeSettings>`.

- [ ] **Step 1: Write the failing Rust unit tests**

Create `src-tauri/src/broker/runtime_settings.rs` containing only the test module first:

```rust
#[cfg(test)]
mod tests {
    use super::*;
    use crate::broker::envelope::BrokerErrorCode;
    use crate::broker::observe::ObserveStatus;
    use serde_json::json;

    /// The broker policy Phase 0 V6b recorded, plus keys that must be dropped.
    fn v6b_runtime() -> serde_json::Value {
        json!({
            "statsUpdateFrequencyInSecs": "60",
            "brokerDeleteInactiveTopicsEnabled": "true",
            "brokerDeleteInactiveTopicsMode": "delete_when_no_subscriptions",
            "brokerDeleteInactiveTopicsFrequencySeconds": "60",
            "brokerDeleteInactiveTopicsMaxInactiveDurationSeconds": "",
            "brokerDeleteInactivePartitionedTopicMetadataEnabled": "false",
            "tokenSecretKey": "data:SECRET-RUNTIME-VALUE",
            "superUserRoles": "admin"
        })
    }

    #[test]
    fn reduces_exactly_the_six_named_keys() {
        let settings = reduce_runtime_configuration(&v6b_runtime()).expect("reduces");
        assert_eq!(settings.stats_update_frequency_secs, Some(60));
        assert_eq!(settings.delete_inactive_topics_enabled, Some(true));
        assert_eq!(
            settings.delete_inactive_topics_mode,
            Some(InactiveTopicDeleteMode::DeleteWhenNoSubscriptions)
        );
        assert_eq!(settings.delete_inactive_topics_frequency_secs, Some(60));
        assert_eq!(settings.delete_inactive_partitioned_topic_metadata_enabled, Some(false));
        let wire = serde_json::to_value(&settings).expect("serializes");
        assert_eq!(wire.as_object().map(|o| o.len()), Some(6));
        let printed = format!("{settings:?} {wire}");
        assert!(!printed.contains("SECRET-RUNTIME-VALUE"));
        assert!(!printed.contains("superUserRoles"));
    }

    #[test]
    fn an_unset_max_inactive_duration_falls_back_to_the_check_frequency() {
        // Pulsar's fallback; Phase 0 V6b read `maxInactiveDurationSeconds: 60`
        // through `?applied=true` with this key empty and frequency 60.
        let settings = reduce_runtime_configuration(&v6b_runtime()).unwrap();
        assert_eq!(settings.delete_inactive_topics_max_inactive_duration_secs, Some(60));
        let explicit = reduce_runtime_configuration(&json!({
            "brokerDeleteInactiveTopicsFrequencySeconds": "60",
            "brokerDeleteInactiveTopicsMaxInactiveDurationSeconds": "300"
        }))
        .unwrap();
        assert_eq!(explicit.delete_inactive_topics_max_inactive_duration_secs, Some(300));
    }

    #[test]
    fn unreadable_values_stay_unknown_instead_of_becoming_defaults() {
        let settings = reduce_runtime_configuration(&json!({
            "statsUpdateFrequencyInSecs": "sixty",
            "brokerDeleteInactiveTopicsEnabled": "yes",
            "brokerDeleteInactiveTopicsMode": "delete_sometimes"
        }))
        .unwrap();
        assert_eq!(settings.stats_update_frequency_secs, None);
        assert_eq!(settings.delete_inactive_topics_enabled, None);
        assert_eq!(settings.delete_inactive_topics_mode, None);
        assert_eq!(settings.delete_inactive_topics_frequency_secs, None);
        assert_eq!(settings.delete_inactive_topics_max_inactive_duration_secs, None);
    }

    #[test]
    fn a_non_object_runtime_configuration_is_malformed() {
        let error = reduce_runtime_configuration(&json!(["a"])).unwrap_err();
        assert_eq!(error.code, BrokerErrorCode::MalformedResponse);
    }

    #[test]
    fn settings_observation_keeps_401_and_403_distinct() {
        let denied = |code| BrokerError { code, message: "denied".into(), retryable: false };
        assert_eq!(
            settings_observation(Err(denied(BrokerErrorCode::AuthenticationFailed))).status,
            ObserveStatus::Unauthorized
        );
        assert_eq!(
            settings_observation(Err(denied(BrokerErrorCode::Forbidden))).status,
            ObserveStatus::Forbidden
        );
        let known = settings_observation(reduce_runtime_configuration(&v6b_runtime()));
        assert_eq!(known.status, ObserveStatus::Known);
        known.validate().expect("valid observation");
    }
}
```

Add `pub mod runtime_settings;` to `src-tauri/src/broker/mod.rs`.

- [ ] **Step 2: Run to verify failure**

Run: `cd src-tauri && rtk proxy cargo test --lib broker::runtime_settings 2>&1 | tail -6`
Expected: compile errors `cannot find function 'reduce_runtime_configuration'`, `cannot find type 'InactiveTopicDeleteMode'`.

- [ ] **Step 3: Implement the reduction**

Prepend to `src-tauri/src/broker/runtime_settings.rs` (above the test module):

```rust
//! The six broker runtime-configuration keys Phase 1 reads (spec §6.1,
//! "Broker settings read"). `GET /admin/v2/brokers/configuration/runtime`
//! returns every runtime key, some of them secrets; this module keeps only
//! the named keys and the raw response never leaves the adapter call that
//! reduced it. It needs superuser on secured clusters, so 401/403 is an
//! expected outcome that dependent values must show as assumed or unknown.

use crate::broker::envelope::{BrokerError, BrokerErrorCode};
use crate::broker::observe::{observe_status_for_error, ObserveFreshness, ObserveStatus, ObserveValue};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum InactiveTopicDeleteMode {
    #[serde(rename = "delete_when_no_subscriptions")]
    DeleteWhenNoSubscriptions,
    #[serde(rename = "delete_when_subscriptions_caught_up")]
    DeleteWhenSubscriptionsCaughtUp,
}

impl InactiveTopicDeleteMode {
    pub fn parse(value: &str) -> Option<Self> {
        match value.trim() {
            "delete_when_no_subscriptions" => Some(Self::DeleteWhenNoSubscriptions),
            "delete_when_subscriptions_caught_up" => Some(Self::DeleteWhenSubscriptionsCaughtUp),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BrokerRuntimeSettings {
    pub stats_update_frequency_secs: Option<u64>,
    pub delete_inactive_topics_enabled: Option<bool>,
    pub delete_inactive_topics_mode: Option<InactiveTopicDeleteMode>,
    pub delete_inactive_topics_frequency_secs: Option<u64>,
    pub delete_inactive_topics_max_inactive_duration_secs: Option<u64>,
    pub delete_inactive_partitioned_topic_metadata_enabled: Option<bool>,
}

fn scalar_text(object: &serde_json::Map<String, Value>, key: &str) -> Option<String> {
    let text = match object.get(key)? {
        Value::String(value) => value.trim().to_string(),
        Value::Number(value) => value.to_string(),
        Value::Bool(value) => value.to_string(),
        _ => return None,
    };
    (!text.is_empty()).then_some(text)
}

pub fn reduce_runtime_configuration(raw: &Value) -> Result<BrokerRuntimeSettings, BrokerError> {
    let object = raw.as_object().ok_or_else(|| BrokerError {
        code: BrokerErrorCode::MalformedResponse,
        message: "broker runtime configuration must be a JSON object".to_string(),
        retryable: false,
    })?;
    let number = |key: &str| scalar_text(object, key).and_then(|text| text.parse::<u64>().ok());
    let flag = |key: &str| match scalar_text(object, key).as_deref() {
        Some("true") => Some(true),
        Some("false") => Some(false),
        _ => None,
    };
    let frequency = number("brokerDeleteInactiveTopicsFrequencySeconds");
    Ok(BrokerRuntimeSettings {
        stats_update_frequency_secs: number("statsUpdateFrequencyInSecs"),
        delete_inactive_topics_enabled: flag("brokerDeleteInactiveTopicsEnabled"),
        delete_inactive_topics_mode: scalar_text(object, "brokerDeleteInactiveTopicsMode")
            .and_then(|text| InactiveTopicDeleteMode::parse(&text)),
        delete_inactive_topics_frequency_secs: frequency,
        delete_inactive_topics_max_inactive_duration_secs: number(
            "brokerDeleteInactiveTopicsMaxInactiveDurationSeconds",
        )
        .or(frequency),
        delete_inactive_partitioned_topic_metadata_enabled: flag(
            "brokerDeleteInactivePartitionedTopicMetadataEnabled",
        ),
    })
}

pub fn settings_observation(
    result: Result<BrokerRuntimeSettings, BrokerError>,
) -> ObserveValue<BrokerRuntimeSettings> {
    match result {
        Ok(settings) => ObserveValue::known(
            settings,
            ObserveFreshness::Live,
            chrono::Utc::now().to_rfc3339(),
        ),
        Err(error) => {
            let reason = format!("{:?}: {}", error.code, error.message);
            match observe_status_for_error(&error, false) {
                ObserveStatus::Unauthorized => ObserveValue::unauthorized(reason),
                ObserveStatus::Forbidden => ObserveValue::forbidden(reason),
                _ => ObserveValue::unknown(reason),
            }
        }
    }
}
```

- [ ] **Step 4: Run the unit tests**

Run: `cd src-tauri && rtk proxy cargo test --lib broker::runtime_settings 2>&1 | tail -4`
Expected: `test result: ok. 5 passed`.

- [ ] **Step 5: Write the failing adapter test**

Append to `admin_rest_tests.rs`:

```rust
#[tokio::test]
async fn runtime_settings_are_reduced_inside_the_adapter() {
    let body = br#"{"statsUpdateFrequencyInSecs":"60","brokerDeleteInactiveTopicsEnabled":"true","tokenSecretKey":"data:SECRET-RUNTIME-VALUE"}"#;
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let url = local_http_url(&listener);
    let task = tokio::spawn(serve_once(
        listener,
        response("200 OK", "Content-Type: application/json\r\n", body),
    ));
    let adapter = PulsarAdminRest::new(url, 1_000, true, None).expect("adapter");
    let settings = adapter.get_broker_runtime_settings().await.expect("settings");
    let request = task.await.expect("server");
    assert_exact_request_line(&request, "/admin/v2/brokers/configuration/runtime");
    assert_eq!(settings.stats_update_frequency_secs, Some(60));
    assert!(!format!("{settings:?}").contains("SECRET-RUNTIME-VALUE"));
}

#[tokio::test]
async fn a_denied_runtime_configuration_keeps_its_http_classification() {
    for (status, code) in [
        ("401 Unauthorized", BrokerErrorCode::AuthenticationFailed),
        ("403 Forbidden", BrokerErrorCode::Forbidden),
    ] {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let url = local_http_url(&listener);
        let task = tokio::spawn(serve_once(listener, response(status, "", br#"{"reason":"superuser required"}"#)));
        let adapter = PulsarAdminRest::new(url, 1_000, true, None).expect("adapter");
        let error = adapter.get_broker_runtime_settings().await.unwrap_err();
        task.await.expect("server");
        assert_eq!(error.code, code, "{status}");
    }
}
```

Run: `cd src-tauri && rtk proxy cargo test --lib admin_rest::tests::runtime 2>&1 | tail -5`
Expected: compile error `no method named 'get_broker_runtime_settings'`.

- [ ] **Step 6: Add the port method and adapter implementation**

In `ports.rs`, add above the trait:

```rust
/// Fail-closed default for port methods an adapter (or a test double) does
/// not implement. It is never a silent empty success.
pub fn port_not_implemented(operation: &str) -> BrokerError {
    BrokerError {
        code: crate::broker::envelope::BrokerErrorCode::NotSupportedHere,
        message: format!("{operation} is not implemented by this Broker adapter"),
        retryable: false,
    }
}
```

Inside `pub trait BrokerAdmin`, append:

```rust
    /// Reduced to the six Phase 1 keys before it returns; the full runtime
    /// configuration never leaves the adapter.
    async fn get_broker_runtime_settings(
        &self,
    ) -> Result<crate::broker::runtime_settings::BrokerRuntimeSettings, BrokerError> {
        Err(port_not_implemented("brokerRuntimeConfiguration"))
    }
```

In `admin_rest.rs`, inside `impl BrokerAdmin for PulsarAdminRest`:

```rust
    async fn get_broker_runtime_settings(
        &self,
    ) -> Result<crate::broker::runtime_settings::BrokerRuntimeSettings, BrokerError> {
        let raw: serde_json::Value = self
            .get_json(AdminRequest::broker_runtime_configuration()?)
            .await?;
        crate::broker::runtime_settings::reduce_runtime_configuration(&raw)
    }
```

- [ ] **Step 7: Store the settings on the capability snapshot**

In `capability.rs`, add to `CapabilitySnapshot` after `observe_operations`-equivalent position (end of struct, before `source` is fine):

```rust
    /// The six runtime keys Phase 1 needs (spec §6.1), read with this probe
    /// and on reconnect, never per refresh. `None` on snapshots written
    /// before Phase 1.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub broker_settings: Option<
        crate::broker::observe::ObserveValue<crate::broker::runtime_settings::BrokerRuntimeSettings>,
    >,
```

In `discover_with_config_pooled` (Task 2), declare `let mut broker_settings = None;` next to `let mut clusters = Vec::new();`, and at the end of the `Ok(admin) => { … }` branch (after the `list_clusters` endpoint insert):

```rust
            broker_settings = Some(crate::broker::runtime_settings::settings_observation(
                admin.get_broker_runtime_settings().await,
            ));
```

and in the returned literal add `broker_settings,`. In the `Err(error) =>` branch of adapter construction leave it `None`. Add `broker_settings: None,` to the two `CapabilitySnapshot { … }` literals in `commands/connection.rs` (~763, ~816).

- [ ] **Step 8: Write the TS contract and its failing test**

Create `packages/broker-contracts/src/console.ts`:

```ts
// packages/broker-contracts/src/console.ts
//
// Phase 1 console DTOs. Mirrors src-tauri/src/broker/{runtime_settings,
// inactive_policy,topic_summary}.rs and commands/summaries.rs field-for-field
// (camelCase). Parsers reject unknown fields and never invent defaults.
import type { SubscriptionType } from "./topic-detail.js";

export type InactiveTopicDeleteMode = "delete_when_no_subscriptions" | "delete_when_subscriptions_caught_up";

export interface BrokerRuntimeSettings {
  statsUpdateFrequencySecs: number | null;
  deleteInactiveTopicsEnabled: boolean | null;
  deleteInactiveTopicsMode: InactiveTopicDeleteMode | null;
  deleteInactiveTopicsFrequencySecs: number | null;
  deleteInactiveTopicsMaxInactiveDurationSecs: number | null;
  deleteInactivePartitionedTopicMetadataEnabled: boolean | null;
}

export class ConsoleContractError extends Error {
  constructor(message: string) { super(message); this.name = "ConsoleContractError"; }
}
const fail = (message: string): never => { throw new ConsoleContractError(message); };
export function contractRecord(value: unknown, context: string, allowed: readonly string[]): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail(`${context} must be an object`);
  const object = value as Record<string, unknown>;
  for (const key of Object.keys(object)) if (!allowed.includes(key)) fail(`${context} has an unknown field: ${key}`);
  for (const key of allowed) if (!Object.prototype.hasOwnProperty.call(object, key)) fail(`${context} is missing ${key}`);
  return object;
}
export function contractNullableCount(value: unknown, context: string): void {
  if (value !== null && !(Number.isSafeInteger(value) && (value as number) >= 0)) fail(`${context} must be a non-negative integer or null`);
}
export function contractNullableNumber(value: unknown, context: string): void {
  if (value !== null && !(typeof value === "number" && Number.isFinite(value))) fail(`${context} must be a finite number or null`);
}
export function contractNullableBool(value: unknown, context: string): void {
  if (value !== null && typeof value !== "boolean") fail(`${context} must be a boolean or null`);
}
export function contractText(value: unknown, context: string): void {
  if (typeof value !== "string" || value.length === 0) fail(`${context} must be a non-empty string`);
}
export function contractOneOf<T extends string>(value: unknown, options: readonly T[], context: string): T {
  if (typeof value !== "string" || !(options as readonly string[]).includes(value)) fail(`${context} must be one of ${options.join(", ")}`);
  return value as T;
}
export function contractSubscriptionType(value: unknown, context: string): SubscriptionType {
  if (typeof value !== "object" || value === null) return fail(`${context} must be an object`);
  const state = (value as { state?: unknown }).state;
  if (state === "named") { const o = contractRecord(value, context, ["state", "name"]); contractText(o.name, `${context}.name`); }
  else if (state === "unset" || state === "unknown") contractRecord(value, context, ["state"]);
  else fail(`${context}.state is invalid`);
  return value as SubscriptionType;
}

const DELETE_MODES = ["delete_when_no_subscriptions", "delete_when_subscriptions_caught_up"] as const;

export function parseBrokerRuntimeSettings(input: unknown): BrokerRuntimeSettings {
  const o = contractRecord(input, "broker runtime settings", [
    "statsUpdateFrequencySecs", "deleteInactiveTopicsEnabled", "deleteInactiveTopicsMode",
    "deleteInactiveTopicsFrequencySecs", "deleteInactiveTopicsMaxInactiveDurationSecs",
    "deleteInactivePartitionedTopicMetadataEnabled",
  ]);
  contractNullableCount(o.statsUpdateFrequencySecs, "statsUpdateFrequencySecs");
  contractNullableBool(o.deleteInactiveTopicsEnabled, "deleteInactiveTopicsEnabled");
  if (o.deleteInactiveTopicsMode !== null) contractOneOf(o.deleteInactiveTopicsMode, DELETE_MODES, "deleteInactiveTopicsMode");
  contractNullableCount(o.deleteInactiveTopicsFrequencySecs, "deleteInactiveTopicsFrequencySecs");
  contractNullableCount(o.deleteInactiveTopicsMaxInactiveDurationSecs, "deleteInactiveTopicsMaxInactiveDurationSecs");
  contractNullableBool(o.deleteInactivePartitionedTopicMetadataEnabled, "deleteInactivePartitionedTopicMetadataEnabled");
  return input as BrokerRuntimeSettings;
}
```

Add `export * from "./console.js";` to `packages/broker-contracts/src/index.ts`. In `capability.ts` add `import type { ObserveValue } from "./observe.js"; import type { BrokerRuntimeSettings } from "./console.js";` and the field:

```ts
  /** Spec §6.1: the six runtime keys, read with the probe and on reconnect.
   *  Absent on snapshots persisted before Phase 1. 401/403 are expected on
   *  secured clusters; dependent values are then assumed or unknown. */
  brokerSettings?: ObserveValue<BrokerRuntimeSettings>;
```

Create `tests/broker-console-contracts.test.mjs`:

```js
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseBrokerRuntimeSettings } from "@penguin/broker-contracts";

const settings = {
  statsUpdateFrequencySecs: 60,
  deleteInactiveTopicsEnabled: true,
  deleteInactiveTopicsMode: "delete_when_no_subscriptions",
  deleteInactiveTopicsFrequencySecs: 60,
  deleteInactiveTopicsMaxInactiveDurationSecs: 60,
  deleteInactivePartitionedTopicMetadataEnabled: false,
};

test("runtime settings parse and reject unknown fields", () => {
  assert.deepEqual(parseBrokerRuntimeSettings(settings), settings);
  assert.throws(() => parseBrokerRuntimeSettings({ ...settings, tokenSecretKey: "x" }), /unknown field: tokenSecretKey/);
  assert.throws(() => parseBrokerRuntimeSettings({ ...settings, deleteInactiveTopicsMode: "sometimes" }), /deleteInactiveTopicsMode/);
  assert.deepEqual(parseBrokerRuntimeSettings({ ...settings, statsUpdateFrequencySecs: null }).statsUpdateFrequencySecs, null);
});
```

- [ ] **Step 9: Run every affected suite**

Run: `cd src-tauri && rtk proxy cargo test --lib broker:: 2>&1 | tail -3`
Expected: `test result: ok.`

Run: `pnpm -F @penguin/broker-contracts build && node --test tests/broker-console-contracts.test.mjs tests/broker-phase-b-docs.test.mjs`
Expected: `# fail 0` (the docs test still finds no standalone `consumer` token and no `.put(` in `capability.rs`/`ports.rs`/`admin_rest.rs`).

- [ ] **Step 10: Commit**

```bash
git add src-tauri/src/broker/runtime_settings.rs src-tauri/src/broker/mod.rs src-tauri/src/broker/ports.rs \
  src-tauri/src/broker/adapters/pulsar/admin_rest.rs src-tauri/src/broker/adapters/pulsar/admin_rest_tests.rs \
  src-tauri/src/broker/capability.rs src-tauri/src/broker/commands/connection.rs \
  packages/broker-contracts/src/console.ts packages/broker-contracts/src/capability.ts \
  packages/broker-contracts/src/index.ts tests/broker-console-contracts.test.mjs
git commit -m "feat(broker): read the six runtime settings with the capability probe

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 4: Model the inactive-topic policy from non-loading and applied reads

**Files:**
- Create: `src-tauri/src/broker/inactive_policy.rs`
- Modify: `src-tauri/src/broker/mod.rs`, `src-tauri/src/broker/ports.rs`, `src-tauri/src/broker/adapters/pulsar/admin_rest.rs`, `src-tauri/src/broker/adapters/pulsar/admin_rest_tests.rs`

**Interfaces:**
- Consumes: `BrokerRuntimeSettings`, `InactiveTopicDeleteMode`, `settings_observation` (Task 3); `AdminRequest::{namespace_inactive_topic_policies, topic_inactive_topic_policies_applied}` (Task 1).
- Produces:
  - `pub struct InactiveTopicPolicies { pub mode: Option<InactiveTopicDeleteMode>, pub max_inactive_seconds: Option<u64>, pub delete_while_inactive: Option<bool> }`.
  - `pub enum InactivePolicySource { Topic, Namespace, Broker, Undetermined }` (wire camelCase).
  - `pub struct EffectiveInactivePolicy { pub deletes: bool, pub mode: Option<InactiveTopicDeleteMode>, pub max_inactive_seconds: Option<u64>, pub check_frequency_seconds: Option<u64>, pub source: InactivePolicySource, pub partitioned_metadata_deleted: Option<bool> }` (camelCase, `deny_unknown_fields`).
  - `pub fn parse_inactive_topic_policies(body: Option<&serde_json::Value>) -> Result<Option<InactiveTopicPolicies>, BrokerError>`.
  - `pub fn resolve_before_open(namespace: &Result<Option<InactiveTopicPolicies>, BrokerError>, settings: Option<&ObserveValue<BrokerRuntimeSettings>>) -> ObserveValue<EffectiveInactivePolicy>` — the only resolution allowed before a topic is opened (namespace policy + broker keys, spec §4.2).
  - `pub fn resolve_applied(applied: &Result<Option<InactiveTopicPolicies>, BrokerError>, namespace: &Result<Option<InactiveTopicPolicies>, BrokerError>, settings: Option<&ObserveValue<BrokerRuntimeSettings>>) -> ObserveValue<EffectiveInactivePolicy>` — for an opened topic (Plan 1b workspace).
  - `BrokerAdmin::get_namespace_inactive_topic_policies(&self, tenant: &str, namespace: &str) -> Result<Option<serde_json::Value>, BrokerError>` and `BrokerAdmin::get_topic_inactive_topic_policies_applied(&self, topic: &TopicRef) -> Result<Option<serde_json::Value>, BrokerError>` (both: `Ok(None)` for a 200 with an empty body; default `Err(port_not_implemented(…))`).

- [ ] **Step 1: Write the failing unit tests**

Create `src-tauri/src/broker/inactive_policy.rs` with the test module only, and add `pub mod inactive_policy;` to `broker/mod.rs`:

```rust
#[cfg(test)]
mod tests {
    use super::*;
    use crate::broker::envelope::BrokerErrorCode;
    use crate::broker::observe::{ObserveFreshness, ObserveStatus, ObserveValue};
    use crate::broker::runtime_settings::{settings_observation, BrokerRuntimeSettings, InactiveTopicDeleteMode};
    use serde_json::json;

    fn v6b_settings() -> ObserveValue<BrokerRuntimeSettings> {
        ObserveValue::known(
            BrokerRuntimeSettings {
                stats_update_frequency_secs: Some(60),
                delete_inactive_topics_enabled: Some(true),
                delete_inactive_topics_mode: Some(InactiveTopicDeleteMode::DeleteWhenNoSubscriptions),
                delete_inactive_topics_frequency_secs: Some(60),
                delete_inactive_topics_max_inactive_duration_secs: Some(60),
                delete_inactive_partitioned_topic_metadata_enabled: Some(false),
            },
            ObserveFreshness::Live,
            "2026-10-16T08:00:00Z",
        )
    }
    fn denied(code: BrokerErrorCode) -> BrokerError {
        BrokerError { code, message: "denied".into(), retryable: false }
    }

    #[test]
    fn an_empty_or_null_policy_body_means_unset() {
        assert_eq!(parse_inactive_topic_policies(None).unwrap(), None);
        assert_eq!(parse_inactive_topic_policies(Some(&json!(null))).unwrap(), None);
        assert_eq!(parse_inactive_topic_policies(Some(&json!({}))).unwrap(), None);
    }

    #[test]
    fn a_policy_body_parses_every_field_and_rejects_unknown_modes() {
        let parsed = parse_inactive_topic_policies(Some(&json!({
            "inactiveTopicDeleteMode": "delete_when_subscriptions_caught_up",
            "maxInactiveDurationSeconds": 300,
            "deleteWhileInactive": true
        })))
        .unwrap()
        .unwrap();
        assert_eq!(parsed.mode, Some(InactiveTopicDeleteMode::DeleteWhenSubscriptionsCaughtUp));
        assert_eq!(parsed.max_inactive_seconds, Some(300));
        assert_eq!(parsed.delete_while_inactive, Some(true));
        let bad = parse_inactive_topic_policies(Some(&json!({"inactiveTopicDeleteMode": "sometimes"})));
        assert_eq!(bad.unwrap_err().code, BrokerErrorCode::MalformedResponse);
    }

    #[test]
    fn the_v6b_broker_default_deletes_subscriptionless_topics() {
        let policy = resolve_before_open(&Ok(None), Some(&v6b_settings()));
        assert_eq!(policy.status, ObserveStatus::Known);
        let value = policy.value.unwrap();
        assert!(value.deletes);
        assert_eq!(value.mode, Some(InactiveTopicDeleteMode::DeleteWhenNoSubscriptions));
        assert_eq!(value.max_inactive_seconds, Some(60));
        assert_eq!(value.check_frequency_seconds, Some(60));
        assert_eq!(value.source, InactivePolicySource::Broker);
        assert_eq!(value.partitioned_metadata_deleted, Some(false));
    }

    #[test]
    fn a_namespace_policy_overrides_the_broker_keys() {
        let namespace = Ok(Some(InactiveTopicPolicies {
            mode: Some(InactiveTopicDeleteMode::DeleteWhenNoSubscriptions),
            max_inactive_seconds: Some(60),
            delete_while_inactive: Some(false),
        }));
        let value = resolve_before_open(&namespace, Some(&v6b_settings())).value.unwrap();
        assert!(!value.deletes);
        assert_eq!(value.source, InactivePolicySource::Namespace);
    }

    #[test]
    fn a_disabled_broker_policy_does_not_delete() {
        let mut settings = v6b_settings();
        settings.value.as_mut().unwrap().delete_inactive_topics_enabled = Some(false);
        let value = resolve_before_open(&Ok(None), Some(&settings)).value.unwrap();
        assert!(!value.deletes);
    }

    #[test]
    fn denied_runtime_settings_make_the_policy_unknown() {
        let forbidden = settings_observation(Err(denied(BrokerErrorCode::Forbidden)));
        let policy = resolve_before_open(&Ok(None), Some(&forbidden));
        assert_eq!(policy.status, ObserveStatus::Unknown);
        assert!(policy.reason.as_deref().unwrap().contains("Forbidden"));
        let never_probed = resolve_before_open(&Ok(None), None);
        assert_eq!(never_probed.status, ObserveStatus::Unknown);
    }

    #[test]
    fn an_unreadable_namespace_policy_is_reported_not_guessed() {
        let policy = resolve_before_open(&Err(denied(BrokerErrorCode::Forbidden)), Some(&v6b_settings()));
        assert_eq!(policy.status, ObserveStatus::Forbidden);
    }

    #[test]
    fn applied_policies_are_attributed_to_the_level_they_came_from() {
        let broker_default = InactiveTopicPolicies {
            mode: Some(InactiveTopicDeleteMode::DeleteWhenNoSubscriptions),
            max_inactive_seconds: Some(60),
            delete_while_inactive: Some(true),
        };
        let pinned = InactiveTopicPolicies { delete_while_inactive: Some(false), ..broker_default.clone() };
        let settings = v6b_settings();
        let source = |applied: &InactiveTopicPolicies, namespace: Result<Option<InactiveTopicPolicies>, BrokerError>| {
            resolve_applied(&Ok(Some(applied.clone())), &namespace, Some(&settings)).value.unwrap().source
        };
        assert_eq!(source(&broker_default, Ok(None)), InactivePolicySource::Broker);
        assert_eq!(source(&pinned, Ok(None)), InactivePolicySource::Topic);
        assert_eq!(source(&pinned, Ok(Some(pinned.clone()))), InactivePolicySource::Namespace);
        assert_eq!(source(&pinned, Err(denied(BrokerErrorCode::Forbidden))), InactivePolicySource::Undetermined);
        let unknown_broker = resolve_applied(&Ok(Some(pinned.clone())), &Ok(None), None).value.unwrap();
        assert_eq!(unknown_broker.source, InactivePolicySource::Undetermined);
        assert!(!unknown_broker.deletes);
    }
}
```

- [ ] **Step 2: Run to verify failure**

Run: `cd src-tauri && rtk proxy cargo test --lib broker::inactive_policy 2>&1 | tail -6`
Expected: compile errors `cannot find function 'parse_inactive_topic_policies'`, `cannot find function 'resolve_before_open'`.

- [ ] **Step 3: Implement the policy model**

Prepend to `src-tauri/src/broker/inactive_policy.rs`:

```rust
//! Inactive-topic policy (spec §4.2, §4.6, §6.2; Phase 0 V6b). The broker
//! deletes a loaded topic with no subscriptions (or with caught-up
//! subscriptions, by mode) once it has been inactive for
//! `maxInactiveDurationSeconds`, checked every
//! `brokerDeleteInactiveTopicsFrequencySeconds`. The app reads the effective
//! policy with GETs only and shows the consequence; it never sets a policy.
//! Before a topic is opened, only the namespace policy and the broker keys
//! are non-loading sources (`?applied=true` is a loading read).

use crate::broker::envelope::{BrokerError, BrokerErrorCode};
use crate::broker::observe::{observe_status_for_error, ObserveFreshness, ObserveStatus, ObserveValue};
use crate::broker::runtime_settings::{BrokerRuntimeSettings, InactiveTopicDeleteMode};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InactiveTopicPolicies {
    pub mode: Option<InactiveTopicDeleteMode>,
    pub max_inactive_seconds: Option<u64>,
    pub delete_while_inactive: Option<bool>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum InactivePolicySource {
    Topic,
    Namespace,
    Broker,
    Undetermined,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EffectiveInactivePolicy {
    pub deletes: bool,
    pub mode: Option<InactiveTopicDeleteMode>,
    pub max_inactive_seconds: Option<u64>,
    pub check_frequency_seconds: Option<u64>,
    pub source: InactivePolicySource,
    pub partitioned_metadata_deleted: Option<bool>,
}

fn malformed(message: impl Into<String>) -> BrokerError {
    BrokerError { code: BrokerErrorCode::MalformedResponse, message: message.into(), retryable: false }
}

/// `GET …/inactiveTopicPolicies` answers 200 with an empty body when unset
/// (Phase 0 V6b), which the adapter returns as `None`.
pub fn parse_inactive_topic_policies(
    body: Option<&Value>,
) -> Result<Option<InactiveTopicPolicies>, BrokerError> {
    let Some(value) = body else { return Ok(None) };
    if value.is_null() {
        return Ok(None);
    }
    let object = value
        .as_object()
        .ok_or_else(|| malformed("inactive-topic policy must be a JSON object"))?;
    if object.is_empty() {
        return Ok(None);
    }
    let mode = match object.get("inactiveTopicDeleteMode") {
        None | Some(Value::Null) => None,
        Some(Value::String(text)) => Some(
            InactiveTopicDeleteMode::parse(text)
                .ok_or_else(|| malformed(format!("unknown inactiveTopicDeleteMode {text:?}")))?,
        ),
        Some(_) => return Err(malformed("inactiveTopicDeleteMode must be a string")),
    };
    let max_inactive_seconds = match object.get("maxInactiveDurationSeconds") {
        None | Some(Value::Null) => None,
        Some(Value::Number(number)) => number.as_i64().filter(|value| *value >= 0).map(|value| value as u64),
        Some(_) => return Err(malformed("maxInactiveDurationSeconds must be a number")),
    };
    let delete_while_inactive = match object.get("deleteWhileInactive") {
        None | Some(Value::Null) => None,
        Some(Value::Bool(flag)) => Some(*flag),
        Some(_) => return Err(malformed("deleteWhileInactive must be a boolean")),
    };
    Ok(Some(InactiveTopicPolicies { mode, max_inactive_seconds, delete_while_inactive }))
}

fn known(policy: EffectiveInactivePolicy) -> ObserveValue<EffectiveInactivePolicy> {
    ObserveValue::known(policy, ObserveFreshness::Live, chrono::Utc::now().to_rfc3339())
}

fn unavailable(error: &BrokerError, what: &str) -> ObserveValue<EffectiveInactivePolicy> {
    let reason = format!("{what} unreadable ({:?}: {})", error.code, error.message);
    match observe_status_for_error(error, false) {
        ObserveStatus::Unauthorized => ObserveValue::unauthorized(reason),
        ObserveStatus::Forbidden => ObserveValue::forbidden(reason),
        _ => ObserveValue::unknown(reason),
    }
}

fn known_settings(
    settings: Option<&ObserveValue<BrokerRuntimeSettings>>,
) -> Result<&BrokerRuntimeSettings, String> {
    match settings {
        None => Err("broker runtime settings were not probed for this connection".to_string()),
        Some(observation) if observation.status == ObserveStatus::Known => observation
            .value
            .as_ref()
            .ok_or_else(|| "broker runtime settings observation carried no value".to_string()),
        Some(observation) => Err(observation
            .reason
            .clone()
            .unwrap_or_else(|| format!("broker runtime settings {:?}", observation.status))),
    }
}

fn broker_policy(settings: &BrokerRuntimeSettings) -> Option<EffectiveInactivePolicy> {
    Some(EffectiveInactivePolicy {
        deletes: settings.delete_inactive_topics_enabled?,
        mode: settings.delete_inactive_topics_mode,
        max_inactive_seconds: settings.delete_inactive_topics_max_inactive_duration_secs,
        check_frequency_seconds: settings.delete_inactive_topics_frequency_secs,
        source: InactivePolicySource::Broker,
        partitioned_metadata_deleted: settings.delete_inactive_partitioned_topic_metadata_enabled,
    })
}

pub fn resolve_before_open(
    namespace: &Result<Option<InactiveTopicPolicies>, BrokerError>,
    settings: Option<&ObserveValue<BrokerRuntimeSettings>>,
) -> ObserveValue<EffectiveInactivePolicy> {
    let settings = known_settings(settings);
    match namespace {
        Err(error) => unavailable(error, "Namespace inactive-topic policy"),
        Ok(Some(policy)) if policy.delete_while_inactive.is_some() => {
            let broker = settings.as_ref().ok();
            known(EffectiveInactivePolicy {
                deletes: policy.delete_while_inactive.unwrap_or(false),
                mode: policy.mode,
                max_inactive_seconds: policy.max_inactive_seconds,
                check_frequency_seconds: broker.and_then(|s| s.delete_inactive_topics_frequency_secs),
                source: InactivePolicySource::Namespace,
                partitioned_metadata_deleted: broker
                    .and_then(|s| s.delete_inactive_partitioned_topic_metadata_enabled),
            })
        }
        Ok(_) => match settings {
            Err(reason) => ObserveValue::unknown(format!(
                "Broker inactive-topic settings unreadable: {reason}"
            )),
            Ok(settings) => match broker_policy(settings) {
                Some(policy) => known(policy),
                None => ObserveValue::unknown(
                    "The broker did not report brokerDeleteInactiveTopicsEnabled.",
                ),
            },
        },
    }
}

pub fn resolve_applied(
    applied: &Result<Option<InactiveTopicPolicies>, BrokerError>,
    namespace: &Result<Option<InactiveTopicPolicies>, BrokerError>,
    settings: Option<&ObserveValue<BrokerRuntimeSettings>>,
) -> ObserveValue<EffectiveInactivePolicy> {
    let policy = match applied {
        Err(error) => return unavailable(error, "Applied inactive-topic policy"),
        Ok(None) => return ObserveValue::unknown("The broker returned no applied inactive-topic policy."),
        Ok(Some(policy)) => policy,
    };
    let Some(deletes) = policy.delete_while_inactive else {
        return ObserveValue::unknown("The applied inactive-topic policy omitted deleteWhileInactive.");
    };
    let broker_settings = known_settings(settings).ok();
    let broker = broker_settings.and_then(broker_policy);
    let matches_broker = broker.as_ref().is_some_and(|b| {
        b.deletes == deletes && b.mode == policy.mode && b.max_inactive_seconds == policy.max_inactive_seconds
    });
    let source = match namespace {
        Ok(Some(level)) if level == policy => InactivePolicySource::Namespace,
        Ok(None) if matches_broker => InactivePolicySource::Broker,
        Ok(None) if broker.is_none() => InactivePolicySource::Undetermined,
        Ok(_) => InactivePolicySource::Topic,
        Err(_) => InactivePolicySource::Undetermined,
    };
    known(EffectiveInactivePolicy {
        deletes,
        mode: policy.mode,
        max_inactive_seconds: policy.max_inactive_seconds,
        check_frequency_seconds: broker_settings.and_then(|s| s.delete_inactive_topics_frequency_secs),
        source,
        partitioned_metadata_deleted: broker_settings
            .and_then(|s| s.delete_inactive_partitioned_topic_metadata_enabled),
    })
}
```

- [ ] **Step 4: Run the unit tests**

Run: `cd src-tauri && rtk proxy cargo test --lib broker::inactive_policy 2>&1 | tail -4`
Expected: `test result: ok. 8 passed`.

- [ ] **Step 5: Write the failing adapter tests**

Append to `admin_rest_tests.rs`:

```rust
#[tokio::test]
async fn inactive_policy_reads_use_exact_get_paths_and_treat_an_empty_body_as_unset() {
    let topic = TopicRef { tenant: "public".into(), namespace: "p1".into(), topic: "orders".into(), persistent: true };
    for (body, expected) in [(&b""[..], None), (&br#"{"deleteWhileInactive":false}"#[..], Some(serde_json::json!({"deleteWhileInactive": false})))] {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let url = local_http_url(&listener);
        let task = tokio::spawn(serve_once(listener, response("200 OK", "", body)));
        let adapter = PulsarAdminRest::new(url, 1_000, true, None).expect("adapter");
        let result = adapter.get_namespace_inactive_topic_policies("public", "p1").await.expect("ok");
        assert_eq!(result, expected);
        assert_exact_request_line(&task.await.expect("server"), "/admin/v2/namespaces/public/p1/inactiveTopicPolicies");
    }
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let url = local_http_url(&listener);
    let task = tokio::spawn(serve_once(listener, response("200 OK", "", b"")));
    let adapter = PulsarAdminRest::new(url, 1_000, true, None).expect("adapter");
    assert_eq!(adapter.get_topic_inactive_topic_policies_applied(&topic).await.expect("ok"), None);
    assert_exact_request_line(
        &task.await.expect("server"),
        "/admin/v2/persistent/public/p1/orders/inactiveTopicPolicies?applied=true",
    );
}
```

Run: `cd src-tauri && rtk proxy cargo test --lib admin_rest::tests::inactive_policy 2>&1 | tail -5`
Expected: compile error `no method named 'get_namespace_inactive_topic_policies'`.

- [ ] **Step 6: Add the port methods and adapter implementation**

Append inside `pub trait BrokerAdmin` (ports.rs):

```rust
    /// `Ok(None)` when the broker answers 200 with an empty body (unset).
    async fn get_namespace_inactive_topic_policies(
        &self,
        _tenant: &str,
        _namespace: &str,
    ) -> Result<Option<serde_json::Value>, BrokerError> {
        Err(port_not_implemented("namespaceInactiveTopicPolicies"))
    }
    /// Loading read (spec §6.1): only for a topic opened in this session.
    async fn get_topic_inactive_topic_policies_applied(
        &self,
        _topic: &TopicRef,
    ) -> Result<Option<serde_json::Value>, BrokerError> {
        Err(port_not_implemented("topicInactiveTopicPoliciesApplied"))
    }
```

In `admin_rest.rs`, add next to `get_json`:

```rust
    /// Like `get_json`, but a 2xx with an empty (or whitespace) body is an
    /// explicit "unset" (`None`), as Pulsar's policy endpoints answer.
    async fn get_optional_json(
        &self,
        request: AdminRequest,
    ) -> Result<Option<serde_json::Value>, BrokerError> {
        let body = self.get_raw(&request).await?;
        if body.trim().is_empty() {
            return Ok(None);
        }
        serde_json::from_str(&body).map(Some).map_err(|e| BrokerError {
            code: BrokerErrorCode::MalformedResponse,
            message: e.to_string(),
            retryable: false,
        })
    }
```

and inside `impl BrokerAdmin for PulsarAdminRest`:

```rust
    async fn get_namespace_inactive_topic_policies(
        &self,
        tenant: &str,
        namespace: &str,
    ) -> Result<Option<serde_json::Value>, BrokerError> {
        self.get_optional_json(AdminRequest::namespace_inactive_topic_policies(tenant, namespace)?)
            .await
    }

    async fn get_topic_inactive_topic_policies_applied(
        &self,
        topic: &TopicRef,
    ) -> Result<Option<serde_json::Value>, BrokerError> {
        self.get_optional_json(AdminRequest::topic_inactive_topic_policies_applied(topic)?)
            .await
    }
```

- [ ] **Step 7: Run to verify pass**

Run: `cd src-tauri && rtk proxy cargo test --lib broker:: 2>&1 | tail -3`
Expected: `test result: ok.`

- [ ] **Step 8: Commit**

```bash
git add src-tauri/src/broker/inactive_policy.rs src-tauri/src/broker/mod.rs src-tauri/src/broker/ports.rs \
  src-tauri/src/broker/adapters/pulsar/admin_rest.rs src-tauri/src/broker/adapters/pulsar/admin_rest_tests.rs
git commit -m "feat(broker): model the effective inactive-topic policy from GET-only sources

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 5: Parse one namespace out of the `broker-stats/topics` snapshot

**Files:**
- Create: `src-tauri/src/broker/stats_snapshot.rs`
- Create: `src-tauri/tests/fixtures/broker/console-p1/broker-stats-topics.json`
- Modify: `src-tauri/src/broker/mod.rs`, `src-tauri/src/broker/ports.rs`, `src-tauri/src/broker/adapters/pulsar/admin_rest.rs`, `src-tauri/src/broker/adapters/pulsar/admin_rest_tests.rs`

**Interfaces:**
- Consumes: `AdminRequest::broker_stats_topics()` (Task 1); `stats_sentinels::normalize_subscription_type` (`pub(super)` in `broker`).
- Produces:
  - `pub struct SnapshotSubscription { pub sub_type: SubscriptionType, pub msg_backlog: Option<u64>, pub msg_rate_out: Option<f64>, pub consumer_count: Option<u64> }`.
  - `pub struct SnapshotTopic { pub msg_rate_in: Option<f64>, pub msg_rate_out: Option<f64>, pub storage_size: Option<u64>, pub backlog_size: Option<u64>, pub publisher_count: Option<u64>, pub subscriptions: Option<BTreeMap<String, SnapshotSubscription>> }` — `None` means the key was absent (unknown), never an empty list.
  - `pub struct NamespaceSnapshot { pub topics: BTreeMap<String, SnapshotTopic> }` keyed by exact physical full name.
  - `pub fn parse_namespace_snapshot(raw: &serde_json::Value, tenant: &str, namespace: &str) -> Result<NamespaceSnapshot, BrokerError>`.
  - `BrokerAdmin::get_broker_stats_topics(&self) -> Result<serde_json::Value, BrokerError>` (default `Err(port_not_implemented("brokerStatsTopics"))`).

- [ ] **Step 1: Write the fixture**

Create `src-tauri/tests/fixtures/broker/console-p1/broker-stats-topics.json` (shape recorded in Phase 0 run `77546-1792161788815`: namespace → bundle → domain → full topic name → stats):

```json
{
  "public/other": {
    "0x00000000_0xffffffff": {
      "persistent": {
        "persistent://public/other/elsewhere": {"msgRateIn": 9.0, "msgRateOut": 9.0, "storageSize": 9, "backlogSize": 9, "publishers": [], "subscriptions": {}}
      }
    }
  },
  "public/p1": {
    "0x00000000_0x80000000": {
      "persistent": {
        "persistent://public/p1/orders": {
          "msgRateIn": 2.5, "msgRateOut": 1.0, "storageSize": 4096, "backlogSize": 1400,
          "publishers": [{"producerName": "p-1"}],
          "subscriptions": {
            "billing": {"msgBacklog": 14, "msgRateOut": 1.0, "type": "Shared", "consumers": []},
            "audit": {"msgBacklog": 6, "msgRateOut": 0.0, "type": "None", "consumers": [{"consumerName": "c-1"}]}
          }
        },
        "persistent://public/p1/events-partition-0": {
          "msgRateIn": 1.0, "msgRateOut": 0.5, "storageSize": 100, "backlogSize": 10,
          "publishers": [{"producerName": "e-0"}],
          "subscriptions": {"s": {"msgBacklog": 3, "msgRateOut": 0.5, "type": "Failover", "consumers": [{"consumerName": "c-a"}]}}
        }
      }
    },
    "0x80000000_0xffffffff": {
      "persistent": {
        "persistent://public/p1/events-partition-1": {
          "msgRateIn": 2.0, "msgRateOut": 1.5, "storageSize": 200, "backlogSize": 20,
          "publishers": [],
          "subscriptions": {"s": {"msgBacklog": 4, "msgRateOut": 1.5, "type": "Failover", "consumers": [{"consumerName": "c-b"}]}}
        },
        "persistent://public/p1/no-publishers": {
          "msgRateIn": 0.0, "msgRateOut": 0.0, "storageSize": 0, "backlogSize": 0,
          "subscriptions": {"x": {"msgBacklog": 5, "msgRateOut": 0.0, "type": "Shared"}}
        }
      },
      "non-persistent": {
        "non-persistent://public/p1/live": {"msgRateIn": 3.0, "msgRateOut": 3.0, "publishers": [{"producerName": "n"}], "subscriptions": {}}
      }
    }
  }
}
```

- [ ] **Step 2: Write the failing tests**

Create `src-tauri/src/broker/stats_snapshot.rs` with only:

```rust
#[cfg(test)]
mod tests {
    use super::*;
    use crate::broker::envelope::BrokerErrorCode;
    use serde_json::json;

    fn fixture() -> serde_json::Value {
        serde_json::from_str(include_str!("../../tests/fixtures/broker/console-p1/broker-stats-topics.json")).unwrap()
    }

    #[test]
    fn keeps_only_the_requested_namespace_across_bundles_and_domains() {
        let snapshot = parse_namespace_snapshot(&fixture(), "public", "p1").unwrap();
        let names: Vec<&str> = snapshot.topics.keys().map(String::as_str).collect();
        assert_eq!(names, [
            "non-persistent://public/p1/live",
            "persistent://public/p1/events-partition-0",
            "persistent://public/p1/events-partition-1",
            "persistent://public/p1/no-publishers",
            "persistent://public/p1/orders",
        ]);
    }

    #[test]
    fn absent_keys_stay_unknown_and_explicit_empty_lists_stay_known() {
        let snapshot = parse_namespace_snapshot(&fixture(), "public", "p1").unwrap();
        let orders = &snapshot.topics["persistent://public/p1/orders"];
        assert_eq!(orders.publisher_count, Some(1));
        let billing = &orders.subscriptions.as_ref().unwrap()["billing"];
        assert_eq!(billing.consumer_count, Some(0));
        assert_eq!(billing.msg_backlog, Some(14));
        assert_eq!(orders.subscriptions.as_ref().unwrap()["audit"].sub_type, SubscriptionType::Unset);
        let quiet = &snapshot.topics["persistent://public/p1/no-publishers"];
        assert_eq!(quiet.publisher_count, None);
        assert_eq!(quiet.subscriptions.as_ref().unwrap()["x"].consumer_count, None);
        assert_eq!(snapshot.topics["non-persistent://public/p1/live"].storage_size, None);
    }

    #[test]
    fn a_namespace_absent_from_the_snapshot_has_no_loaded_topics() {
        let snapshot = parse_namespace_snapshot(&fixture(), "public", "empty").unwrap();
        assert!(snapshot.topics.is_empty());
    }

    #[test]
    fn a_wrongly_typed_field_is_malformed_with_its_path() {
        let raw = json!({"public/p1": {"b": {"persistent": {"persistent://public/p1/t": {"msgRateIn": "fast"}}}}});
        let error = parse_namespace_snapshot(&raw, "public", "p1").unwrap_err();
        assert_eq!(error.code, BrokerErrorCode::MalformedResponse);
        assert!(error.message.contains("msgRateIn"), "{}", error.message);
    }

    #[test]
    fn a_topic_outside_its_namespace_key_is_rejected() {
        let raw = json!({"public/p1": {"b": {"persistent": {"persistent://public/p2/t": {}}}}});
        assert_eq!(parse_namespace_snapshot(&raw, "public", "p1").unwrap_err().code, BrokerErrorCode::MalformedResponse);
    }

    #[test]
    fn exotic_names_are_kept_exactly() {
        let raw = json!({"public/p1": {"b": {"persistent": {"persistent://public/p1/a b%20ü-partition-x": {"subscriptions": {}}}}}});
        let snapshot = parse_namespace_snapshot(&raw, "public", "p1").unwrap();
        assert!(snapshot.topics.contains_key("persistent://public/p1/a b%20ü-partition-x"));
    }
}
```

Add `pub mod stats_snapshot;` to `broker/mod.rs`.

Run: `cd src-tauri && rtk proxy cargo test --lib broker::stats_snapshot 2>&1 | tail -5`
Expected: compile error `cannot find function 'parse_namespace_snapshot'`.

- [ ] **Step 3: Implement the parser**

Prepend to `stats_snapshot.rs`:

```rust
//! One namespace's slice of `GET /admin/v2/broker-stats/topics` (spec §6.1;
//! Phase 0 V3, V6c). It is a periodic per-broker snapshot of the topics this
//! broker has loaded — reading it loads nothing — so it is the only metrics
//! source for the Topics table, the summary row and the Subscriptions page.
//! It carries no `earliestMsgPublishTimeInBacklog`, `unackedMessages` or
//! `blockedConsumerOnUnackedMsgs`; those stay "not measured" here.
//! Shape: `{ "<tenant>/<ns>": { "<bundle>": { "persistent" | "non-persistent":
//! { "<full topic name>": { stats } } } } }`. Topics are keyed by their exact
//! physical full name (partitions appear as `…-partition-N`).

use crate::broker::envelope::{BrokerError, BrokerErrorCode};
use crate::broker::stats::SubscriptionType;
use crate::broker::stats_sentinels::normalize_subscription_type;
use serde::Deserialize;
use serde_json::Value;
use std::collections::BTreeMap;

#[derive(Debug, Clone, PartialEq)]
pub struct SnapshotSubscription {
    pub sub_type: SubscriptionType,
    pub msg_backlog: Option<u64>,
    pub msg_rate_out: Option<f64>,
    /// `None` when the snapshot omitted `consumers` (unknown, never 0).
    pub consumer_count: Option<u64>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct SnapshotTopic {
    pub msg_rate_in: Option<f64>,
    pub msg_rate_out: Option<f64>,
    pub storage_size: Option<u64>,
    pub backlog_size: Option<u64>,
    /// `None` when the snapshot omitted `publishers` (unknown, never 0).
    pub publisher_count: Option<u64>,
    pub subscriptions: Option<BTreeMap<String, SnapshotSubscription>>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct NamespaceSnapshot {
    pub topics: BTreeMap<String, SnapshotTopic>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawSnapshotTopic {
    #[serde(default)]
    msg_rate_in: Option<f64>,
    #[serde(default)]
    msg_rate_out: Option<f64>,
    #[serde(default)]
    storage_size: Option<u64>,
    #[serde(default)]
    backlog_size: Option<u64>,
    #[serde(default)]
    publishers: Option<Vec<Value>>,
    #[serde(default)]
    subscriptions: Option<BTreeMap<String, RawSnapshotSubscription>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawSnapshotSubscription {
    #[serde(default)]
    msg_backlog: Option<u64>,
    #[serde(default)]
    msg_rate_out: Option<f64>,
    #[serde(default, rename = "type")]
    sub_type: Option<String>,
    consumers: Option<Vec<Value>>,
}

fn malformed(message: String) -> BrokerError {
    BrokerError { code: BrokerErrorCode::MalformedResponse, message, retryable: false }
}

fn object<'a>(value: &'a Value, what: &str) -> Result<&'a serde_json::Map<String, Value>, BrokerError> {
    value.as_object().ok_or_else(|| malformed(format!("broker-stats/topics {what} must be a JSON object")))
}

pub fn parse_namespace_snapshot(
    raw: &Value,
    tenant: &str,
    namespace: &str,
) -> Result<NamespaceSnapshot, BrokerError> {
    let root = object(raw, "response")?;
    let mut snapshot = NamespaceSnapshot::default();
    let Some(bundles) = root.get(&format!("{tenant}/{namespace}")) else {
        return Ok(snapshot);
    };
    for (bundle, domains) in object(bundles, "namespace entry")? {
        for (domain, topics) in object(domains, &format!("bundle {bundle}"))? {
            if domain != "persistent" && domain != "non-persistent" {
                continue;
            }
            let prefix = format!("{domain}://{tenant}/{namespace}/");
            for (full_name, stats) in object(topics, &format!("{bundle}/{domain}"))? {
                if !full_name.starts_with(&prefix) {
                    return Err(malformed(format!(
                        "broker-stats/topics lists {full_name:?} under {tenant}/{namespace}"
                    )));
                }
                let parsed: RawSnapshotTopic = serde_path_to_error::deserialize(stats).map_err(|e| {
                    malformed(format!(
                        "failed to parse broker-stats/topics `{full_name}` at `{}`: {}",
                        e.path(),
                        e.inner()
                    ))
                })?;
                let topic = SnapshotTopic {
                    msg_rate_in: parsed.msg_rate_in,
                    msg_rate_out: parsed.msg_rate_out,
                    storage_size: parsed.storage_size,
                    backlog_size: parsed.backlog_size,
                    publisher_count: parsed.publishers.map(|list| list.len() as u64),
                    subscriptions: parsed.subscriptions.map(|subs| {
                        subs.into_iter()
                            .map(|(name, sub)| {
                                (
                                    name,
                                    SnapshotSubscription {
                                        sub_type: normalize_subscription_type(sub.sub_type),
                                        msg_backlog: sub.msg_backlog,
                                        msg_rate_out: sub.msg_rate_out,
                                        consumer_count: sub.consumers.map(|list| list.len() as u64),
                                    },
                                )
                            })
                            .collect()
                    }),
                };
                if snapshot.topics.insert(full_name.clone(), topic).is_some() {
                    return Err(malformed(format!(
                        "broker-stats/topics lists {full_name:?} in more than one bundle"
                    )));
                }
            }
        }
    }
    Ok(snapshot)
}
```

- [ ] **Step 4: Add the port method and adapter**

`ports.rs`, inside the trait:

```rust
    /// Non-loading per-broker snapshot (Phase 0 V3/V6c); the raw response
    /// for the whole broker, parsed per namespace by `stats_snapshot`.
    async fn get_broker_stats_topics(&self) -> Result<serde_json::Value, BrokerError> {
        Err(port_not_implemented("brokerStatsTopics"))
    }
```

`admin_rest.rs`, inside `impl BrokerAdmin for PulsarAdminRest`:

```rust
    async fn get_broker_stats_topics(&self) -> Result<serde_json::Value, BrokerError> {
        self.get_json(AdminRequest::broker_stats_topics()?).await
    }
```

Append to `admin_rest_tests.rs`:

```rust
#[tokio::test]
async fn broker_stats_topics_is_one_exact_get() {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let url = local_http_url(&listener);
    let task = tokio::spawn(serve_once(listener, response("200 OK", "", b"{}")));
    let adapter = PulsarAdminRest::new(url, 1_000, true, None).expect("adapter");
    assert_eq!(adapter.get_broker_stats_topics().await.expect("ok"), serde_json::json!({}));
    assert_exact_request_line(&task.await.expect("server"), "/admin/v2/broker-stats/topics");
}
```

- [ ] **Step 5: Run to verify pass**

Run: `cd src-tauri && rtk proxy cargo test --lib -- broker::stats_snapshot admin_rest::tests::broker_stats 2>&1 | tail -4`
Expected: `test result: ok.` with 7 tests.

- [ ] **Step 6: Commit**

```bash
git add src-tauri/src/broker/stats_snapshot.rs src-tauri/src/broker/mod.rs src-tauri/src/broker/ports.rs \
  src-tauri/src/broker/adapters/pulsar/admin_rest.rs src-tauri/src/broker/adapters/pulsar/admin_rest_tests.rs \
  src-tauri/tests/fixtures/broker/console-p1/broker-stats-topics.json
git commit -m "feat(broker): parse one namespace from the broker-stats/topics snapshot

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 6: Aggregate lists and the snapshot into logical-topic summary rows

**Files:**
- Create: `src-tauri/src/broker/topic_summary.rs`
- Create: `src-tauri/src/broker/topic_summary_tests.rs`
- Modify: `src-tauri/src/broker/mod.rs`

**Interfaces:**
- Consumes: `NamespaceSnapshot`, `SnapshotTopic` (Task 5); `topic_folding::fold_topics(&[String], &[String]) -> Vec<TopicSummaryDto>`; `stats::SubscriptionType`; `observe::{observe_status_for_error, ObserveStatus}`.
- Produces (all `Serialize`, camelCase):
  - `pub enum TopicLoadState { Loaded, Partial, Idle, Unknown, PartitionsDeleted }` — `Partial`: a partitioned topic with some but not all partitions in the snapshot; Invariant 9 treats `Partial`, `Idle` and `Unknown` alike.
  - `pub struct SummarySubscriptionDto { name, sub_type: SubscriptionType, msg_backlog: Option<u64>, msg_rate_out: Option<f64>, consumer_count: Option<u64> }`.
  - `pub struct MaxBacklogDto { subscription: String, msg_backlog: u64 }`.
  - `pub struct TopicSummaryMetricsDto { msg_rate_in: Option<f64>, msg_rate_out: Option<f64>, storage_size: Option<u64> /* wire decimal string */, publisher_count: Option<u64>, consumer_count: Option<u64>, subscriptions: Option<Vec<SummarySubscriptionDto>>, max_backlog: Option<MaxBacklogDto>, partitions_loaded: u32 }`.
  - `pub struct TopicSummaryRowDto { full_name, short_name, tenant, namespace: String, persistent: bool, partitioned: bool, partitions_listed: u32, load_state: TopicLoadState, metrics: Option<TopicSummaryMetricsDto>, unknown_reasons: BTreeMap<String, String> }`.
  - `pub struct SummaryCoverageDto { total, loaded, partial, idle, unknown, partitions_deleted: u64 }`.
  - `pub enum SnapshotScope { ConnectionBroker }`; `pub enum SnapshotStatusDto { Available { observed_at: String, scope: SnapshotScope }, Unavailable { status: ObserveStatus, reason: String } }` (wire tag `state`: `"available" | "unavailable"`).
  - `pub struct StatsFrequencyDto { seconds: u64, assumed: bool }`; `pub enum NonPersistentListing { Listed, NotListed }`.
  - `pub struct TopicSummariesDto { tenant, namespace, rows, coverage, snapshot, non_persistent, stats_update_frequency }`.
  - `pub struct NamespaceLists<'a> { persistent: &'a [String], persistent_partitioned: &'a [String], non_persistent: Option<(&'a [String], &'a [String])> }`, `pub struct SummaryInput<'a> { tenant: &'a str, namespace: &'a str, lists: NamespaceLists<'a>, snapshot: Result<&'a NamespaceSnapshot, &'a BrokerError>, snapshot_observed_at: &'a str, stats_update_frequency: StatsFrequencyDto }`.
  - `pub fn summarize_namespace(input: &SummaryInput<'_>) -> TopicSummariesDto`.
  - `pub fn classify_row(is_partitioned: bool, physical: &[String], snapshot: Result<&NamespaceSnapshot, &BrokerError>) -> (TopicLoadState, Option<TopicSummaryMetricsDto>, BTreeMap<String, String>)` — reused by the Plan 1b open rule.
  - `pub const IDLE_REASON: &str = "Not loaded on the broker; opening it loads it.";`, `pub const PARTITIONS_DELETED_REASON: &str = "Partitions deleted by the broker; only the partitioned metadata remains.";`.

- [ ] **Step 1: Write the failing tests**

Create `src-tauri/src/broker/topic_summary_tests.rs`:

```rust
use super::*;
use crate::broker::envelope::BrokerErrorCode;
use crate::broker::stats_snapshot::parse_namespace_snapshot;

fn snapshot() -> NamespaceSnapshot {
    let raw: serde_json::Value = serde_json::from_str(include_str!(
        "../../tests/fixtures/broker/console-p1/broker-stats-topics.json"
    ))
    .unwrap();
    parse_namespace_snapshot(&raw, "public", "p1").unwrap()
}

fn s(values: &[&str]) -> Vec<String> {
    values.iter().map(|v| v.to_string()).collect()
}

struct Lists {
    persistent: Vec<String>,
    partitioned: Vec<String>,
    np: Vec<String>,
    np_partitioned: Vec<String>,
}

fn lists() -> Lists {
    Lists {
        persistent: s(&[
            "persistent://public/p1/orders",
            "persistent://public/p1/events",
            "persistent://public/p1/events-partition-0",
            "persistent://public/p1/events-partition-1",
            "persistent://public/p1/no-publishers",
            "persistent://public/p1/idle",
            "persistent://public/p1/half-partition-0",
            "persistent://public/p1/half-partition-1",
        ]),
        partitioned: s(&["persistent://public/p1/events", "persistent://public/p1/half", "persistent://public/p1/ghost"]),
        np: s(&["non-persistent://public/p1/live"]),
        np_partitioned: Vec::new(),
    }
}

fn summarize(lists: &Lists, snapshot: Result<&NamespaceSnapshot, &BrokerError>) -> TopicSummariesDto {
    summarize_namespace(&SummaryInput {
        tenant: "public",
        namespace: "p1",
        lists: NamespaceLists {
            persistent: &lists.persistent,
            persistent_partitioned: &lists.partitioned,
            non_persistent: Some((&lists.np, &lists.np_partitioned)),
        },
        snapshot,
        snapshot_observed_at: "2026-10-16T08:00:00+00:00",
        stats_update_frequency: StatsFrequencyDto { seconds: 60, assumed: false },
    })
}

fn row<'a>(dto: &'a TopicSummariesDto, short: &str) -> &'a TopicSummaryRowDto {
    dto.rows.iter().find(|r| r.short_name == short).unwrap_or_else(|| panic!("no row {short}"))
}

#[test]
fn one_row_per_logical_topic_with_the_parent_never_double_counted() {
    let snap = snapshot();
    let dto = summarize(&lists(), Ok(&snap));
    let names: Vec<&str> = dto.rows.iter().map(|r| r.full_name.as_str()).collect();
    assert_eq!(names, [
        "non-persistent://public/p1/live",
        "persistent://public/p1/events",
        "persistent://public/p1/ghost",
        "persistent://public/p1/half",
        "persistent://public/p1/idle",
        "persistent://public/p1/no-publishers",
        "persistent://public/p1/orders",
    ]);
    let events = row(&dto, "events").metrics.as_ref().unwrap();
    assert_eq!(events.msg_rate_in, Some(3.0));
    assert_eq!(events.msg_rate_out, Some(2.0));
    assert_eq!(events.storage_size, Some(300));
    assert_eq!(events.publisher_count, Some(1));
    assert_eq!(events.partitions_loaded, 2);
}

#[test]
fn a_subscription_spread_over_partitions_is_summed_once() {
    let snap = snapshot();
    let dto = summarize(&lists(), Ok(&snap));
    let events = row(&dto, "events").metrics.as_ref().unwrap();
    let s = &events.subscriptions.as_ref().unwrap()[0];
    assert_eq!((s.name.as_str(), s.msg_backlog, s.consumer_count), ("s", Some(7), Some(2)));
    assert_eq!(events.max_backlog, Some(MaxBacklogDto { subscription: "s".into(), msg_backlog: 7 }));
}

#[test]
fn slowest_subscription_backlog_is_the_maximum_not_the_sum() {
    let snap = snapshot();
    let dto = summarize(&lists(), Ok(&snap));
    let orders = row(&dto, "orders").metrics.as_ref().unwrap();
    assert_eq!(orders.max_backlog, Some(MaxBacklogDto { subscription: "billing".into(), msg_backlog: 14 }));
    assert_eq!(orders.consumer_count, Some(1));
}

#[test]
fn idle_topics_carry_no_metrics_and_say_why() {
    let snap = snapshot();
    let dto = summarize(&lists(), Ok(&snap));
    for short in ["idle", "half"] {
        let r = row(&dto, short);
        assert_eq!(r.load_state, TopicLoadState::Idle, "{short}");
        assert!(r.metrics.is_none(), "{short}");
        assert_eq!(r.unknown_reasons["metrics"], IDLE_REASON);
    }
    assert_eq!(row(&dto, "half").partitions_listed, 2);
}

#[test]
fn a_partitioned_topic_without_listed_partitions_is_partitions_deleted_never_zeros() {
    let snap = snapshot();
    let dto = summarize(&lists(), Ok(&snap));
    let ghost = row(&dto, "ghost");
    assert_eq!(ghost.load_state, TopicLoadState::PartitionsDeleted);
    assert!(ghost.partitioned);
    assert_eq!(ghost.partitions_listed, 0);
    assert!(ghost.metrics.is_none());
    assert_eq!(ghost.unknown_reasons["metrics"], PARTITIONS_DELETED_REASON);
}

#[test]
fn some_loaded_partitions_make_the_row_partial() {
    let mut snap = snapshot();
    let first = snap.topics["persistent://public/p1/events-partition-0"].clone();
    snap.topics.insert("persistent://public/p1/half-partition-0".into(), first);
    let dto = summarize(&lists(), Ok(&snap));
    let half = row(&dto, "half");
    assert_eq!(half.load_state, TopicLoadState::Partial);
    assert_eq!(half.metrics.as_ref().unwrap().partitions_loaded, 1);
    assert!(half.unknown_reasons["partitions"].starts_with("1 of 2 partitions"));
}

#[test]
fn a_partition_without_consumers_makes_the_consumer_count_unknown() {
    let mut snap = snapshot();
    snap.topics
        .get_mut("persistent://public/p1/events-partition-1")
        .unwrap()
        .subscriptions
        .as_mut()
        .unwrap()
        .get_mut("s")
        .unwrap()
        .consumer_count = None;
    let dto = summarize(&lists(), Ok(&snap));
    let events = row(&dto, "events");
    let metrics = events.metrics.as_ref().unwrap();
    assert_eq!(metrics.subscriptions.as_ref().unwrap()[0].consumer_count, None);
    assert_eq!(metrics.consumer_count, None);
    assert!(events.unknown_reasons.contains_key("consumerCount"));
}

#[test]
fn omitted_publishers_and_storage_are_unknown_with_reasons() {
    let snap = snapshot();
    let dto = summarize(&lists(), Ok(&snap));
    let quiet = row(&dto, "no-publishers");
    assert_eq!(quiet.metrics.as_ref().unwrap().publisher_count, None);
    assert!(quiet.unknown_reasons["publisherCount"].contains("omits publishers"));
    let live = row(&dto, "live");
    assert!(!live.persistent);
    assert_eq!(live.metrics.as_ref().unwrap().storage_size, None);
    assert!(live.unknown_reasons.contains_key("storageSize"));
}

#[test]
fn an_unavailable_snapshot_makes_every_listed_row_unknown_and_names_only() {
    let denied = BrokerError { code: BrokerErrorCode::Forbidden, message: "superuser required".into(), retryable: false };
    let dto = summarize(&lists(), Err(&denied));
    assert!(matches!(dto.snapshot, SnapshotStatusDto::Unavailable { status: ObserveStatus::Forbidden, .. }));
    for r in &dto.rows {
        assert!(r.metrics.is_none(), "{}", r.full_name);
        let expected = if r.short_name == "ghost" { TopicLoadState::PartitionsDeleted } else { TopicLoadState::Unknown };
        assert_eq!(r.load_state, expected, "{}", r.full_name);
    }
    assert_eq!(dto.coverage, SummaryCoverageDto { total: 7, loaded: 0, partial: 0, idle: 0, unknown: 6, partitions_deleted: 1 });
}

#[test]
fn coverage_counts_add_up_to_the_listed_total() {
    let snap = snapshot();
    let dto = summarize(&lists(), Ok(&snap));
    assert_eq!(dto.coverage, SummaryCoverageDto { total: 7, loaded: 4, partial: 0, idle: 2, unknown: 0, partitions_deleted: 1 });
    assert_eq!(dto.non_persistent, NonPersistentListing::Listed);
}

#[test]
fn snapshot_scope_is_reported_as_the_connection_broker_only() {
    let snap = snapshot();
    let dto = summarize(&lists(), Ok(&snap));
    let wire = serde_json::to_value(&dto.snapshot).unwrap();
    assert_eq!(wire, serde_json::json!({
        "state": "available",
        "observedAt": "2026-10-16T08:00:00+00:00",
        "scope": "connectionBroker"
    }));
}

#[test]
fn exotic_names_join_lists_and_snapshot_by_exact_full_name() {
    let raw = serde_json::json!({"public/p1": {"b": {"persistent": {
        "persistent://public/p1/a b%20ü": {"msgRateIn": 1.0, "msgRateOut": 0.0, "storageSize": 1, "publishers": [], "subscriptions": {}},
        "persistent://public/p1/my-partition-7": {"msgRateIn": 2.0, "msgRateOut": 0.0, "storageSize": 2, "publishers": [], "subscriptions": {}}
    }}}});
    let snap = parse_namespace_snapshot(&raw, "public", "p1").unwrap();
    let custom = Lists {
        persistent: s(&["persistent://public/p1/a b%20ü", "persistent://public/p1/a b ü", "persistent://public/p1/my-partition-7"]),
        partitioned: Vec::new(),
        np: Vec::new(),
        np_partitioned: Vec::new(),
    };
    let dto = summarize(&custom, Ok(&snap));
    assert_eq!(row(&dto, "a b%20ü").load_state, TopicLoadState::Loaded);
    assert_eq!(row(&dto, "a b ü").load_state, TopicLoadState::Idle);
    let plan = row(&dto, "my-partition-7");
    assert!(!plan.partitioned);
    assert_eq!(plan.metrics.as_ref().unwrap().msg_rate_in, Some(2.0));
}

#[test]
fn storage_size_crosses_the_wire_as_a_decimal_string() {
    let snap = snapshot();
    let dto = summarize(&lists(), Ok(&snap));
    let wire = serde_json::to_value(row(&dto, "orders")).unwrap();
    assert_eq!(wire["metrics"]["storageSize"], serde_json::json!("4096"));
    assert_eq!(wire["loadState"], serde_json::json!("loaded"));
}
```

Create `src-tauri/src/broker/topic_summary.rs` containing only:

```rust
#[cfg(test)]
#[path = "topic_summary_tests.rs"]
mod tests;
```

and add `pub mod topic_summary;` to `broker/mod.rs`.

- [ ] **Step 2: Run to verify failure**

Run: `cd src-tauri && rtk proxy cargo test --lib broker::topic_summary 2>&1 | tail -5`
Expected: compile errors `cannot find function 'summarize_namespace'`, `cannot find type 'SummaryInput'`.

- [ ] **Step 3: Implement the aggregation**

Replace the contents of `src-tauri/src/broker/topic_summary.rs` with:

```rust
//! Pure aggregation behind the Topics table, summary row and Subscriptions
//! page (spec §4.1, §4.5, §6.1). The only inputs are the namespace topic
//! lists and the namespace's slice of `broker-stats/topics` — the two
//! non-loading sources Invariant 9 allows. One row per *logical* topic:
//! physical partitions are summed per logical topic exactly once. A listed
//! topic absent from the snapshot is idle and has no metrics; with no usable
//! snapshot every row is names-only (`Unknown`). No value here is ever
//! inferred: a field any contributing snapshot entry omitted is `None` with a
//! reason in `unknown_reasons`.

use crate::broker::envelope::BrokerError;
use crate::broker::observe::{observe_status_for_error, ObserveStatus};
use crate::broker::stats::SubscriptionType;
use crate::broker::stats_snapshot::{NamespaceSnapshot, SnapshotTopic};
use crate::broker::topic_folding::fold_topics;
use serde::Serialize;
use std::collections::{BTreeMap, HashSet};

pub const IDLE_REASON: &str = "Not loaded on the broker; opening it loads it.";
pub const PARTITIONS_DELETED_REASON: &str =
    "Partitions deleted by the broker; only the partitioned metadata remains.";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum TopicLoadState {
    Loaded,
    Partial,
    Idle,
    Unknown,
    PartitionsDeleted,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SummarySubscriptionDto {
    pub name: String,
    pub sub_type: SubscriptionType,
    pub msg_backlog: Option<u64>,
    pub msg_rate_out: Option<f64>,
    pub consumer_count: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MaxBacklogDto {
    pub subscription: String,
    pub msg_backlog: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicSummaryMetricsDto {
    pub msg_rate_in: Option<f64>,
    pub msg_rate_out: Option<f64>,
    #[serde(serialize_with = "crate::broker::wire_u64::serialize")]
    pub storage_size: Option<u64>,
    pub publisher_count: Option<u64>,
    pub consumer_count: Option<u64>,
    pub subscriptions: Option<Vec<SummarySubscriptionDto>>,
    pub max_backlog: Option<MaxBacklogDto>,
    pub partitions_loaded: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicSummaryRowDto {
    pub full_name: String,
    pub short_name: String,
    pub tenant: String,
    pub namespace: String,
    pub persistent: bool,
    pub partitioned: bool,
    pub partitions_listed: u32,
    pub load_state: TopicLoadState,
    pub metrics: Option<TopicSummaryMetricsDto>,
    pub unknown_reasons: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SummaryCoverageDto {
    pub total: u64,
    pub loaded: u64,
    pub partial: u64,
    pub idle: u64,
    pub unknown: u64,
    pub partitions_deleted: u64,
}

/// `broker-stats/topics` is per broker; only the connection's own Admin
/// endpoint is read. Topics owned by another broker look idle (the safe
/// direction for Invariant 9: an extra confirm, never a missed one).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SnapshotScope {
    ConnectionBroker,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum SnapshotStatusDto {
    Available {
        #[serde(rename = "observedAt")]
        observed_at: String,
        scope: SnapshotScope,
    },
    Unavailable {
        status: ObserveStatus,
        reason: String,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatsFrequencyDto {
    pub seconds: u64,
    pub assumed: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum NonPersistentListing {
    Listed,
    NotListed,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicSummariesDto {
    pub tenant: String,
    pub namespace: String,
    pub rows: Vec<TopicSummaryRowDto>,
    pub coverage: SummaryCoverageDto,
    pub snapshot: SnapshotStatusDto,
    pub non_persistent: NonPersistentListing,
    pub stats_update_frequency: StatsFrequencyDto,
}

pub struct NamespaceLists<'a> {
    pub persistent: &'a [String],
    pub persistent_partitioned: &'a [String],
    pub non_persistent: Option<(&'a [String], &'a [String])>,
}

pub struct SummaryInput<'a> {
    pub tenant: &'a str,
    pub namespace: &'a str,
    pub lists: NamespaceLists<'a>,
    pub snapshot: Result<&'a NamespaceSnapshot, &'a BrokerError>,
    pub snapshot_observed_at: &'a str,
    pub stats_update_frequency: StatsFrequencyDto,
}

fn snapshot_reason(error: &BrokerError) -> String {
    format!("Broker stats snapshot unavailable ({:?}): {}", error.code, error.message)
}

pub fn summarize_namespace(input: &SummaryInput<'_>) -> TopicSummariesDto {
    let mut partitioned: HashSet<&str> =
        input.lists.persistent_partitioned.iter().map(String::as_str).collect();
    let mut folded = fold_topics(input.lists.persistent, input.lists.persistent_partitioned);
    if let Some((all, parents)) = input.lists.non_persistent {
        partitioned.extend(parents.iter().map(String::as_str));
        folded.extend(fold_topics(all, parents));
    }
    folded.sort_by(|a, b| a.full_name.cmp(&b.full_name));

    let mut coverage = SummaryCoverageDto::default();
    let rows = folded
        .into_iter()
        .map(|topic| {
            let is_partitioned = partitioned.contains(topic.full_name.as_str());
            let physical = if is_partitioned {
                topic.partition_names.clone()
            } else {
                vec![topic.full_name.clone()]
            };
            let (load_state, metrics, unknown_reasons) =
                classify_row(is_partitioned, &physical, input.snapshot);
            coverage.total += 1;
            match load_state {
                TopicLoadState::Loaded => coverage.loaded += 1,
                TopicLoadState::Partial => coverage.partial += 1,
                TopicLoadState::Idle => coverage.idle += 1,
                TopicLoadState::Unknown => coverage.unknown += 1,
                TopicLoadState::PartitionsDeleted => coverage.partitions_deleted += 1,
            }
            TopicSummaryRowDto {
                partitions_listed: if is_partitioned { physical.len() as u32 } else { 0 },
                full_name: topic.full_name,
                short_name: topic.short_name,
                tenant: topic.tenant,
                namespace: topic.namespace,
                persistent: topic.persistent,
                partitioned: is_partitioned,
                load_state,
                metrics,
                unknown_reasons,
            }
        })
        .collect();

    let snapshot = match input.snapshot {
        Ok(_) => SnapshotStatusDto::Available {
            observed_at: input.snapshot_observed_at.to_string(),
            scope: SnapshotScope::ConnectionBroker,
        },
        Err(error) => SnapshotStatusDto::Unavailable {
            status: match observe_status_for_error(error, false) {
                ObserveStatus::Unauthorized => ObserveStatus::Unauthorized,
                ObserveStatus::Forbidden => ObserveStatus::Forbidden,
                _ => ObserveStatus::Unknown,
            },
            reason: snapshot_reason(error),
        },
    };
    TopicSummariesDto {
        tenant: input.tenant.to_string(),
        namespace: input.namespace.to_string(),
        rows,
        coverage,
        snapshot,
        non_persistent: if input.lists.non_persistent.is_some() {
            NonPersistentListing::Listed
        } else {
            NonPersistentListing::NotListed
        },
        stats_update_frequency: input.stats_update_frequency,
    }
}

pub fn classify_row(
    is_partitioned: bool,
    physical: &[String],
    snapshot: Result<&NamespaceSnapshot, &BrokerError>,
) -> (TopicLoadState, Option<TopicSummaryMetricsDto>, BTreeMap<String, String>) {
    let mut reasons = BTreeMap::new();
    if is_partitioned && physical.is_empty() {
        reasons.insert("metrics".to_string(), PARTITIONS_DELETED_REASON.to_string());
        return (TopicLoadState::PartitionsDeleted, None, reasons);
    }
    let snapshot = match snapshot {
        Ok(snapshot) => snapshot,
        Err(error) => {
            reasons.insert("metrics".to_string(), snapshot_reason(error));
            return (TopicLoadState::Unknown, None, reasons);
        }
    };
    let entries: Vec<(&str, &SnapshotTopic)> = physical
        .iter()
        .filter_map(|name| snapshot.topics.get(name).map(|topic| (name.as_str(), topic)))
        .collect();
    if entries.is_empty() {
        reasons.insert("metrics".to_string(), IDLE_REASON.to_string());
        return (TopicLoadState::Idle, None, reasons);
    }
    let state = if entries.len() == physical.len() {
        TopicLoadState::Loaded
    } else {
        reasons.insert(
            "partitions".to_string(),
            format!(
                "{} of {} partitions are loaded; idle partitions carry no metrics.",
                entries.len(),
                physical.len()
            ),
        );
        TopicLoadState::Partial
    };
    let metrics = merge_entries(is_partitioned, &entries, &mut reasons);
    (state, Some(metrics), reasons)
}

fn sum_f64(values: impl Iterator<Item = Option<f64>>) -> Option<f64> {
    let mut total = 0.0;
    for value in values {
        total += value?;
    }
    Some(total)
}

fn sum_u64(values: impl Iterator<Item = Option<u64>>) -> Option<u64> {
    let mut total = 0_u64;
    for value in values {
        total = total.checked_add(value?)?;
    }
    Some(total)
}

fn note_missing(
    reasons: &mut BTreeMap<String, String>,
    key: &str,
    field: &str,
    entries: &[(&str, &SnapshotTopic)],
    present: impl Fn(&SnapshotTopic) -> bool,
) {
    if let Some((name, _)) = entries.iter().find(|(_, topic)| !present(topic)) {
        reasons.insert(key.to_string(), format!("The snapshot entry for {name} omits {field}."));
    }
}

fn merge_entries(
    is_partitioned: bool,
    entries: &[(&str, &SnapshotTopic)],
    reasons: &mut BTreeMap<String, String>,
) -> TopicSummaryMetricsDto {
    let msg_rate_in = sum_f64(entries.iter().map(|(_, t)| t.msg_rate_in));
    note_missing(reasons, "msgRateIn", "msgRateIn", entries, |t| t.msg_rate_in.is_some());
    let msg_rate_out = sum_f64(entries.iter().map(|(_, t)| t.msg_rate_out));
    note_missing(reasons, "msgRateOut", "msgRateOut", entries, |t| t.msg_rate_out.is_some());
    let storage_size = sum_u64(entries.iter().map(|(_, t)| t.storage_size));
    note_missing(reasons, "storageSize", "storageSize", entries, |t| t.storage_size.is_some());
    let publisher_count = sum_u64(entries.iter().map(|(_, t)| t.publisher_count));
    note_missing(reasons, "publisherCount", "publishers", entries, |t| t.publisher_count.is_some());

    let subscriptions = if entries.iter().any(|(_, t)| t.subscriptions.is_none()) {
        note_missing(reasons, "subscriptions", "subscriptions", entries, |t| t.subscriptions.is_some());
        None
    } else {
        let mut merged: BTreeMap<String, SummarySubscriptionDto> = BTreeMap::new();
        for (_, topic) in entries {
            for (name, sub) in topic.subscriptions.iter().flatten() {
                match merged.get_mut(name) {
                    None => {
                        merged.insert(
                            name.clone(),
                            SummarySubscriptionDto {
                                name: name.clone(),
                                sub_type: sub.sub_type.clone(),
                                msg_backlog: sub.msg_backlog,
                                msg_rate_out: sub.msg_rate_out,
                                consumer_count: sub.consumer_count,
                            },
                        );
                    }
                    Some(existing) => {
                        existing.msg_backlog = existing
                            .msg_backlog
                            .zip(sub.msg_backlog)
                            .and_then(|(a, b)| a.checked_add(b));
                        existing.msg_rate_out =
                            existing.msg_rate_out.zip(sub.msg_rate_out).map(|(a, b)| a + b);
                        existing.consumer_count = existing
                            .consumer_count
                            .zip(sub.consumer_count)
                            .and_then(|(a, b)| a.checked_add(b));
                        if existing.sub_type != sub.sub_type {
                            existing.sub_type = SubscriptionType::Unknown;
                        }
                    }
                }
            }
        }
        Some(merged.into_values().collect::<Vec<_>>())
    };

    let consumer_count =
        subscriptions.as_ref().and_then(|subs| sum_u64(subs.iter().map(|s| s.consumer_count)));
    if subscriptions.is_some() && consumer_count.is_none() {
        reasons.insert(
            "consumerCount".to_string(),
            "A subscription's snapshot entry omits its consumers.".to_string(),
        );
    }
    let max_backlog = subscriptions.as_ref().and_then(|subs| {
        if let Some(unknown) = subs.iter().find(|s| s.msg_backlog.is_none()) {
            reasons.insert(
                "maxBacklog".to_string(),
                format!("Backlog unknown for subscription {}.", unknown.name),
            );
            return None;
        }
        subs.iter()
            .max_by(|a, b| a.msg_backlog.cmp(&b.msg_backlog).then_with(|| b.name.cmp(&a.name)))
            .map(|s| MaxBacklogDto { subscription: s.name.clone(), msg_backlog: s.msg_backlog.unwrap_or(0) })
    });

    TopicSummaryMetricsDto {
        msg_rate_in,
        msg_rate_out,
        storage_size,
        publisher_count,
        consumer_count,
        subscriptions,
        max_backlog,
        partitions_loaded: if is_partitioned { entries.len() as u32 } else { 0 },
    }
}

#[cfg(test)]
#[path = "topic_summary_tests.rs"]
mod tests;
```

(`unwrap_or(0)` on `max_backlog` is unreachable after the `find` above guarantees every backlog is `Some`; it is not a fabricated zero.)

- [ ] **Step 4: Run to verify pass**

Run: `cd src-tauri && rtk proxy cargo test --lib broker::topic_summary 2>&1 | tail -4`
Expected: `test result: ok. 13 passed`.

- [ ] **Step 5: Commit**

```bash
git add src-tauri/src/broker/topic_summary.rs src-tauri/src/broker/topic_summary_tests.rs src-tauri/src/broker/mod.rs
git commit -m "feat(broker): aggregate topic lists and the stats snapshot into logical summary rows

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 7: Summary, existence and name commands proven non-loading by a recording broker

**Files:**
- Create: `src-tauri/src/broker/commands/summaries.rs`
- Create: `src-tauri/src/broker/commands/summaries_tests.rs`
- Modify: `src-tauri/src/broker/commands/mod.rs` (`mod summaries; pub use summaries::*;`, `stored_runtime_settings`)
- Modify: `src-tauri/src/broker/ports.rs`, `src-tauri/src/broker/adapters/pulsar/admin_rest.rs` (move `list_non_persistent_partitioned_topics` onto the port)
- Modify: `src-tauri/src/lib.rs` (register three commands after `broker::commands::broker_list_namespaces,`)
- Create: `src-tauri/tests/support/mod.rs`, `src-tauri/tests/support/recording_broker.rs`
- Create: `src-tauri/tests/broker_console_p1_summaries.rs`

**Interfaces:**
- Consumes: `summarize_namespace`, `SummaryInput`, `NamespaceLists`, `StatsFrequencyDto`, `TopicSummariesDto`, `TopicLoadState` (Task 6); `parse_namespace_snapshot` (Task 5); `BrokerRuntimeSettings`, `ObserveValue` (Task 3); `admin_for_row` (Task 2); `classify_request_target`, `TopicLoadClass` (Task 1); `topic_folding::fold_topics`.
- Produces:
  - `BrokerAdmin::list_non_persistent_partitioned_topics(&self, tenant: &str, namespace: &str) -> Result<Vec<String>, BrokerError>` (moved from an inherent `pub(crate)` method; default `Err(port_not_implemented(…))`).
  - `pub const ASSUMED_STATS_UPDATE_FREQUENCY_SECS: u64 = 60;`
  - `pub fn stats_frequency(settings: Option<&ObserveValue<BrokerRuntimeSettings>>) -> StatsFrequencyDto`.
  - `pub async fn build_topic_summaries(admin: &dyn BrokerAdmin, tenant: &str, namespace: &str, include_non_persistent: bool, settings: Option<&ObserveValue<BrokerRuntimeSettings>>) -> ResultEnvelope<TopicSummariesDto>`.
  - `pub struct TopicExistenceDto { pub full_name: String, pub exists: bool, pub partitioned: bool, pub partitions_listed: u32 }`; `pub fn full_topic_name(topic: &TopicRef) -> String`; `pub async fn find_topic_in_lists(admin: &dyn BrokerAdmin, topic: &TopicRef) -> Result<TopicExistenceDto, BrokerError>` — the partitioned list is authoritative (metadata-only after GC counts as existing).
  - `pub struct TopicNameDto { pub full_name: String, pub short_name: String, pub persistent: bool, pub partitioned: bool }`; `pub struct TopicNamesListing { pub names: Vec<TopicNameDto>, pub warnings: Vec<String> }`; `pub async fn list_topic_names(admin: &dyn BrokerAdmin, tenant: &str, namespace: &str, include_non_persistent: bool) -> Result<TopicNamesListing, BrokerError>` — a failed non-persistent list is one warning (`"Non-persistent topics are not listed: …"`), never a silently shorter list (spec §3.2, Invariant 6; review I4). `broker_list_topic_names` puts those warnings in the envelope's `warnings`; the wire `data` stays `TopicNameDto[]`.
  - Tauri commands: `broker_get_topic_summaries(connection_id: String, tenant: String, namespace: String, include_non_persistent: bool) -> Result<ResultEnvelope<TopicSummariesDto>, String>`, `broker_find_topic(connection_id: String, tenant: String, namespace: String, topic: String, persistent: bool) -> Result<ResultEnvelope<TopicExistenceDto>, String>`, `broker_list_topic_names(connection_id: String, tenant: String, namespace: String, include_non_persistent: bool) -> Result<ResultEnvelope<Vec<TopicNameDto>>, String>`.
  - `pub(crate) fn stored_runtime_settings(row: &ConnectionRow) -> Option<ObserveValue<BrokerRuntimeSettings>>` in `commands/mod.rs`.
  - Test support (used again by Plan 1b): `support::recording_broker::{RecordingBroker, Reply, Route}` with `RecordingBroker::canned(Route).await`, `RecordingBroker::proxy(&str).await`, `.url`, `.requests() -> Vec<String>` (`"METHOD target"`), `.clear()`; `Reply::{json(u16, impl Into<String>), empty(u16), redirect(&str)}`; `type Route = Arc<dyn Fn(&str, &str, &[u8]) -> Reply + Send + Sync>`.

- [ ] **Step 1: Write the failing unit tests (strict non-loading fake)**

Create `src-tauri/src/broker/commands/summaries_tests.rs`:

```rust
use super::*;
use crate::broker::envelope::BrokerErrorCode;
use crate::broker::observe::ObserveFreshness;
use crate::broker::ports::PartitionedStatsMode;
use crate::broker::runtime_settings::settings_observation;
use crate::broker::topic_summary::{SnapshotStatusDto, TopicLoadState};
use serde_json::Value;

/// Every loading method panics: a summary, existence or name path that
/// reaches one fails the test instead of silently loading a topic.
struct StrictNonLoadingAdmin {
    persistent: Result<Vec<String>, BrokerError>,
    partitioned: Vec<String>,
    non_persistent: Result<Vec<String>, BrokerError>,
    snapshot: Result<Value, BrokerError>,
}

fn strict(snapshot: Result<Value, BrokerError>) -> StrictNonLoadingAdmin {
    StrictNonLoadingAdmin {
        persistent: Ok(vec![
            "persistent://public/p1/orders".into(),
            "persistent://public/p1/idle".into(),
            "persistent://public/p1/events-partition-0".into(),
            "persistent://public/p1/events-partition-1".into(),
        ]),
        partitioned: vec!["persistent://public/p1/events".into(), "persistent://public/p1/ghost".into()],
        non_persistent: Ok(vec!["non-persistent://public/p1/live".into()]),
        snapshot,
    }
}

fn error(code: BrokerErrorCode, message: &str) -> BrokerError {
    BrokerError { code, message: message.into(), retryable: false }
}

#[async_trait::async_trait]
impl BrokerAdmin for StrictNonLoadingAdmin {
    async fn broker_version(&self) -> Result<String, BrokerError> { panic!("summary paths never probe the version") }
    async fn list_clusters(&self) -> Result<Vec<String>, BrokerError> { panic!("summary paths never list clusters") }
    async fn list_tenants(&self) -> Result<Vec<String>, BrokerError> { Ok(vec!["public".into()]) }
    async fn list_namespaces(&self, _: &str) -> Result<Vec<String>, BrokerError> { Ok(vec!["public/p1".into()]) }
    async fn list_topics(&self, _: &str, _: &str) -> Result<Vec<String>, BrokerError> { self.persistent.clone() }
    async fn list_partitioned_topics(&self, _: &str, _: &str) -> Result<Vec<String>, BrokerError> { Ok(self.partitioned.clone()) }
    async fn list_non_persistent_topics(&self, _: &str, _: &str) -> Result<Vec<String>, BrokerError> { self.non_persistent.clone() }
    async fn list_non_persistent_partitioned_topics(&self, _: &str, _: &str) -> Result<Vec<String>, BrokerError> { Ok(Vec::new()) }
    async fn get_broker_stats_topics(&self) -> Result<Value, BrokerError> { self.snapshot.clone() }
    async fn get_topic_stats(&self, _: &TopicRef) -> Result<Value, BrokerError> { panic!("loading read topicStats") }
    async fn get_topic_internal_stats(&self, _: &TopicRef) -> Result<Value, BrokerError> { panic!("loading read topicInternalStats") }
    async fn get_topic_partition_metadata(&self, _: &TopicRef) -> Result<Value, BrokerError> { panic!("loading read topicPartitions") }
    async fn get_topic_partitioned_stats(&self, _: &TopicRef, _: PartitionedStatsMode) -> Result<Value, BrokerError> { panic!("loading read topicPartitionedStats") }
    async fn get_latest_schema(&self, _: &TopicRef) -> Result<Value, BrokerError> { panic!("loading read latestSchema") }
    async fn get_schema_version(&self, _: &TopicRef, _: u64) -> Result<Value, BrokerError> { panic!("loading read schemaVersion") }
    async fn get_namespace_retention(&self, _: &str, _: &str) -> Result<Value, BrokerError> { panic!("not a summary source") }
    async fn get_namespace_message_ttl(&self, _: &str, _: &str) -> Result<Value, BrokerError> { panic!("not a summary source") }
    async fn get_namespace_backlog_quota_map(&self, _: &str, _: &str) -> Result<Value, BrokerError> { panic!("not a summary source") }
}

fn fixture() -> Value {
    serde_json::from_str(include_str!("../../../tests/fixtures/broker/console-p1/broker-stats-topics.json")).unwrap()
}

#[tokio::test]
async fn an_oversized_snapshot_degrades_to_names_only_without_a_stats_fallback() {
    let admin = strict(Err(error(
        BrokerErrorCode::MalformedResponse,
        "response exceeded 16777216 bytes for /admin/v2/broker-stats/topics",
    )));
    let envelope = build_topic_summaries(&admin, "public", "p1", true, None).await;
    let dto = envelope.data.expect("names-only summaries still succeed");
    assert!(dto.rows.iter().all(|r| r.metrics.is_none()));
    assert!(dto.rows.iter().all(|r| matches!(r.load_state, TopicLoadState::Unknown | TopicLoadState::PartitionsDeleted)));
    match dto.snapshot {
        SnapshotStatusDto::Unavailable { reason, .. } => assert!(reason.contains("exceeded"), "{reason}"),
        other => panic!("expected unavailable, got {other:?}"),
    }
}

#[tokio::test]
async fn a_failed_topic_list_fails_the_whole_summary() {
    let mut admin = strict(Ok(fixture()));
    admin.persistent = Err(error(BrokerErrorCode::Forbidden, "no list permission"));
    let envelope = build_topic_summaries(&admin, "public", "p1", false, None).await;
    assert!(envelope.data.is_none());
    assert_eq!(envelope.error.unwrap().code, BrokerErrorCode::Forbidden);
}

#[tokio::test]
async fn a_failed_non_persistent_list_is_one_warning_not_a_failure() {
    let mut admin = strict(Ok(fixture()));
    admin.non_persistent = Err(error(BrokerErrorCode::NotFound, "not found"));
    let envelope = build_topic_summaries(&admin, "public", "p1", true, None).await;
    let dto = envelope.data.expect("persistent rows still render");
    assert_eq!(dto.non_persistent, crate::broker::topic_summary::NonPersistentListing::NotListed);
    assert_eq!(envelope.warnings.len(), 1);
    assert!(envelope.warnings[0].starts_with("Non-persistent topics are not listed"));
}

#[test]
fn denied_runtime_settings_make_the_stats_frequency_assumed() {
    let forbidden = settings_observation(Err(error(BrokerErrorCode::Forbidden, "denied")));
    assert_eq!(stats_frequency(Some(&forbidden)), StatsFrequencyDto { seconds: 60, assumed: true });
    assert_eq!(stats_frequency(None), StatsFrequencyDto { seconds: 60, assumed: true });
    let mut settings = crate::broker::runtime_settings::reduce_runtime_configuration(
        &serde_json::json!({"statsUpdateFrequencyInSecs": "30"}),
    )
    .unwrap();
    let known = ObserveValue::known(settings.clone(), ObserveFreshness::Live, "2026-10-16T08:00:00Z");
    assert_eq!(stats_frequency(Some(&known)), StatsFrequencyDto { seconds: 30, assumed: false });
    settings.stats_update_frequency_secs = Some(0);
    let zero = ObserveValue::known(settings, ObserveFreshness::Live, "2026-10-16T08:00:00Z");
    assert_eq!(stats_frequency(Some(&zero)), StatsFrequencyDto { seconds: 60, assumed: true });
}

#[tokio::test]
async fn find_topic_treats_partitioned_metadata_without_partitions_as_existing() {
    let admin = strict(Ok(fixture()));
    let topic = |name: &str, persistent: bool| TopicRef { tenant: "public".into(), namespace: "p1".into(), topic: name.into(), persistent };
    let ghost = find_topic_in_lists(&admin, &topic("ghost", true)).await.unwrap();
    assert_eq!((ghost.exists, ghost.partitioned, ghost.partitions_listed), (true, true, 0));
    let events = find_topic_in_lists(&admin, &topic("events", true)).await.unwrap();
    assert_eq!((events.exists, events.partitioned, events.partitions_listed), (true, true, 2));
    let idle = find_topic_in_lists(&admin, &topic("idle", true)).await.unwrap();
    assert_eq!((idle.exists, idle.partitioned), (true, false));
    assert!(!find_topic_in_lists(&admin, &topic("missing", true)).await.unwrap().exists);
    assert!(find_topic_in_lists(&admin, &topic("live", false)).await.unwrap().exists);
    assert_eq!(idle.full_name, "persistent://public/p1/idle");
}

#[tokio::test]
async fn list_topic_names_folds_partitions_into_logical_names() {
    let admin = strict(Ok(fixture()));
    let listing = list_topic_names(&admin, "public", "p1", true).await.unwrap();
    assert!(listing.warnings.is_empty());
    let names = listing.names;
    let full: Vec<&str> = names.iter().map(|n| n.full_name.as_str()).collect();
    assert_eq!(full, [
        "non-persistent://public/p1/live",
        "persistent://public/p1/events",
        "persistent://public/p1/ghost",
        "persistent://public/p1/idle",
        "persistent://public/p1/orders",
    ]);
    assert!(names.iter().find(|n| n.short_name == "events").unwrap().partitioned);
}

#[tokio::test]
async fn a_failed_non_persistent_name_list_is_one_warning_not_a_silent_gap() {
    let mut admin = strict(Ok(fixture()));
    admin.non_persistent = Err(error(BrokerErrorCode::Forbidden, "no list permission"));
    let listing = list_topic_names(&admin, "public", "p1", true).await.unwrap();
    assert!(listing.names.iter().all(|n| n.persistent));
    assert_eq!(listing.warnings.len(), 1);
    assert!(listing.warnings[0].starts_with("Non-persistent topics are not listed"), "{:?}", listing.warnings);
}
```

- [ ] **Step 2: Run to verify failure**

Create `src-tauri/src/broker/commands/summaries.rs` containing only `#[cfg(test)] #[path = "summaries_tests.rs"] mod tests;`, add `mod summaries;` and `pub use summaries::*;` to `commands/mod.rs`.

Run: `cd src-tauri && rtk proxy cargo test --lib broker::commands::summaries 2>&1 | tail -6`
Expected: compile errors `cannot find function 'build_topic_summaries'`, `method 'list_non_persistent_partitioned_topics' is not a member of trait 'BrokerAdmin'`.

- [ ] **Step 3: Move the non-persistent partitioned list onto the port**

In `ports.rs`, inside the trait:

```rust
    async fn list_non_persistent_partitioned_topics(
        &self,
        _tenant: &str,
        _namespace: &str,
    ) -> Result<Vec<String>, BrokerError> {
        Err(port_not_implemented("listNonPersistentPartitionedTopics"))
    }
```

In `admin_rest.rs`, delete the inherent `pub(crate) async fn list_non_persistent_partitioned_topics` and add inside `impl BrokerAdmin for PulsarAdminRest`:

```rust
    async fn list_non_persistent_partitioned_topics(
        &self,
        tenant: &str,
        namespace: &str,
    ) -> Result<Vec<String>, BrokerError> {
        self.get_json(AdminRequest::list_non_persistent_partitioned_topics(tenant, namespace)?)
            .await
    }
```

(`commands/send.rs` already imports `BrokerAdmin`, so its existing call resolves through the trait unchanged.)

- [ ] **Step 4: Implement the commands**

Replace `src-tauri/src/broker/commands/summaries.rs` with:

```rust
//! Non-loading namespace reads for the console (spec §3 ⌘K, §4.1 Topics,
//! §4.3 Send target chooser, §4.5 Subscriptions; Invariant 9). Everything
//! here issues only the namespace topic lists and `broker-stats/topics`;
//! `tests/broker_console_p1_summaries.rs` proves it with a recording broker.

use super::{admin_for_row, load_row, resolve_secret, stored_runtime_settings};
use crate::broker::envelope::{BrokerError, BrokerSource, ResultEnvelope};
use crate::broker::observe::{ObserveStatus, ObserveValue};
use crate::broker::ports::{BrokerAdmin, TopicRef};
use crate::broker::runtime_settings::BrokerRuntimeSettings;
use crate::broker::stats_snapshot::parse_namespace_snapshot;
use crate::broker::topic_folding::fold_topics;
use crate::broker::topic_summary::{
    summarize_namespace, NamespaceLists, StatsFrequencyDto, SummaryInput, TopicSummariesDto,
};
use serde::Serialize;
use std::collections::HashSet;

pub const ASSUMED_STATS_UPDATE_FREQUENCY_SECS: u64 = 60;

pub fn stats_frequency(settings: Option<&ObserveValue<BrokerRuntimeSettings>>) -> StatsFrequencyDto {
    match settings
        .filter(|observation| observation.status == ObserveStatus::Known)
        .and_then(|observation| observation.value.as_ref())
        .and_then(|settings| settings.stats_update_frequency_secs)
        .filter(|seconds| *seconds > 0)
    {
        Some(seconds) => StatsFrequencyDto { seconds, assumed: false },
        None => StatsFrequencyDto { seconds: ASSUMED_STATS_UPDATE_FREQUENCY_SECS, assumed: true },
    }
}

async fn lists_for(
    admin: &dyn BrokerAdmin,
    tenant: &str,
    namespace: &str,
    persistent: bool,
) -> Result<(Vec<String>, Vec<String>), BrokerError> {
    if persistent {
        let all = admin.list_topics(tenant, namespace).await?;
        let parents = admin.list_partitioned_topics(tenant, namespace).await?;
        Ok((all, parents))
    } else {
        let all = admin.list_non_persistent_topics(tenant, namespace).await?;
        let parents = admin.list_non_persistent_partitioned_topics(tenant, namespace).await?;
        Ok((all, parents))
    }
}

pub async fn build_topic_summaries(
    admin: &dyn BrokerAdmin,
    tenant: &str,
    namespace: &str,
    include_non_persistent: bool,
    settings: Option<&ObserveValue<BrokerRuntimeSettings>>,
) -> ResultEnvelope<TopicSummariesDto> {
    let non_persistent_lists = async {
        if include_non_persistent {
            Some(lists_for(admin, tenant, namespace, false).await)
        } else {
            None
        }
    };
    let (persistent, non_persistent, snapshot_raw) = tokio::join!(
        lists_for(admin, tenant, namespace, true),
        non_persistent_lists,
        admin.get_broker_stats_topics()
    );
    let (all, parents) = match persistent {
        Ok(lists) => lists,
        Err(error) => return ResultEnvelope::failed(error, BrokerSource::AdminRest),
    };
    let mut warnings = Vec::new();
    let non_persistent = match non_persistent {
        None => None,
        Some(Ok(lists)) => Some(lists),
        Some(Err(error)) => {
            warnings.push(format!("Non-persistent topics are not listed: {}", error.message));
            None
        }
    };
    let observed_at = chrono::Utc::now().to_rfc3339();
    let snapshot = snapshot_raw.and_then(|raw| parse_namespace_snapshot(&raw, tenant, namespace));
    let dto = summarize_namespace(&SummaryInput {
        tenant,
        namespace,
        lists: NamespaceLists {
            persistent: &all,
            persistent_partitioned: &parents,
            non_persistent: non_persistent.as_ref().map(|(a, p)| (a.as_slice(), p.as_slice())),
        },
        snapshot: snapshot.as_ref(),
        snapshot_observed_at: &observed_at,
        stats_update_frequency: stats_frequency(settings),
    });
    let mut envelope = ResultEnvelope::ok(dto, BrokerSource::AdminRest);
    envelope.warnings = warnings;
    envelope
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicExistenceDto {
    pub full_name: String,
    pub exists: bool,
    pub partitioned: bool,
    pub partitions_listed: u32,
}

pub fn full_topic_name(topic: &TopicRef) -> String {
    let domain = if topic.persistent { "persistent" } else { "non-persistent" };
    format!("{domain}://{}/{}/{}", topic.tenant, topic.namespace, topic.topic)
}

pub async fn find_topic_in_lists(
    admin: &dyn BrokerAdmin,
    topic: &TopicRef,
) -> Result<TopicExistenceDto, BrokerError> {
    let (all, parents) = lists_for(admin, &topic.tenant, &topic.namespace, topic.persistent).await?;
    let full_name = full_topic_name(topic);
    let partitioned = parents.iter().any(|name| name == &full_name);
    let prefix = format!("{full_name}-partition-");
    let partitions_listed = if partitioned {
        all.iter()
            .filter(|name| {
                name.strip_prefix(&prefix)
                    .is_some_and(|digits| !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()))
            })
            .count() as u32
    } else {
        0
    };
    Ok(TopicExistenceDto {
        exists: partitioned || all.iter().any(|name| name == &full_name),
        partitioned,
        partitions_listed,
        full_name,
    })
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicNameDto {
    pub full_name: String,
    pub short_name: String,
    pub persistent: bool,
    pub partitioned: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TopicNamesListing {
    pub names: Vec<TopicNameDto>,
    pub warnings: Vec<String>,
}

pub async fn list_topic_names(
    admin: &dyn BrokerAdmin,
    tenant: &str,
    namespace: &str,
    include_non_persistent: bool,
) -> Result<TopicNamesListing, BrokerError> {
    let mut sets = vec![lists_for(admin, tenant, namespace, true).await?];
    let mut warnings = Vec::new();
    if include_non_persistent {
        match lists_for(admin, tenant, namespace, false).await {
            Ok(lists) => sets.push(lists),
            // Same rule as build_topic_summaries: partial coverage keeps one
            // sentence and is never presented as complete (Invariant 6).
            Err(error) => warnings.push(format!("Non-persistent topics are not listed: {}", error.message)),
        }
    }
    let mut names = Vec::new();
    for (all, parents) in &sets {
        let parent_set: HashSet<&str> = parents.iter().map(String::as_str).collect();
        for topic in fold_topics(all, parents) {
            names.push(TopicNameDto {
                partitioned: parent_set.contains(topic.full_name.as_str()),
                full_name: topic.full_name,
                short_name: topic.short_name,
                persistent: topic.persistent,
            });
        }
    }
    names.sort_by(|a, b| a.full_name.cmp(&b.full_name));
    Ok(TopicNamesListing { names, warnings })
}

#[tauri::command]
pub async fn broker_get_topic_summaries(
    connection_id: String,
    tenant: String,
    namespace: String,
    include_non_persistent: bool,
) -> Result<ResultEnvelope<TopicSummariesDto>, String> {
    let row = load_row(&connection_id)?;
    let token = resolve_secret(row.secret_handle_id.as_deref())?;
    let admin = admin_for_row(&row, token).map_err(|e| e.message)?;
    let settings = stored_runtime_settings(&row);
    Ok(build_topic_summaries(&admin, &tenant, &namespace, include_non_persistent, settings.as_ref()).await)
}

#[tauri::command]
pub async fn broker_find_topic(
    connection_id: String,
    tenant: String,
    namespace: String,
    topic: String,
    persistent: bool,
) -> Result<ResultEnvelope<TopicExistenceDto>, String> {
    let row = load_row(&connection_id)?;
    let token = resolve_secret(row.secret_handle_id.as_deref())?;
    let admin = admin_for_row(&row, token).map_err(|e| e.message)?;
    let topic = TopicRef { tenant, namespace, topic, persistent };
    Ok(match find_topic_in_lists(&admin, &topic).await {
        Ok(dto) => ResultEnvelope::ok(dto, BrokerSource::AdminRest),
        Err(error) => ResultEnvelope::failed(error, BrokerSource::AdminRest),
    })
}

#[tauri::command]
pub async fn broker_list_topic_names(
    connection_id: String,
    tenant: String,
    namespace: String,
    include_non_persistent: bool,
) -> Result<ResultEnvelope<Vec<TopicNameDto>>, String> {
    let row = load_row(&connection_id)?;
    let token = resolve_secret(row.secret_handle_id.as_deref())?;
    let admin = admin_for_row(&row, token).map_err(|e| e.message)?;
    Ok(match list_topic_names(&admin, &tenant, &namespace, include_non_persistent).await {
        Ok(listing) => {
            let mut envelope = ResultEnvelope::ok(listing.names, BrokerSource::AdminRest);
            envelope.warnings = listing.warnings;
            envelope
        }
        Err(error) => ResultEnvelope::failed(error, BrokerSource::AdminRest),
    })
}

#[cfg(test)]
#[path = "summaries_tests.rs"]
mod tests;
```

Add to `commands/mod.rs`:

```rust
/// The runtime settings captured by the last capability probe (spec §6.1:
/// read with the probe and on reconnect, not per refresh). `None` when the
/// connection was never probed after Phase 1 or the stored JSON is unreadable.
pub(crate) fn stored_runtime_settings(
    row: &ConnectionRow,
) -> Option<
    crate::broker::observe::ObserveValue<crate::broker::runtime_settings::BrokerRuntimeSettings>,
> {
    row.capabilities_json
        .as_deref()
        .and_then(|json| serde_json::from_str::<crate::broker::capability::CapabilitySnapshot>(json).ok())
        .and_then(|snapshot| snapshot.broker_settings)
}
```

Register in `src-tauri/src/lib.rs` after `broker::commands::broker_list_namespaces,`:

```rust
            broker::commands::broker_get_topic_summaries,
            broker::commands::broker_find_topic,
            broker::commands::broker_list_topic_names,
```

- [ ] **Step 5: Run the unit tests**

Run: `cd src-tauri && rtk proxy cargo test --lib broker::commands::summaries 2>&1 | tail -4`
Expected: `test result: ok. 7 passed`.

- [ ] **Step 6: Write the recording broker and the failing Invariant 9 integration tests**

Create `src-tauri/tests/support/mod.rs`:

```rust
#![allow(dead_code)]
pub mod recording_broker;
```

Create `src-tauri/tests/support/recording_broker.rs`:

```rust
//! Loopback HTTP broker for Invariant 9 tests (spec §11): records every
//! request line as "METHOD target" and either answers from canned routes or
//! forwards to a real Admin URL (proxy mode, used by the Plan 1b live tests).
//! Test-only; never linked into the app.
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

#[derive(Clone, Debug)]
pub struct Reply {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl Reply {
    pub fn json(status: u16, body: impl Into<String>) -> Self {
        Self { status, headers: vec![("Content-Type".into(), "application/json".into())], body: body.into().into_bytes() }
    }
    pub fn empty(status: u16) -> Self {
        Self { status, headers: Vec::new(), body: Vec::new() }
    }
    pub fn redirect(location: &str) -> Self {
        Self { status: 307, headers: vec![("Location".into(), location.to_string())], body: Vec::new() }
    }
}

pub type Route = Arc<dyn Fn(&str, &str, &[u8]) -> Reply + Send + Sync>;

enum Mode {
    Canned(Route),
    Proxy { upstream: String, client: reqwest::Client },
}

pub struct RecordingBroker {
    pub url: String,
    log: Arc<Mutex<Vec<String>>>,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for RecordingBroker {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl RecordingBroker {
    pub async fn canned(route: Route) -> Self {
        Self::start(Mode::Canned(route)).await
    }

    pub async fn proxy(upstream: &str) -> Self {
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(30))
            .build()
            .expect("proxy client");
        Self::start(Mode::Proxy { upstream: upstream.trim_end_matches('/').to_string(), client }).await
    }

    async fn start(mode: Mode) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("recording broker binds");
        let url = format!("http://{}", listener.local_addr().expect("address"));
        let log = Arc::new(Mutex::new(Vec::new()));
        let mode = Arc::new(mode);
        let task = {
            let log = log.clone();
            tokio::spawn(async move {
                while let Ok((stream, _)) = listener.accept().await {
                    let (log, mode) = (log.clone(), mode.clone());
                    tokio::spawn(async move { handle(stream, &log, &mode).await });
                }
            })
        };
        Self { url, log, task }
    }

    pub fn requests(&self) -> Vec<String> {
        self.log.lock().expect("log").clone()
    }

    pub fn clear(&self) {
        self.log.lock().expect("log").clear();
    }
}

async fn read_request(stream: &mut TcpStream) -> Option<(String, String, Vec<u8>)> {
    let mut buffer = Vec::new();
    let mut chunk = [0_u8; 4096];
    let head_end = loop {
        if let Some(position) = buffer.windows(4).position(|w| w == b"\r\n\r\n") {
            break position + 4;
        }
        let read = stream.read(&mut chunk).await.ok()?;
        if read == 0 || buffer.len() > 1 << 20 {
            return None;
        }
        buffer.extend_from_slice(&chunk[..read]);
    };
    let head = String::from_utf8_lossy(&buffer[..head_end]).to_string();
    let mut lines = head.lines();
    let mut first = lines.next()?.split_whitespace();
    let (method, target) = (first.next()?.to_string(), first.next()?.to_string());
    let length = lines
        .filter_map(|line| line.split_once(':'))
        .find(|(key, _)| key.trim().eq_ignore_ascii_case("content-length"))
        .and_then(|(_, value)| value.trim().parse::<usize>().ok())
        .unwrap_or(0);
    let mut body = buffer[head_end..].to_vec();
    while body.len() < length {
        let read = stream.read(&mut chunk).await.ok()?;
        if read == 0 {
            break;
        }
        body.extend_from_slice(&chunk[..read]);
    }
    Some((method, target, body))
}

async fn handle(mut stream: TcpStream, log: &Mutex<Vec<String>>, mode: &Mode) {
    let Some((method, target, body)) = read_request(&mut stream).await else { return };
    log.lock().expect("log").push(format!("{method} {target}"));
    let reply = match mode {
        Mode::Canned(route) => route(&method, &target, &body),
        Mode::Proxy { upstream, client } => forward(client, upstream, &method, &target, body).await,
    };
    let mut head = format!("HTTP/1.1 {} Recorded\r\n", reply.status);
    for (key, value) in &reply.headers {
        head.push_str(&format!("{key}: {value}\r\n"));
    }
    head.push_str(&format!("Content-Length: {}\r\nConnection: close\r\n\r\n", reply.body.len()));
    let _ = stream.write_all(head.as_bytes()).await;
    let _ = stream.write_all(&reply.body).await;
    let _ = stream.shutdown().await;
}

async fn forward(client: &reqwest::Client, upstream: &str, method: &str, target: &str, body: Vec<u8>) -> Reply {
    let method = reqwest::Method::from_bytes(method.as_bytes()).unwrap_or(reqwest::Method::GET);
    let mut request = client.request(method, format!("{upstream}{target}"));
    if !body.is_empty() {
        request = request.header("Content-Type", "application/json").body(body);
    }
    match request.send().await {
        Ok(response) => {
            let status = response.status().as_u16();
            let mut headers = vec![("Content-Type".to_string(), "application/json".to_string())];
            if let Some(location) = response.headers().get("location").and_then(|v| v.to_str().ok()) {
                headers.push(("Location".to_string(), location.to_string()));
            }
            let body = response.bytes().await.map(|bytes| bytes.to_vec()).unwrap_or_default();
            Reply { status, headers, body }
        }
        Err(error) => Reply::json(502, format!(r#"{{"reason":"recording proxy: {error}"}}"#)),
    }
}
```

Create `src-tauri/tests/broker_console_p1_summaries.rs`:

```rust
//! Invariant 9, with no topic opened in this session (spec §11): the summary
//! command (Topics table, summary row, Subscriptions page and every
//! background refresh tick), the ⌘K name index and the Send target chooser
//! issue only namespace topic lists and `broker-stats/topics` — never a
//! loading read — for a namespace of idle and loaded topics. Offline: the
//! broker is a loopback recording server.
mod support;

use penguin_lib::broker::adapters::pulsar::admin_rest::PulsarAdminRest;
use penguin_lib::broker::commands::{build_topic_summaries, find_topic_in_lists, list_topic_names};
use penguin_lib::broker::observe::{classify_request_target, AdminOperationId, TopicLoadClass};
use penguin_lib::broker::ports::{BrokerAdmin, TopicRef};
use penguin_lib::broker::topic_summary::TopicLoadState;
use std::sync::Arc;
use support::recording_broker::{RecordingBroker, Reply, Route};

const SNAPSHOT: &str = include_str!("fixtures/broker/console-p1/broker-stats-topics.json");

const SUMMARY_SOURCES: &[AdminOperationId] = &[
    AdminOperationId::ListPersistentTopics,
    AdminOperationId::ListPersistentPartitionedTopics,
    AdminOperationId::ListNonPersistentTopics,
    AdminOperationId::ListNonPersistentPartitionedTopics,
    AdminOperationId::BrokerStatsTopics,
];

pub fn namespace_route() -> Route {
    Arc::new(|method: &str, target: &str, _body: &[u8]| match (method, target) {
        ("GET", "/admin/v2/persistent/public/p1") => Reply::json(200, serde_json::json!([
            "persistent://public/p1/orders",
            "persistent://public/p1/events-partition-0",
            "persistent://public/p1/events-partition-1",
            "persistent://public/p1/no-publishers",
            "persistent://public/p1/idle",
            "persistent://public/p1/half-partition-0",
            "persistent://public/p1/half-partition-1"
        ]).to_string()),
        ("GET", "/admin/v2/persistent/public/p1/partitioned") => Reply::json(200, serde_json::json!([
            "persistent://public/p1/events", "persistent://public/p1/half", "persistent://public/p1/ghost"
        ]).to_string()),
        ("GET", "/admin/v2/non-persistent/public/p1") => Reply::json(200, r#"["non-persistent://public/p1/live"]"#),
        ("GET", "/admin/v2/non-persistent/public/p1/partitioned") => Reply::json(200, "[]"),
        ("GET", "/admin/v2/broker-stats/topics") => Reply::json(200, SNAPSHOT),
        ("GET", "/admin/v2/tenants") => Reply::json(200, r#"["public"]"#),
        ("GET", "/admin/v2/namespaces/public") => Reply::json(200, r#"["public/p1"]"#),
        _ => Reply::json(404, r#"{"reason":"not part of the fixture"}"#),
    })
}

fn assert_only(requests: &[String], allowed: &[AdminOperationId]) {
    assert!(!requests.is_empty(), "the path issued no request at all");
    for request in requests {
        let (method, target) = request.split_once(' ').expect("METHOD target");
        let operation = classify_request_target(method, target)
            .unwrap_or_else(|| panic!("unregistered request {request}"));
        assert_eq!(operation.load_class(), TopicLoadClass::NonLoading, "{request} is a loading read");
        assert!(allowed.contains(&operation), "{request} ({operation:?}) is outside the allowed sources");
    }
}

async fn admin_for(broker: &RecordingBroker) -> PulsarAdminRest {
    PulsarAdminRest::new(broker.url.clone(), 2_000, true, None).expect("adapter")
}

#[tokio::test]
async fn summary_refresh_ticks_issue_only_topic_lists_and_broker_stats() {
    let broker = RecordingBroker::canned(namespace_route()).await;
    let admin = admin_for(&broker).await;
    for _ in 0..3 {
        let dto = build_topic_summaries(&admin, "public", "p1", true, None).await.data.expect("summaries");
        assert_eq!(dto.coverage.idle, 2);
        assert!(dto.rows.iter().filter(|r| r.load_state == TopicLoadState::Idle).all(|r| r.metrics.is_none()));
    }
    let requests = broker.requests();
    assert_eq!(requests.len(), 15, "{requests:#?}");
    assert_only(&requests, SUMMARY_SOURCES);
}

#[tokio::test]
async fn the_subscriptions_page_ranking_source_is_the_same_non_loading_command() {
    let broker = RecordingBroker::canned(namespace_route()).await;
    let admin = admin_for(&broker).await;
    let dto = build_topic_summaries(&admin, "public", "p1", false, None).await.data.expect("summaries");
    let orders = dto.rows.iter().find(|r| r.short_name == "orders").unwrap();
    assert_eq!(orders.metrics.as_ref().unwrap().subscriptions.as_ref().unwrap().len(), 2);
    assert_only(&broker.requests(), SUMMARY_SOURCES);
}

#[tokio::test]
async fn the_command_palette_name_index_uses_only_lists() {
    let broker = RecordingBroker::canned(namespace_route()).await;
    let admin = admin_for(&broker).await;
    assert_eq!(admin.list_tenants().await.unwrap(), ["public"]);
    assert_eq!(admin.list_namespaces("public").await.unwrap(), ["public/p1"]);
    let names = list_topic_names(&admin, "public", "p1", true).await.unwrap().names;
    assert!(names.iter().any(|n| n.short_name == "idle"));
    let mut allowed = SUMMARY_SOURCES.to_vec();
    allowed.retain(|op| *op != AdminOperationId::BrokerStatsTopics);
    allowed.extend([AdminOperationId::ListTenants, AdminOperationId::ListNamespaces]);
    assert_only(&broker.requests(), &allowed);
}

#[tokio::test]
async fn the_send_target_chooser_verifies_existence_from_lists_only() {
    let broker = RecordingBroker::canned(namespace_route()).await;
    let admin = admin_for(&broker).await;
    for (name, exists) in [("idle", true), ("ghost", true), ("orders", true), ("missing", false)] {
        let topic = TopicRef { tenant: "public".into(), namespace: "p1".into(), topic: name.into(), persistent: true };
        assert_eq!(find_topic_in_lists(&admin, &topic).await.unwrap().exists, exists, "{name}");
    }
    assert_only(&broker.requests(), &SUMMARY_SOURCES[..2]);
}
```

Run: `cd src-tauri && rtk proxy cargo test --test broker_console_p1_summaries 2>&1 | tail -8`
Expected (before Step 4 is in place this fails to compile; after it): `test result: ok. 4 passed`.

- [ ] **Step 7: Run every broker suite**

Run: `cd src-tauri && rtk proxy cargo test --lib broker:: 2>&1 | tail -3 && rtk proxy cargo test --test broker_console_p1_summaries 2>&1 | tail -3`
Expected: both `test result: ok.`

- [ ] **Step 8: Commit**

```bash
git add src-tauri/src/broker/commands/summaries.rs src-tauri/src/broker/commands/summaries_tests.rs \
  src-tauri/src/broker/commands/mod.rs src-tauri/src/broker/ports.rs src-tauri/src/broker/adapters/pulsar/admin_rest.rs \
  src-tauri/src/lib.rs src-tauri/tests/support/mod.rs src-tauri/tests/support/recording_broker.rs \
  src-tauri/tests/broker_console_p1_summaries.rs
git commit -m "feat(broker): non-loading topic summaries, existence and name commands

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 8: Pin the recorded multi-broker 307 behaviour on every Phase 1 summary path

**Files:**
- Create: `src-tauri/tests/fixtures/broker/console-p1/admin-307-redirect.http`
- Modify: `src-tauri/src/broker/adapters/pulsar/admin_rest_tests.rs`
- Modify: `src-tauri/tests/broker_console_p1_summaries.rs`

**Interfaces:**
- Consumes: Tasks 3–7 adapter methods and `build_topic_summaries`; the existing refuse-redirect policy in `get_raw`.
- Produces: no new API. Closes the Phase 0 V5 open item ("Phase 1 writes the recorded-307 fixture tests").

- [ ] **Step 1: Write the fixture**

Create `src-tauri/tests/fixtures/broker/console-p1/admin-307-redirect.http` (CRLF is normalised by the tests, so the file's line endings do not matter):

```
HTTP/1.1 307 Temporary Redirect
Date: Fri, 16 Oct 2026 08:00:00 GMT
Location: http://broker-2.pulsar.internal:8080/admin/v2/broker-stats/topics?authoritative=false
Content-Length: 0
Connection: close

```

Provenance note (put it in the test doc comment): `synthetic-unverified` — modelled on Pulsar's `Response.temporaryRedirect` topic-owner redirect (owner host in `Location`, `authoritative=false`, empty body). Standalone never redirects (Phase 0 V5), so no live capture exists.

- [ ] **Step 2: Write the failing adapter test**

Append to `admin_rest_tests.rs`:

```rust
/// Phase 0 V5 open item: a multi-broker 307 on every Phase 1 summary-path
/// read fails closed (`READ_ONLY_BLOCKED`), carries the word "redirect", and
/// the `Location` target never receives a request. Fixture:
/// `synthetic-unverified`, modelled on Pulsar's topic-owner redirect.
#[tokio::test]
async fn the_recorded_multi_broker_307_fails_closed_on_every_phase1_summary_read() {
    let recorded = include_str!("../../../../tests/fixtures/broker/console-p1/admin-307-redirect.http")
        .replace("\r\n", "\n")
        .replace('\n', "\r\n");
    for call in 0..7 {
        let destination = TcpListener::bind("127.0.0.1:0").await.expect("destination");
        let origin = TcpListener::bind("127.0.0.1:0").await.expect("origin");
        let reply = recorded.replace("http://broker-2.pulsar.internal:8080", &local_http_url(&destination));
        let origin_url = local_http_url(&origin);
        let task = tokio::spawn(serve_once(origin, reply.into_bytes()));
        let adapter = PulsarAdminRest::new(origin_url, 1_000, true, None).expect("adapter");
        let error = match call {
            0 => adapter.list_topics("public", "p1").await.map(|_| ()),
            1 => adapter.list_partitioned_topics("public", "p1").await.map(|_| ()),
            2 => adapter.list_non_persistent_topics("public", "p1").await.map(|_| ()),
            3 => adapter.list_non_persistent_partitioned_topics("public", "p1").await.map(|_| ()),
            4 => adapter.get_broker_stats_topics().await.map(|_| ()),
            5 => adapter.get_broker_runtime_settings().await.map(|_| ()),
            _ => adapter.get_namespace_inactive_topic_policies("public", "p1").await.map(|_| ()),
        }
        .expect_err("a 307 must never be followed");
        task.await.expect("origin served");
        assert_eq!(error.code, BrokerErrorCode::ReadOnlyBlocked, "call {call}");
        assert!(error.message.contains("redirect"), "call {call}: {}", error.message);
        assert!(
            timeout(Duration::from_millis(150), destination.accept()).await.is_err(),
            "call {call}: the Location target must not be contacted"
        );
    }
}
```

Run: `cd src-tauri && rtk proxy cargo test --lib admin_rest::tests::the_recorded_multi_broker_307 2>&1 | tail -5`
Expected: PASS immediately — the refuse-redirect policy already exists and Tasks 3–7 routed every new read through `get_raw`. If it fails, a new read bypassed `get_raw`; fix that read, not the test.

Prove the test is not vacuous (review M5): temporarily change the adapter's redirect policy in `admin_rest.rs` (`new_with_ca`) from `reqwest::redirect::Policy::none()` to `reqwest::redirect::Policy::limited(1)`, re-run the same command and see `the_recorded_multi_broker_307…` fail (the Location target is contacted); then restore `reqwest::redirect::Policy::none()` by hand (the file has other uncommitted Task 2 changes, so do not `git checkout` it) and re-run to green. Nothing from the mutation is committed.

- [ ] **Step 3: Write the summary-level 307 tests**

Append to `src-tauri/tests/broker_console_p1_summaries.rs`:

```rust
fn redirecting(redirect_path: &'static str) -> Route {
    let inner = namespace_route();
    Arc::new(move |method: &str, target: &str, body: &[u8]| {
        if target == redirect_path {
            Reply::redirect("http://broker-2.pulsar.internal:8080/admin/v2/broker-stats/topics?authoritative=false")
        } else {
            inner(method, target, body)
        }
    })
}

#[tokio::test]
async fn a_307_on_the_snapshot_makes_the_table_names_only_without_a_fallback() {
    let broker = RecordingBroker::canned(redirecting("/admin/v2/broker-stats/topics")).await;
    let admin = admin_for(&broker).await;
    let dto = build_topic_summaries(&admin, "public", "p1", true, None).await.data.expect("names-only");
    assert!(dto.rows.iter().all(|r| r.metrics.is_none()));
    let wire = serde_json::to_value(&dto.snapshot).unwrap();
    assert_eq!(wire["state"], "unavailable");
    assert!(wire["reason"].as_str().unwrap().contains("redirect"));
    assert_only(&broker.requests(), SUMMARY_SOURCES);
}

#[tokio::test]
async fn a_307_on_a_topic_list_fails_the_summary_closed() {
    let broker = RecordingBroker::canned(redirecting("/admin/v2/persistent/public/p1")).await;
    let admin = admin_for(&broker).await;
    let envelope = build_topic_summaries(&admin, "public", "p1", false, None).await;
    assert!(envelope.data.is_none());
    let error = envelope.error.expect("error");
    assert!(error.message.contains("redirect"));
    assert_only(&broker.requests(), SUMMARY_SOURCES);
}
```

Run: `cd src-tauri && rtk proxy cargo test --test broker_console_p1_summaries 2>&1 | tail -4`
Expected: `test result: ok. 6 passed`.

- [ ] **Step 4: Commit**

```bash
git add src-tauri/tests/fixtures/broker/console-p1/admin-307-redirect.http \
  src-tauri/src/broker/adapters/pulsar/admin_rest_tests.rs src-tauri/tests/broker_console_p1_summaries.rs
git commit -m "test(broker): pin multi-broker 307 behaviour on every Phase 1 summary path

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 9: TypeScript contracts for summaries, policy, existence and names, pinned by Rust golden files

**Files:**
- Modify: `packages/broker-contracts/src/console.ts`
- Modify: `src-tauri/src/broker/topic_summary_tests.rs`, `src-tauri/src/broker/inactive_policy.rs` (test module)
- Create (generated, then reviewed and committed): `src-tauri/tests/fixtures/broker/console-p1/topic-summaries.wire.json`, `src-tauri/tests/fixtures/broker/console-p1/effective-inactive-policy.wire.json`
- Modify: `tests/broker-console-contracts.test.mjs`

**Interfaces:**
- Consumes: Rust DTOs from Tasks 4, 6 and 7; `contractRecord` and friends (Task 3).
- Produces (TS, `@penguin/broker-contracts`):
  - `type InactivePolicySource = "topic" | "namespace" | "broker" | "undetermined"`; `interface EffectiveInactivePolicy { deletes: boolean; mode: InactiveTopicDeleteMode | null; maxInactiveSeconds: number | null; checkFrequencySeconds: number | null; source: InactivePolicySource; partitionedMetadataDeleted: boolean | null }`; `parseEffectiveInactivePolicy(input: unknown): EffectiveInactivePolicy`.
  - `type TopicLoadState = "loaded" | "partial" | "idle" | "unknown" | "partitionsDeleted"`; `interface SummarySubscription`, `TopicSummaryMetrics`, `TopicSummaryRow`, `SummaryCoverage`, `SnapshotStatus`, `StatsFrequency`, `TopicSummaries` (fields exactly as the Rust camelCase DTOs, `storageSize: string | null`); `parseTopicSummaries(input: unknown): TopicSummaries`.
  - `interface TopicExistence { fullName: string; exists: boolean; partitioned: boolean; partitionsListed: number }`; `parseTopicExistence(input: unknown): TopicExistence`.
  - `interface TopicName { fullName: string; shortName: string; persistent: boolean; partitioned: boolean }`; `parseTopicNames(input: unknown): TopicName[]`.
  - Parser rule: a row whose `loadState` is not `loaded`/`partial` must have `metrics: null`, and a `loaded`/`partial` row must carry metrics (Invariant 6 at the IPC boundary).

- [ ] **Step 1: Write the golden-file Rust tests**

Append to `src-tauri/src/broker/topic_summary_tests.rs`:

```rust
fn assert_golden(name: &str, actual: &serde_json::Value) {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/broker/console-p1")
        .join(name);
    if std::env::var_os("PENGUIN_UPDATE_GOLDEN").is_some() {
        std::fs::write(&path, serde_json::to_string_pretty(actual).unwrap() + "\n").unwrap();
    }
    let expected: serde_json::Value = serde_json::from_str(
        &std::fs::read_to_string(&path)
            .unwrap_or_else(|_| panic!("missing golden {name}; run once with PENGUIN_UPDATE_GOLDEN=1")),
    )
    .unwrap();
    assert_eq!(actual, &expected, "golden {name} changed; review, then regenerate with PENGUIN_UPDATE_GOLDEN=1");
}

#[test]
fn summaries_wire_shape_matches_the_golden_file() {
    let snap = snapshot();
    let dto = summarize(&lists(), Ok(&snap));
    assert_golden("topic-summaries.wire.json", &serde_json::to_value(&dto).unwrap());
}
```

Append inside the `tests` module of `src-tauri/src/broker/inactive_policy.rs`:

```rust
    #[test]
    fn effective_policy_wire_shape_matches_the_golden_file() {
        let value = resolve_before_open(&Ok(None), Some(&v6b_settings())).value.unwrap();
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures/broker/console-p1/effective-inactive-policy.wire.json");
        let actual = serde_json::to_value(&value).unwrap();
        if std::env::var_os("PENGUIN_UPDATE_GOLDEN").is_some() {
            std::fs::write(&path, serde_json::to_string_pretty(&actual).unwrap() + "\n").unwrap();
        }
        let expected: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&path).expect("golden; run with PENGUIN_UPDATE_GOLDEN=1")).unwrap();
        assert_eq!(actual, expected);
    }
```

- [ ] **Step 2: Run to verify failure, then generate and review the goldens**

Run: `cd src-tauri && rtk proxy cargo test --lib -- golden_file 2>&1 | tail -6`
Expected: FAIL with `missing golden topic-summaries.wire.json` and `golden; run with PENGUIN_UPDATE_GOLDEN=1`.

Run: `cd src-tauri && PENGUIN_UPDATE_GOLDEN=1 rtk proxy cargo test --lib -- golden_file 2>&1 | tail -3 && rtk proxy cargo test --lib -- golden_file 2>&1 | tail -3`
Expected: both runs `test result: ok. 2 passed`.

Review `src-tauri/tests/fixtures/broker/console-p1/effective-inactive-policy.wire.json`; it must be exactly:

```json
{
  "deletes": true,
  "mode": "delete_when_no_subscriptions",
  "maxInactiveSeconds": 60,
  "checkFrequencySeconds": 60,
  "source": "broker",
  "partitionedMetadataDeleted": false
}
```

Review `topic-summaries.wire.json`: 7 rows in the order of `one_row_per_logical_topic_with_the_parent_never_double_counted`; `ghost`, `half`, `idle` have `"metrics": null`; `orders.metrics.storageSize` is the string `"4096"`; `snapshot` is `{"state":"available","observedAt":"2026-10-16T08:00:00+00:00","scope":"connectionBroker"}`; `statsUpdateFrequency` is `{"seconds":60,"assumed":false}`. If anything differs, the Rust code is wrong — fix it, do not edit the golden by hand.

- [ ] **Step 3: Write the failing TS tests**

Replace `tests/broker-console-contracts.test.mjs` with:

```js
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import {
  parseBrokerRuntimeSettings,
  parseEffectiveInactivePolicy,
  parseTopicExistence,
  parseTopicNames,
  parseTopicSummaries,
} from "@penguin/broker-contracts";

const golden = (name) =>
  JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "../src-tauri/tests/fixtures/broker/console-p1", name), "utf8"));

const settings = {
  statsUpdateFrequencySecs: 60,
  deleteInactiveTopicsEnabled: true,
  deleteInactiveTopicsMode: "delete_when_no_subscriptions",
  deleteInactiveTopicsFrequencySecs: 60,
  deleteInactiveTopicsMaxInactiveDurationSecs: 60,
  deleteInactivePartitionedTopicMetadataEnabled: false,
};

test("runtime settings parse and reject unknown fields", () => {
  assert.deepEqual(parseBrokerRuntimeSettings(settings), settings);
  assert.throws(() => parseBrokerRuntimeSettings({ ...settings, tokenSecretKey: "x" }), /unknown field: tokenSecretKey/);
  assert.throws(() => parseBrokerRuntimeSettings({ ...settings, deleteInactiveTopicsMode: "sometimes" }), /deleteInactiveTopicsMode/);
  assert.equal(parseBrokerRuntimeSettings({ ...settings, statsUpdateFrequencySecs: null }).statsUpdateFrequencySecs, null);
});

test("the Rust effective-policy golden parses and unknown fields are rejected", () => {
  const policy = golden("effective-inactive-policy.wire.json");
  assert.deepEqual(parseEffectiveInactivePolicy(policy), policy);
  assert.throws(() => parseEffectiveInactivePolicy({ ...policy, ttl: 1 }), /unknown field: ttl/);
  assert.throws(() => parseEffectiveInactivePolicy({ ...policy, source: "cluster" }), /source/);
});

test("the Rust summaries golden parses unchanged", () => {
  const summaries = golden("topic-summaries.wire.json");
  assert.deepEqual(parseTopicSummaries(summaries), summaries);
});

test("summaries reject unknown fields at every level", () => {
  const summaries = golden("topic-summaries.wire.json");
  assert.throws(() => parseTopicSummaries({ ...summaries, extra: 1 }), /unknown field: extra/);
  const rows = structuredClone(summaries.rows);
  rows[0].extra = true;
  assert.throws(() => parseTopicSummaries({ ...summaries, rows }), /unknown field: extra/);
});

test("an idle row carrying metrics is rejected (unknown is never shown as measured)", () => {
  const summaries = structuredClone(golden("topic-summaries.wire.json"));
  const loaded = summaries.rows.find((row) => row.loadState === "loaded");
  const idle = summaries.rows.find((row) => row.loadState === "idle");
  idle.metrics = loaded.metrics;
  assert.throws(() => parseTopicSummaries(summaries), /only loaded rows carry metrics/);
});

test("a 64-bit storage size survives as a decimal string", () => {
  const summaries = structuredClone(golden("topic-summaries.wire.json"));
  const loaded = summaries.rows.find((row) => row.metrics);
  loaded.metrics.storageSize = "18446744073709551615";
  assert.equal(parseTopicSummaries(summaries).rows.find((row) => row.metrics).metrics.storageSize, "18446744073709551615");
  loaded.metrics.storageSize = 4096;
  assert.throws(() => parseTopicSummaries(summaries), /storageSize/);
});

test("coverage must add up to the listed rows", () => {
  const summaries = structuredClone(golden("topic-summaries.wire.json"));
  summaries.coverage.loaded += 1;
  assert.throws(() => parseTopicSummaries(summaries), /coverage/);
});

test("existence and name DTOs parse strictly", () => {
  const existence = { fullName: "persistent://public/p1/ghost", exists: true, partitioned: true, partitionsListed: 0 };
  assert.deepEqual(parseTopicExistence(existence), existence);
  assert.throws(() => parseTopicExistence({ ...existence, loaded: true }), /unknown field: loaded/);
  const names = [{ fullName: "persistent://public/p1/events", shortName: "events", persistent: true, partitioned: true }];
  assert.deepEqual(parseTopicNames(names), names);
  assert.throws(() => parseTopicNames({}), /array/);
});
```

Run: `pnpm -F @penguin/broker-contracts build && node --test tests/broker-console-contracts.test.mjs`
Expected: FAIL — `parseTopicSummaries is not a function` (and the other three new parsers).

- [ ] **Step 4: Implement the parsers**

Append to `packages/broker-contracts/src/console.ts`:

```ts
export type InactivePolicySource = "topic" | "namespace" | "broker" | "undetermined";

export interface EffectiveInactivePolicy {
  deletes: boolean;
  mode: InactiveTopicDeleteMode | null;
  maxInactiveSeconds: number | null;
  checkFrequencySeconds: number | null;
  source: InactivePolicySource;
  partitionedMetadataDeleted: boolean | null;
}

export function parseEffectiveInactivePolicy(input: unknown): EffectiveInactivePolicy {
  const o = contractRecord(input, "effective inactive-topic policy", [
    "deletes", "mode", "maxInactiveSeconds", "checkFrequencySeconds", "source", "partitionedMetadataDeleted",
  ]);
  if (typeof o.deletes !== "boolean") fail("deletes must be a boolean");
  if (o.mode !== null) contractOneOf(o.mode, DELETE_MODES, "mode");
  contractNullableCount(o.maxInactiveSeconds, "maxInactiveSeconds");
  contractNullableCount(o.checkFrequencySeconds, "checkFrequencySeconds");
  contractOneOf(o.source, ["topic", "namespace", "broker", "undetermined"] as const, "source");
  contractNullableBool(o.partitionedMetadataDeleted, "partitionedMetadataDeleted");
  return input as EffectiveInactivePolicy;
}

export type TopicLoadState = "loaded" | "partial" | "idle" | "unknown" | "partitionsDeleted";

export interface SummarySubscription {
  name: string;
  subType: SubscriptionType;
  msgBacklog: number | null;
  msgRateOut: number | null;
  consumerCount: number | null;
}

export interface TopicSummaryMetrics {
  msgRateIn: number | null;
  msgRateOut: number | null;
  storageSize: string | null;
  publisherCount: number | null;
  consumerCount: number | null;
  subscriptions: SummarySubscription[] | null;
  maxBacklog: { subscription: string; msgBacklog: number } | null;
  partitionsLoaded: number;
}

export interface TopicSummaryRow {
  fullName: string;
  shortName: string;
  tenant: string;
  namespace: string;
  persistent: boolean;
  partitioned: boolean;
  partitionsListed: number;
  loadState: TopicLoadState;
  metrics: TopicSummaryMetrics | null;
  unknownReasons: Record<string, string>;
}

export interface SummaryCoverage {
  total: number;
  loaded: number;
  partial: number;
  idle: number;
  unknown: number;
  partitionsDeleted: number;
}

export type SnapshotStatus =
  | { state: "available"; observedAt: string; scope: "connectionBroker" }
  | { state: "unavailable"; status: "unknown" | "forbidden" | "unauthorized"; reason: string };

export interface StatsFrequency {
  seconds: number;
  assumed: boolean;
}

export interface TopicSummaries {
  tenant: string;
  namespace: string;
  rows: TopicSummaryRow[];
  coverage: SummaryCoverage;
  snapshot: SnapshotStatus;
  nonPersistent: "listed" | "notListed";
  statsUpdateFrequency: StatsFrequency;
}

const LOAD_STATES = ["loaded", "partial", "idle", "unknown", "partitionsDeleted"] as const;
const COUNT = (value: unknown, context: string) => {
  if (!(Number.isSafeInteger(value) && (value as number) >= 0)) fail(`${context} must be a non-negative integer`);
};
const BOOL = (value: unknown, context: string) => {
  if (typeof value !== "boolean") fail(`${context} must be a boolean`);
};

function parseSummarySubscription(value: unknown, context: string): void {
  const o = contractRecord(value, context, ["name", "subType", "msgBacklog", "msgRateOut", "consumerCount"]);
  contractText(o.name, `${context}.name`);
  contractSubscriptionType(o.subType, `${context}.subType`);
  contractNullableCount(o.msgBacklog, `${context}.msgBacklog`);
  contractNullableNumber(o.msgRateOut, `${context}.msgRateOut`);
  contractNullableCount(o.consumerCount, `${context}.consumerCount`);
}

function parseSummaryMetrics(value: unknown, context: string): void {
  const o = contractRecord(value, context, [
    "msgRateIn", "msgRateOut", "storageSize", "publisherCount", "consumerCount", "subscriptions", "maxBacklog", "partitionsLoaded",
  ]);
  contractNullableNumber(o.msgRateIn, `${context}.msgRateIn`);
  contractNullableNumber(o.msgRateOut, `${context}.msgRateOut`);
  if (o.storageSize !== null && !(typeof o.storageSize === "string" && /^\d+$/.test(o.storageSize))) {
    fail(`${context}.storageSize must be a decimal string or null`);
  }
  contractNullableCount(o.publisherCount, `${context}.publisherCount`);
  contractNullableCount(o.consumerCount, `${context}.consumerCount`);
  if (o.subscriptions !== null) {
    if (!Array.isArray(o.subscriptions)) fail(`${context}.subscriptions must be an array or null`);
    (o.subscriptions as unknown[]).forEach((sub, index) => parseSummarySubscription(sub, `${context}.subscriptions[${index}]`));
  }
  if (o.maxBacklog !== null) {
    const max = contractRecord(o.maxBacklog, `${context}.maxBacklog`, ["subscription", "msgBacklog"]);
    contractText(max.subscription, `${context}.maxBacklog.subscription`);
    COUNT(max.msgBacklog, `${context}.maxBacklog.msgBacklog`);
  }
  COUNT(o.partitionsLoaded, `${context}.partitionsLoaded`);
}

function parseSummaryRow(value: unknown, context: string): void {
  const o = contractRecord(value, context, [
    "fullName", "shortName", "tenant", "namespace", "persistent", "partitioned", "partitionsListed", "loadState", "metrics", "unknownReasons",
  ]);
  for (const key of ["fullName", "shortName", "tenant", "namespace"]) contractText(o[key], `${context}.${key}`);
  BOOL(o.persistent, `${context}.persistent`);
  BOOL(o.partitioned, `${context}.partitioned`);
  COUNT(o.partitionsListed, `${context}.partitionsListed`);
  const state = contractOneOf(o.loadState, LOAD_STATES, `${context}.loadState`);
  const carriesMetrics = state === "loaded" || state === "partial";
  if (o.metrics === null) {
    if (carriesMetrics) fail(`${context}: a loaded row must carry metrics`);
  } else {
    if (!carriesMetrics) fail(`${context}: only loaded rows carry metrics`);
    parseSummaryMetrics(o.metrics, `${context}.metrics`);
  }
  if (typeof o.unknownReasons !== "object" || o.unknownReasons === null || Array.isArray(o.unknownReasons)) {
    fail(`${context}.unknownReasons must be an object`);
  }
  for (const [key, reason] of Object.entries(o.unknownReasons as Record<string, unknown>)) contractText(reason, `${context}.unknownReasons.${key}`);
}

function parseSnapshotStatus(value: unknown): void {
  const state = (value as { state?: unknown } | null)?.state;
  if (state === "available") {
    const o = contractRecord(value, "snapshot", ["state", "observedAt", "scope"]);
    contractText(o.observedAt, "snapshot.observedAt");
    contractOneOf(o.scope, ["connectionBroker"] as const, "snapshot.scope");
  } else if (state === "unavailable") {
    const o = contractRecord(value, "snapshot", ["state", "status", "reason"]);
    contractOneOf(o.status, ["unknown", "forbidden", "unauthorized"] as const, "snapshot.status");
    contractText(o.reason, "snapshot.reason");
  } else {
    fail("snapshot.state must be available or unavailable");
  }
}

export function parseTopicSummaries(input: unknown): TopicSummaries {
  const o = contractRecord(input, "topic summaries", [
    "tenant", "namespace", "rows", "coverage", "snapshot", "nonPersistent", "statsUpdateFrequency",
  ]);
  contractText(o.tenant, "tenant");
  contractText(o.namespace, "namespace");
  if (!Array.isArray(o.rows)) fail("rows must be an array");
  const rows = o.rows as unknown[];
  rows.forEach((row, index) => parseSummaryRow(row, `rows[${index}]`));
  const coverage = contractRecord(o.coverage, "coverage", ["total", "loaded", "partial", "idle", "unknown", "partitionsDeleted"]);
  for (const key of Object.keys(coverage)) COUNT(coverage[key], `coverage.${key}`);
  const parts = ["loaded", "partial", "idle", "unknown", "partitionsDeleted"].reduce((sum, key) => sum + (coverage[key] as number), 0);
  if (parts !== coverage.total || coverage.total !== rows.length) fail("coverage counts must add up to the listed rows");
  parseSnapshotStatus(o.snapshot);
  contractOneOf(o.nonPersistent, ["listed", "notListed"] as const, "nonPersistent");
  const frequency = contractRecord(o.statsUpdateFrequency, "statsUpdateFrequency", ["seconds", "assumed"]);
  if (!(Number.isSafeInteger(frequency.seconds) && (frequency.seconds as number) > 0)) fail("statsUpdateFrequency.seconds must be a positive integer");
  BOOL(frequency.assumed, "statsUpdateFrequency.assumed");
  return input as TopicSummaries;
}

export interface TopicExistence {
  fullName: string;
  exists: boolean;
  partitioned: boolean;
  partitionsListed: number;
}

export function parseTopicExistence(input: unknown): TopicExistence {
  const o = contractRecord(input, "topic existence", ["fullName", "exists", "partitioned", "partitionsListed"]);
  contractText(o.fullName, "fullName");
  BOOL(o.exists, "exists");
  BOOL(o.partitioned, "partitioned");
  COUNT(o.partitionsListed, "partitionsListed");
  return input as TopicExistence;
}

export interface TopicName {
  fullName: string;
  shortName: string;
  persistent: boolean;
  partitioned: boolean;
}

export function parseTopicNames(input: unknown): TopicName[] {
  if (!Array.isArray(input)) fail("topic names must be an array");
  (input as unknown[]).forEach((value, index) => {
    const o = contractRecord(value, `names[${index}]`, ["fullName", "shortName", "persistent", "partitioned"]);
    contractText(o.fullName, `names[${index}].fullName`);
    contractText(o.shortName, `names[${index}].shortName`);
    BOOL(o.persistent, `names[${index}].persistent`);
    BOOL(o.partitioned, `names[${index}].partitioned`);
  });
  return input as TopicName[];
}
```

- [ ] **Step 5: Run to verify pass**

Run: `pnpm -F @penguin/broker-contracts build && node --test tests/broker-console-contracts.test.mjs tests/broker-console-registry.test.mjs`
Expected: `# pass 10`, `# fail 0`.

Run: `cd src-tauri && rtk proxy cargo test --lib broker:: 2>&1 | tail -3`
Expected: `test result: ok.`

- [ ] **Step 6: Commit**

```bash
git add packages/broker-contracts/src/console.ts tests/broker-console-contracts.test.mjs \
  src-tauri/src/broker/topic_summary_tests.rs src-tauri/src/broker/inactive_policy.rs \
  src-tauri/tests/fixtures/broker/console-p1/topic-summaries.wire.json \
  src-tauri/tests/fixtures/broker/console-p1/effective-inactive-policy.wire.json
git commit -m "feat(broker-contracts): strict Phase 1 summary, policy, existence and name contracts

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

## Plan 1a exit check

- [ ] Run, from the repo root:

```bash
cd src-tauri && rtk proxy cargo test --lib broker:: 2>&1 | tail -3
rtk proxy cargo test --test broker_console_p1_summaries 2>&1 | tail -3
cd ..
(cd src-tauri && rtk proxy cargo clippy --lib --tests --message-format=short 2>&1) | rtk proxy grep -E '^(src|tests)/[^ ]+: (warning|error)' | sed -E 's/:[0-9]+:[0-9]+:/:/' | sort -u > evidence/broker-console-p1/clippy-now.txt && comm -13 evidence/broker-console-p1/clippy-baseline.txt evidence/broker-console-p1/clippy-now.txt
pnpm -F @penguin/broker-contracts build && node --test tests/broker-console-registry.test.mjs tests/broker-console-contracts.test.mjs tests/broker-phase-b-docs.test.mjs tests/broker-phase-b-b1-docs.test.mjs tests/broker-phase0-docs.test.mjs
```

Expected: every Rust run `test result: ok.`, the clippy gate prints nothing (no lint beyond the pre-flight baseline), Node `# fail 0`.

## Self-review record (plan author)

- **Spec coverage for this plan:** §6.1 non-loading sources, coverage, partitions-deleted rows, per-field unknowns, settings read (Tasks 3–7); §6.1 Rust-enforced concurrency (Task 2); §6.1 307 open item (Task 8); §6.2 effective policy reads and the before-open restriction (Task 4); §4.1 "Non-loading sources only", names-only when the snapshot is unavailable (Tasks 6–7); §3 ⌘K name index and URI verification from lists (Task 7); §4.3 target chooser from lists (Task 7); §11 contract tests, recording-transport test for summary/Subscriptions/⌘K/chooser paths and several refresh ticks (Tasks 7, 9). Workspace, create, sessions, restored tabs and live tests are Plan 1b.
- **Placeholder scan:** no TBD/TODO; every code step carries code; the only generated artifacts (golden files) have exact review criteria.
- **Type consistency:** `TopicLoadState` (Rust enum, TS union) values `loaded|partial|idle|unknown|partitionsDeleted` match; `TopicSummaryRowDto` ↔ `TopicSummaryRow` fields match the camelCase serde output; `EffectiveInactivePolicy` ↔ TS match; `find_topic_in_lists`/`TopicExistenceDto` names are reused verbatim by Plan 1b.
