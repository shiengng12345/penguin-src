# Penguin Broker Console Phase 1b — Session Gate, Workspace Query and Create Topic Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Enforce Invariant 9 in Rust with a per-connection session registry that every loading read must pass, implement the §4.2 open rule and the opened-topic workspace query (with `getEarliestTimeInBacklog=true` and the age fallback), add the single write verb for `broker_create_topic`, and prove it all against a recording broker offline and against local Pulsar 4.2.4 in scratch namespaces.

**Architecture:** `topic_session.rs` keeps, per app process, which topics were opened in which session; restart empties it, and the webview starts a new session on every reconnect or connection switch. `broker_open_topic` decides open-directly vs confirm using only non-loading sources and is the only way into the registry; `broker_get_topic_workspace` refuses (before any HTTP request) a topic the registry does not hold. The one write lives in `adapters/pulsar/admin_write.rs`, gated by `WriteGuard`/`WritePermit`, an existence check from the topic lists, and status mapping (204/409/412). Live tests drive the real adapter through a recording proxy so every request a test causes is classified.

**Tech Stack:** Rust (Tauri 2, reqwest 0.12, tokio, serde, uuid, vendored `pulsar` crate in tests only), TypeScript contracts, `node:test`, Vitest (scope fixture only).

**Spec:** `docs/superpowers/specs/2026-10-16-penguin-broker-console-redesign-design.md` (binding) and `docs/broker/console-redesign-phase0-report.md`. Depends on Plan 1a being complete.

## Phase 1 plan set

Phase 1 is too large for one plan. It is split into six plans; each one ends with working, tested software and is executed in order.

| Plan | File | Delivers |
|---|---|---|
| 1a | `2026-10-16-penguin-broker-console-phase1a.md` | Non-loading backend reads, Admin pool, settings, policy model, snapshot, summaries, existence/name commands, contracts |
| 1b | `2026-10-16-penguin-broker-console-phase1b.md` (this file) | Age-scoped stats, single write verb, session gate (Invariant 9 in Rust), open rule, workspace query, create topic, live Pulsar tests |
| 1c | `2026-10-16-penguin-broker-console-phase1c.md` | Console client, pure presentation libs, visual tokens, primitives, top bar status, workspace state v2 + session hook, shell, browser harness |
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

1. **A tab restored after a crash whose session id survived in persisted UI state** must not read: the registry is process-memory only and keyed by a fresh UUID per session, so an old id is unknown and refused before any HTTP request. Pinned by `restart_reconnect_and_switch_issue_no_read_for_restored_tabs` (Task 6).
2. **A topic deleted by inactive-topic GC between the open and the next 5–10 s refresh** shows "Deleted by the broker's inactive-topic policy", not a generic error, and a partitioned topic whose partitions were deleted shows "partitions deleted" instead of the all-zero `partitioned-stats` answer (Phase 0 V6b). Pinned by `a_404_after_open_is_reported_as_gone_with_the_policy_verdict` and `zero_partitioned_stats_without_listed_partitions_are_partitions_deleted` (Task 5) and live by `live_create_topic_reads_the_policy_and_gc_deletes_an_unsubscribed_topic` (Task 9).
3. **A broker clock behind the producer's clock** makes `observedAt − earliestMsgPublishTimeInBacklog` negative: the age is `clockSkew`, never clamped to 0 and never "0 s" (Invariant 6). Pinned by `a_future_publish_time_is_clock_skew_never_zero` (Task 1).
4. **A create racing another client** (name absent from the lists, then 409 from the PUT) maps to "Already exists", sends exactly one PUT and never retries; a 307 on the PUT is refused, not followed. Pinned by `a_409_race_is_already_exists_with_exactly_one_put` and `admin_write::tests::a_redirect_on_create_is_refused_not_followed` (Tasks 7, 2).
5. **A slow workspace read** (longer than its refresh interval) must be reportable so the UI can drop that topic to the no-age scope: the DTO carries `statsElapsedMs` and the no-age request really sends `getEarliestTimeInBacklog=false`. Pinned by `the_no_age_scope_sends_false_and_reports_elapsed_time` (Task 5).

## File Structure

| File | Status | Responsibility |
|---|---|---|
| `src-tauri/src/broker/observe.rs`, `observe_tests.rs` | Modify | Age-scoped stats profiles; two create operations (PUT); allowlist tests |
| `src-tauri/src/broker/ports.rs` | Modify | `AgeScope`, scoped stats methods, `BrokerTopicCreator`, `CreateTopicOutcome` |
| `src-tauri/src/broker/stats.rs`, `stats_tests.rs` | Modify | Shipped scope flips `earliestTimeInBacklog` to `true`; `TOPIC_STATS_NO_AGE_SCOPE`; `parse_topic_stats_with_scope` |
| `src-tauri/src/broker/backlog_age.rs` | Create | `SubscriptionBacklogAge` and its mapping |
| `src-tauri/src/broker/adapters/pulsar/admin_rest.rs`, `admin_rest_tests.rs` | Modify | Scoped stats reads; `write_parts` accessor; pinned-scope tests |
| `src-tauri/src/broker/adapters/pulsar/admin_write.rs` | Create | The single PUT (create topic) + tests |
| `src-tauri/src/broker/adapters/pulsar/mod.rs` | Modify | `pub mod admin_write;` |
| `src-tauri/src/broker/topic_session.rs` | Create | Session registry (Invariant 9 gate) |
| `src-tauri/src/broker/open_rule.rs` | Create | Pure open decision |
| `src-tauri/src/broker/commands/workspace.rs`, `workspace_dto.rs` | Create | Session/open/close/workspace commands and DTOs |
| `src-tauri/src/broker/commands/create_topic.rs` | Create | Create command, policy preview, name validation |
| `src-tauri/src/broker/commands/summaries.rs` | Modify | `find_topic_with_partitions` |
| `src-tauri/src/broker/commands/connection.rs` | Modify | End sessions on delete |
| `src-tauri/src/broker/commands/mod.rs`, `src-tauri/src/broker/mod.rs`, `src-tauri/src/lib.rs` | Modify | Module and command registration |
| `src-tauri/tests/fixtures/broker/shipped-stats-request-scope.json`, `admin-operation-registry.json` | Modify | Shipped scope; two write rows |
| `src/test/broker-scope-fixtures.ts`, `src/components/broker/__tests__/TopicDetailPanel.test.tsx` | Modify | `SHIPPED_SCOPE` follows Rust; `NO_AGE_SCOPE` keeps the "Not requested" test meaningful |
| `src-tauri/tests/broker_console_p1_workspace.rs`, `broker_console_p1_sessions.rs`, `broker_console_p1_create.rs` | Create | Offline recording-broker tests |
| `src-tauri/tests/support/scratch.rs`, `src-tauri/tests/broker_console_p1_live.rs` | Create | Guarded scratch namespace; live Pulsar tests |
| `packages/broker-contracts/src/console.ts`, `observe.ts` | Modify | Open/workspace/create contracts; ids and load classes |
| `tests/broker-console-contracts.test.mjs` | Modify | Contract tests against new goldens |
| `docs/api-allowlist.md` | Modify | Write rows, B-07 create-only supersession |

---
### Task 1: Age-scoped topic stats and the deliberate shipped-scope change

**Files:**
- Modify: `src-tauri/src/broker/observe.rs` (`PARTITIONED_STATS_QUERY`, `AdminQueryProfile`, `query_matches_registered_profile`, new builders), `src-tauri/src/broker/observe_tests.rs`
- Modify: `src-tauri/src/broker/ports.rs`, `src-tauri/src/broker/adapters/pulsar/admin_rest.rs`, `src-tauri/src/broker/adapters/pulsar/admin_rest_tests.rs`
- Modify: `src-tauri/src/broker/stats.rs` (`TOPIC_STATS_REQUEST_SCOPE` ~214, `parse_topic_stats` ~361), `src-tauri/src/broker/stats_tests.rs`, `src-tauri/src/broker/stats_wire.rs` (drop `oldest_backlog_message_age_seconds`), `src-tauri/src/broker/stats_sentinels.rs` (drop `normalize_backlog_age`), `src-tauri/src/broker/stats_sentinels_tests.rs`
- Modify: `src-tauri/src/broker/anomaly.rs` (doc of `effective_backlog_age` only), `src-tauri/src/broker/commands/topic_detail_overview_tests.rs:563-568` (comment only)
- Create: `src-tauri/src/broker/backlog_age.rs`; Modify: `src-tauri/src/broker/mod.rs`
- Modify: `src-tauri/tests/fixtures/broker/shipped-stats-request-scope.json`, `src-tauri/tests/fixtures/broker/admin-operation-registry.json` (`topicPartitionedStats` template), `tests/broker-phase-b-b1-docs.test.mjs:32`, `docs/api-allowlist.md` (§1 rows 25/58/59, §3 block ~320 and row ~331, row ~353), `src/test/broker-scope-fixtures.ts`, `src/components/broker/__tests__/TopicDetailPanel.test.tsx:140-155`
- **Coupled edit (Ruling F4, 1a final review mismatch 7):** the `{domain}` route change in `AdminOperationId::spec`, the `topicPartitionedStats` row of `admin-operation-registry.json` and the `docs/api-allowlist.md` rows land in **one commit** (Step 6 stages all three). 1a's parity tests pin them against each other — Rust `registry_matches_the_checked_in_operation_fixture` reads the JSON, `tests/broker-console-registry.test.mjs` checks the TS ids and load classes against it, and `tests/broker-phase-b-docs.test.mjs` / `tests/broker-phase-b-b1-docs.test.mjs` read the allowlist doc — so a commit carrying only one side fails them. The TS id and load class (`loading`) do not change.

**Interfaces:**
- Consumes: `AdminRequest::build`, `TopicRef::rest_path`, `parse_topic_stats`.
- Produces:
  - `ports.rs`: `#[serde(rename_all = "camelCase")] pub enum AgeScope { Measured, NotMeasured }`; `BrokerAdmin::get_topic_stats_scoped(&self, topic: &TopicRef, scope: AgeScope) -> Result<serde_json::Value, BrokerError>` and `BrokerAdmin::get_partitioned_stats_aggregate_scoped(&self, topic: &TopicRef, scope: AgeScope) -> Result<serde_json::Value, BrokerError>` (defaults: `Err(port_not_implemented(…))`).
  - `observe.rs`: `AdminQueryProfile::{TopicStatsNoAge, PartitionedStatsAggregateWithAge, PartitionedStatsAggregateNoAge}`; `TopicStatsSafe` now sends `getEarliestTimeInBacklog=true`; `pub(crate) fn AdminRequest::topic_stats_scoped(topic: &TopicRef, scope: AgeScope)` and `pub(crate) fn AdminRequest::topic_partitioned_stats_aggregate_scoped(topic: &TopicRef, scope: AgeScope)`.
  - `stats.rs`: `TOPIC_STATS_REQUEST_SCOPE.earliest_time_in_backlog == true`; `pub const TOPIC_STATS_NO_AGE_SCOPE: StatsRequestScope`; `pub fn stats_scope_for(scope: AgeScope) -> StatsRequestScope`; `pub fn parse_topic_stats_with_scope(raw: &serde_json::Value, scope: StatsRequestScope) -> Result<TopicStats, BrokerError>`. **The topic-level `oldestBacklogMessageAgeSeconds` is never trusted (spec §6.1, Phase 0 V1/V4b: it stayed `-1` with a real backlog): `TopicStats.oldest_backlog_message_age` is always `BacklogAge::Unknown`**, under either scope, so the request flag can never turn it into a measured "no backlog" (Invariant 6). The legacy `BacklogOlderThanThreshold` check therefore stays indeterminate; opened topics evaluate the threshold per subscription (below).
  - Registry: `topicPartitionedStats` is registered as `GET /admin/v2/{domain}/{tenant}/{namespace}/{topic}/partitioned-stats` (spec §4.6/§6.2 allow non-persistent partitioned topics; the target classifier already accepts both domains); the legacy `topic_partitioned_stats` builder keeps its persistent-only check, the new scoped builder accepts both domains.
  - `backlog_age.rs`: `pub enum SubscriptionBacklogAge { Measured { age_ms: u64, earliest_publish_ms: i64 }, NoBacklog, NotMeasured, ClockSkew { earliest_publish_ms: i64 }, Unknown }` (wire tag `state`, fields `ageMs`, `earliestPublishMs`); `pub fn backlog_age_from(raw: Option<i64>, scope: AgeScope, observed_at_ms: i64) -> SubscriptionBacklogAge`; `pub fn subscription_backlog_ages(raw: &serde_json::Value, scope: AgeScope, observed_at_ms: i64) -> std::collections::BTreeMap<String, SubscriptionBacklogAge>`; `pub fn subscription_age_checks(topic: &str, stats: &TopicStats, ages: &BTreeMap<String, SubscriptionBacklogAge>, threshold_secs: i64) -> (Vec<Anomaly>, Vec<IndeterminateCheck>)` — `BacklogOlderThanThreshold` per subscription (`subscription: Some(name)`): a `Measured` age at or over the threshold raises it; `NotMeasured`, `ClockSkew` or `Unknown` on a subscription whose backlog is non-zero or unknown is indeterminate with one reason; `NoBacklog`, a measured age under the threshold, or a reported backlog of `0` is clear.
  - TS test fixture: `export const NO_AGE_SCOPE: StatsRequestScope` in `src/test/broker-scope-fixtures.ts`.

- [ ] **Step 1: Write the failing tests**

Create `src-tauri/src/broker/backlog_age.rs` containing only its test module, and add `pub mod backlog_age;` to `broker/mod.rs`:

```rust
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const NOW: i64 = 1_792_160_300_000;

    #[test]
    fn a_positive_publish_time_is_an_age_measured_from_observed_at() {
        assert_eq!(
            backlog_age_from(Some(1_792_160_213_695), AgeScope::Measured, NOW),
            SubscriptionBacklogAge::Measured { age_ms: 86_305, earliest_publish_ms: 1_792_160_213_695 }
        );
    }

    #[test]
    fn minus_one_means_no_backlog_and_zero_means_not_measured() {
        assert_eq!(backlog_age_from(Some(-1), AgeScope::Measured, NOW), SubscriptionBacklogAge::NoBacklog);
        assert_eq!(backlog_age_from(Some(0), AgeScope::Measured, NOW), SubscriptionBacklogAge::NotMeasured);
        assert_eq!(backlog_age_from(Some(5), AgeScope::NotMeasured, NOW), SubscriptionBacklogAge::NotMeasured);
        assert_eq!(backlog_age_from(None, AgeScope::Measured, NOW), SubscriptionBacklogAge::Unknown);
        assert_eq!(backlog_age_from(Some(-7), AgeScope::Measured, NOW), SubscriptionBacklogAge::Unknown);
    }

    #[test]
    fn a_future_publish_time_is_clock_skew_never_zero() {
        let future = NOW + 2_000;
        assert_eq!(
            backlog_age_from(Some(future), AgeScope::Measured, NOW),
            SubscriptionBacklogAge::ClockSkew { earliest_publish_ms: future }
        );
        assert_eq!(
            serde_json::to_value(SubscriptionBacklogAge::ClockSkew { earliest_publish_ms: future }).unwrap(),
            json!({"state": "clockSkew", "earliestPublishMs": future})
        );
    }

    #[test]
    fn ages_are_read_per_subscription_from_the_raw_stats() {
        let raw = json!({"subscriptions": {
            "backlogged": {"earliestMsgPublishTimeInBacklog": NOW - 1_000},
            "caught-up": {"earliestMsgPublishTimeInBacklog": -1},
            "withheld": {}
        }});
        let ages = subscription_backlog_ages(&raw, AgeScope::Measured, NOW);
        assert_eq!(ages["backlogged"], SubscriptionBacklogAge::Measured { age_ms: 1_000, earliest_publish_ms: NOW - 1_000 });
        assert_eq!(ages["caught-up"], SubscriptionBacklogAge::NoBacklog);
        assert_eq!(ages["withheld"], SubscriptionBacklogAge::Unknown);
        assert_eq!(
            serde_json::to_value(&ages["backlogged"]).unwrap(),
            json!({"state": "measured", "ageMs": 1_000, "earliestPublishMs": NOW - 1_000})
        );
    }
}
```

Append to the same test module (inside `mod tests`, after `ages_are_read_per_subscription_from_the_raw_stats`) the red-green threshold test — Invariant 6, review C1:

```rust
    fn stats_with(subscriptions: serde_json::Value) -> crate::broker::stats::TopicStats {
        let raw = json!({"oldestBacklogMessageAgeSeconds": -1, "subscriptions": subscriptions});
        crate::broker::stats::parse_topic_stats_with_scope(&raw, crate::broker::stats::TOPIC_STATS_REQUEST_SCOPE).unwrap()
    }

    #[test]
    fn thresholds_use_per_subscription_ages_never_the_topic_level_field() {
        use crate::broker::anomaly::AnomalyKind;
        let stats = stats_with(json!({
            "late": {"msgBacklog": 5, "consumers": [], "earliestMsgPublishTimeInBacklog": NOW - 7_200_000},
            "fresh": {"msgBacklog": 2, "consumers": [], "earliestMsgPublishTimeInBacklog": NOW - 10_000},
            "skewed": {"msgBacklog": 3, "consumers": [], "earliestMsgPublishTimeInBacklog": NOW + 5_000},
            "empty": {"msgBacklog": 0, "consumers": [], "earliestMsgPublishTimeInBacklog": 0},
            "clean": {"msgBacklog": 0, "consumers": [], "earliestMsgPublishTimeInBacklog": -1}
        }));
        // The topic-level -1 must not read as a measured "no backlog".
        assert_eq!(stats.oldest_backlog_message_age, crate::broker::stats::BacklogAge::Unknown);
        let raw = json!({"subscriptions": {
            "late": {"earliestMsgPublishTimeInBacklog": NOW - 7_200_000},
            "fresh": {"earliestMsgPublishTimeInBacklog": NOW - 10_000},
            "skewed": {"earliestMsgPublishTimeInBacklog": NOW + 5_000},
            "empty": {"earliestMsgPublishTimeInBacklog": 0},
            "clean": {"earliestMsgPublishTimeInBacklog": -1}
        }});
        let ages = subscription_backlog_ages(&raw, AgeScope::Measured, NOW);
        let (anomalies, indeterminate) = subscription_age_checks("orders", &stats, &ages, 3_600);
        assert_eq!(anomalies.len(), 1, "{anomalies:?}");
        assert_eq!(anomalies[0].kind, AnomalyKind::BacklogOlderThanThreshold);
        assert_eq!(anomalies[0].subscription.as_deref(), Some("late"));
        assert_eq!(anomalies[0].observed_value, "oldest backlog entry is 7200s old (threshold 3600s)");
        assert_eq!(indeterminate.len(), 1, "{indeterminate:?}");
        assert_eq!(indeterminate[0].subscription.as_deref(), Some("skewed"));
        assert!(indeterminate[0].reason.contains("clock"), "{}", indeterminate[0].reason);
        let (_, not_measured) = subscription_age_checks("orders", &stats, &subscription_backlog_ages(&raw, AgeScope::NotMeasured, NOW), 3_600);
        let named: Vec<_> = not_measured.iter().map(|c| c.subscription.clone().unwrap()).collect();
        assert_eq!(named, ["fresh", "late", "skewed"], "a reported backlog of 0 needs no age");
    }
```

Append to `stats_tests.rs`:

```rust
#[test]
fn the_topic_level_backlog_age_is_never_trusted() {
    for reported in [serde_json::json!(-1), serde_json::json!(42), serde_json::Value::Null] {
        let mut raw: serde_json::Value = serde_json::from_str(include_str!("../../tests/fixtures/broker/topic-stats.json")).unwrap();
        raw["oldestBacklogMessageAgeSeconds"] = reported.clone();
        for scope in [crate::broker::ports::AgeScope::Measured, crate::broker::ports::AgeScope::NotMeasured] {
            let stats = parse_topic_stats_with_scope(&raw, stats_scope_for(scope)).unwrap();
            assert_eq!(stats.oldest_backlog_message_age, BacklogAge::Unknown, "reported {reported} under {scope:?}");
        }
    }
}
```

In `stats_sentinels_tests.rs`, the four tests that parse the topic-level age (`a_missing_optional_field_yields_a_default_not_an_error`, `pulsars_negative_one_backlog_age_sentinel_becomes_no_backlog_not_unknown`, `a_different_negative_backlog_age_is_unknown_not_no_backlog`, `a_positive_backlog_age_is_carried_through_as_seconds`) pin a field that is no longer read. Replace all four with:

```rust
/// Phase 1 (spec §6.1, Phase 0 V1/V4b): the topic-level
/// `oldestBacklogMessageAgeSeconds` is not a usable source — it stayed `-1`
/// with a 20-entry backlog — so it is never parsed into a measured value.
/// Absent, `-1`, `-7` and `42` all leave the age `Unknown`; opened topics read
/// the age per subscription (`backlog_age.rs`).
#[test]
fn the_topic_level_backlog_age_field_is_ignored_whatever_it_says() {
    for value in [None, Some(-1), Some(-7), Some(42)] {
        let mut raw = real_fixture();
        match value {
            None => { raw.as_object_mut().unwrap().remove("oldestBacklogMessageAgeSeconds"); }
            Some(v) => raw["oldestBacklogMessageAgeSeconds"] = serde_json::json!(v),
        }
        let stats = parse_topic_stats(&raw).expect("still parses");
        assert_eq!(stats.oldest_backlog_message_age, BacklogAge::Unknown, "{value:?}");
    }
}
```

(`backlog_age_serialises_to_the_pinned_wire_shape` stays: the `BacklogAge` wire shape is unchanged.)

In `admin_rest_tests.rs`, `the_url_carrying_those_parameters_passes_the_endpoint_guard` (lines 150-153) asserts the old literal; change it to:

```rust
    assert!(url.contains(
        "getPreciseBacklog=false&subscriptionBacklogSize=false&getEarliestTimeInBacklog=true&\
         excludePublishers=false&excludeConsumers=false"
    ));
```

Append to `observe_tests.rs` (non-persistent partitioned topics, review I2):

```rust
#[test]
fn a_non_persistent_partitioned_aggregate_uses_its_own_domain_path() {
    let topic = crate::broker::ports::TopicRef { tenant: "public".into(), namespace: "default".into(), topic: "live".into(), persistent: false };
    let request = AdminRequest::topic_partitioned_stats_aggregate_scoped(&topic, AgeScope::Measured).unwrap();
    assert_eq!(
        request.path_and_query(),
        "/admin/v2/non-persistent/public/default/live/partitioned-stats?perPartition=false&getPreciseBacklog=false&subscriptionBacklogSize=false&getEarliestTimeInBacklog=true&excludePublishers=false&excludeConsumers=false"
    );
    assert_eq!(
        AdminOperationId::TopicPartitionedStats.spec().path_template,
        "/admin/v2/{domain}/{tenant}/{namespace}/{topic}/partitioned-stats"
    );
}
```

Append to `observe_tests.rs` (import `crate::broker::ports::AgeScope`):

```rust
#[test]
fn the_shipped_topic_stats_scope_requests_the_backlog_age_and_the_fallback_does_not() {
    let measured = AdminRequest::topic_stats_scoped(&topic(), AgeScope::Measured).unwrap();
    assert_eq!(
        measured.path_and_query(),
        "/admin/v2/persistent/public/default/orders/stats?getPreciseBacklog=false&subscriptionBacklogSize=false&getEarliestTimeInBacklog=true&excludePublishers=false&excludeConsumers=false"
    );
    assert_eq!(AdminRequest::topic_stats(&topic()).unwrap(), measured);
    let fallback = AdminRequest::topic_stats_scoped(&topic(), AgeScope::NotMeasured).unwrap();
    assert!(fallback.path_and_query().contains("getEarliestTimeInBacklog=false"));
    let aggregate = AdminRequest::topic_partitioned_stats_aggregate_scoped(&topic(), AgeScope::Measured).unwrap();
    assert_eq!(
        aggregate.path_and_query(),
        "/admin/v2/persistent/public/default/orders/partitioned-stats?perPartition=false&getPreciseBacklog=false&subscriptionBacklogSize=false&getEarliestTimeInBacklog=true&excludePublishers=false&excludeConsumers=false"
    );
    let aggregate_fallback =
        AdminRequest::topic_partitioned_stats_aggregate_scoped(&topic(), AgeScope::NotMeasured).unwrap();
    assert!(aggregate_fallback.path_and_query().contains("getEarliestTimeInBacklog=false"));
}
```

Update the expectation in `typed_requests_carry_registry_operation_and_exact_safe_query_profile` from `getEarliestTimeInBacklog=false` to `getEarliestTimeInBacklog=true` (the deliberate change, spec §6.1).

In `admin_rest_tests.rs`, change `get_topic_stats_requests_the_safe_scope_explicitly`'s third assertion to:

```rust
    assert!(
        path.contains("getEarliestTimeInBacklog=true"),
        "expected getEarliestTimeInBacklog=true in {path} (spec §6.1, Phase 0 V4b)"
    );
```

and replace `the_scope_backing_the_url_is_the_all_false_constant` with:

```rust
/// Spec §6.1 / Phase 0 V4b: the shipped scope deliberately asks for the
/// backlog age and nothing else beyond the safe defaults.
#[test]
fn the_scope_backing_the_url_requests_only_the_backlog_age() {
    assert!(!TOPIC_STATS_REQUEST_SCOPE.precise_backlog);
    assert!(!TOPIC_STATS_REQUEST_SCOPE.subscription_backlog_size);
    assert!(TOPIC_STATS_REQUEST_SCOPE.earliest_time_in_backlog);
    assert!(!TOPIC_STATS_REQUEST_SCOPE.exclude_publishers);
    assert!(!TOPIC_STATS_REQUEST_SCOPE.exclude_consumers);
    assert!(!crate::broker::stats::TOPIC_STATS_NO_AGE_SCOPE.earliest_time_in_backlog);
}
```

Append to `stats_tests.rs`:

```rust
#[test]
fn parse_with_scope_stamps_the_scope_that_was_actually_requested() {
    let raw: serde_json::Value = serde_json::from_str(include_str!("../../tests/fixtures/broker/topic-stats.json")).unwrap();
    let measured = parse_topic_stats_with_scope(&raw, stats_scope_for(crate::broker::ports::AgeScope::Measured)).unwrap();
    assert!(measured.stats_request_scope.earliest_time_in_backlog);
    let fallback = parse_topic_stats_with_scope(&raw, stats_scope_for(crate::broker::ports::AgeScope::NotMeasured)).unwrap();
    assert!(!fallback.stats_request_scope.earliest_time_in_backlog);
    assert_eq!(parse_topic_stats(&raw).unwrap(), measured);
}
```

Update the fixture `src-tauri/tests/fixtures/broker/shipped-stats-request-scope.json` to:

```json
{
  "preciseBacklog": false,
  "subscriptionBacklogSize": false,
  "earliestTimeInBacklog": true,
  "excludePublishers": false,
  "excludeConsumers": false
}
```

- [ ] **Step 2: Run to verify failure**

Run: `cd src-tauri && rtk proxy cargo test --lib -- broker::backlog_age broker::observe broker::stats admin_rest::tests 2>&1 | tail -12`
Expected: compile errors (`cannot find type 'AgeScope'`, `no function 'topic_stats_scoped'`, `cannot find function 'backlog_age_from'`, `cannot find function 'subscription_age_checks'`); once Step 3 adds the signatures, these fail until their behaviour lands: `topic_stats_request_scope_matches_the_shipped_scope_fixture_the_ts_side_reads`, `the_url_carrying_those_parameters_passes_the_endpoint_guard`, `the_scope_backing_the_url_requests_only_the_backlog_age`, `the_topic_level_backlog_age_is_never_trusted`, `the_topic_level_backlog_age_field_is_ignored_whatever_it_says`, `thresholds_use_per_subscription_ages_never_the_topic_level_field`, `a_non_persistent_partitioned_aggregate_uses_its_own_domain_path`, and the registry-fixture test for `topicPartitionedStats`.

- [ ] **Step 3: Implement**

`ports.rs` (top-level, after `PartitionedStatsMode`):

```rust
/// Whether a topic-stats read asks for `earliestMsgPublishTimeInBacklog`
/// (spec §6.1). `Measured` is the shipped workspace scope; `NotMeasured`
/// is the per-topic fallback when one workspace read took longer than its
/// refresh interval.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AgeScope {
    Measured,
    NotMeasured,
}
```

Inside the `BrokerAdmin` trait:

```rust
    /// Loading read (V6c): only for a topic opened in this session.
    async fn get_topic_stats_scoped(
        &self,
        _topic: &TopicRef,
        _scope: AgeScope,
    ) -> Result<serde_json::Value, BrokerError> {
        Err(port_not_implemented("topicStats"))
    }
    /// Loading read (V6c): `partitioned-stats?perPartition=false` on the
    /// parent; the aggregate topic stats are the response's top level.
    async fn get_partitioned_stats_aggregate_scoped(
        &self,
        _topic: &TopicRef,
        _scope: AgeScope,
    ) -> Result<serde_json::Value, BrokerError> {
        Err(port_not_implemented("topicPartitionedStats"))
    }
```

`observe.rs`:

```rust
const PARTITIONED_STATS_QUERY: &[&str] = &[
    "perPartition",
    "getPreciseBacklog",
    "subscriptionBacklogSize",
    "getEarliestTimeInBacklog",
    "excludePublishers",
    "excludeConsumers",
];
```

`AdminQueryProfile` gains `TopicStatsNoAge`, `PartitionedStatsAggregateWithAge`, `PartitionedStatsAggregateNoAge`; `as_str` arms `"topic-stats-no-age"`, `"partitioned-stats-aggregate-with-age"`, `"partitioned-stats-aggregate-no-age"`; `query_string` arms:

```rust
            Self::TopicStatsSafe => {
                "getPreciseBacklog=false&subscriptionBacklogSize=false&getEarliestTimeInBacklog=true&excludePublishers=false&excludeConsumers=false"
            }
            Self::TopicStatsNoAge => {
                "getPreciseBacklog=false&subscriptionBacklogSize=false&getEarliestTimeInBacklog=false&excludePublishers=false&excludeConsumers=false"
            }
            Self::PartitionedStatsAggregateWithAge => {
                "perPartition=false&getPreciseBacklog=false&subscriptionBacklogSize=false&getEarliestTimeInBacklog=true&excludePublishers=false&excludeConsumers=false"
            }
            Self::PartitionedStatsAggregateNoAge => {
                "perPartition=false&getPreciseBacklog=false&subscriptionBacklogSize=false&getEarliestTimeInBacklog=false&excludePublishers=false&excludeConsumers=false"
            }
```

Replace `query_matches_registered_profile` with:

```rust
fn query_matches_registered_profile(operation: AdminOperationId, query: &str) -> bool {
    match operation {
        AdminOperationId::TopicStats => {
            query == AdminQueryProfile::TopicStatsSafe.query_string()
                || query == AdminQueryProfile::TopicStatsNoAge.query_string()
        }
        AdminOperationId::TopicPartitionedStats => [
            AdminQueryProfile::PartitionedStatsAggregate,
            AdminQueryProfile::PartitionedStatsPerPartition,
            AdminQueryProfile::PartitionedStatsAggregateWithAge,
            AdminQueryProfile::PartitionedStatsAggregateNoAge,
        ]
        .iter()
        .any(|profile| query == profile.query_string()),
        _ => query == expected_query_profile(operation),
    }
}
```

In `AdminOperationId::spec`, change the `TopicPartitionedStats` template from `"/admin/v2/persistent/{tenant}/{namespace}/{topic}/partitioned-stats"` to `"/admin/v2/{domain}/{tenant}/{namespace}/{topic}/partitioned-stats"` (the target classifier at `observe.rs` ~1186 already accepts either domain for this operation). In `src-tauri/tests/fixtures/broker/admin-operation-registry.json` change the `topicPartitionedStats` row's `pathTemplate` the same way, and in `tests/broker-phase-b-b1-docs.test.mjs:32` change `path: '/admin/v2/persistent/{tenant}/{namespace}/{topic}/partitioned-stats'` to `path: '/admin/v2/{domain}/{tenant}/{namespace}/{topic}/partitioned-stats'`.

Builders (import `AgeScope` from `ports`):

```rust
    pub(crate) fn topic_stats_scoped(topic: &TopicRef, scope: AgeScope) -> Result<Self, BrokerError> {
        Self::build(
            AdminOperationId::TopicStats,
            format!("/admin/v2/{}/stats", topic.rest_path()),
            match scope {
                AgeScope::Measured => AdminQueryProfile::TopicStatsSafe,
                AgeScope::NotMeasured => AdminQueryProfile::TopicStatsNoAge,
            },
        )
    }

    /// Both domains: Pulsar serves `partitioned-stats` for persistent and
    /// non-persistent partitioned topics alike (spec §4.6/§6.2 create both).
    pub(crate) fn topic_partitioned_stats_aggregate_scoped(
        topic: &TopicRef,
        scope: AgeScope,
    ) -> Result<Self, BrokerError> {
        Self::build(
            AdminOperationId::TopicPartitionedStats,
            format!("/admin/v2/{}/partitioned-stats", topic.rest_path()),
            match scope {
                AgeScope::Measured => AdminQueryProfile::PartitionedStatsAggregateWithAge,
                AgeScope::NotMeasured => AdminQueryProfile::PartitionedStatsAggregateNoAge,
            },
        )
    }
```

`admin_rest.rs`, inside `impl BrokerAdmin for PulsarAdminRest`:

```rust
    async fn get_topic_stats_scoped(
        &self,
        topic: &TopicRef,
        scope: crate::broker::ports::AgeScope,
    ) -> Result<serde_json::Value, BrokerError> {
        self.get_json(AdminRequest::topic_stats_scoped(topic, scope)?).await
    }

    async fn get_partitioned_stats_aggregate_scoped(
        &self,
        topic: &TopicRef,
        scope: crate::broker::ports::AgeScope,
    ) -> Result<serde_json::Value, BrokerError> {
        self.get_json(AdminRequest::topic_partitioned_stats_aggregate_scoped(topic, scope)?)
            .await
    }
```

`stats.rs`: set `earliest_time_in_backlog: true,` in `TOPIC_STATS_REQUEST_SCOPE` and replace its doc paragraph's "All five are `false`" sentence with "`earliest_time_in_backlog` is `true` since Phase 1 (spec §6.1, Phase 0 V4b: it supplies `earliestMsgPublishTimeInBacklog` for an opened topic); the other four stay `false`." Then add:

```rust
/// The per-topic fallback scope (spec §6.1 "Age cost"): identical to the
/// shipped scope except that it does not ask for the backlog age.
pub const TOPIC_STATS_NO_AGE_SCOPE: StatsRequestScope = StatsRequestScope {
    earliest_time_in_backlog: false,
    ..TOPIC_STATS_REQUEST_SCOPE
};

pub fn stats_scope_for(scope: crate::broker::ports::AgeScope) -> StatsRequestScope {
    match scope {
        crate::broker::ports::AgeScope::Measured => TOPIC_STATS_REQUEST_SCOPE,
        crate::broker::ports::AgeScope::NotMeasured => TOPIC_STATS_NO_AGE_SCOPE,
    }
}
```

Rename the body of `parse_topic_stats` into `pub fn parse_topic_stats_with_scope(raw: &serde_json::Value, scope: StatsRequestScope) -> Result<TopicStats, BrokerError>` (its last field becomes `stats_request_scope: scope,`) and make `parse_topic_stats` a one-line wrapper: `parse_topic_stats_with_scope(raw, TOPIC_STATS_REQUEST_SCOPE)`. In that body replace

```rust
        oldest_backlog_message_age: normalize_backlog_age(
            parsed.oldest_backlog_message_age_seconds,
        ),
```

with

```rust
        // Spec §6.1, Phase 0 V1/V4b: the topic-level field stayed -1 with a
        // real backlog. It is never trusted, whatever the request scope; the
        // backlog age of an opened topic is read per subscription.
        oldest_backlog_message_age: BacklogAge::Unknown,
```

remove `normalize_backlog_age` from the `stats_sentinels` import list in `stats.rs`, delete the `oldest_backlog_message_age_seconds` field (and its `#[serde(default)]`) from `RawTopicStats` in `stats_wire.rs` (serde ignores unknown fields there; no `deny_unknown_fields`), and delete `normalize_backlog_age` with its doc comment from `stats_sentinels.rs` (nothing reads it any more; leaving it would trip `dead_code` under clippy).

In `anomaly.rs` replace the first paragraph of `effective_backlog_age`'s doc comment with: `/// \`stats.oldest_backlog_message_age\` is always \`BacklogAge::Unknown\` since Phase 1 (\`stats.rs\`: the topic-level field is never trusted, spec §6.1), so the topic-scoped threshold check below is always indeterminate. Opened topics evaluate the threshold per subscription (\`backlog_age::subscription_age_checks\`).` — the code is unchanged. In `commands/topic_detail_overview_tests.rs` replace the comment above `assert_eq!(indeterminate.len(), 1, …)` (lines 563-568) with `// The topic-level backlog age is never trusted (Phase 1, spec §6.1), so the "ok" topic's threshold check is indeterminate — unrelated to the "unavailable" topic under test.`; the assertions are unchanged and still hold.

Replace `backlog_age.rs` with (keeping the test module at the bottom):

```rust
//! Per-subscription backlog age for an opened topic (spec §6.1, Phase 0
//! V4b). `earliestMsgPublishTimeInBacklog` is the publish time (epoch ms) of
//! the oldest unacknowledged entry; `-1` means no backlog; `0` means the
//! scope did not request it. The age subtracts a broker/producer-stamped
//! time from this host's clock, so a negative result is clock skew and is
//! never clamped to zero (Invariant 6). The topic-level
//! `oldestBacklogMessageAgeSeconds` is not used (V1, V4b).

use crate::broker::ports::AgeScope;
use serde::Serialize;
use serde_json::Value;
use std::collections::BTreeMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum SubscriptionBacklogAge {
    Measured {
        #[serde(rename = "ageMs")]
        age_ms: u64,
        #[serde(rename = "earliestPublishMs")]
        earliest_publish_ms: i64,
    },
    NoBacklog,
    NotMeasured,
    ClockSkew {
        #[serde(rename = "earliestPublishMs")]
        earliest_publish_ms: i64,
    },
    Unknown,
}

pub fn backlog_age_from(raw: Option<i64>, scope: AgeScope, observed_at_ms: i64) -> SubscriptionBacklogAge {
    match (scope, raw) {
        (AgeScope::NotMeasured, _) => SubscriptionBacklogAge::NotMeasured,
        (_, None) => SubscriptionBacklogAge::Unknown,
        (_, Some(-1)) => SubscriptionBacklogAge::NoBacklog,
        (_, Some(0)) => SubscriptionBacklogAge::NotMeasured,
        (_, Some(value)) if value > 0 => {
            let age = observed_at_ms - value;
            if age < 0 {
                SubscriptionBacklogAge::ClockSkew { earliest_publish_ms: value }
            } else {
                SubscriptionBacklogAge::Measured { age_ms: age as u64, earliest_publish_ms: value }
            }
        }
        (_, Some(_)) => SubscriptionBacklogAge::Unknown,
    }
}

pub fn subscription_backlog_ages(
    raw: &Value,
    scope: AgeScope,
    observed_at_ms: i64,
) -> BTreeMap<String, SubscriptionBacklogAge> {
    raw.get("subscriptions")
        .and_then(Value::as_object)
        .map(|subscriptions| {
            subscriptions
                .iter()
                .map(|(name, sub)| {
                    let earliest = sub.get("earliestMsgPublishTimeInBacklog").and_then(Value::as_i64);
                    (name.clone(), backlog_age_from(earliest, scope, observed_at_ms))
                })
                .collect()
        })
        .unwrap_or_default()
}

/// `BacklogOlderThanThreshold` per subscription (review C1): the only age
/// source an opened topic trusts. A reported backlog of `0` needs no age; any
/// other subscription whose age is not measured is indeterminate with the
/// reason, never "clear" (Invariant 6).
pub fn subscription_age_checks(
    topic: &str,
    stats: &TopicStats,
    ages: &BTreeMap<String, SubscriptionBacklogAge>,
    threshold_secs: i64,
) -> (Vec<Anomaly>, Vec<IndeterminateCheck>) {
    let mut anomalies = Vec::new();
    let mut indeterminate = Vec::new();
    let threshold_ms = u64::try_from(threshold_secs).unwrap_or(0).saturating_mul(1_000);
    for sub in &stats.subscriptions {
        if sub.msg_backlog == Some(0) {
            continue;
        }
        let age = ages.get(&sub.name).copied().unwrap_or(SubscriptionBacklogAge::Unknown);
        let reason = match age {
            SubscriptionBacklogAge::Measured { age_ms, .. } => {
                if age_ms >= threshold_ms {
                    anomalies.push(Anomaly {
                        kind: AnomalyKind::BacklogOlderThanThreshold,
                        topic: topic.to_string(),
                        subscription: Some(sub.name.clone()),
                        detail: format!("Subscription \"{}\" has a backlog entry older than the {threshold_secs}s threshold.", sub.name),
                        observed_value: format!("oldest backlog entry is {}s old (threshold {threshold_secs}s)", age_ms / 1_000),
                    });
                }
                continue;
            }
            SubscriptionBacklogAge::NoBacklog => continue,
            SubscriptionBacklogAge::NotMeasured => "the backlog age was not measured for this read",
            SubscriptionBacklogAge::ClockSkew { .. } => "the broker's publish time is ahead of this host's clock",
            SubscriptionBacklogAge::Unknown => "the broker did not report the backlog age",
        };
        indeterminate.push(IndeterminateCheck {
            kind: AnomalyKind::BacklogOlderThanThreshold,
            topic: topic.to_string(),
            subscription: Some(sub.name.clone()),
            reason: reason.to_string(),
        });
    }
    (anomalies, indeterminate)
}
```

Add to the `use` block at the top of `backlog_age.rs`: `use crate::broker::anomaly::{Anomaly, AnomalyKind, IndeterminateCheck};` and `use crate::broker::stats::TopicStats;`.

In `docs/api-allowlist.md`: in the §1 table rows for `topicPartitionedStats` (lines ~25, ~58, ~59) and the Chinese summary row (~353) change `/admin/v2/persistent/{tenant}/{namespace}/{topic}/partitioned-stats` to `/admin/v2/{domain}/{tenant}/{namespace}/{topic}/partitioned-stats`; in §3, change the code-block line `&getEarliestTimeInBacklog=false` to `&getEarliestTimeInBacklog=true`, replace the table row `| \`getEarliestTimeInBacklog\` | \`false\` | 按需读取，不进入默认统计。 |` with `| \`getEarliestTimeInBacklog\` | \`true\`（Phase 1） | 已打开 Topic 的工作区读取需要每个订阅的 \`earliestMsgPublishTimeInBacklog\`（规格 §6.1，Phase 0 V4b）；单次读取慢于刷新间隔时，该 Topic 改用 \`false\` 的无年龄范围（\`TOPIC_STATS_NO_AGE_SCOPE\`）。Topic 级 \`oldestBacklogMessageAgeSeconds\` 从不被采信（V1）。 |`, and in the `get_topic_stats` row (~260) replace `（全部显式 \`false\`，见第 3 节）` with `（\`getEarliestTimeInBacklog=true\`，其余显式 \`false\`，见第 3 节）`.

- [ ] **Step 4: Run the Rust suites**

Run: `cd src-tauri && rtk proxy cargo test --lib broker:: 2>&1 | tail -3 && cd .. && node --test tests/broker-phase-b-b1-docs.test.mjs tests/broker-console-registry.test.mjs 2>&1 | tail -3`
Expected: `test result: ok.` and `# fail 0`.

- [ ] **Step 5: Keep the TS fixtures in step and keep the "Not requested" test meaningful**

In `src/test/broker-scope-fixtures.ts`, set `earliestTimeInBacklog: true` in `SHIPPED_SCOPE`, update its doc sentence "has all five flags `false`" to "asks only for the backlog age (`earliestTimeInBacklog: true`, spec §6.1)", and add:

```ts
/** The per-topic fallback scope (spec §6.1 "Age cost"): the shipped scope
 *  without the backlog age. Use it in tests that pin the "Not requested"
 *  rendering of the backlog age. */
export const NO_AGE_SCOPE: StatsRequestScope = { ...SHIPPED_SCOPE, earliestTimeInBacklog: false };
```

In `src/components/broker/__tests__/TopicDetailPanel.test.tsx`, import `NO_AGE_SCOPE` next to `SHIPPED_SCOPE` and replace the test at lines 140–155 (comment and body) with:

```tsx
  // Spec §6.1: the shipped scope now requests the backlog age, so the
  // "Not requested" rendering is pinned under the explicit no-age fallback.
  it('reads "Not requested" for the backlog age when the age was not requested', () => {
    const base = makeDetail();
    render(<TopicDetailPanel detail={makeDetail({ stats: { ...base.stats, statsRequestScope: NO_AGE_SCOPE } })} state="ready" onRefresh={vi.fn()} />);
    const statsSection = screen.getByRole("heading", { name: "Stats" }).parentElement;
    expect(statsSection).not.toBeNull();
    expect(within(statsSection as HTMLElement).getByText(/not requested/i)).toBeInTheDocument();
  });

  // Review C1: under the shipped scope the Rust side always sends the
  // topic-level age as unknown; the legacy panel must not turn it into a
  // measured "No backlog".
  it("never renders a measured No backlog from the untrusted topic-level age", () => {
    const base = makeDetail();
    render(<TopicDetailPanel detail={makeDetail({ stats: { ...base.stats, statsRequestScope: SHIPPED_SCOPE, oldestBacklogMessageAge: { state: "unknown" } } })} state="ready" onRefresh={vi.fn()} />);
    expect(screen.queryByText(/no backlog/i)).toBeNull();
  });
```

Run: `pnpm test:ui -- src/test/broker-scope-fixtures.test.tsx src/components/broker/__tests__/TopicDetailPanel.test.tsx`
Expected: PASS.

Run the whole UI suite: `pnpm test:ui 2>&1 | tail -15`
Expected: PASS. If any other test fails, it is a test that asserts "Not requested" for the backlog age while rendering under `SHIPPED_SCOPE`; find them with `rtk proxy grep -rln "not requested" src --include="*.test.tsx"` and apply the same change (render that case under `NO_AGE_SCOPE`), never by reverting the Rust constant.

- [ ] **Step 6: Commit**

```bash
git add src-tauri/src/broker/observe.rs src-tauri/src/broker/observe_tests.rs src-tauri/src/broker/ports.rs \
  src-tauri/src/broker/adapters/pulsar/admin_rest.rs src-tauri/src/broker/adapters/pulsar/admin_rest_tests.rs \
  src-tauri/src/broker/stats.rs src-tauri/src/broker/stats_tests.rs src-tauri/src/broker/stats_wire.rs \
  src-tauri/src/broker/stats_sentinels.rs src-tauri/src/broker/stats_sentinels_tests.rs src-tauri/src/broker/anomaly.rs \
  src-tauri/src/broker/commands/topic_detail_overview_tests.rs src-tauri/src/broker/backlog_age.rs src-tauri/src/broker/mod.rs \
  src-tauri/tests/fixtures/broker/shipped-stats-request-scope.json src-tauri/tests/fixtures/broker/admin-operation-registry.json \
  tests/broker-phase-b-b1-docs.test.mjs docs/api-allowlist.md src/test/broker-scope-fixtures.ts \
  src/components/broker/__tests__/TopicDetailPanel.test.tsx
git commit -m "feat(broker): per-subscription backlog ages for opened topics; never trust the topic-level age

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

(Add any other test file Step 5's grep required you to change to this `git add`.)

---
### Task 2: Register the single write verb and implement the create-topic PUT

**Files:**
- Modify: `src-tauri/src/broker/observe.rs` (`AdminOperationSafety`, `AdminOperationId`, `spec()`, `load_class()`, `AdminRequest::build`, builders, `request_matches_cache_identity`), `src-tauri/src/broker/observe_tests.rs`
- Modify: `src-tauri/tests/fixtures/broker/admin-operation-registry.json`, `packages/broker-contracts/src/observe.ts`
- Modify: `src-tauri/src/broker/ports.rs`, `src-tauri/src/broker/adapters/pulsar/admin_rest.rs` (`write_parts` accessor), `src-tauri/src/broker/adapters/pulsar/mod.rs`
- Create: `src-tauri/src/broker/adapters/pulsar/admin_write.rs`
- Modify: `docs/api-allowlist.md`

**Interfaces:**
- Consumes: `WritePermit` (`security.rs`), `map_http_error`, `map_reqwest_error`, `PulsarAdminRest::acquire_admin_permit` (1a Task 2).
- Produces:
  - `AdminOperationSafety::TopicCreateWrite`; `AdminOperationId::{CreateNonPartitionedTopic ("createNonPartitionedTopic", PUT /admin/v2/{domain}/{tenant}/{namespace}/{topic}), CreatePartitionedTopic ("createPartitionedTopic", PUT /admin/v2/{domain}/{tenant}/{namespace}/{topic}/partitions)}`, both `TopicLoadClass::Write`.
  - `pub(crate) fn AdminRequest::{create_non_partitioned_topic(topic: &TopicRef), create_partitioned_topic(topic: &TopicRef)} -> Result<AdminRequest, BrokerError>`; `AdminRequest::method()` now reports the registered method.
  - `ports.rs`: `pub enum CreateTopicOutcome { Created, AlreadyExists { reason: String }, InvalidName { reason: String } }`; `#[async_trait] pub trait BrokerTopicCreator: Send + Sync { async fn create_topic(&self, permit: &WritePermit, topic: &TopicRef, partitions: u32) -> Result<CreateTopicOutcome, BrokerError>; }`.
  - `admin_rest.rs`: `pub(super) fn write_parts(&self) -> (&reqwest::Client, &str, Option<&str>, &EndpointGuard)`.
  - `impl BrokerTopicCreator for PulsarAdminRest` (in `admin_write.rs`): `partitions == 0` → plain PUT with an empty body; `> 0` → `…/partitions` PUT with body `N` and `Content-Type: application/json`; 200/204 → `Created`, 409 → `AlreadyExists`, 412 → `InvalidName`, 3xx → `READ_ONLY_BLOCKED` (never followed), others → `map_http_error`. One request, never retried.
  - TS: `ADMIN_OPERATION_IDS` + `ADMIN_OPERATION_LOAD_CLASS` gain both ids with `"write"`.

- [ ] **Step 1: Write the failing registry tests**

In `observe_tests.rs`, replace the body of the `for operation in operations` loop in `registry_has_unique_read_only_specs_for_existing_and_phase_b_operations` with:

```rust
    for operation in operations {
        let spec = operation.spec();
        assert!(spec.path_template.starts_with("/admin/v2/"));
        assert!(!spec.path_template.contains('?'));
        assert!(!spec.path_template.contains('#'));
        assert!(!spec.path_template.contains('\\'));
        assert!(!spec.path_template.contains("//"));
        assert!(spec.timeout_ms > 0);
        assert!(spec.max_response_bytes > 0);
        if operation.load_class() == TopicLoadClass::Write {
            assert_eq!(spec.method, AdminHttpMethod::Put, "{}", spec.id);
            assert_eq!(spec.safety, AdminOperationSafety::TopicCreateWrite, "{}", spec.id);
        } else {
            assert_eq!(spec.method, AdminHttpMethod::Get, "{}", spec.id);
            assert_eq!(spec.safety, AdminOperationSafety::ObserveAdminReadOnlyNoReceive, "{}", spec.id);
        }
    }
```

Append:

```rust
/// Invariant 7 (exactly one write verb: create topic) and Invariant 8 (no
/// subscription peek route) over the full allowlist.
#[test]
fn the_allowlist_has_exactly_one_write_verb_and_no_peek_route() {
    let writes: Vec<&str> = AdminOperationId::all()
        .iter()
        .filter(|op| op.spec().method != AdminHttpMethod::Get)
        .map(|op| op.as_str())
        .collect();
    assert_eq!(writes, ["createNonPartitionedTopic", "createPartitionedTopic"]);
    let verbs: std::collections::HashSet<AdminHttpMethod> =
        AdminOperationId::all().iter().map(|op| op.spec().method).collect();
    assert_eq!(verbs, [AdminHttpMethod::Get, AdminHttpMethod::Put].into_iter().collect());
    for op in AdminOperationId::all() {
        let template = op.spec().path_template;
        assert!(!template.contains("/subscription/"), "{template} names a subscription");
        assert!(!template.contains("/position/"), "{template} is a peek route");
        assert!(!template.contains("/unload"), "{template} is a write disguised as a read");
    }
}

#[test]
fn create_requests_build_exact_put_paths_and_reject_get() {
    let plain = AdminRequest::create_non_partitioned_topic(&topic()).unwrap();
    assert_eq!(plain.method(), AdminHttpMethod::Put);
    assert_eq!(plain.path_and_query(), "/admin/v2/persistent/public/default/orders");
    let parted = AdminRequest::create_partitioned_topic(&topic_named("public", "default", "np", false)).unwrap();
    assert_eq!(parted.path_and_query(), "/admin/v2/non-persistent/public/default/np/partitions");
    assert!(validate_registered_request(
        AdminOperationId::CreateNonPartitionedTopic,
        AdminHttpMethod::Get,
        "/admin/v2/persistent/public/default/orders",
        ""
    )
    .is_err());
    assert_eq!(
        classify_request_target("PUT", "/admin/v2/persistent/public/default/orders"),
        Some(AdminOperationId::CreateNonPartitionedTopic)
    );
    assert_eq!(
        classify_request_target("PUT", "/admin/v2/persistent/public/default/orders/partitions"),
        Some(AdminOperationId::CreatePartitionedTopic)
    );
    assert_eq!(classify_request_target("DELETE", "/admin/v2/persistent/public/default/orders"), None);
}
```

Append the two fixture rows to the end of `src-tauri/tests/fixtures/broker/admin-operation-registry.json` (inside the array):

```json
  {"id":"createNonPartitionedTopic","method":"PUT","pathTemplate":"/admin/v2/{domain}/{tenant}/{namespace}/{topic}","loadClass":"write"},
  {"id":"createPartitionedTopic","method":"PUT","pathTemplate":"/admin/v2/{domain}/{tenant}/{namespace}/{topic}/partitions","loadClass":"write"}
```

Run: `cd src-tauri && rtk proxy cargo test --lib broker::observe 2>&1 | tail -6`
Expected: compile errors (`no variant 'CreateNonPartitionedTopic'`, `no variant 'TopicCreateWrite'`).

- [ ] **Step 2: Implement the registry entries**

In `observe.rs`: add `TopicCreateWrite` to `AdminOperationSafety` with a doc line "The create-topic family: the only write the allowlist registers (spec §6.2, §7, Invariant 7)."; append the two variants to `AdminOperationId` and `all()`; `as_str` arms; `load_class` arm `Self::CreateNonPartitionedTopic | Self::CreatePartitionedTopic => TopicLoadClass::Write`; and restructure `spec()` so method and safety come from the operation:

```rust
    pub const fn spec(self) -> AdminOperationSpec {
        let (path_template, allowed_query, resource_scope) = match self {
            // … every existing arm unchanged …
            Self::CreateNonPartitionedTopic => (
                "/admin/v2/{domain}/{tenant}/{namespace}/{topic}",
                NO_QUERY,
                AdminResourceScope::Topic,
            ),
            Self::CreatePartitionedTopic => (
                "/admin/v2/{domain}/{tenant}/{namespace}/{topic}/partitions",
                NO_QUERY,
                AdminResourceScope::Topic,
            ),
        };
        let (method, safety) = match self {
            Self::CreateNonPartitionedTopic | Self::CreatePartitionedTopic => {
                (AdminHttpMethod::Put, AdminOperationSafety::TopicCreateWrite)
            }
            _ => (AdminHttpMethod::Get, AdminOperationSafety::ObserveAdminReadOnlyNoReceive),
        };
        AdminOperationSpec {
            id: self.as_str(),
            method,
            path_template,
            allowed_query,
            timeout_ms: ADMIN_OPERATION_TIMEOUT_MS,
            max_response_bytes: ADMIN_RESPONSE_BODY_LIMIT_BYTES,
            resource_scope,
            safety,
        }
    }
```

In `AdminRequest::build`, replace `method: AdminHttpMethod::Get,` with `method: operation.spec().method,`. Add builders:

```rust
    pub(crate) fn create_non_partitioned_topic(topic: &TopicRef) -> Result<Self, BrokerError> {
        Self::build(
            AdminOperationId::CreateNonPartitionedTopic,
            format!("/admin/v2/{}", topic.rest_path()),
            AdminQueryProfile::None,
        )
    }

    pub(crate) fn create_partitioned_topic(topic: &TopicRef) -> Result<Self, BrokerError> {
        Self::build(
            AdminOperationId::CreatePartitionedTopic,
            format!("/admin/v2/{}/partitions", topic.rest_path()),
            AdminQueryProfile::None,
        )
    }
```

In `request_matches_cache_identity` add the arm `AdminOperationId::CreateNonPartitionedTopic | AdminOperationId::CreatePartitionedTopic => false,` (writes are never cached).

In `packages/broker-contracts/src/observe.ts`, append `"createNonPartitionedTopic", "createPartitionedTopic"` to `ADMIN_OPERATION_IDS` and `createNonPartitionedTopic: "write", createPartitionedTopic: "write",` to `ADMIN_OPERATION_LOAD_CLASS`.

Run: `cd src-tauri && rtk proxy cargo test --lib broker::observe 2>&1 | tail -3` → `test result: ok.`
Run: `pnpm -F @penguin/broker-contracts build && node --test tests/broker-console-registry.test.mjs` → `# fail 0`.

- [ ] **Step 3: Write the failing adapter tests**

Create `src-tauri/src/broker/adapters/pulsar/admin_write.rs` with only its test module, and add `pub mod admin_write;` to `adapters/pulsar/mod.rs`:

```rust
#[cfg(test)]
mod tests {
    use super::*;
    use crate::broker::envelope::BrokerErrorCode;
    use crate::broker::security::WriteGuard;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    async fn serve(status_line: &str, extra_headers: &str, body: &str) -> (String, tokio::task::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let url = format!("http://{}", listener.local_addr().unwrap());
        let response = format!(
            "HTTP/1.1 {status_line}\r\n{extra_headers}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        let task = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.expect("accept");
            let mut request = Vec::new();
            let mut chunk = [0_u8; 1024];
            loop {
                let read = stream.read(&mut chunk).await.expect("read");
                if read == 0 { break; }
                request.extend_from_slice(&chunk[..read]);
                let text = String::from_utf8_lossy(&request);
                if let Some(head_end) = text.find("\r\n\r\n") {
                    let length = text[..head_end]
                        .lines()
                        .find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse::<usize>().unwrap_or(0)))
                        .unwrap_or(0);
                    if request.len() >= head_end + 4 + length { break; }
                }
            }
            let _ = stream.write_all(response.as_bytes()).await;
            String::from_utf8_lossy(&request).into_owned()
        });
        (url, task)
    }

    fn topic(name: &str, persistent: bool) -> TopicRef {
        TopicRef { tenant: "public".into(), namespace: "p1".into(), topic: name.into(), persistent }
    }

    fn permit() -> WritePermit {
        WriteGuard::new(false).authorize("broker.topic.create").expect("writable")
    }

    #[tokio::test]
    async fn a_plain_create_is_one_put_with_no_body() {
        let (url, task) = serve("204 No Content", "", "").await;
        let adapter = PulsarAdminRest::new(url, 1_000, true, None).unwrap();
        let outcome = adapter.create_topic(&permit(), &topic("orders", true), 0).await.unwrap();
        assert_eq!(outcome, CreateTopicOutcome::Created);
        let request = task.await.unwrap();
        assert!(request.starts_with("PUT /admin/v2/persistent/public/p1/orders HTTP/1.1\r\n"), "{request}");
        assert!(request.ends_with("\r\n\r\n"), "a plain create carries no body: {request:?}");
    }

    #[tokio::test]
    async fn a_partitioned_create_puts_the_partition_count_as_json() {
        let (url, task) = serve("204 No Content", "", "").await;
        let adapter = PulsarAdminRest::new(url, 1_000, true, None).unwrap();
        adapter.create_topic(&permit(), &topic("events", false), 4).await.unwrap();
        let request = task.await.unwrap();
        assert!(request.starts_with("PUT /admin/v2/non-persistent/public/p1/events/partitions HTTP/1.1\r\n"), "{request}");
        assert!(request.to_ascii_lowercase().contains("content-type: application/json"));
        assert!(request.ends_with("\r\n\r\n4"), "{request:?}");
    }

    #[tokio::test]
    async fn conflict_and_precondition_statuses_map_to_named_outcomes() {
        let (url, task) = serve("409 Conflict", "", r#"{"reason":"This topic already exists"}"#).await;
        let adapter = PulsarAdminRest::new(url, 1_000, true, None).unwrap();
        assert_eq!(
            adapter.create_topic(&permit(), &topic("orders", true), 0).await.unwrap(),
            CreateTopicOutcome::AlreadyExists { reason: "This topic already exists".into() }
        );
        task.await.unwrap();
        let (url, task) = serve("412 Precondition Failed", "", r#"{"reason":"Invalid topic name"}"#).await;
        let adapter = PulsarAdminRest::new(url, 1_000, true, None).unwrap();
        assert_eq!(
            adapter.create_topic(&permit(), &topic("x-partition-1", true), 0).await.unwrap(),
            CreateTopicOutcome::InvalidName { reason: "Invalid topic name".into() }
        );
        task.await.unwrap();
    }

    #[tokio::test]
    async fn other_statuses_keep_their_http_classification() {
        for (status, code) in [
            ("403 Forbidden", BrokerErrorCode::Forbidden),
            ("401 Unauthorized", BrokerErrorCode::AuthenticationFailed),
            ("500 Internal Server Error", BrokerErrorCode::SourceUnavailable),
        ] {
            let (url, task) = serve(status, "", r#"{"reason":"no"}"#).await;
            let adapter = PulsarAdminRest::new(url, 1_000, true, None).unwrap();
            let error = adapter.create_topic(&permit(), &topic("orders", true), 0).await.unwrap_err();
            assert_eq!(error.code, code, "{status}");
            task.await.unwrap();
        }
    }

    #[tokio::test]
    async fn a_redirect_on_create_is_refused_not_followed() {
        let destination = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let location = format!("Location: http://{}/admin/v2/persistent/public/p1/orders\r\n", destination.local_addr().unwrap());
        let (url, task) = serve("307 Temporary Redirect", &location, "").await;
        let adapter = PulsarAdminRest::new(url, 1_000, true, None).unwrap();
        let error = adapter.create_topic(&permit(), &topic("orders", true), 0).await.unwrap_err();
        assert_eq!(error.code, BrokerErrorCode::ReadOnlyBlocked);
        task.await.unwrap();
        assert!(tokio::time::timeout(std::time::Duration::from_millis(150), destination.accept()).await.is_err());
    }
}
```

Run: `cd src-tauri && rtk proxy cargo test --lib broker::adapters::pulsar::admin_write 2>&1 | tail -5`
Expected: compile errors `cannot find type 'CreateTopicOutcome'`, `no method named 'create_topic'`.

- [ ] **Step 4: Implement the port and the write**

`ports.rs` (append):

```rust
/// Outcome of the one write the allowlist registers (spec §6.2): 204 →
/// `Created`; 409 → `AlreadyExists` (duplicate plain or partitioned, either
/// kind over the other, or over partitioned metadata left by GC — Phase 0
/// V6/V6b); 412 → `InvalidName` (`-partition-N`). Anything else is an error.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CreateTopicOutcome {
    Created,
    AlreadyExists { reason: String },
    InvalidName { reason: String },
}

/// The create-topic write. Requires a `WritePermit`, which only
/// `WriteGuard::authorize` can mint, so a read-only connection cannot reach
/// this method (Invariant 1, enforced in Rust).
#[async_trait::async_trait]
pub trait BrokerTopicCreator: Send + Sync {
    async fn create_topic(
        &self,
        permit: &crate::broker::security::WritePermit,
        topic: &TopicRef,
        partitions: u32,
    ) -> Result<CreateTopicOutcome, BrokerError>;
}
```

`admin_rest.rs` (inherent impl):

```rust
    /// Read-only access for the sibling `admin_write` module, which owns the
    /// single PUT so this file keeps its "no write call" source-scan rule.
    pub(super) fn write_parts(&self) -> (&reqwest::Client, &str, Option<&str>, &EndpointGuard) {
        (&self.client, &self.base, self.token.as_deref(), &self.guard)
    }
```

Prepend to `admin_write.rs`:

```rust
//! The single Admin write: create topic (spec §6.2; §7 supersedes B-07 for
//! create only; Invariant 7). Kept out of `admin_rest.rs` so that file keeps
//! its "no write call" source-scan guarantee. One request, never retried; a
//! redirect is refused exactly like a read's.

use super::admin_rest::PulsarAdminRest;
use crate::broker::envelope::{map_http_error, map_reqwest_error, BrokerError, BrokerErrorCode};
use crate::broker::observe::AdminRequest;
use crate::broker::ports::{BrokerTopicCreator, CreateTopicOutcome, TopicRef};
use crate::broker::security::{redact, WritePermit};

const WRITE_RESPONSE_LIMIT_BYTES: usize = 64 * 1024;

fn reason_from(body: &[u8]) -> Option<String> {
    serde_json::from_slice::<serde_json::Value>(body)
        .ok()
        .and_then(|v| v.get("reason").and_then(|r| r.as_str()).map(redact))
}

#[async_trait::async_trait]
impl BrokerTopicCreator for PulsarAdminRest {
    async fn create_topic(
        &self,
        permit: &WritePermit,
        topic: &TopicRef,
        partitions: u32,
    ) -> Result<CreateTopicOutcome, BrokerError> {
        debug_assert_eq!(permit.action(), "broker.topic.create");
        let request = if partitions == 0 {
            AdminRequest::create_non_partitioned_topic(topic)?
        } else {
            AdminRequest::create_partitioned_topic(topic)?
        };
        let (client, base, token, guard) = self.write_parts();
        let path = request.path_and_query();
        let url = format!("{base}{path}");
        guard.check(&url)?;
        let _slot = self.acquire_admin_permit().await?;
        let mut put = client.put(&url);
        if let Some(token) = token {
            put = put.bearer_auth(token);
        }
        if partitions > 0 {
            put = put.header("Content-Type", "application/json").body(partitions.to_string());
        }
        let mut response = put.send().await.map_err(|e| map_reqwest_error(&e))?;
        let status = response.status().as_u16();
        if (300..400).contains(&status) {
            return Err(BrokerError {
                code: BrokerErrorCode::ReadOnlyBlocked,
                message: format!(
                    "endpoint refused: server responded with redirect status ({status}) for {path}; this module does not follow redirects because the endpoint guard cannot validate a target it never sees"
                ),
                retryable: false,
            });
        }
        let mut body = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|e| map_reqwest_error(&e))? {
            if body.len() + chunk.len() > WRITE_RESPONSE_LIMIT_BYTES {
                break;
            }
            body.extend_from_slice(&chunk);
        }
        let reason = reason_from(&body);
        match status {
            200 | 204 => Ok(CreateTopicOutcome::Created),
            409 => Ok(CreateTopicOutcome::AlreadyExists {
                reason: reason.unwrap_or_else(|| "This topic already exists".to_string()),
            }),
            412 => Ok(CreateTopicOutcome::InvalidName {
                reason: reason.unwrap_or_else(|| "The broker rejected this topic name".to_string()),
            }),
            _ => Err(map_http_error(status, reason.as_deref(), &path)),
        }
    }
}
```

The `debug_assert_eq!` documents that the permit was minted for this action; the type itself is the gate.

- [ ] **Step 5: Run to verify pass**

Run: `cd src-tauri && rtk proxy cargo test --lib broker:: 2>&1 | tail -3`
Expected: `test result: ok.` (5 new `admin_write` tests).

Run: `pnpm -F @penguin/broker-contracts build && node --test tests/broker-phase-b-docs.test.mjs tests/broker-console-registry.test.mjs`
Expected: `# fail 0` — `admin_rest.rs`, `observe.rs` and `ports.rs` still contain no `.put(` call.

- [ ] **Step 6: Document the write**

Append to the "Phase 1 console registry additions" section of `docs/api-allowlist.md`:

```markdown
### The single write verb (B-07 superseded for create only)

Spec §6.2, §7: the user approved topic **creation** only; deletion stays forbidden and no delete
endpoint exists. The allowlist contains exactly one write verb, `PUT` (Invariant 7), asserted by
`the_allowlist_has_exactly_one_write_verb_and_no_peek_route` in `observe_tests.rs`. The PUT lives in
`src-tauri/src/broker/adapters/pulsar/admin_write.rs`, requires a `WritePermit` (read-only connections
cannot mint one), runs after a list-based existence check, and is never retried.

| Operation ID | Method | Path template | Body | Status mapping (Phase 0 V6/V6b) |
|---|---|---|---|---|
| `createNonPartitionedTopic` | PUT | `/admin/v2/{domain}/{tenant}/{namespace}/{topic}` | none | 204 created · 409 alreadyExists · 412 invalidName |
| `createPartitionedTopic` | PUT | `/admin/v2/{domain}/{tenant}/{namespace}/{topic}/partitions` | `N` (JSON integer) | 204 created · 409 alreadyExists (incl. metadata-only after GC) · 412 invalidName |

No `subscription/*/position/*` (peek) route is registered (Invariant 8).
```

- [ ] **Step 7: Commit**

```bash
git add src-tauri/src/broker/observe.rs src-tauri/src/broker/observe_tests.rs \
  src-tauri/tests/fixtures/broker/admin-operation-registry.json packages/broker-contracts/src/observe.ts \
  src-tauri/src/broker/ports.rs src-tauri/src/broker/adapters/pulsar/admin_rest.rs \
  src-tauri/src/broker/adapters/pulsar/admin_write.rs src-tauri/src/broker/adapters/pulsar/mod.rs docs/api-allowlist.md
git commit -m "feat(broker): register the single create-topic write verb and its PUT

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 3: The topic session registry — Invariant 9 enforced in Rust

**Files:**
- Create: `src-tauri/src/broker/topic_session.rs`
- Modify: `src-tauri/src/broker/mod.rs`
- Create: `src-tauri/src/broker/commands/workspace.rs` (session commands only in this task)
- Modify: `src-tauri/src/broker/commands/mod.rs`, `src-tauri/src/broker/commands/connection.rs` (`broker_delete_connection`), `src-tauri/src/lib.rs`

**Interfaces:**
- Consumes: `load_row` (commands), `uuid::Uuid::new_v4`.
- Produces:
  - `pub struct TopicSessionRegistry` with `pub fn new() -> Self`, `pub fn global() -> &'static TopicSessionRegistry`, `pub fn begin(&self, connection_id: &str, config_version: i64) -> String` (ends every other session of that connection), `pub fn has_session(&self, session_id: &str, connection_id: &str, config_version: i64) -> bool`, `pub fn mark_opened(&self, session_id: &str, connection_id: &str, config_version: i64, full_name: &str, partitioned: bool) -> Result<(), BrokerError>` (the open rule records whether the topic is partitioned; the workspace query trusts this, never the webview — review I3), `pub fn opened_partitioned(&self, session_id: &str, connection_id: &str, config_version: i64, full_name: &str) -> Option<bool>` (`Some(partitioned)` only for a topic opened in that live session), `pub fn is_opened(&self, session_id: &str, connection_id: &str, config_version: i64, full_name: &str) -> bool`, `pub fn close(&self, session_id: &str, full_name: &str)`, `pub fn end_connection(&self, connection_id: &str)`, `pub fn opened(&self, session_id: &str) -> Vec<String>`.
  - `pub fn not_opened_error(full_name: &str) -> BrokerError` (`READ_ONLY_BLOCKED`, message starts `"Not opened in this session:"`); `pub fn stale_session_error() -> BrokerError` (`READ_ONLY_BLOCKED`, message starts `"Stale topic session"`); `pub fn partition_mismatch_error(full_name: &str) -> BrokerError` (`READ_ONLY_BLOCKED`, message starts `"Partition layout changed:"`).
  - Tauri commands: `broker_begin_topic_session(connection_id: String) -> Result<String, String>`, `broker_close_topic(session_id: String, full_name: String) -> Result<(), String>`.

- [ ] **Step 1: Write the failing tests**

Create `src-tauri/src/broker/topic_session.rs` with only the test module; add `pub mod topic_session;` to `broker/mod.rs`:

```rust
#[cfg(test)]
mod tests {
    use super::*;
    use crate::broker::envelope::BrokerErrorCode;

    const T: &str = "persistent://public/p1/orders";

    #[test]
    fn a_topic_is_readable_only_after_it_is_opened_in_this_session() {
        let registry = TopicSessionRegistry::new();
        let session = registry.begin("c1", 3);
        assert!(!registry.is_opened(&session, "c1", 3, T));
        registry.mark_opened(&session, "c1", 3, T, false).unwrap();
        assert!(registry.is_opened(&session, "c1", 3, T));
        assert_eq!(registry.opened(&session), [T]);
    }

    #[test]
    fn the_registry_remembers_whether_the_opened_topic_is_partitioned() {
        let registry = TopicSessionRegistry::new();
        let session = registry.begin("c1", 3);
        assert_eq!(registry.opened_partitioned(&session, "c1", 3, T), None);
        registry.mark_opened(&session, "c1", 3, T, true).unwrap();
        assert_eq!(registry.opened_partitioned(&session, "c1", 3, T), Some(true));
        assert_eq!(registry.opened_partitioned(&session, "c1", 4, T), None);
        assert!(partition_mismatch_error(T).message.starts_with("Partition layout changed:"));
    }

    #[test]
    fn a_new_session_for_the_connection_ends_the_old_one() {
        let registry = TopicSessionRegistry::new();
        let first = registry.begin("c1", 3);
        registry.mark_opened(&first, "c1", 3, T, false).unwrap();
        let second = registry.begin("c1", 3);
        assert_ne!(first, second);
        assert!(!registry.has_session(&first, "c1", 3));
        assert!(!registry.is_opened(&first, "c1", 3, T));
        assert!(!registry.is_opened(&second, "c1", 3, T));
        let error = registry.mark_opened(&first, "c1", 3, T, false).unwrap_err();
        assert_eq!(error.code, BrokerErrorCode::ReadOnlyBlocked);
        assert!(error.message.starts_with("Stale topic session"));
    }

    #[test]
    fn another_connection_or_config_version_never_matches() {
        let registry = TopicSessionRegistry::new();
        let session = registry.begin("c1", 3);
        registry.mark_opened(&session, "c1", 3, T, false).unwrap();
        assert!(!registry.is_opened(&session, "c2", 3, T));
        assert!(!registry.is_opened(&session, "c1", 4, T));
        let other = registry.begin("c2", 1);
        assert!(registry.has_session(&session, "c1", 3), "sessions of other connections survive");
        assert!(registry.has_session(&other, "c2", 1));
    }

    #[test]
    fn closing_a_tab_and_ending_a_connection_stop_reads() {
        let registry = TopicSessionRegistry::new();
        let session = registry.begin("c1", 3);
        registry.mark_opened(&session, "c1", 3, T, false).unwrap();
        registry.close(&session, T);
        assert!(!registry.is_opened(&session, "c1", 3, T));
        registry.mark_opened(&session, "c1", 3, T, false).unwrap();
        registry.end_connection("c1");
        assert!(!registry.has_session(&session, "c1", 3));
    }

    #[test]
    fn a_fresh_registry_models_an_app_restart() {
        let before = TopicSessionRegistry::new();
        let session = before.begin("c1", 3);
        before.mark_opened(&session, "c1", 3, T, false).unwrap();
        let after_restart = TopicSessionRegistry::new();
        assert!(!after_restart.is_opened(&session, "c1", 3, T));
        assert!(not_opened_error(T).message.starts_with("Not opened in this session:"));
    }
}
```

Run: `cd src-tauri && rtk proxy cargo test --lib broker::topic_session 2>&1 | tail -5`
Expected: compile error `cannot find struct 'TopicSessionRegistry'`.

- [ ] **Step 2: Implement the registry**

Prepend to `topic_session.rs`:

```rust
//! Invariant 9 gate (spec §3, §4.2, §9): a loading read is allowed only for
//! a topic opened in *this session* through the §4.2 open rule. A session is
//! process memory only — an app restart empties it — and the webview begins
//! a new one on every reconnect or connection switch, which ends the older
//! sessions of that connection. Tabs restored after any of those therefore
//! hold an unknown or ended session and are refused before any HTTP request
//! until they are activated through `broker_open_topic` again.

use crate::broker::envelope::{BrokerError, BrokerErrorCode};
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

struct Session {
    connection_id: String,
    config_version: i64,
    /// Opened full name → whether the open rule found it partitioned.
    opened: HashMap<String, bool>,
}

pub struct TopicSessionRegistry {
    sessions: Mutex<HashMap<String, Session>>,
}

impl Default for TopicSessionRegistry {
    fn default() -> Self {
        Self::new()
    }
}

pub fn not_opened_error(full_name: &str) -> BrokerError {
    BrokerError {
        code: BrokerErrorCode::ReadOnlyBlocked,
        message: format!(
            "Not opened in this session: {full_name}. Open the topic first; background reads never load a topic (Invariant 9)."
        ),
        retryable: false,
    }
}

pub fn partition_mismatch_error(full_name: &str) -> BrokerError {
    BrokerError {
        code: BrokerErrorCode::ReadOnlyBlocked,
        message: format!("Partition layout changed: {full_name} was opened with a different partition layout than this read asks for. Open the topic again."),
        retryable: false,
    }
}

pub fn stale_session_error() -> BrokerError {
    BrokerError {
        code: BrokerErrorCode::ReadOnlyBlocked,
        message: "Stale topic session: the app restarted, reconnected or switched connection. Open the topic again.".to_string(),
        retryable: false,
    }
}

impl TopicSessionRegistry {
    pub fn new() -> Self {
        Self { sessions: Mutex::new(HashMap::new()) }
    }

    pub fn global() -> &'static TopicSessionRegistry {
        static GLOBAL: OnceLock<TopicSessionRegistry> = OnceLock::new();
        GLOBAL.get_or_init(TopicSessionRegistry::new)
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, Session>> {
        self.sessions.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn begin(&self, connection_id: &str, config_version: i64) -> String {
        let id = uuid::Uuid::new_v4().to_string();
        let mut sessions = self.lock();
        sessions.retain(|_, session| session.connection_id != connection_id);
        sessions.insert(
            id.clone(),
            Session { connection_id: connection_id.to_string(), config_version, opened: HashMap::new() },
        );
        id
    }

    pub fn has_session(&self, session_id: &str, connection_id: &str, config_version: i64) -> bool {
        self.lock().get(session_id).is_some_and(|session| {
            session.connection_id == connection_id && session.config_version == config_version
        })
    }

    pub fn mark_opened(
        &self,
        session_id: &str,
        connection_id: &str,
        config_version: i64,
        full_name: &str,
        partitioned: bool,
    ) -> Result<(), BrokerError> {
        let mut sessions = self.lock();
        match sessions.get_mut(session_id) {
            Some(session)
                if session.connection_id == connection_id && session.config_version == config_version =>
            {
                session.opened.insert(full_name.to_string(), partitioned);
                Ok(())
            }
            _ => Err(stale_session_error()),
        }
    }

    pub fn opened_partitioned(&self, session_id: &str, connection_id: &str, config_version: i64, full_name: &str) -> Option<bool> {
        self.lock().get(session_id).and_then(|session| {
            if session.connection_id == connection_id && session.config_version == config_version {
                session.opened.get(full_name).copied()
            } else {
                None
            }
        })
    }

    pub fn is_opened(&self, session_id: &str, connection_id: &str, config_version: i64, full_name: &str) -> bool {
        self.opened_partitioned(session_id, connection_id, config_version, full_name).is_some()
    }

    pub fn close(&self, session_id: &str, full_name: &str) {
        if let Some(session) = self.lock().get_mut(session_id) {
            session.opened.remove(full_name);
        }
    }

    pub fn end_connection(&self, connection_id: &str) {
        self.lock().retain(|_, session| session.connection_id != connection_id);
    }

    pub fn opened(&self, session_id: &str) -> Vec<String> {
        let mut topics: Vec<String> = self
            .lock()
            .get(session_id)
            .map(|session| session.opened.keys().cloned().collect())
            .unwrap_or_default();
        topics.sort();
        topics
    }
}
```

- [ ] **Step 3: Add the session commands**

Create `src-tauri/src/broker/commands/workspace.rs`:

```rust
//! Session, open-rule and workspace commands (spec §3, §4.2, §6.1;
//! Invariant 9). Every loading read in Phase 1 is reachable only through
//! `broker_get_topic_workspace`, which consults `TopicSessionRegistry` before
//! it builds a single request.

use super::load_row;
use crate::broker::topic_session::TopicSessionRegistry;

/// Starts a new topic session for the connection's current configuration
/// and ends every older session of that connection. The webview calls this
/// whenever the active connection identity (id, config version,
/// fingerprint) changes — a reconnect or a connection switch.
#[tauri::command]
pub async fn broker_begin_topic_session(connection_id: String) -> Result<String, String> {
    let row = load_row(&connection_id)?;
    Ok(TopicSessionRegistry::global().begin(&row.id, row.config_version))
}

/// Closing a tab stops its workspace refresh: later reads for it are refused.
#[tauri::command]
pub async fn broker_close_topic(session_id: String, full_name: String) -> Result<(), String> {
    TopicSessionRegistry::global().close(&session_id, &full_name);
    Ok(())
}
```

Add `mod workspace;` and `pub use workspace::*;` to `commands/mod.rs`. In `commands/connection.rs` `broker_delete_connection`, after the row is removed, add `crate::broker::topic_session::TopicSessionRegistry::global().end_connection(&connection_id);`. Register in `lib.rs` after `broker::commands::broker_list_topic_names,`:

```rust
            broker::commands::broker_begin_topic_session,
            broker::commands::broker_close_topic,
```

- [ ] **Step 4: Run to verify pass**

Run: `cd src-tauri && rtk proxy cargo test --lib broker::topic_session 2>&1 | tail -3 && rtk proxy cargo build 2>&1 | tail -2`
Expected: `test result: ok. 6 passed` and a clean build.

- [ ] **Step 5: Commit**

```bash
git add src-tauri/src/broker/topic_session.rs src-tauri/src/broker/mod.rs src-tauri/src/broker/commands/workspace.rs \
  src-tauri/src/broker/commands/mod.rs src-tauri/src/broker/commands/connection.rs src-tauri/src/lib.rs
git commit -m "feat(broker): per-session opened-topic registry gating every loading read

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 4: The §4.2 open rule and `broker_open_topic`, from non-loading sources only

**Files:**
- Create: `src-tauri/src/broker/open_rule.rs`; Modify: `src-tauri/src/broker/mod.rs`
- Create: `src-tauri/src/broker/commands/workspace_dto.rs`; Modify: `src-tauri/src/broker/commands/workspace.rs`, `src-tauri/src/broker/commands/mod.rs`, `src-tauri/src/lib.rs`
- Modify: `src-tauri/src/broker/commands/summaries.rs` (`find_topic_with_partitions`)
- Create: `src-tauri/tests/support/console_fixture.rs`; Modify: `src-tauri/tests/support/mod.rs`
- Create: `src-tauri/tests/broker_console_p1_workspace.rs`

**Interfaces:**
- Consumes: `TopicSessionRegistry`, `stale_session_error` (Task 3); `classify_row`, `TopicLoadState` (1a Task 6); `parse_namespace_snapshot` (1a Task 5); `parse_inactive_topic_policies`, `resolve_before_open`, `EffectiveInactivePolicy` (incl. `topic_policy_may_differ`, Ruling F5) (1a Task 4 + final fix wave); `admin_for_connection`, `stored_runtime_settings`, the private `ListedTopics { all, parents }` and `lists_for` in `summaries.rs`, `topic_folding::partition_suffix` (1a); `RecordingBroker`, `Reply`, `Route` (1a Task 7).
- Produces:
  - `open_rule.rs`: `pub fn confirm_required(load: TopicLoadState, policy: &ObserveValue<EffectiveInactivePolicy>) -> bool` — true iff load is `Idle | Partial | Unknown` and the policy is not a known non-deleting policy **with `topic_policy_may_differ == false`** (Ruling F5: a topic-level policy the app cannot read before open may still delete; only a broker reporting `topicLevelPoliciesEnabled=false` rules it out).
  - `summaries.rs`: `pub async fn find_topic_with_partitions(admin: &dyn BrokerAdmin, topic: &TopicRef) -> Result<(TopicExistenceDto, Vec<String>), BrokerError>` (partition names sorted by index); `find_topic_in_lists` delegates to it.
  - `workspace_dto.rs`: `pub enum OpenTopicResultDto { Opened { full_name, load_state: TopicLoadState, policy: ObserveValue<EffectiveInactivePolicy>, partitioned: bool, partitions_listed: u32 }, ConfirmRequired { same fields }, NotFound { full_name } }` (wire tag `state`: `"opened" | "confirmRequired" | "notFound"`, fields camelCase).
  - `workspace.rs`: `pub struct OpenTopicRequest { pub session_id: String, pub connection_id: String, pub config_version: i64, pub topic: TopicRef, pub confirmed: bool }`; `pub async fn open_topic_with(admin: &dyn BrokerAdmin, registry: &TopicSessionRegistry, request: &OpenTopicRequest, settings: Option<&ObserveValue<BrokerRuntimeSettings>>) -> Result<OpenTopicResultDto, BrokerError>`; command `broker_open_topic(connection_id: String, session_id: String, tenant: String, namespace: String, topic: String, persistent: bool, confirmed: bool) -> Result<ResultEnvelope<OpenTopicResultDto>, String>`.
  - Test support `console_fixture.rs`: `pub const MEASURED_QUERY`, `NO_AGE_QUERY`, `AGGREGATE_MEASURED_QUERY`, `AGGREGATE_NO_AGE_QUERY: &str`; `pub fn console_route(overrides: Vec<(&'static str, Reply)>) -> Route` (keys `"METHOD target"`); `pub fn v6b_settings() -> ObserveValue<BrokerRuntimeSettings>` (`topicLevelPoliciesEnabled` `"true"`, as local Pulsar 4.2.4 reports); `pub fn settings_without_topic_policies() -> ObserveValue<BrokerRuntimeSettings>` (the same with `"false"`); `pub fn topic(name: &str) -> TopicRef` (public/p1, persistent); `pub fn assert_non_loading(requests: &[String])`; `pub fn loading_targets(requests: &[String]) -> Vec<String>`.

- [ ] **Step 1: Write the pure decision tests**

Create `src-tauri/src/broker/open_rule.rs` with only the test module; add `pub mod open_rule;` to `broker/mod.rs`:

```rust
#[cfg(test)]
mod tests {
    use super::*;
    use crate::broker::inactive_policy::{EffectiveInactivePolicy, InactivePolicySource};
    use crate::broker::observe::{ObserveFreshness, ObserveValue};
    use crate::broker::runtime_settings::InactiveTopicDeleteMode;
    use crate::broker::topic_summary::TopicLoadState::*;

    fn policy(deletes: bool) -> ObserveValue<EffectiveInactivePolicy> {
        ObserveValue::known(
            EffectiveInactivePolicy {
                deletes,
                mode: Some(InactiveTopicDeleteMode::DeleteWhenNoSubscriptions),
                max_inactive_seconds: Some(60),
                check_frequency_seconds: Some(60),
                source: InactivePolicySource::Broker,
                partitioned_metadata_deleted: Some(false),
                topic_policy_may_differ: false,
            },
            ObserveFreshness::Live,
            "2026-10-16T08:00:00Z",
        )
    }

    /// A non-deleting namespace/broker policy on a broker whose topics may
    /// carry their own policy (`topicLevelPoliciesEnabled` true or unknown).
    fn non_deleting_but_topic_may_differ() -> ObserveValue<EffectiveInactivePolicy> {
        let mut value = policy(false);
        value.value.as_mut().unwrap().topic_policy_may_differ = true;
        value
    }

    #[test]
    fn idle_partial_and_unknown_need_a_confirm_under_a_deleting_or_unknown_policy() {
        for load in [Idle, Partial, Unknown] {
            assert!(confirm_required(load, &policy(true)), "{load:?} + deleting");
            assert!(confirm_required(load, &ObserveValue::unknown("unreadable")), "{load:?} + unknown");
            assert!(confirm_required(load, &ObserveValue::forbidden("denied")), "{load:?} + forbidden");
            assert!(!confirm_required(load, &policy(false)), "{load:?} + non-deleting, no topic policies");
        }
    }

    #[test]
    fn a_topic_level_policy_that_may_differ_still_needs_a_confirm() {
        // Ruling F5: the topic's own policy is unread before open.
        for load in [Idle, Partial, Unknown] {
            assert!(confirm_required(load, &non_deleting_but_topic_may_differ()), "{load:?}");
        }
    }

    #[test]
    fn a_loaded_or_partitions_deleted_topic_opens_directly() {
        for load in [Loaded, PartitionsDeleted] {
            assert!(!confirm_required(load, &policy(true)), "{load:?}");
            assert!(!confirm_required(load, &ObserveValue::unknown("unreadable")), "{load:?}");
            assert!(!confirm_required(load, &non_deleting_but_topic_may_differ()), "{load:?}");
        }
    }
}
```

Run: `cd src-tauri && rtk proxy cargo test --lib broker::open_rule 2>&1 | tail -4`
Expected: compile error `cannot find function 'confirm_required'`.

Mutation check after Step 2 (Ruling F5 is safety-relevant): change `policy.deletes || policy.topic_policy_may_differ` to `policy.deletes` and re-run — `a_topic_level_policy_that_may_differ_still_needs_a_confirm` must fail; restore it.

- [ ] **Step 2: Implement the decision**

Prepend to `open_rule.rs`:

```rust
//! Spec §4.2: opening a topic starts loading reads. When the topic's load
//! state is idle, partial or unknown (no snapshot access, or a snapshot older
//! than one `statsUpdateFrequencyInSecs`) and its effective inactive-topic
//! policy deletes topics or cannot be read — or does not delete but a
//! topic-level policy the app cannot read before open may override it
//! (`topic_policy_may_differ`, Ruling F5) — the user confirms first; no read
//! of the topic is issued before that choice. A loaded topic, or a
//! partitioned topic whose partitions are already deleted (opening it cannot
//! recreate them, Phase 0 V6b), opens directly.

use crate::broker::inactive_policy::EffectiveInactivePolicy;
use crate::broker::observe::{ObserveStatus, ObserveValue};
use crate::broker::topic_summary::TopicLoadState;

pub fn confirm_required(load: TopicLoadState, policy: &ObserveValue<EffectiveInactivePolicy>) -> bool {
    if !matches!(load, TopicLoadState::Idle | TopicLoadState::Partial | TopicLoadState::Unknown) {
        return false;
    }
    match (policy.status, policy.value.as_ref()) {
        (ObserveStatus::Known, Some(policy)) => policy.deletes || policy.topic_policy_may_differ,
        _ => true,
    }
}
```

Run: `cd src-tauri && rtk proxy cargo test --lib broker::open_rule 2>&1 | tail -3` → `test result: ok. 3 passed`.

- [ ] **Step 3: Write the shared offline fixture**

Create `src-tauri/tests/support/console_fixture.rs` and add `pub mod console_fixture;` to `tests/support/mod.rs`:

```rust
//! Canned Pulsar 4.2.4 responses for namespace `public/p1` (shapes recorded
//! in Phase 0: V2 aggregate `partitioned-stats` at the top level, V6b policy
//! bodies, V3 `broker-stats/topics`). Used by the offline Phase 1b tests.
use super::recording_broker::{Reply, Route};
use penguin_lib::broker::observe::{classify_request_target, ObserveFreshness, ObserveValue, TopicLoadClass};
use penguin_lib::broker::ports::TopicRef;
use penguin_lib::broker::runtime_settings::{reduce_runtime_configuration, BrokerRuntimeSettings};
use std::collections::HashMap;
use std::sync::Arc;

pub const MEASURED_QUERY: &str = "getPreciseBacklog=false&subscriptionBacklogSize=false&getEarliestTimeInBacklog=true&excludePublishers=false&excludeConsumers=false";
pub const NO_AGE_QUERY: &str = "getPreciseBacklog=false&subscriptionBacklogSize=false&getEarliestTimeInBacklog=false&excludePublishers=false&excludeConsumers=false";
pub const AGGREGATE_MEASURED_QUERY: &str = "perPartition=false&getPreciseBacklog=false&subscriptionBacklogSize=false&getEarliestTimeInBacklog=true&excludePublishers=false&excludeConsumers=false";
pub const AGGREGATE_NO_AGE_QUERY: &str = "perPartition=false&getPreciseBacklog=false&subscriptionBacklogSize=false&getEarliestTimeInBacklog=false&excludePublishers=false&excludeConsumers=false";

const SNAPSHOT: &str = include_str!("../fixtures/broker/console-p1/broker-stats-topics.json");
const INTERNAL: &str = include_str!("../fixtures/broker/topic-internal-stats.json");
pub const ORDERS_EARLIEST_MS: i64 = 1_792_160_213_695;

fn orders_stats(earliest_billing: i64) -> String {
    serde_json::json!({
        "msgRateIn": 2.5, "msgRateOut": 1.0, "msgInCounter": 120, "msgOutCounter": 100, "storageSize": 4096, "backlogSize": 1400,
        "publishers": [{"producerName": "p-1", "msgRateIn": 2.5}],
        "subscriptions": {
            "billing": {"msgBacklog": 14, "unackedMessages": 0, "msgRateOut": 1.0, "type": "Shared", "consumers": [], "earliestMsgPublishTimeInBacklog": earliest_billing},
            "audit": {"msgBacklog": 0, "unackedMessages": 0, "msgRateOut": 0.0, "type": "Shared", "consumers": [{"consumerName": "c-1", "blockedConsumerOnUnackedMsgs": false}], "earliestMsgPublishTimeInBacklog": if earliest_billing == 0 { 0 } else { -1 }}
        }
    })
    .to_string()
}

fn events_aggregate() -> String {
    serde_json::json!({
        "msgRateIn": 3.0, "msgRateOut": 2.0, "msgInCounter": 30, "storageSize": 300, "backlogSize": 30,
        "publishers": [],
        "subscriptions": {"s": {"msgBacklog": 7, "msgRateOut": 2.0, "type": "Failover", "consumers": [{"consumerName": "c-a"}], "earliestMsgPublishTimeInBacklog": ORDERS_EARLIEST_MS}},
        "metadata": {"partitions": 2, "deleted": false},
        "partitions": {}
    })
    .to_string()
}

fn zero_aggregate() -> String {
    serde_json::json!({"msgRateIn": 0.0, "msgRateOut": 0.0, "storageSize": 0, "backlogSize": 0, "publishers": [], "subscriptions": {}, "metadata": {"partitions": 2, "deleted": false}, "partitions": {}}).to_string()
}

const APPLIED_DEFAULT: &str = r#"{"inactiveTopicDeleteMode":"delete_when_no_subscriptions","maxInactiveDurationSeconds":60,"deleteWhileInactive":true}"#;

fn base(method: &str, target: &str) -> Reply {
    let measured = |path: &str| format!("{path}?{MEASURED_QUERY}");
    let no_age = |path: &str| format!("{path}?{NO_AGE_QUERY}");
    let orders = "/admin/v2/persistent/public/p1/orders";
    match (method, target) {
        ("GET", "/admin/v2/persistent/public/p1") => Reply::json(200, serde_json::json!([
            "persistent://public/p1/orders", "persistent://public/p1/events-partition-0", "persistent://public/p1/events-partition-1",
            "persistent://public/p1/no-publishers", "persistent://public/p1/idle",
            "persistent://public/p1/half-partition-0", "persistent://public/p1/half-partition-1"
        ]).to_string()),
        ("GET", "/admin/v2/persistent/public/p1/partitioned") => Reply::json(200, serde_json::json!([
            "persistent://public/p1/events", "persistent://public/p1/half", "persistent://public/p1/ghost"
        ]).to_string()),
        ("GET", "/admin/v2/non-persistent/public/p1") => Reply::json(200, r#"["non-persistent://public/p1/live"]"#),
        ("GET", "/admin/v2/non-persistent/public/p1/partitioned") => Reply::json(200, "[]"),
        ("GET", "/admin/v2/broker-stats/topics") => Reply::json(200, SNAPSHOT),
        ("GET", "/admin/v2/namespaces/public/p1/inactiveTopicPolicies") => Reply::empty(200),
        ("GET", t) if t == measured(orders) => Reply::json(200, orders_stats(ORDERS_EARLIEST_MS)),
        ("GET", t) if t == no_age(orders) => Reply::json(200, orders_stats(0)),
        ("GET", t) if t == measured("/admin/v2/persistent/public/p1/idle") => Reply::json(200, orders_stats(-1)),
        ("GET", "/admin/v2/persistent/public/p1/orders/internalStats") => Reply::json(200, INTERNAL),
        ("GET", "/admin/v2/persistent/public/p1/orders/inactiveTopicPolicies?applied=true") => Reply::json(200, APPLIED_DEFAULT),
        ("GET", "/admin/v2/persistent/public/p1/idle/inactiveTopicPolicies?applied=true") => Reply::json(200, APPLIED_DEFAULT),
        ("GET", t) if t == format!("/admin/v2/persistent/public/p1/events/partitioned-stats?{AGGREGATE_MEASURED_QUERY}") => Reply::json(200, events_aggregate()),
        ("GET", t) if t == format!("/admin/v2/persistent/public/p1/ghost/partitioned-stats?{AGGREGATE_MEASURED_QUERY}") => Reply::json(200, zero_aggregate()),
        _ => Reply::json(404, r#"{"reason":"not part of the console fixture"}"#),
    }
}

pub fn console_route(overrides: Vec<(&'static str, Reply)>) -> Route {
    let overrides: HashMap<&'static str, Reply> = overrides.into_iter().collect();
    Arc::new(move |method: &str, target: &str, _body: &[u8]| {
        let key = format!("{method} {target}");
        overrides.get(key.as_str()).cloned().unwrap_or_else(|| base(method, target))
    })
}

pub fn v6b_settings() -> ObserveValue<BrokerRuntimeSettings> {
    let settings = reduce_runtime_configuration(&serde_json::json!({
        "statsUpdateFrequencyInSecs": "60",
        "brokerDeleteInactiveTopicsEnabled": "true",
        "brokerDeleteInactiveTopicsMode": "delete_when_no_subscriptions",
        "brokerDeleteInactiveTopicsFrequencySeconds": "60",
        "brokerDeleteInactiveTopicsMaxInactiveDurationSeconds": "",
        "brokerDeleteInactivePartitionedTopicMetadataEnabled": "false",
        "topicLevelPoliciesEnabled": "true"
    }))
    .expect("V6b settings reduce");
    ObserveValue::known(settings, ObserveFreshness::Live, "2026-10-16T08:00:00Z")
}

/// `v6b_settings` on a broker with topic-level policies off (Ruling F5): the
/// only settings under which a non-deleting namespace/broker policy opens an
/// idle topic without a confirm.
pub fn settings_without_topic_policies() -> ObserveValue<BrokerRuntimeSettings> {
    let mut settings = v6b_settings();
    settings.value.as_mut().expect("known").topic_level_policies_enabled = Some(false);
    settings
}

pub fn topic(name: &str) -> TopicRef {
    TopicRef { tenant: "public".into(), namespace: "p1".into(), topic: name.into(), persistent: true }
}

pub fn assert_non_loading(requests: &[String]) {
    for request in requests {
        let (method, target) = request.split_once(' ').expect("METHOD target");
        let operation = classify_request_target(method, target).unwrap_or_else(|| panic!("unregistered {request}"));
        assert_eq!(operation.load_class(), TopicLoadClass::NonLoading, "{request} must not load a topic");
    }
}

/// Every request whose registered load class is `Loading`, as its target.
pub fn loading_targets(requests: &[String]) -> Vec<String> {
    requests
        .iter()
        .filter_map(|request| {
            let (method, target) = request.split_once(' ')?;
            let operation = classify_request_target(method, target).unwrap_or_else(|| panic!("unregistered {request}"));
            (operation.load_class() == TopicLoadClass::Loading).then(|| target.to_string())
        })
        .collect()
}
```

- [ ] **Step 4: Write the failing command-level tests**

Create `src-tauri/tests/broker_console_p1_workspace.rs`:

```rust
//! Offline: the §4.2 open rule and the opened-topic workspace query against
//! a recording broker (spec §4.2, §6.1, §11).
mod support;

use penguin_lib::broker::adapters::pulsar::admin_rest::PulsarAdminRest;
use penguin_lib::broker::commands::{open_topic_with, OpenTopicRequest, OpenTopicResultDto};
use penguin_lib::broker::observe::ObserveStatus;
use penguin_lib::broker::topic_session::TopicSessionRegistry;
use penguin_lib::broker::topic_summary::TopicLoadState;
use penguin_lib::broker::observe::ObserveValue;
use penguin_lib::broker::runtime_settings::BrokerRuntimeSettings;
use support::console_fixture::{assert_non_loading, console_route, settings_without_topic_policies, topic, v6b_settings};
use support::recording_broker::{RecordingBroker, Reply};

async fn open(
    broker: &RecordingBroker,
    registry: &TopicSessionRegistry,
    session: &str,
    name: &str,
    confirmed: bool,
) -> OpenTopicResultDto {
    open_with(broker, registry, session, name, confirmed, &v6b_settings()).await
}

async fn open_with(
    broker: &RecordingBroker,
    registry: &TopicSessionRegistry,
    session: &str,
    name: &str,
    confirmed: bool,
    settings: &ObserveValue<BrokerRuntimeSettings>,
) -> OpenTopicResultDto {
    let admin = PulsarAdminRest::new(broker.url.clone(), 2_000, true, None).unwrap();
    let request = OpenTopicRequest {
        session_id: session.into(),
        connection_id: "c1".into(),
        config_version: 1,
        topic: topic(name),
        confirmed,
    };
    open_topic_with(&admin, registry, &request, Some(settings)).await.expect("open")
}

#[tokio::test]
async fn an_idle_topic_under_the_default_policy_needs_a_confirm_and_is_not_opened() {
    let broker = RecordingBroker::canned(console_route(vec![])).await;
    let registry = TopicSessionRegistry::new();
    let session = registry.begin("c1", 1);
    match open(&broker, &registry, &session, "idle", false).await {
        OpenTopicResultDto::ConfirmRequired { load_state, policy, .. } => {
            assert_eq!(load_state, TopicLoadState::Idle);
            assert!(policy.value.unwrap().deletes);
        }
        other => panic!("expected confirm, got {other:?}"),
    }
    assert!(registry.opened(&session).is_empty());
    assert_non_loading(&broker.requests());
}

#[tokio::test]
async fn open_anyway_marks_the_topic_opened() {
    let broker = RecordingBroker::canned(console_route(vec![])).await;
    let registry = TopicSessionRegistry::new();
    let session = registry.begin("c1", 1);
    assert!(matches!(open(&broker, &registry, &session, "idle", true).await, OpenTopicResultDto::Opened { .. }));
    assert_eq!(registry.opened(&session), ["persistent://public/p1/idle"]);
    assert_non_loading(&broker.requests());
}

#[tokio::test]
async fn a_loaded_topic_and_a_partitions_deleted_topic_open_directly() {
    let broker = RecordingBroker::canned(console_route(vec![])).await;
    let registry = TopicSessionRegistry::new();
    let session = registry.begin("c1", 1);
    match open(&broker, &registry, &session, "orders", false).await {
        OpenTopicResultDto::Opened { load_state, .. } => assert_eq!(load_state, TopicLoadState::Loaded),
        other => panic!("{other:?}"),
    }
    match open(&broker, &registry, &session, "ghost", false).await {
        OpenTopicResultDto::Opened { load_state, partitioned, partitions_listed, .. } => {
            assert_eq!(load_state, TopicLoadState::PartitionsDeleted);
            assert!(partitioned);
            assert_eq!(partitions_listed, 0);
        }
        other => panic!("{other:?}"),
    }
}

const KEEPING_NAMESPACE_POLICY: &str = r#"{"inactiveTopicDeleteMode":"delete_when_no_subscriptions","maxInactiveDurationSeconds":60,"deleteWhileInactive":false}"#;

#[tokio::test]
async fn a_namespace_policy_that_keeps_topics_opens_an_idle_topic_directly_when_topic_policies_are_off() {
    let broker = RecordingBroker::canned(console_route(vec![(
        "GET /admin/v2/namespaces/public/p1/inactiveTopicPolicies",
        Reply::json(200, KEEPING_NAMESPACE_POLICY),
    )]))
    .await;
    let registry = TopicSessionRegistry::new();
    let session = registry.begin("c1", 1);
    let settings = settings_without_topic_policies();
    assert!(matches!(
        open_with(&broker, &registry, &session, "idle", false, &settings).await,
        OpenTopicResultDto::Opened { .. }
    ));
}

#[tokio::test]
async fn a_keeping_namespace_policy_still_needs_a_confirm_when_the_topic_may_have_its_own() {
    // Ruling F5: with topicLevelPoliciesEnabled=true (local Pulsar 4.2.4) the
    // idle topic's own policy is unread and may delete it.
    let broker = RecordingBroker::canned(console_route(vec![(
        "GET /admin/v2/namespaces/public/p1/inactiveTopicPolicies",
        Reply::json(200, KEEPING_NAMESPACE_POLICY),
    )]))
    .await;
    let registry = TopicSessionRegistry::new();
    let session = registry.begin("c1", 1);
    match open(&broker, &registry, &session, "idle", false).await {
        OpenTopicResultDto::ConfirmRequired { policy, .. } => {
            let value = policy.value.unwrap();
            assert!(!value.deletes);
            assert!(value.topic_policy_may_differ);
        }
        other => panic!("expected confirm, got {other:?}"),
    }
    assert!(registry.opened(&session).is_empty());
    assert_non_loading(&broker.requests());
}

#[tokio::test]
async fn an_unreadable_policy_or_snapshot_still_requires_a_confirm() {
    let broker = RecordingBroker::canned(console_route(vec![(
        "GET /admin/v2/namespaces/public/p1/inactiveTopicPolicies",
        Reply::json(403, r#"{"reason":"denied"}"#),
    )]))
    .await;
    let registry = TopicSessionRegistry::new();
    let session = registry.begin("c1", 1);
    match open(&broker, &registry, &session, "idle", false).await {
        OpenTopicResultDto::ConfirmRequired { policy, .. } => assert_eq!(policy.status, ObserveStatus::Forbidden),
        other => panic!("{other:?}"),
    }
    let broker = RecordingBroker::canned(console_route(vec![(
        "GET /admin/v2/broker-stats/topics",
        Reply::json(403, r#"{"reason":"superuser required"}"#),
    )]))
    .await;
    match open(&broker, &registry, &session, "orders", false).await {
        OpenTopicResultDto::ConfirmRequired { load_state, .. } => assert_eq!(load_state, TopicLoadState::Unknown),
        other => panic!("{other:?}"),
    }
}

#[tokio::test]
async fn a_missing_topic_is_not_found_and_a_stale_session_is_refused() {
    let broker = RecordingBroker::canned(console_route(vec![])).await;
    let registry = TopicSessionRegistry::new();
    let session = registry.begin("c1", 1);
    assert!(matches!(open(&broker, &registry, &session, "missing", true).await, OpenTopicResultDto::NotFound { .. }));
    assert!(registry.opened(&session).is_empty());
    let admin = PulsarAdminRest::new(broker.url.clone(), 2_000, true, None).unwrap();
    broker.clear();
    let stale = OpenTopicRequest { session_id: "not-a-session".into(), connection_id: "c1".into(), config_version: 1, topic: topic("orders"), confirmed: true };
    let error = open_topic_with(&admin, &registry, &stale, Some(&v6b_settings())).await.unwrap_err();
    assert!(error.message.starts_with("Stale topic session"));
    assert!(broker.requests().is_empty(), "a stale session issues no request");
}
```

Run: `cd src-tauri && rtk proxy cargo test --test broker_console_p1_workspace 2>&1 | tail -6`
Expected: compile errors `cannot find function 'open_topic_with'`, `cannot find type 'OpenTopicResultDto'`.

- [ ] **Step 5: Implement**

In `summaries.rs`, replace `find_topic_in_lists` with the following. 1a's `lists_for` returns the private `ListedTopics { all, parents }` struct (not a tuple), and the `-partition-N` parsing reuses `topic_folding::partition_suffix` (already imported by `summaries.rs`) instead of re-implementing it (Ruling F4):

```rust
pub async fn find_topic_with_partitions(
    admin: &dyn BrokerAdmin,
    topic: &TopicRef,
) -> Result<(TopicExistenceDto, Vec<String>), BrokerError> {
    let ListedTopics { all, parents } =
        lists_for(admin, &topic.tenant, &topic.namespace, topic.persistent).await?;
    let full_name = full_topic_name(topic);
    let partitioned = parents.iter().any(|name| name == &full_name);
    let mut partitions: Vec<(u64, String)> = if partitioned {
        all.iter()
            .filter_map(|name| {
                partition_suffix(name)
                    .filter(|(parent, _)| *parent == full_name)
                    .map(|(_, index)| (index, name.clone()))
            })
            .collect()
    } else {
        Vec::new()
    };
    partitions.sort();
    partitions.dedup();
    let names: Vec<String> = partitions.into_iter().map(|(_, name)| name).collect();
    let existence = TopicExistenceDto {
        exists: partitioned || all.iter().any(|name| name == &full_name),
        partitioned,
        partitions_listed: names.len() as u32,
        full_name,
    };
    Ok((existence, names))
}

pub async fn find_topic_in_lists(
    admin: &dyn BrokerAdmin,
    topic: &TopicRef,
) -> Result<TopicExistenceDto, BrokerError> {
    find_topic_with_partitions(admin, topic).await.map(|(existence, _)| existence)
}
```

Create `src-tauri/src/broker/commands/workspace_dto.rs`:

```rust
//! Wire DTOs for the session/open/workspace commands (split from
//! `workspace.rs` for the 400-line convention).

use crate::broker::inactive_policy::EffectiveInactivePolicy;
use crate::broker::observe::ObserveValue;
use crate::broker::topic_summary::TopicLoadState;
use serde::Serialize;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum OpenTopicResultDto {
    Opened {
        #[serde(rename = "fullName")]
        full_name: String,
        #[serde(rename = "loadState")]
        load_state: TopicLoadState,
        policy: ObserveValue<EffectiveInactivePolicy>,
        partitioned: bool,
        #[serde(rename = "partitionsListed")]
        partitions_listed: u32,
    },
    ConfirmRequired {
        #[serde(rename = "fullName")]
        full_name: String,
        #[serde(rename = "loadState")]
        load_state: TopicLoadState,
        policy: ObserveValue<EffectiveInactivePolicy>,
        partitioned: bool,
        #[serde(rename = "partitionsListed")]
        partitions_listed: u32,
    },
    NotFound {
        #[serde(rename = "fullName")]
        full_name: String,
    },
}
```

Add `mod workspace_dto; pub use workspace_dto::*;` to `commands/mod.rs`. Append to `workspace.rs` (and extend its `use` lines):

```rust
use super::{admin_for_connection, find_topic_with_partitions, stored_runtime_settings, OpenTopicResultDto};
use crate::broker::envelope::{BrokerError, BrokerSource, ResultEnvelope};
use crate::broker::inactive_policy::{parse_inactive_topic_policies, resolve_before_open};
use crate::broker::observe::ObserveValue;
use crate::broker::open_rule::confirm_required;
use crate::broker::ports::{BrokerAdmin, TopicRef};
use crate::broker::runtime_settings::BrokerRuntimeSettings;
use crate::broker::stats_snapshot::parse_namespace_snapshot;
use crate::broker::topic_session::stale_session_error;
use crate::broker::topic_summary::classify_row;

pub struct OpenTopicRequest {
    pub session_id: String,
    pub connection_id: String,
    pub config_version: i64,
    pub topic: TopicRef,
    pub confirmed: bool,
}

/// Spec §4.2. Reads only non-loading sources (the topic lists,
/// `broker-stats/topics`, the namespace policy) and the stored broker keys;
/// marks the topic opened only when no confirm is needed or it was given.
pub async fn open_topic_with(
    admin: &dyn BrokerAdmin,
    registry: &TopicSessionRegistry,
    request: &OpenTopicRequest,
    settings: Option<&ObserveValue<BrokerRuntimeSettings>>,
) -> Result<OpenTopicResultDto, BrokerError> {
    if !registry.has_session(&request.session_id, &request.connection_id, request.config_version) {
        return Err(stale_session_error());
    }
    let (existence, partition_names) = find_topic_with_partitions(admin, &request.topic).await?;
    if !existence.exists {
        return Ok(OpenTopicResultDto::NotFound { full_name: existence.full_name });
    }
    let (snapshot_raw, namespace_raw) = tokio::join!(
        admin.get_broker_stats_topics(),
        admin.get_namespace_inactive_topic_policies(&request.topic.tenant, &request.topic.namespace)
    );
    let snapshot = snapshot_raw
        .and_then(|raw| parse_namespace_snapshot(&raw, &request.topic.tenant, &request.topic.namespace));
    let physical = if existence.partitioned { partition_names } else { vec![existence.full_name.clone()] };
    let (load_state, _, _) = classify_row(existence.partitioned, &physical, snapshot.as_ref());
    let namespace = namespace_raw.and_then(|body| parse_inactive_topic_policies(body.as_ref()));
    let policy = resolve_before_open(&namespace, settings);
    let full_name = existence.full_name;
    if confirm_required(load_state, &policy) && !request.confirmed {
        return Ok(OpenTopicResultDto::ConfirmRequired {
            full_name,
            load_state,
            policy,
            partitioned: existence.partitioned,
            partitions_listed: existence.partitions_listed,
        });
    }
    registry.mark_opened(&request.session_id, &request.connection_id, request.config_version, &full_name, existence.partitioned)?;
    Ok(OpenTopicResultDto::Opened {
        full_name,
        load_state,
        policy,
        partitioned: existence.partitioned,
        partitions_listed: existence.partitions_listed,
    })
}

#[tauri::command]
pub async fn broker_open_topic(
    connection_id: String,
    session_id: String,
    tenant: String,
    namespace: String,
    topic: String,
    persistent: bool,
    confirmed: bool,
) -> Result<ResultEnvelope<OpenTopicResultDto>, String> {
    // 1a's shared preamble (load_row → resolve_secret → pooled admin_for_row).
    let (row, admin) = admin_for_connection(&connection_id)?;
    let settings = stored_runtime_settings(&row);
    let request = OpenTopicRequest {
        session_id,
        connection_id: row.id.clone(),
        config_version: row.config_version,
        topic: TopicRef { tenant, namespace, topic, persistent },
        confirmed,
    };
    Ok(match open_topic_with(&admin, TopicSessionRegistry::global(), &request, settings.as_ref()).await {
        Ok(dto) => ResultEnvelope::ok(dto, BrokerSource::AdminRest),
        Err(error) => ResultEnvelope::failed(error, BrokerSource::AdminRest),
    })
}
```

Register `broker::commands::broker_open_topic,` in `lib.rs` after `broker_close_topic`.

- [ ] **Step 6: Run to verify pass**

Run: `cd src-tauri && rtk proxy cargo test --test broker_console_p1_workspace 2>&1 | tail -3 && rtk proxy cargo test --test broker_console_p1_summaries 2>&1 | tail -3`
Expected: `test result: ok. 7 passed` and the 1a summaries suite still `ok`.

- [ ] **Step 7: Commit**

```bash
git add src-tauri/src/broker/open_rule.rs src-tauri/src/broker/mod.rs src-tauri/src/broker/commands/workspace.rs \
  src-tauri/src/broker/commands/workspace_dto.rs src-tauri/src/broker/commands/mod.rs src-tauri/src/broker/commands/summaries.rs \
  src-tauri/src/lib.rs src-tauri/tests/support/mod.rs src-tauri/tests/support/console_fixture.rs \
  src-tauri/tests/broker_console_p1_workspace.rs
git commit -m "feat(broker): §4.2 open rule from non-loading sources and broker_open_topic

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 5: The opened-topic workspace query (`broker_get_topic_workspace`)

**Files:**
- Modify: `src-tauri/src/broker/commands/workspace_dto.rs`, `src-tauri/src/broker/commands/workspace.rs`, `src-tauri/src/lib.rs`
- Modify: `src-tauri/tests/broker_console_p1_workspace.rs`

**Interfaces:**
- Consumes: `get_topic_stats_scoped`, `get_partitioned_stats_aggregate_scoped`, `parse_topic_stats_with_scope`, `stats_scope_for`, `subscription_backlog_ages`, `subscription_age_checks`, `SubscriptionBacklogAge` (Task 1); `TopicSessionRegistry::{is_opened, opened_partitioned}`, `not_opened_error`, `partition_mismatch_error` (Task 3); `find_topic_with_partitions`, `full_topic_name` (Task 4 / 1a); `resolve_applied`, `resolve_before_open`, `parse_inactive_topic_policies` (1a Task 4); `build_topic_observations`, `TopicObserveDto`, `TopicObserveRequestDto`, `OLDEST_BACKLOG_THRESHOLD_SECS`, `topic_detail::{known_observation, observe_error_value}`; `internal_stats::parse_internal_stats`; `anomaly::{derive_anomalies, derive_indeterminate_checks}`.
- Produces (`workspace_dto.rs`):
  - `#[serde(rename_all = "camelCase")] pub struct WorkspaceRequestDto { pub age_scope: AgeScope, #[serde(default)] pub internal_stats: bool, #[serde(default)] pub inactive_policy: bool, #[serde(default)] pub observe: TopicObserveRequestDto }`.
  - `pub struct SubscriptionAgeDto { pub subscription: String, pub age: SubscriptionBacklogAge }`.
  - `pub struct ObservedWorkspaceDto { full_name: String, partitioned: bool, age_scope: AgeScope, stats: TopicStats, partition_count: Option<u32>, subscription_ages: Vec<SubscriptionAgeDto>, internal: ObserveValue<InternalStats>, inactive_policy: ObserveValue<EffectiveInactivePolicy>, anomalies: Vec<Anomaly>, indeterminate: Vec<IndeterminateCheck>, observe: TopicObserveDto, stats_elapsed_ms: u64, observed_at: String }` (camelCase).
  - `pub enum TopicWorkspaceDto { Observed(Box<ObservedWorkspaceDto>), Gone { full_name: String, deleted_by_inactive_policy: Option<bool> }, PartitionsDeleted { full_name: String, deleted_by_inactive_policy: Option<bool> } }` (wire tag `state`: `"observed" | "gone" | "partitionsDeleted"`, fields `fullName`, `deletedByInactivePolicy`).
- Produces (`workspace.rs`): `pub struct WorkspaceGate { pub session_id: String, pub connection_id: String, pub config_version: i64, pub topic: TopicRef, pub partitioned: bool }` (`partitioned` is the webview's claim; it must equal what the open rule recorded or the read is refused before any request — review I3); `pub async fn build_topic_workspace(admin: &dyn BrokerAdmin, registry: &TopicSessionRegistry, gate: &WorkspaceGate, request: &WorkspaceRequestDto, settings: Option<&ObserveValue<BrokerRuntimeSettings>>) -> ResultEnvelope<TopicWorkspaceDto>`; command `broker_get_topic_workspace(connection_id: String, session_id: String, tenant: String, namespace: String, topic: String, persistent: bool, partitioned: bool, request: WorkspaceRequestDto) -> Result<ResultEnvelope<TopicWorkspaceDto>, String>`.

- [ ] **Step 1: Write the failing tests**

Append to `src-tauri/tests/broker_console_p1_workspace.rs` (extend the imports with `build_topic_workspace, TopicWorkspaceDto, WorkspaceGate, WorkspaceRequestDto`, `penguin_lib::broker::ports::AgeScope`, `penguin_lib::broker::backlog_age::SubscriptionBacklogAge`, `penguin_lib::broker::inactive_policy::InactivePolicySource`, `support::console_fixture::loading_targets`):

```rust
fn gate(session: &str, name: &str, partitioned: bool) -> WorkspaceGate {
    WorkspaceGate { session_id: session.into(), connection_id: "c1".into(), config_version: 1, topic: topic(name), partitioned }
}

fn request(age_scope: AgeScope) -> WorkspaceRequestDto {
    serde_json::from_value(serde_json::json!({
        "ageScope": if age_scope == AgeScope::Measured { "measured" } else { "notMeasured" },
        "internalStats": true,
        "inactivePolicy": true
    }))
    .unwrap()
}

async fn workspace(broker: &RecordingBroker, registry: &TopicSessionRegistry, gate: &WorkspaceGate, scope: AgeScope) -> TopicWorkspaceDto {
    let admin = PulsarAdminRest::new(broker.url.clone(), 2_000, true, None).unwrap();
    let envelope = build_topic_workspace(&admin, registry, gate, &request(scope), Some(&v6b_settings())).await;
    envelope.data.unwrap_or_else(|| panic!("workspace failed: {:?}", envelope.error))
}

#[tokio::test]
async fn an_unopened_topic_gets_no_request_at_all() {
    let broker = RecordingBroker::canned(console_route(vec![])).await;
    let registry = TopicSessionRegistry::new();
    let session = registry.begin("c1", 1);
    let admin = PulsarAdminRest::new(broker.url.clone(), 2_000, true, None).unwrap();
    let envelope = build_topic_workspace(&admin, &registry, &gate(&session, "orders", false), &request(AgeScope::Measured), None).await;
    assert!(envelope.data.is_none());
    assert!(envelope.error.unwrap().message.starts_with("Not opened in this session:"));
    assert!(broker.requests().is_empty());
}

#[tokio::test]
async fn an_opened_plain_topic_reads_only_that_topic_with_the_age_scope() {
    let broker = RecordingBroker::canned(console_route(vec![])).await;
    let registry = TopicSessionRegistry::new();
    let session = registry.begin("c1", 1);
    open(&broker, &registry, &session, "orders", false).await;
    broker.clear();
    let TopicWorkspaceDto::Observed(dto) = workspace(&broker, &registry, &gate(&session, "orders", false), AgeScope::Measured).await else {
        panic!("expected observed");
    };
    assert!(dto.stats.stats_request_scope.earliest_time_in_backlog);
    let ages: std::collections::BTreeMap<_, _> = dto.subscription_ages.iter().map(|a| (a.subscription.as_str(), a.age)).collect();
    assert!(matches!(ages["billing"], SubscriptionBacklogAge::Measured { earliest_publish_ms: 1_792_160_213_695, .. }));
    assert_eq!(ages["audit"], SubscriptionBacklogAge::NoBacklog);
    assert_eq!(dto.internal.status, ObserveStatus::Known);
    assert_eq!(dto.inactive_policy.value.as_ref().unwrap().source, InactivePolicySource::Broker);
    let loading = loading_targets(&broker.requests());
    assert!(!loading.is_empty());
    assert!(loading.iter().all(|t| t.starts_with("/admin/v2/persistent/public/p1/orders/")), "{loading:#?}");
}

#[tokio::test]
async fn the_no_age_scope_sends_false_and_reports_elapsed_time() {
    let broker = RecordingBroker::canned(console_route(vec![])).await;
    let registry = TopicSessionRegistry::new();
    let session = registry.begin("c1", 1);
    open(&broker, &registry, &session, "orders", false).await;
    broker.clear();
    let TopicWorkspaceDto::Observed(dto) = workspace(&broker, &registry, &gate(&session, "orders", false), AgeScope::NotMeasured).await else {
        panic!("expected observed");
    };
    assert!(broker.requests().iter().any(|r| r.contains("/orders/stats?") && r.contains("getEarliestTimeInBacklog=false")));
    assert!(dto.subscription_ages.iter().all(|a| a.age == SubscriptionBacklogAge::NotMeasured));
    let wire = serde_json::to_value(&TopicWorkspaceDto::Observed(dto)).unwrap();
    assert!(wire["statsElapsedMs"].is_u64());
    assert_eq!(wire["state"], "observed");
    assert_eq!(wire["ageScope"], "notMeasured");
}

#[tokio::test]
async fn a_partitioned_aggregate_is_read_from_the_top_level_of_partitioned_stats() {
    let broker = RecordingBroker::canned(console_route(vec![])).await;
    let registry = TopicSessionRegistry::new();
    let session = registry.begin("c1", 1);
    open(&broker, &registry, &session, "events", false).await;
    let TopicWorkspaceDto::Observed(dto) = workspace(&broker, &registry, &gate(&session, "events", true), AgeScope::Measured).await else {
        panic!("expected observed");
    };
    assert_eq!(dto.partition_count, Some(2));
    assert_eq!(dto.stats.subscriptions[0].name, "s");
    assert_eq!(dto.stats.subscriptions[0].msg_backlog, Some(7));
    assert_eq!(dto.internal.status, ObserveStatus::NotRequested);
}

#[tokio::test]
async fn a_404_after_open_is_reported_as_gone_with_the_policy_verdict() {
    let broker = RecordingBroker::canned(console_route(vec![])).await;
    let registry = TopicSessionRegistry::new();
    let session = registry.begin("c1", 1);
    open(&broker, &registry, &session, "orders", false).await;
    let gone_route = console_route(vec![
        (
            "GET /admin/v2/persistent/public/p1/orders/stats?getPreciseBacklog=false&subscriptionBacklogSize=false&getEarliestTimeInBacklog=true&excludePublishers=false&excludeConsumers=false",
            Reply::json(404, r#"{"reason":"Topic persistent://public/p1/orders not found"}"#),
        ),
        // Gone is confirmed from the (non-loading) topic list before it is reported.
        ("GET /admin/v2/persistent/public/p1", Reply::json(200, r#"["persistent://public/p1/idle"]"#)),
    ]);
    let gone_broker = RecordingBroker::canned(gone_route).await;
    match workspace(&gone_broker, &registry, &gate(&session, "orders", false), AgeScope::Measured).await {
        TopicWorkspaceDto::Gone { full_name, deleted_by_inactive_policy } => {
            assert_eq!(full_name, "persistent://public/p1/orders");
            assert_eq!(deleted_by_inactive_policy, Some(true));
        }
        other => panic!("expected gone, got {other:?}"),
    }
}

#[tokio::test]
async fn a_404_while_the_topic_is_still_listed_is_an_error_not_gone() {
    let broker = RecordingBroker::canned(console_route(vec![])).await;
    let registry = TopicSessionRegistry::new();
    let session = registry.begin("c1", 1);
    open(&broker, &registry, &session, "orders", false).await;
    let flaky = RecordingBroker::canned(console_route(vec![(
        "GET /admin/v2/persistent/public/p1/orders/stats?getPreciseBacklog=false&subscriptionBacklogSize=false&getEarliestTimeInBacklog=true&excludePublishers=false&excludeConsumers=false",
        Reply::json(404, r#"{"reason":"Topic persistent://public/p1/orders not found"}"#),
    )]))
    .await;
    let admin = PulsarAdminRest::new(flaky.url.clone(), 2_000, true, None).unwrap();
    let envelope = build_topic_workspace(&admin, &registry, &gate(&session, "orders", false), &request(AgeScope::Measured), Some(&v6b_settings())).await;
    assert!(envelope.data.is_none(), "a still-listed topic is never reported as deleted");
    assert_eq!(envelope.error.unwrap().code, penguin_lib::broker::envelope::BrokerErrorCode::NotFound);
}

#[tokio::test]
async fn a_mismatched_partitioned_flag_is_refused_before_any_request() {
    let broker = RecordingBroker::canned(console_route(vec![])).await;
    let registry = TopicSessionRegistry::new();
    let session = registry.begin("c1", 1);
    open(&broker, &registry, &session, "events", false).await;
    broker.clear();
    let admin = PulsarAdminRest::new(broker.url.clone(), 2_000, true, None).unwrap();
    let envelope = build_topic_workspace(&admin, &registry, &gate(&session, "events", false), &request(AgeScope::Measured), Some(&v6b_settings())).await;
    assert!(envelope.data.is_none());
    assert!(envelope.error.unwrap().message.starts_with("Partition layout changed:"));
    assert!(broker.requests().is_empty(), "{:#?}", broker.requests());
}

#[tokio::test]
async fn the_backlog_age_threshold_is_evaluated_per_subscription() {
    let broker = RecordingBroker::canned(console_route(vec![])).await;
    let registry = TopicSessionRegistry::new();
    let session = registry.begin("c1", 1);
    open(&broker, &registry, &session, "orders", false).await;
    let TopicWorkspaceDto::Observed(dto) = workspace(&broker, &registry, &gate(&session, "orders", false), AgeScope::Measured).await else {
        panic!("expected observed");
    };
    let topic_level: Vec<_> = dto.anomalies.iter().map(|a| (a.kind, a.subscription.clone()))
        .chain(dto.indeterminate.iter().map(|c| (c.kind, c.subscription.clone())))
        .filter(|(kind, sub)| *kind == penguin_lib::broker::anomaly::AnomalyKind::BacklogOlderThanThreshold && sub.is_none())
        .collect();
    assert!(topic_level.is_empty(), "the untrusted topic-level age never decides: {topic_level:?}");
    // billing's oldest entry (ORDERS_EARLIEST_MS) is far older than the 1 h threshold at test time.
    assert!(dto.anomalies.iter().any(|a| a.kind == penguin_lib::broker::anomaly::AnomalyKind::BacklogOlderThanThreshold && a.subscription.as_deref() == Some("billing")));
}

#[tokio::test]
async fn zero_partitioned_stats_without_listed_partitions_are_partitions_deleted() {
    let broker = RecordingBroker::canned(console_route(vec![])).await;
    let registry = TopicSessionRegistry::new();
    let session = registry.begin("c1", 1);
    open(&broker, &registry, &session, "ghost", false).await;
    match workspace(&broker, &registry, &gate(&session, "ghost", true), AgeScope::Measured).await {
        TopicWorkspaceDto::PartitionsDeleted { deleted_by_inactive_policy, .. } => assert_eq!(deleted_by_inactive_policy, Some(true)),
        other => panic!("expected partitionsDeleted, got {other:?}"),
    }
}
```

Run: `cd src-tauri && rtk proxy cargo test --test broker_console_p1_workspace 2>&1 | tail -6`
Expected: compile errors `cannot find function 'build_topic_workspace'`, `cannot find type 'TopicWorkspaceDto'`.

- [ ] **Step 2: Implement the DTOs**

Append to `workspace_dto.rs` (the block below carries every import it needs, including `use serde::Deserialize;` — add nothing else, review M2):

```rust
use super::{TopicObserveDto, TopicObserveRequestDto};
use crate::broker::anomaly::{Anomaly, IndeterminateCheck};
use crate::broker::backlog_age::SubscriptionBacklogAge;
use crate::broker::internal_stats::InternalStats;
use crate::broker::ports::AgeScope;
use crate::broker::stats::TopicStats;
use serde::Deserialize;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkspaceRequestDto {
    pub age_scope: AgeScope,
    #[serde(default)]
    pub internal_stats: bool,
    #[serde(default)]
    pub inactive_policy: bool,
    #[serde(default)]
    pub observe: TopicObserveRequestDto,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubscriptionAgeDto {
    pub subscription: String,
    pub age: SubscriptionBacklogAge,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ObservedWorkspaceDto {
    pub full_name: String,
    pub partitioned: bool,
    pub age_scope: AgeScope,
    pub stats: TopicStats,
    pub partition_count: Option<u32>,
    pub subscription_ages: Vec<SubscriptionAgeDto>,
    pub internal: ObserveValue<InternalStats>,
    pub inactive_policy: ObserveValue<EffectiveInactivePolicy>,
    pub anomalies: Vec<Anomaly>,
    pub indeterminate: Vec<IndeterminateCheck>,
    pub observe: TopicObserveDto,
    pub stats_elapsed_ms: u64,
    pub observed_at: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum TopicWorkspaceDto {
    Observed(Box<ObservedWorkspaceDto>),
    Gone {
        #[serde(rename = "fullName")]
        full_name: String,
        #[serde(rename = "deletedByInactivePolicy")]
        deleted_by_inactive_policy: Option<bool>,
    },
    PartitionsDeleted {
        #[serde(rename = "fullName")]
        full_name: String,
        #[serde(rename = "deletedByInactivePolicy")]
        deleted_by_inactive_policy: Option<bool>,
    },
}
```

- [ ] **Step 3: Implement the query**

Append to `workspace.rs` (add the imports):

```rust
use super::topic_detail::{known_observation, observe_error_value};
use super::{build_topic_observations, full_topic_name, ObservedWorkspaceDto, SubscriptionAgeDto, TopicWorkspaceDto, WorkspaceRequestDto, OLDEST_BACKLOG_THRESHOLD_SECS};
use crate::broker::anomaly::{self, AnomalyKind};
use crate::broker::backlog_age::{subscription_age_checks, subscription_backlog_ages};
use crate::broker::envelope::BrokerErrorCode;
use crate::broker::inactive_policy::resolve_applied;
use crate::broker::internal_stats::parse_internal_stats;
use crate::broker::observe::ObserveStatus;
use crate::broker::stats::{parse_topic_stats_with_scope, stats_scope_for};
use crate::broker::topic_session::{not_opened_error, partition_mismatch_error};

pub struct WorkspaceGate {
    pub session_id: String,
    pub connection_id: String,
    pub config_version: i64,
    pub topic: TopicRef,
    pub partitioned: bool,
}

/// Whether the effective policy (namespace + broker keys, both non-loading)
/// deletes inactive topics; `None` when it cannot be read.
async fn policy_verdict(
    admin: &dyn BrokerAdmin,
    topic: &TopicRef,
    settings: Option<&ObserveValue<BrokerRuntimeSettings>>,
) -> Option<bool> {
    let namespace = admin
        .get_namespace_inactive_topic_policies(&topic.tenant, &topic.namespace)
        .await
        .and_then(|body| parse_inactive_topic_policies(body.as_ref()));
    let policy = resolve_before_open(&namespace, settings);
    if policy.status == ObserveStatus::Known {
        policy.value.map(|value| value.deletes)
    } else {
        None
    }
}

/// The opened-topic workspace read (spec §4.2, §6.1). Refuses, before any
/// HTTP request, a topic the session registry does not hold (Invariant 9).
pub async fn build_topic_workspace(
    admin: &dyn BrokerAdmin,
    registry: &TopicSessionRegistry,
    gate: &WorkspaceGate,
    request: &WorkspaceRequestDto,
    settings: Option<&ObserveValue<BrokerRuntimeSettings>>,
) -> ResultEnvelope<TopicWorkspaceDto> {
    let full_name = full_topic_name(&gate.topic);
    // The open rule recorded the layout from the topic lists; the webview's
    // flag must agree, otherwise a stale tab could read a partitioned parent's
    // `/stats`, get 404 and be told the topic was deleted (review I3).
    match registry.opened_partitioned(&gate.session_id, &gate.connection_id, gate.config_version, &full_name) {
        None => return ResultEnvelope::failed(not_opened_error(&full_name), BrokerSource::AdminRest),
        Some(recorded) if recorded != gate.partitioned => {
            return ResultEnvelope::failed(partition_mismatch_error(&full_name), BrokerSource::AdminRest)
        }
        Some(_) => {}
    }
    let started = std::time::Instant::now();
    let raw = if gate.partitioned {
        admin.get_partitioned_stats_aggregate_scoped(&gate.topic, request.age_scope).await
    } else {
        admin.get_topic_stats_scoped(&gate.topic, request.age_scope).await
    };
    let stats_elapsed_ms = started.elapsed().as_millis() as u64;
    let now = chrono::Utc::now();
    let raw = match raw {
        Ok(raw) => raw,
        Err(error) if error.code == BrokerErrorCode::NotFound => {
            // A 404 is "gone" only when the (non-loading) topic lists agree;
            // otherwise it is reported as the error it is, never as a deletion.
            match find_topic_with_partitions(admin, &gate.topic).await {
                Ok((existence, _)) if !existence.exists => {
                    let deleted_by_inactive_policy = policy_verdict(admin, &gate.topic, settings).await;
                    return ResultEnvelope::ok(
                        TopicWorkspaceDto::Gone { full_name, deleted_by_inactive_policy },
                        BrokerSource::AdminRest,
                    );
                }
                Ok(_) => return ResultEnvelope::failed(error, BrokerSource::AdminRest),
                Err(list_error) => return ResultEnvelope::failed(list_error, BrokerSource::AdminRest),
            }
        }
        Err(error) => return ResultEnvelope::failed(error, BrokerSource::AdminRest),
    };
    if gate.partitioned {
        match find_topic_with_partitions(admin, &gate.topic).await {
            Ok((existence, _)) if existence.partitions_listed == 0 => {
                let deleted_by_inactive_policy = policy_verdict(admin, &gate.topic, settings).await;
                return ResultEnvelope::ok(
                    TopicWorkspaceDto::PartitionsDeleted { full_name, deleted_by_inactive_policy },
                    BrokerSource::AdminRest,
                );
            }
            Ok(_) => {}
            Err(error) => return ResultEnvelope::failed(error, BrokerSource::AdminRest),
        }
    }
    let stats = match parse_topic_stats_with_scope(&raw, stats_scope_for(request.age_scope)) {
        Ok(stats) => stats,
        Err(error) => return ResultEnvelope::failed(error, BrokerSource::AdminRest),
    };
    let partition_count = if gate.partitioned {
        raw.get("metadata")
            .and_then(|metadata| metadata.get("partitions"))
            .and_then(serde_json::Value::as_u64)
            .map(|count| count as u32)
    } else {
        None
    };
    let ages = subscription_backlog_ages(&raw, request.age_scope, now.timestamp_millis());
    let (age_anomalies, age_indeterminate) = subscription_age_checks(&gate.topic.topic, &stats, &ages, OLDEST_BACKLOG_THRESHOLD_SECS);
    let subscription_ages = ages
        .into_iter()
        .map(|(subscription, age)| SubscriptionAgeDto { subscription, age })
        .collect();
    let internal = if request.internal_stats && !gate.partitioned {
        match admin.get_topic_internal_stats(&gate.topic).await {
            Ok(raw) => match parse_internal_stats(&raw) {
                Ok(value) => known_observation(value),
                Err(error) => observe_error_value(&error, false),
            },
            Err(error) => observe_error_value(&error, false),
        }
    } else if gate.partitioned {
        // Phase 1 has no per-partition ledger read; 1e's Ledger section says so in one sentence.
        ObserveValue::not_requested("Ledger detail is not read for a partitioned topic in Phase 1.")
    } else {
        ObserveValue::not_requested("Ledger detail was not requested.")
    };
    let inactive_policy = if request.inactive_policy {
        let (applied, namespace) = tokio::join!(
            admin.get_topic_inactive_topic_policies_applied(&gate.topic),
            admin.get_namespace_inactive_topic_policies(&gate.topic.tenant, &gate.topic.namespace)
        );
        let applied = applied.and_then(|body| parse_inactive_topic_policies(body.as_ref()));
        let namespace = namespace.and_then(|body| parse_inactive_topic_policies(body.as_ref()));
        resolve_applied(&applied, &namespace, settings)
    } else {
        ObserveValue::not_requested("The effective inactive-topic policy was not requested.")
    };
    let observe = build_topic_observations(admin, &gate.topic, &request.observe).await;
    // The topic-scoped backlog-age check reads the never-trusted topic-level
    // field (always indeterminate); replace it with the per-subscription checks.
    let topic_level_age = |kind: AnomalyKind, subscription: &Option<String>| kind == AnomalyKind::BacklogOlderThanThreshold && subscription.is_none();
    let mut anomalies = anomaly::derive_anomalies(&gate.topic.topic, &stats, OLDEST_BACKLOG_THRESHOLD_SECS);
    anomalies.retain(|a| !topic_level_age(a.kind, &a.subscription));
    anomalies.extend(age_anomalies);
    let mut indeterminate = anomaly::derive_indeterminate_checks(&gate.topic.topic, &stats);
    indeterminate.retain(|c| !topic_level_age(c.kind, &c.subscription));
    indeterminate.extend(age_indeterminate);
    ResultEnvelope::ok(
        TopicWorkspaceDto::Observed(Box::new(ObservedWorkspaceDto {
            full_name,
            partitioned: gate.partitioned,
            age_scope: request.age_scope,
            stats,
            partition_count,
            subscription_ages,
            internal,
            inactive_policy,
            anomalies,
            indeterminate,
            observe,
            stats_elapsed_ms,
            observed_at: now.to_rfc3339(),
        })),
        BrokerSource::AdminRest,
    )
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn broker_get_topic_workspace(
    connection_id: String,
    session_id: String,
    tenant: String,
    namespace: String,
    topic: String,
    persistent: bool,
    partitioned: bool,
    request: WorkspaceRequestDto,
) -> Result<ResultEnvelope<TopicWorkspaceDto>, String> {
    // 1a's shared preamble (Ruling F4); building the pooled adapter issues no
    // request, so the not-opened gate below still precedes every broker read.
    let (row, admin) = admin_for_connection(&connection_id)?;
    let gate = WorkspaceGate {
        session_id,
        connection_id: row.id.clone(),
        config_version: row.config_version,
        topic: TopicRef { tenant, namespace, topic, persistent },
        partitioned,
    };
    let registry = TopicSessionRegistry::global();
    if !registry.is_opened(&gate.session_id, &gate.connection_id, gate.config_version, &full_topic_name(&gate.topic)) {
        return Ok(ResultEnvelope::failed(not_opened_error(&full_topic_name(&gate.topic)), BrokerSource::AdminRest));
    }
    let settings = stored_runtime_settings(&row);
    Ok(build_topic_workspace(&admin, registry, &gate, &request, settings.as_ref()).await)
}
```

Register `broker::commands::broker_get_topic_workspace,` in `lib.rs` after `broker_open_topic`. If `workspace.rs` exceeds 400 lines, move `build_topic_workspace`, `policy_verdict` and `WorkspaceGate` into a new `commands/workspace_query.rs` (`mod workspace_query; pub use workspace_query::*;`) — same code, no behaviour change.

- [ ] **Step 4: Run to verify pass**

Run: `cd src-tauri && rtk proxy cargo test --test broker_console_p1_workspace 2>&1 | tail -3 && rtk proxy cargo test --lib broker:: 2>&1 | tail -3`
Expected: `test result: ok. 15 passed` and the lib suite `ok`.

- [ ] **Step 5: Commit**

```bash
git add src-tauri/src/broker/commands/workspace.rs src-tauri/src/broker/commands/workspace_dto.rs \
  src-tauri/src/lib.rs src-tauri/tests/broker_console_p1_workspace.rs
git commit -m "feat(broker): opened-topic workspace query with backlog ages and gone states

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

(Add `src-tauri/src/broker/commands/workspace_query.rs` and `commands/mod.rs` to the `git add` if the split was needed.)

---
### Task 6: Invariant 9 across restart, reconnect, connection switch and an opened topic

**Files:**
- Create: `src-tauri/tests/broker_console_p1_sessions.rs`

**Interfaces:**
- Consumes: `open_topic_with`, `OpenTopicRequest`, `build_topic_workspace`, `WorkspaceGate`, `WorkspaceRequestDto` (Tasks 4–5); `build_topic_summaries` (1a); `TopicSessionRegistry` (Task 3); test support (`console_route`, `v6b_settings`, `topic`, `loading_targets`, `assert_non_loading`).
- Produces: no product API. This is the spec §11 "restored tabs" and "opened topic" Rust coverage.

- [ ] **Step 1: Write the tests**

Create `src-tauri/tests/broker_console_p1_sessions.rs`:

```rust
//! Spec §11, Invariant 9 — restored tabs and an opened topic. Tabs restored
//! after an app restart, a reconnect or a connection switch issue no topic
//! read until activated; activation goes through the §4.2 rule; after it the
//! workspace reads (and its refresh ticks) touch that topic only, and they
//! stop when the tab closes. Every other topic gets only non-loading reads.
mod support;

use penguin_lib::broker::adapters::pulsar::admin_rest::PulsarAdminRest;
use penguin_lib::broker::commands::{
    build_topic_summaries, build_topic_workspace, open_topic_with, OpenTopicRequest, OpenTopicResultDto,
    TopicWorkspaceDto, WorkspaceGate, WorkspaceRequestDto,
};
use penguin_lib::broker::topic_session::TopicSessionRegistry;
use support::console_fixture::{assert_non_loading, console_route, loading_targets, topic, v6b_settings};
use support::recording_broker::RecordingBroker;

fn request() -> WorkspaceRequestDto {
    serde_json::from_value(serde_json::json!({"ageScope": "measured", "internalStats": true, "inactivePolicy": true})).unwrap()
}

fn gate(session: &str, connection: &str, name: &str) -> WorkspaceGate {
    WorkspaceGate { session_id: session.into(), connection_id: connection.into(), config_version: 1, topic: topic(name), partitioned: false }
}

async fn refresh(admin: &PulsarAdminRest, registry: &TopicSessionRegistry, gate: &WorkspaceGate) -> Option<TopicWorkspaceDto> {
    build_topic_workspace(admin, registry, gate, &request(), Some(&v6b_settings())).await.data
}

async fn activate(admin: &PulsarAdminRest, registry: &TopicSessionRegistry, session: &str, name: &str) -> OpenTopicResultDto {
    let request = OpenTopicRequest { session_id: session.into(), connection_id: "c1".into(), config_version: 1, topic: topic(name), confirmed: false };
    open_topic_with(admin, registry, &request, Some(&v6b_settings())).await.unwrap()
}

#[tokio::test]
async fn restart_reconnect_and_switch_issue_no_read_for_restored_tabs() {
    let broker = RecordingBroker::canned(console_route(vec![])).await;
    let admin = PulsarAdminRest::new(broker.url.clone(), 2_000, true, None).unwrap();

    // Before: a session where `orders` was opened and read.
    let before_restart = TopicSessionRegistry::new();
    let old_session = before_restart.begin("c1", 1);
    activate(&admin, &before_restart, &old_session, "orders").await;
    assert!(refresh(&admin, &before_restart, &gate(&old_session, "c1", "orders")).await.is_some());

    // App restart: the registry is new; the persisted tab still names the old session.
    let registry = TopicSessionRegistry::new();
    broker.clear();
    assert!(refresh(&admin, &registry, &gate(&old_session, "c1", "orders")).await.is_none());
    assert!(broker.requests().is_empty(), "restart: a restored tab issued {:?}", broker.requests());

    // Reconnect: a new session for the same connection ends the old one.
    let first = registry.begin("c1", 1);
    activate(&admin, &registry, &first, "orders").await;
    let reconnected = registry.begin("c1", 1);
    broker.clear();
    assert!(refresh(&admin, &registry, &gate(&first, "c1", "orders")).await.is_none());
    assert!(refresh(&admin, &registry, &gate(&reconnected, "c1", "orders")).await.is_none());
    assert!(broker.requests().is_empty(), "reconnect: {:?}", broker.requests());

    // Connection switch away and back: still nothing until activated.
    let _other = registry.begin("c2", 1);
    let back = registry.begin("c1", 1);
    broker.clear();
    assert!(refresh(&admin, &registry, &gate(&back, "c1", "orders")).await.is_none());
    assert!(refresh(&admin, &registry, &gate(&back, "c1", "idle")).await.is_none());
    assert!(broker.requests().is_empty(), "switch: {:?}", broker.requests());

    // Activation goes through the §4.2 rule: the idle tab needs the confirm and stays unread.
    broker.clear();
    assert!(matches!(activate(&admin, &registry, &back, "idle").await, OpenTopicResultDto::ConfirmRequired { .. }));
    assert!(refresh(&admin, &registry, &gate(&back, "c1", "idle")).await.is_none());
    assert_non_loading(&broker.requests());

    // The loaded tab opens directly; its refresh ticks read that topic only.
    assert!(matches!(activate(&admin, &registry, &back, "orders").await, OpenTopicResultDto::Opened { .. }));
    broker.clear();
    for _ in 0..3 {
        assert!(refresh(&admin, &registry, &gate(&back, "c1", "orders")).await.is_some());
    }
    let loading = loading_targets(&broker.requests());
    assert!(loading.len() >= 9, "three ticks of stats + internalStats + applied policy");
    assert!(loading.iter().all(|t| t.starts_with("/admin/v2/persistent/public/p1/orders/")), "{loading:#?}");

    // Closing the tab stops it.
    registry.close(&back, "persistent://public/p1/orders");
    broker.clear();
    assert!(refresh(&admin, &registry, &gate(&back, "c1", "orders")).await.is_none());
    assert!(broker.requests().is_empty());
}

#[tokio::test]
async fn with_one_topic_opened_every_other_topic_still_gets_only_non_loading_reads() {
    let broker = RecordingBroker::canned(console_route(vec![])).await;
    let admin = PulsarAdminRest::new(broker.url.clone(), 2_000, true, None).unwrap();
    let registry = TopicSessionRegistry::new();
    let session = registry.begin("c1", 1);
    activate(&admin, &registry, &session, "orders").await;
    broker.clear();
    for _ in 0..3 {
        build_topic_summaries(&admin, "public", "p1", true, Some(&v6b_settings())).await;
        refresh(&admin, &registry, &gate(&session, "c1", "orders")).await.expect("orders refresh");
    }
    let requests = broker.requests();
    let loading = loading_targets(&requests);
    assert!(loading.iter().all(|t| t.starts_with("/admin/v2/persistent/public/p1/orders/")), "{loading:#?}");
    for other in ["idle", "events", "half", "ghost", "no-publishers"] {
        let prefix = format!("/admin/v2/persistent/public/p1/{other}/");
        assert!(!loading.iter().any(|t| t.starts_with(&prefix)), "{other} was loaded");
    }
}
```

- [ ] **Step 2: Run**

Run: `cd src-tauri && rtk proxy cargo test --test broker_console_p1_sessions 2>&1 | tail -4`
Expected: `test result: ok. 2 passed`. (Tasks 3–5 already implemented the gate; a failure here is a gate bug — fix the product code, not the test.)

Prove the tests are not vacuous (review M5): temporarily make `TopicSessionRegistry::opened_partitioned` return `Some(false)` for any live session (replace its body's `session.opened.get(full_name).copied()` with `Some(false)`), re-run the command and see `restart_reconnect_and_switch_issue_no_read_for_restored_tabs` fail with a loading request for a restored tab; restore the original expression by hand and re-run to green. Nothing from the mutation is committed.

- [ ] **Step 3: Commit**

```bash
git add src-tauri/tests/broker_console_p1_sessions.rs
git commit -m "test(broker): Invariant 9 across restart, reconnect, switch and an opened topic

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 7: `broker_create_topic` and the before-create policy read

**Files:**
- Create: `src-tauri/src/broker/commands/create_topic.rs`
- Modify: `src-tauri/src/broker/commands/mod.rs`, `src-tauri/src/lib.rs`
- Create: `src-tauri/tests/broker_console_p1_create.rs`

**Interfaces:**
- Consumes: `BrokerTopicCreator`, `CreateTopicOutcome` (Task 2); `WriteGuard` (`security.rs`); `find_topic_in_lists`, `full_topic_name` (1a/Task 4); `resolve_before_open`, `parse_inactive_topic_policies` (1a); `PARTITIONED_STATS_MAX_PARTITIONS` (`stats.rs`, 256).
- Produces:
  - `#[serde(rename_all = "camelCase", deny_unknown_fields)] pub struct CreateTopicRequestDto { pub tenant: String, pub namespace: String, pub name: String, pub persistent: bool, pub partitions: u32 }`.
  - `pub enum CreateTopicErrorCode { AlreadyExists, ReadOnly, Forbidden, InvalidName, InvalidPartitions, Transport }` (camelCase wire).
  - `pub enum CreateTopicResultDto { Created { full_name: String, partitions: u32 }, Failed { code: CreateTopicErrorCode, message: String } }` (wire tag `outcome`: `"created" | "failed"`, `fullName`).
  - `pub const MAX_CREATE_PARTITIONS: u32 = 256;`; `pub fn validate_topic_name(name: &str) -> Result<(), String>`.
  - `pub async fn create_topic_with(admin: &dyn BrokerAdmin, creator: &dyn BrokerTopicCreator, guard: &WriteGuard, request: &CreateTopicRequestDto) -> CreateTopicResultDto`.
  - `pub async fn create_topic_policy_with(admin: &dyn BrokerAdmin, tenant: &str, namespace: &str, settings: Option<&ObserveValue<BrokerRuntimeSettings>>) -> ObserveValue<EffectiveInactivePolicy>`.
  - Commands: `broker_create_topic(connection_id: String, request: CreateTopicRequestDto) -> Result<ResultEnvelope<CreateTopicResultDto>, String>`; `broker_get_create_topic_policy(connection_id: String, tenant: String, namespace: String) -> Result<ResultEnvelope<ObserveValue<EffectiveInactivePolicy>>, String>`.
  - One-sentence messages (spec §8): alreadyExists `"Already exists"`; readOnly `"This connection is read-only; the topic was not created."`; forbidden `"The broker refused to create this topic (permission denied)."`; transport `"The topic was not created: <broker message>"`; invalidName = the validation message or the broker's 412 reason; invalidPartitions `"Partitions must be between 0 and 256."`.

- [ ] **Step 1: Write the failing tests**

Create `src-tauri/tests/broker_console_p1_create.rs`:

```rust
//! Spec §4.6, §6.2, §8; Invariants 1 and 7. Offline against a recording broker.
mod support;

use penguin_lib::broker::adapters::pulsar::admin_rest::PulsarAdminRest;
use penguin_lib::broker::commands::{
    create_topic_policy_with, create_topic_with, validate_topic_name, CreateTopicErrorCode, CreateTopicRequestDto,
    CreateTopicResultDto,
};
use penguin_lib::broker::observe::ObserveStatus;
use penguin_lib::broker::security::WriteGuard;
use support::console_fixture::{console_route, v6b_settings};
use support::recording_broker::{RecordingBroker, Reply};

fn create(name: &str, partitions: u32) -> CreateTopicRequestDto {
    serde_json::from_value(serde_json::json!({
        "tenant": "public", "namespace": "p1", "name": name, "persistent": true, "partitions": partitions
    }))
    .unwrap()
}

async fn run(broker: &RecordingBroker, read_only: bool, request: &CreateTopicRequestDto) -> CreateTopicResultDto {
    let admin = PulsarAdminRest::new(broker.url.clone(), 2_000, true, None).unwrap();
    create_topic_with(&admin, &admin, &WriteGuard::new(read_only), request).await
}

fn puts(broker: &RecordingBroker) -> Vec<String> {
    broker.requests().into_iter().filter(|r| r.starts_with("PUT ")).collect()
}

fn failed_code(result: &CreateTopicResultDto) -> CreateTopicErrorCode {
    match result {
        CreateTopicResultDto::Failed { code, .. } => *code,
        other => panic!("expected failure, got {other:?}"),
    }
}

#[tokio::test]
async fn a_read_only_connection_creates_nothing_and_sends_nothing() {
    let broker = RecordingBroker::canned(console_route(vec![])).await;
    let result = run(&broker, true, &create("fresh", 0)).await;
    assert_eq!(failed_code(&result), CreateTopicErrorCode::ReadOnly);
    assert!(broker.requests().is_empty(), "Invariant 1 is enforced before any request");
}

#[test]
fn invalid_names_are_rejected_before_any_request() {
    for name in ["", "a/b", "a b", "x-partition-3", "..", ".", "naïve", &"n".repeat(256)] {
        assert!(validate_topic_name(name).is_err(), "{name:?} must be invalid");
    }
    for name in ["orders", "orders.v1", "a=b:c", "my-partition-plan", "x-partition-", "UPPER_lower-1"] {
        assert!(validate_topic_name(name).is_ok(), "{name:?} must be valid");
    }
}

#[tokio::test]
async fn invalid_input_never_reaches_the_broker() {
    let broker = RecordingBroker::canned(console_route(vec![])).await;
    assert_eq!(failed_code(&run(&broker, false, &create("x-partition-3", 0)).await), CreateTopicErrorCode::InvalidName);
    assert_eq!(failed_code(&run(&broker, false, &create("fresh", 257)).await), CreateTopicErrorCode::InvalidPartitions);
    assert!(broker.requests().is_empty());
}

#[tokio::test]
async fn an_existing_name_including_partitioned_metadata_is_already_exists_without_a_put() {
    let broker = RecordingBroker::canned(console_route(vec![])).await;
    for (name, partitions) in [("orders", 0), ("orders", 4), ("events", 0), ("ghost", 2)] {
        let result = run(&broker, false, &create(name, partitions)).await;
        assert_eq!(failed_code(&result), CreateTopicErrorCode::AlreadyExists, "{name}");
        if let CreateTopicResultDto::Failed { message, .. } = result { assert_eq!(message, "Already exists"); }
    }
    assert!(puts(&broker).is_empty());
}

#[tokio::test]
async fn success_sends_exactly_one_put_of_the_right_shape() {
    let broker = RecordingBroker::canned(console_route(vec![
        ("PUT /admin/v2/persistent/public/p1/fresh", Reply::empty(204)),
        ("PUT /admin/v2/persistent/public/p1/fresh4/partitions", Reply::empty(204)),
    ]))
    .await;
    assert_eq!(
        run(&broker, false, &create("fresh", 0)).await,
        CreateTopicResultDto::Created { full_name: "persistent://public/p1/fresh".into(), partitions: 0 }
    );
    assert!(matches!(run(&broker, false, &create("fresh4", 4)).await, CreateTopicResultDto::Created { partitions: 4, .. }));
    assert_eq!(puts(&broker), ["PUT /admin/v2/persistent/public/p1/fresh", "PUT /admin/v2/persistent/public/p1/fresh4/partitions"]);
}

#[tokio::test]
async fn a_409_race_is_already_exists_with_exactly_one_put() {
    let broker = RecordingBroker::canned(console_route(vec![(
        "PUT /admin/v2/persistent/public/p1/racy",
        Reply::json(409, r#"{"reason":"This topic already exists"}"#),
    )]))
    .await;
    assert_eq!(failed_code(&run(&broker, false, &create("racy", 0)).await), CreateTopicErrorCode::AlreadyExists);
    assert_eq!(puts(&broker).len(), 1, "never retried");
}

#[tokio::test]
async fn broker_statuses_map_to_one_named_code_each() {
    for (status, body, code) in [
        (412, r#"{"reason":"Invalid topic name"}"#, CreateTopicErrorCode::InvalidName),
        (403, r#"{"reason":"no"}"#, CreateTopicErrorCode::Forbidden),
        (401, r#"{"reason":"no"}"#, CreateTopicErrorCode::Forbidden),
        (500, r#"{"reason":"boom"}"#, CreateTopicErrorCode::Transport),
    ] {
        let broker = RecordingBroker::canned(console_route(vec![("PUT /admin/v2/persistent/public/p1/mapped", Reply::json(status, body))])).await;
        assert_eq!(failed_code(&run(&broker, false, &create("mapped", 0)).await), code, "{status}");
        assert_eq!(puts(&broker).len(), 1, "{status}: exactly one PUT");
    }
}

#[tokio::test]
async fn the_create_dialog_policy_uses_only_non_loading_reads() {
    let broker = RecordingBroker::canned(console_route(vec![])).await;
    let admin = PulsarAdminRest::new(broker.url.clone(), 2_000, true, None).unwrap();
    let policy = create_topic_policy_with(&admin, "public", "p1", Some(&v6b_settings())).await;
    assert_eq!(policy.status, ObserveStatus::Known);
    assert!(policy.value.unwrap().deletes);
    assert_eq!(broker.requests(), ["GET /admin/v2/namespaces/public/p1/inactiveTopicPolicies"]);
}
```

Run: `cd src-tauri && rtk proxy cargo test --test broker_console_p1_create 2>&1 | tail -6`
Expected: compile error `cannot find function 'create_topic_with'`.

- [ ] **Step 2: Implement**

Create `src-tauri/src/broker/commands/create_topic.rs`:

```rust
//! Create Topic (spec §4.6, §6.2, §8; §7 supersedes B-07 for create only).
//! Order: write guard (Invariant 1, before any request) → name and
//! partition validation → existence from the topic lists (the partitioned
//! list is authoritative, so metadata left by GC counts as existing) → one
//! PUT, never retried. The app never adds a subscription or changes a policy
//! to keep a created topic alive; the dialog shows the consequence instead.

use super::{admin_for_row, find_topic_in_lists, full_topic_name, load_row, resolve_secret, stored_runtime_settings};
use crate::broker::envelope::{BrokerError, BrokerErrorCode, BrokerSource, ResultEnvelope};
use crate::broker::inactive_policy::{parse_inactive_topic_policies, resolve_before_open, EffectiveInactivePolicy};
use crate::broker::observe::ObserveValue;
use crate::broker::ports::{BrokerAdmin, BrokerTopicCreator, CreateTopicOutcome, TopicRef};
use crate::broker::runtime_settings::BrokerRuntimeSettings;
use crate::broker::security::WriteGuard;
use serde::{Deserialize, Serialize};

/// The workspace reads at most 256 partitions (`PARTITIONED_STATS_MAX_PARTITIONS`);
/// a larger topic could be created but never opened.
pub const MAX_CREATE_PARTITIONS: u32 = crate::broker::stats::PARTITIONED_STATS_MAX_PARTITIONS as u32;
const MAX_NAME_LENGTH: usize = 255;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateTopicRequestDto {
    pub tenant: String,
    pub namespace: String,
    pub name: String,
    pub persistent: bool,
    pub partitions: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum CreateTopicErrorCode {
    AlreadyExists,
    ReadOnly,
    Forbidden,
    InvalidName,
    InvalidPartitions,
    Transport,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "outcome", rename_all = "camelCase")]
pub enum CreateTopicResultDto {
    Created {
        #[serde(rename = "fullName")]
        full_name: String,
        partitions: u32,
    },
    Failed {
        code: CreateTopicErrorCode,
        message: String,
    },
}

fn failed(code: CreateTopicErrorCode, message: impl Into<String>) -> CreateTopicResultDto {
    CreateTopicResultDto::Failed { code, message: message.into() }
}

/// Pulsar's naming character set for tenants and namespaces (`[-=:.\w]`,
/// ASCII), applied to the topic name so it is always one safe path segment;
/// plus the spec's `-partition-N` rule.
pub fn validate_topic_name(name: &str) -> Result<(), String> {
    if name.is_empty() {
        return Err("Enter a topic name.".to_string());
    }
    if name.len() > MAX_NAME_LENGTH {
        return Err(format!("Topic names are at most {MAX_NAME_LENGTH} characters."));
    }
    if name == "." || name == ".." {
        return Err("A topic name cannot be . or ..".to_string());
    }
    if !name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '=' | ':')) {
        return Err("Use letters, digits, - _ . = : only.".to_string());
    }
    if let Some((_, digits)) = name.rsplit_once("-partition-") {
        if !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()) {
            return Err("A topic name must not end in -partition-N.".to_string());
        }
    }
    Ok(())
}

fn broker_failure(error: &BrokerError) -> CreateTopicResultDto {
    match error.code {
        BrokerErrorCode::AuthenticationFailed | BrokerErrorCode::Forbidden => failed(
            CreateTopicErrorCode::Forbidden,
            "The broker refused to create this topic (permission denied).",
        ),
        _ => failed(CreateTopicErrorCode::Transport, format!("The topic was not created: {}", error.message)),
    }
}

pub async fn create_topic_with(
    admin: &dyn BrokerAdmin,
    creator: &dyn BrokerTopicCreator,
    guard: &WriteGuard,
    request: &CreateTopicRequestDto,
) -> CreateTopicResultDto {
    let Ok(permit) = guard.authorize("broker.topic.create") else {
        return failed(CreateTopicErrorCode::ReadOnly, "This connection is read-only; the topic was not created.");
    };
    if let Err(message) = validate_topic_name(&request.name) {
        return failed(CreateTopicErrorCode::InvalidName, message);
    }
    if request.partitions > MAX_CREATE_PARTITIONS {
        return failed(
            CreateTopicErrorCode::InvalidPartitions,
            format!("Partitions must be between 0 and {MAX_CREATE_PARTITIONS}."),
        );
    }
    let topic = TopicRef {
        tenant: request.tenant.clone(),
        namespace: request.namespace.clone(),
        topic: request.name.clone(),
        persistent: request.persistent,
    };
    match find_topic_in_lists(admin, &topic).await {
        Ok(existence) if existence.exists => return failed(CreateTopicErrorCode::AlreadyExists, "Already exists"),
        Ok(_) => {}
        Err(error) => return broker_failure(&error),
    }
    match creator.create_topic(&permit, &topic, request.partitions).await {
        Ok(CreateTopicOutcome::Created) => CreateTopicResultDto::Created {
            full_name: full_topic_name(&topic),
            partitions: request.partitions,
        },
        Ok(CreateTopicOutcome::AlreadyExists { .. }) => failed(CreateTopicErrorCode::AlreadyExists, "Already exists"),
        Ok(CreateTopicOutcome::InvalidName { reason }) => failed(CreateTopicErrorCode::InvalidName, reason),
        Err(error) => broker_failure(&error),
    }
}

pub async fn create_topic_policy_with(
    admin: &dyn BrokerAdmin,
    tenant: &str,
    namespace: &str,
    settings: Option<&ObserveValue<BrokerRuntimeSettings>>,
) -> ObserveValue<EffectiveInactivePolicy> {
    let namespace_policy = admin
        .get_namespace_inactive_topic_policies(tenant, namespace)
        .await
        .and_then(|body| parse_inactive_topic_policies(body.as_ref()));
    resolve_before_open(&namespace_policy, settings)
}

#[tauri::command]
pub async fn broker_create_topic(
    connection_id: String,
    request: CreateTopicRequestDto,
) -> Result<ResultEnvelope<CreateTopicResultDto>, String> {
    let row = load_row(&connection_id)?;
    let guard = WriteGuard::new(row.read_only);
    if row.read_only {
        return Ok(ResultEnvelope::ok(
            failed(CreateTopicErrorCode::ReadOnly, "This connection is read-only; the topic was not created."),
            BrokerSource::AdminRest,
        ));
    }
    let token = resolve_secret(row.secret_handle_id.as_deref())?;
    let admin = admin_for_row(&row, token).map_err(|e| e.message)?;
    Ok(ResultEnvelope::ok(create_topic_with(&admin, &admin, &guard, &request).await, BrokerSource::AdminRest))
}

#[tauri::command]
pub async fn broker_get_create_topic_policy(
    connection_id: String,
    tenant: String,
    namespace: String,
) -> Result<ResultEnvelope<ObserveValue<EffectiveInactivePolicy>>, String> {
    let row = load_row(&connection_id)?;
    let token = resolve_secret(row.secret_handle_id.as_deref())?;
    let admin = admin_for_row(&row, token).map_err(|e| e.message)?;
    let settings = stored_runtime_settings(&row);
    Ok(ResultEnvelope::ok(
        create_topic_policy_with(&admin, &tenant, &namespace, settings.as_ref()).await,
        BrokerSource::AdminRest,
    ))
}
```

Add `mod create_topic; pub use create_topic::*;` to `commands/mod.rs`, and register in `lib.rs` after `broker_get_topic_workspace`:

```rust
            broker::commands::broker_create_topic,
            broker::commands::broker_get_create_topic_policy,
```

- [ ] **Step 3: Run to verify pass**

Run: `cd src-tauri && rtk proxy cargo test --test broker_console_p1_create 2>&1 | tail -3`
Expected: `test result: ok. 8 passed`.

- [ ] **Step 4: Commit**

```bash
git add src-tauri/src/broker/commands/create_topic.rs src-tauri/src/broker/commands/mod.rs src-tauri/src/lib.rs \
  src-tauri/tests/broker_console_p1_create.rs
git commit -m "feat(broker): create topic behind the write guard, list existence check and one PUT

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 8: TypeScript contracts for open, workspace and create, pinned by Rust golden files

**Files:**
- Modify: `src-tauri/src/broker/commands/workspace_dto.rs` (golden test module), `src-tauri/src/broker/commands/create_topic.rs` (golden test module)
- Create (generated, reviewed, committed): `src-tauri/tests/fixtures/broker/console-p1/open-topic-confirm.wire.json`, `topic-workspace.wire.json`, `create-topic-results.wire.json`
- Modify: `packages/broker-contracts/src/console.ts`, `tests/broker-console-contracts.test.mjs`

**Interfaces:**
- Consumes: Tasks 4, 5, 7 DTOs; `parseObserveValue` (`observe.ts`); `parseEffectiveInactivePolicy`, `contract*` helpers (1a).
- Produces (TS):
  - `type AgeScope = "measured" | "notMeasured"`.
  - `type OpenTopicResult = { state: "opened" | "confirmRequired"; fullName: string; loadState: TopicLoadState; policy: ObserveValue<EffectiveInactivePolicy>; partitioned: boolean; partitionsListed: number } | { state: "notFound"; fullName: string }`; `parseOpenTopicResult(input: unknown): OpenTopicResult`.
  - `type SubscriptionBacklogAge = { state: "measured"; ageMs: number; earliestPublishMs: number } | { state: "noBacklog" } | { state: "notMeasured" } | { state: "clockSkew"; earliestPublishMs: number } | { state: "unknown" }`.
  - `interface ObservedTopicWorkspace { state: "observed"; fullName: string; partitioned: boolean; ageScope: AgeScope; stats: TopicStats; partitionCount: number | null; subscriptionAges: { subscription: string; age: SubscriptionBacklogAge }[]; internal: ObserveValue<InternalStats>; inactivePolicy: ObserveValue<EffectiveInactivePolicy>; anomalies: Anomaly[]; indeterminate: IndeterminateCheck[]; observe: TopicObserveDto; statsElapsedMs: number; observedAt: string }`; `type TopicWorkspace = ObservedTopicWorkspace | { state: "gone" | "partitionsDeleted"; fullName: string; deletedByInactivePolicy: boolean | null }`; `parseTopicWorkspace(input: unknown): TopicWorkspace`.
  - `interface WorkspaceRequest { ageScope: AgeScope; internalStats: boolean; inactivePolicy: boolean; observe: TopicObserveRequestDto }`.
  - `interface CreateTopicRequest { tenant: string; namespace: string; name: string; persistent: boolean; partitions: number }`; `type CreateTopicErrorCode = "alreadyExists" | "readOnly" | "forbidden" | "invalidName" | "invalidPartitions" | "transport"`; `type CreateTopicResult = { outcome: "created"; fullName: string; partitions: number } | { outcome: "failed"; code: CreateTopicErrorCode; message: string }`; `parseCreateTopicResult(input: unknown): CreateTopicResult`.

- [ ] **Step 1: Write the golden tests**

Append to `workspace_dto.rs`:

```rust
#[cfg(test)]
mod golden {
    use super::*;
    use crate::broker::inactive_policy::InactivePolicySource;
    use crate::broker::observe::ObserveFreshness;
    use crate::broker::runtime_settings::InactiveTopicDeleteMode;

    const AT: &str = "2026-10-16T08:00:00+00:00";

    fn policy() -> ObserveValue<EffectiveInactivePolicy> {
        ObserveValue::known(
            EffectiveInactivePolicy {
                deletes: true,
                mode: Some(InactiveTopicDeleteMode::DeleteWhenNoSubscriptions),
                max_inactive_seconds: Some(60),
                check_frequency_seconds: Some(60),
                source: InactivePolicySource::Broker,
                partitioned_metadata_deleted: Some(false),
                // Ruling F5: local Pulsar 4.2.4 reports topicLevelPoliciesEnabled=true.
                topic_policy_may_differ: true,
            },
            ObserveFreshness::Live,
            AT,
        )
    }

    fn assert_golden(name: &str, actual: serde_json::Value) {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/broker/console-p1").join(name);
        if std::env::var_os("PENGUIN_UPDATE_GOLDEN").is_some() {
            std::fs::write(&path, serde_json::to_string_pretty(&actual).unwrap() + "\n").unwrap();
        }
        let expected: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(&path).unwrap_or_else(|_| panic!("missing golden {name}; run with PENGUIN_UPDATE_GOLDEN=1")),
        )
        .unwrap();
        assert_eq!(actual, expected, "golden {name}");
    }

    #[test]
    fn open_result_golden_file() {
        let confirm = OpenTopicResultDto::ConfirmRequired {
            full_name: "persistent://public/p1/idle".into(),
            load_state: TopicLoadState::Idle,
            policy: policy(),
            partitioned: false,
            partitions_listed: 0,
        };
        assert_golden("open-topic-confirm.wire.json", serde_json::to_value(confirm).unwrap());
    }

    #[test]
    fn workspace_golden_file() {
        let stats_raw: serde_json::Value = serde_json::from_str(include_str!("../../../tests/fixtures/broker/topic-stats.json")).unwrap();
        let internal_raw: serde_json::Value = serde_json::from_str(include_str!("../../../tests/fixtures/broker/topic-internal-stats.json")).unwrap();
        let stats = crate::broker::stats::parse_topic_stats(&stats_raw).unwrap();
        let dto = TopicWorkspaceDto::Observed(Box::new(ObservedWorkspaceDto {
            full_name: "persistent://public/default/fpms_topup".into(),
            partitioned: false,
            age_scope: AgeScope::Measured,
            anomalies: crate::broker::anomaly::derive_anomalies("fpms_topup", &stats, 3600),
            indeterminate: crate::broker::anomaly::derive_indeterminate_checks("fpms_topup", &stats),
            stats,
            partition_count: None,
            subscription_ages: vec![
                SubscriptionAgeDto { subscription: "a".into(), age: SubscriptionBacklogAge::Measured { age_ms: 86_305, earliest_publish_ms: 1_792_160_213_695 } },
                SubscriptionAgeDto { subscription: "b".into(), age: SubscriptionBacklogAge::ClockSkew { earliest_publish_ms: 1_792_160_400_000 } },
            ],
            internal: ObserveValue::known(crate::broker::internal_stats::parse_internal_stats(&internal_raw).unwrap(), ObserveFreshness::Live, AT),
            inactive_policy: policy(),
            observe: TopicObserveDto::not_requested(),
            stats_elapsed_ms: 12,
            observed_at: AT.into(),
        }));
        assert_golden("topic-workspace.wire.json", serde_json::to_value(dto).unwrap());
    }
}
```

Append to `create_topic.rs`:

```rust
#[cfg(test)]
mod golden {
    use super::*;

    #[test]
    fn create_results_golden_file() {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/broker/console-p1/create-topic-results.wire.json");
        let actual = serde_json::to_value(vec![
            CreateTopicResultDto::Created { full_name: "persistent://public/p1/fresh".into(), partitions: 4 },
            failed(CreateTopicErrorCode::AlreadyExists, "Already exists"),
            failed(CreateTopicErrorCode::InvalidPartitions, "Partitions must be between 0 and 256."),
        ])
        .unwrap();
        if std::env::var_os("PENGUIN_UPDATE_GOLDEN").is_some() {
            std::fs::write(&path, serde_json::to_string_pretty(&actual).unwrap() + "\n").unwrap();
        }
        let expected: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&path).expect("golden; run with PENGUIN_UPDATE_GOLDEN=1")).unwrap();
        assert_eq!(actual, expected);
    }
}
```

Run: `cd src-tauri && rtk proxy cargo test --lib -- golden 2>&1 | tail -5` → FAIL (missing goldens).
Run: `cd src-tauri && PENGUIN_UPDATE_GOLDEN=1 rtk proxy cargo test --lib -- golden 2>&1 | tail -3 && rtk proxy cargo test --lib -- golden 2>&1 | tail -3` → both `ok`.

Review the generated files: `open-topic-confirm.wire.json` has `"state": "confirmRequired"`, `"loadState": "idle"`, `policy.status "known"`, `policy.value.topicPolicyMayDiffer == true`; `topic-workspace.wire.json` has `"state": "observed"`, `"ageScope": "measured"`, `subscriptionAges[1].age == {"state":"clockSkew","earliestPublishMs":1792160400000}`, `stats.statsRequestScope.earliestTimeInBacklog == true`; `create-topic-results.wire.json` has `"outcome": "created"` then two `"outcome": "failed"` entries with codes `alreadyExists`, `invalidPartitions`.

- [ ] **Step 2: Write the failing TS tests**

Append to `tests/broker-console-contracts.test.mjs` (extend the import with `parseOpenTopicResult, parseTopicWorkspace, parseCreateTopicResult`):

```js
test("open results parse, including the policy observation", () => {
  const confirm = golden("open-topic-confirm.wire.json");
  assert.deepEqual(parseOpenTopicResult(confirm), confirm);
  assert.deepEqual(parseOpenTopicResult({ state: "notFound", fullName: "persistent://public/p1/x" }).state, "notFound");
  assert.throws(() => parseOpenTopicResult({ ...confirm, read: true }), /unknown field: read/);
  assert.throws(() => parseOpenTopicResult({ ...confirm, loadState: "warm" }), /loadState/);
  const badPolicy = structuredClone(confirm);
  badPolicy.policy.value.ttl = 1;
  assert.throws(() => parseOpenTopicResult(badPolicy), /unknown field: ttl/);
});

test("workspace snapshots parse; clock skew is a state, never a number", () => {
  const observed = golden("topic-workspace.wire.json");
  assert.deepEqual(parseTopicWorkspace(observed), observed);
  const negative = structuredClone(observed);
  negative.subscriptionAges[1].age = { state: "measured", ageMs: -2000, earliestPublishMs: 1 };
  assert.throws(() => parseTopicWorkspace(negative), /ageMs/);
  assert.throws(() => parseTopicWorkspace({ ...observed, extra: 1 }), /unknown field: extra/);
  const gone = { state: "gone", fullName: "persistent://public/p1/orders", deletedByInactivePolicy: true };
  assert.deepEqual(parseTopicWorkspace(gone), gone);
  assert.deepEqual(parseTopicWorkspace({ ...gone, state: "partitionsDeleted", deletedByInactivePolicy: null }).deletedByInactivePolicy, null);
});

test("create results parse with exactly the spec's codes", () => {
  const results = golden("create-topic-results.wire.json");
  for (const result of results) assert.deepEqual(parseCreateTopicResult(result), result);
  assert.throws(() => parseCreateTopicResult({ outcome: "failed", code: "retrying", message: "x" }), /code/);
  assert.throws(() => parseCreateTopicResult({ outcome: "created", fullName: "persistent://a/b/c", partitions: -1 }), /partitions/);
});
```

Run: `pnpm -F @penguin/broker-contracts build && node --test tests/broker-console-contracts.test.mjs`
Expected: FAIL — `parseOpenTopicResult is not a function`.

- [ ] **Step 3: Implement the TS contracts**

Append to `packages/broker-contracts/src/console.ts` (add imports at the top: `import { parseObserveValue, type ObserveValue } from "./observe.js"; import type { Anomaly, IndeterminateCheck } from "./anomaly.js"; import type { InternalStats, TopicObserveDto, TopicObserveRequestDto, TopicStats } from "./topic-detail.js";`):

```ts
export type AgeScope = "measured" | "notMeasured";

export type OpenTopicResult =
  | {
      state: "opened" | "confirmRequired";
      fullName: string;
      loadState: TopicLoadState;
      policy: ObserveValue<EffectiveInactivePolicy>;
      partitioned: boolean;
      partitionsListed: number;
    }
  | { state: "notFound"; fullName: string };

function parsePolicyObservation(value: unknown, context: string): void {
  const observation = parseObserveValue<EffectiveInactivePolicy>(value);
  if (observation.status === "known") parseEffectiveInactivePolicy(observation.value);
  else if (typeof (observation as { reason?: unknown }).reason !== "string") fail(`${context} must explain why it is unavailable`);
}

export function parseOpenTopicResult(input: unknown): OpenTopicResult {
  const state = (input as { state?: unknown } | null)?.state;
  if (state === "notFound") {
    const o = contractRecord(input, "open result", ["state", "fullName"]);
    contractText(o.fullName, "fullName");
    return input as OpenTopicResult;
  }
  contractOneOf(state, ["opened", "confirmRequired"] as const, "state");
  const o = contractRecord(input, "open result", ["state", "fullName", "loadState", "policy", "partitioned", "partitionsListed"]);
  contractText(o.fullName, "fullName");
  contractOneOf(o.loadState, LOAD_STATES, "loadState");
  parsePolicyObservation(o.policy, "policy");
  BOOL(o.partitioned, "partitioned");
  COUNT(o.partitionsListed, "partitionsListed");
  return input as OpenTopicResult;
}

export type SubscriptionBacklogAge =
  | { state: "measured"; ageMs: number; earliestPublishMs: number }
  | { state: "noBacklog" }
  | { state: "notMeasured" }
  | { state: "clockSkew"; earliestPublishMs: number }
  | { state: "unknown" };

function parseBacklogAge(value: unknown, context: string): void {
  const state = (value as { state?: unknown } | null)?.state;
  if (state === "measured") {
    const o = contractRecord(value, context, ["state", "ageMs", "earliestPublishMs"]);
    COUNT(o.ageMs, `${context}.ageMs`);
    COUNT(o.earliestPublishMs, `${context}.earliestPublishMs`);
  } else if (state === "clockSkew") {
    const o = contractRecord(value, context, ["state", "earliestPublishMs"]);
    COUNT(o.earliestPublishMs, `${context}.earliestPublishMs`);
  } else if (state === "noBacklog" || state === "notMeasured" || state === "unknown") {
    contractRecord(value, context, ["state"]);
  } else {
    fail(`${context}.state is invalid`);
  }
}

export interface ObservedTopicWorkspace {
  state: "observed";
  fullName: string;
  partitioned: boolean;
  ageScope: AgeScope;
  stats: TopicStats;
  partitionCount: number | null;
  subscriptionAges: { subscription: string; age: SubscriptionBacklogAge }[];
  internal: ObserveValue<InternalStats>;
  inactivePolicy: ObserveValue<EffectiveInactivePolicy>;
  anomalies: Anomaly[];
  indeterminate: IndeterminateCheck[];
  observe: TopicObserveDto;
  statsElapsedMs: number;
  observedAt: string;
}

export type TopicWorkspace =
  | ObservedTopicWorkspace
  | { state: "gone" | "partitionsDeleted"; fullName: string; deletedByInactivePolicy: boolean | null };

export interface WorkspaceRequest {
  ageScope: AgeScope;
  internalStats: boolean;
  inactivePolicy: boolean;
  observe: TopicObserveRequestDto;
}

export function parseTopicWorkspace(input: unknown): TopicWorkspace {
  const state = (input as { state?: unknown } | null)?.state;
  if (state === "gone" || state === "partitionsDeleted") {
    const o = contractRecord(input, "workspace", ["state", "fullName", "deletedByInactivePolicy"]);
    contractText(o.fullName, "fullName");
    contractNullableBool(o.deletedByInactivePolicy, "deletedByInactivePolicy");
    return input as TopicWorkspace;
  }
  contractOneOf(state, ["observed"] as const, "state");
  const o = contractRecord(input, "workspace", [
    "state", "fullName", "partitioned", "ageScope", "stats", "partitionCount", "subscriptionAges", "internal",
    "inactivePolicy", "anomalies", "indeterminate", "observe", "statsElapsedMs", "observedAt",
  ]);
  contractText(o.fullName, "fullName");
  BOOL(o.partitioned, "partitioned");
  contractOneOf(o.ageScope, ["measured", "notMeasured"] as const, "ageScope");
  const stats = o.stats as { subscriptions?: unknown; statsRequestScope?: unknown } | null;
  if (typeof stats !== "object" || stats === null || !Array.isArray(stats.subscriptions) || typeof stats.statsRequestScope !== "object") {
    fail("stats must carry subscriptions and statsRequestScope");
  }
  contractNullableCount(o.partitionCount, "partitionCount");
  if (!Array.isArray(o.subscriptionAges)) fail("subscriptionAges must be an array");
  (o.subscriptionAges as unknown[]).forEach((entry, index) => {
    const row = contractRecord(entry, `subscriptionAges[${index}]`, ["subscription", "age"]);
    contractText(row.subscription, `subscriptionAges[${index}].subscription`);
    parseBacklogAge(row.age, `subscriptionAges[${index}].age`);
  });
  parseObserveValue(o.internal);
  parsePolicyObservation(o.inactivePolicy, "inactivePolicy");
  if (!Array.isArray(o.anomalies) || !Array.isArray(o.indeterminate)) fail("anomalies and indeterminate must be arrays");
  if (typeof o.observe !== "object" || o.observe === null) fail("observe must be an object");
  COUNT(o.statsElapsedMs, "statsElapsedMs");
  contractText(o.observedAt, "observedAt");
  return input as TopicWorkspace;
}

export interface CreateTopicRequest {
  tenant: string;
  namespace: string;
  name: string;
  persistent: boolean;
  partitions: number;
}

export type CreateTopicErrorCode = "alreadyExists" | "readOnly" | "forbidden" | "invalidName" | "invalidPartitions" | "transport";

export type CreateTopicResult =
  | { outcome: "created"; fullName: string; partitions: number }
  | { outcome: "failed"; code: CreateTopicErrorCode; message: string };

export function parseCreateTopicResult(input: unknown): CreateTopicResult {
  const outcome = (input as { outcome?: unknown } | null)?.outcome;
  if (outcome === "created") {
    const o = contractRecord(input, "create result", ["outcome", "fullName", "partitions"]);
    contractText(o.fullName, "fullName");
    COUNT(o.partitions, "partitions");
  } else {
    contractOneOf(outcome, ["failed"] as const, "outcome");
    const o = contractRecord(input, "create result", ["outcome", "code", "message"]);
    contractOneOf(o.code, ["alreadyExists", "readOnly", "forbidden", "invalidName", "invalidPartitions", "transport"] as const, "code");
    contractText(o.message, "message");
  }
  return input as CreateTopicResult;
}
```

- [ ] **Step 4: Run to verify pass**

Run: `pnpm -F @penguin/broker-contracts build && node --test tests/broker-console-contracts.test.mjs`
Expected: `# pass 11`, `# fail 0`.

- [ ] **Step 5: Commit**

```bash
git add src-tauri/src/broker/commands/workspace_dto.rs src-tauri/src/broker/commands/create_topic.rs \
  src-tauri/tests/fixtures/broker/console-p1/open-topic-confirm.wire.json \
  src-tauri/tests/fixtures/broker/console-p1/topic-workspace.wire.json \
  src-tauri/tests/fixtures/broker/console-p1/create-topic-results.wire.json \
  packages/broker-contracts/src/console.ts tests/broker-console-contracts.test.mjs
git commit -m "feat(broker-contracts): strict open, workspace and create contracts pinned by Rust goldens

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 9: Live Pulsar 4.2.4 tests in run-scoped scratch namespaces

**Files:**
- Create: `src-tauri/tests/support/scratch.rs`; Modify: `src-tauri/tests/support/mod.rs`
- Create: `src-tauri/tests/broker_console_p1_live.rs`

**Interfaces:**
- Consumes: everything above; `RecordingBroker::proxy` (1a Task 7); `settings_observation` (1a Task 3); vendored `pulsar` crate (already a dependency; used only in tests here, as in `broker_console_p0.rs`).
- Produces (test support): `pub struct Scratch` with `Scratch::new(tag: &str).await` (namespace `public/penguin-p1-rs-<tag>-<pid>-<ms>`), `.tenant() -> &str` (`"public"`), `.namespace() -> String` (the part after `public/`), `.path(name) -> Result<String, String>`, `.topic_uri(name) -> String`, `.put(url) -> Result<u16, String>`, `.put_json(url, body: &str) -> Result<u16, String>`, `.cleanup().await -> Result<(), String>`; `pub fn scratch_guard(ns: &str, url: &str) -> Result<(), String>`; `pub async fn with_scratch<F>(tag: &str, body: F)` (panic-safe cleanup, same contract as `broker_console_p0.rs`); `pub fn assert_writes_stay_in(ns: &str, requests: &[String])`.

- [ ] **Step 1: Write the guarded scratch support**

Create `src-tauri/tests/support/scratch.rs` and add `pub mod scratch;` to `tests/support/mod.rs`:

```rust
//! Run-scoped scratch namespace for Phase 1 live tests, guarded exactly like
//! `scratch_guard` in `tests/broker_console_p0.rs`: every Admin URL the test
//! itself sends must be `{ADMIN}/admin/v2/{persistent|non-persistent|namespaces}/{ns}`
//! followed by `/`, `?` or the end, with no dot segment, percent-encoding,
//! backslash, `#`, `;` or control character. Local Pulsar holds real business
//! topics; nothing here may touch them. Cleanup is panic-safe and verified.
use futures::FutureExt;
use std::panic::AssertUnwindSafe;
use std::time::Duration;

pub const ADMIN: &str = "http://localhost:8080";
pub const BROKER: &str = "pulsar://localhost:6650";

pub fn scratch_guard(ns: &str, url: &str) -> Result<(), String> {
    // The namespace itself must be a run-scoped scratch namespace, exactly as
    // the Phase 0 guard's contract: a mis-built Scratch can never target
    // public/default or a business namespace (review M10).
    if !ns.starts_with("public/penguin-p1-rs-") || ns.len() <= "public/penguin-p1-rs-".len() || ns[7..].contains('/') {
        return Err(format!("scratch guard: {ns} is not a run-scoped scratch namespace"));
    }
    if url.chars().any(|c| c.is_control() || c == '\\' || c == '#' || c == ';') {
        return Err(format!("scratch guard: forbidden character in {url:?}"));
    }
    let scoped = ["persistent", "non-persistent", "namespaces"].iter().any(|kind| {
        let prefix = format!("{ADMIN}/admin/v2/{kind}/{ns}");
        url.strip_prefix(&prefix)
            .is_some_and(|rest| rest.is_empty() || rest.starts_with('/') || rest.starts_with('?'))
    });
    if !scoped {
        return Err(format!("scratch guard: {url} is outside {ns}"));
    }
    let path = url.split('?').next().unwrap_or("");
    let segments: Vec<&str> = path.strip_prefix(ADMIN).unwrap_or("").split('/').skip(1).collect();
    if path.contains('%') || segments.iter().any(|s| s.is_empty() || *s == "." || *s == "..") {
        return Err(format!("scratch guard: suspicious path {url}"));
    }
    Ok(())
}

pub struct Scratch {
    pub ns: String,
    http: reqwest::Client,
}

impl Scratch {
    pub async fn new(tag: &str) -> Scratch {
        assert!(tag.chars().all(|c| c.is_ascii_alphanumeric()), "tag must be alphanumeric");
        let ns = format!("public/penguin-p1-rs-{tag}-{}-{}", std::process::id(), chrono::Utc::now().timestamp_millis());
        let http = reqwest::Client::builder().timeout(Duration::from_secs(30)).build().expect("http");
        let scratch = Scratch { ns, http };
        let status = scratch.http.put(scratch.ns_url()).send().await.expect("create namespace").status().as_u16();
        assert_eq!(status, 204, "create scratch namespace");
        scratch
    }
    pub fn tenant(&self) -> &str {
        "public"
    }
    pub fn namespace(&self) -> String {
        self.ns.trim_start_matches("public/").to_string()
    }
    fn ns_url(&self) -> String {
        format!("{ADMIN}/admin/v2/namespaces/{}", self.ns)
    }
    pub fn topic_uri(&self, name: &str) -> String {
        format!("persistent://{}/{name}", self.ns)
    }
    pub fn path(&self, name: &str) -> Result<String, String> {
        if name.is_empty() || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
            return Err(format!("scratch guard: bad topic name {name:?}"));
        }
        Ok(format!("{ADMIN}/admin/v2/persistent/{}/{name}", self.ns))
    }
    pub async fn put(&self, url: String) -> Result<u16, String> {
        scratch_guard(&self.ns, &url)?;
        Ok(self.http.put(&url).send().await.map_err(|e| format!("PUT {url}: {e}"))?.status().as_u16())
    }
    pub async fn put_json(&self, url: String, body: &str) -> Result<u16, String> {
        scratch_guard(&self.ns, &url)?;
        Ok(self
            .http
            .put(&url)
            .header("Content-Type", "application/json")
            .body(body.to_string())
            .send()
            .await
            .map_err(|e| format!("PUT {url}: {e}"))?
            .status()
            .as_u16())
    }
    async fn delete(&self, url: String) -> Result<u16, String> {
        scratch_guard(&self.ns, &url)?;
        Ok(self.http.delete(&url).send().await.map_err(|e| format!("DELETE {url}: {e}"))?.status().as_u16())
    }
    async fn list(&self, url: String) -> Result<Vec<String>, String> {
        scratch_guard(&self.ns, &url)?;
        let names: Vec<String> = self.http.get(&url).send().await.map_err(|e| e.to_string())?.json().await.map_err(|e| e.to_string())?;
        Ok(names.into_iter().map(|n| n.rsplit('/').next().unwrap_or(&n).to_string()).collect())
    }
    async fn listed(&self) -> Result<bool, String> {
        let namespaces: Vec<String> = self
            .http
            .get(format!("{ADMIN}/admin/v2/namespaces/public"))
            .send()
            .await
            .map_err(|e| e.to_string())?
            .json()
            .await
            .map_err(|e| e.to_string())?;
        Ok(namespaces.contains(&self.ns))
    }
    /// Deletes every topic (partitioned parents first), then the empty
    /// namespace (the broker refuses a forced namespace delete), then
    /// verifies it is gone. Up to three passes; never returns early.
    pub async fn cleanup(&self) -> Result<(), String> {
        let mut errors = Vec::new();
        for attempt in 0..3 {
            if attempt > 0 {
                tokio::time::sleep(Duration::from_secs(2)).await;
            }
            for kind in ["persistent", "non-persistent"] {
                let base = format!("{ADMIN}/admin/v2/{kind}/{}", self.ns);
                let parents = self.list(format!("{base}/partitioned")).await.unwrap_or_default();
                for parent in &parents {
                    if let Err(e) = self.delete(format!("{base}/{parent}/partitions?force=true")).await {
                        errors.push(e);
                    }
                }
                for topic in self.list(base.clone()).await.unwrap_or_default() {
                    let child = topic.rsplit_once("-partition-").is_some_and(|(p, d)| parents.iter().any(|x| x == p) && d.bytes().all(|b| b.is_ascii_digit()));
                    if !child {
                        if let Err(e) = self.delete(format!("{base}/{topic}?force=true")).await {
                            errors.push(e);
                        }
                    }
                }
            }
            match self.delete(self.ns_url()).await {
                Ok(status) if status == 204 || status == 404 => {}
                Ok(status) => errors.push(format!("delete namespace: HTTP {status}")),
                Err(e) => errors.push(e),
            }
            if matches!(self.listed().await, Ok(false)) {
                return Ok(());
            }
        }
        Err(format!("{} still listed after cleanup: {errors:?}", self.ns))
    }
}

pub async fn with_scratch<F>(tag: &str, body: F)
where
    F: for<'a> FnOnce(&'a Scratch) -> futures::future::BoxFuture<'a, Result<(), String>>,
{
    let scratch = Scratch::new(tag).await;
    let outcome = AssertUnwindSafe(body(&scratch)).catch_unwind().await;
    let cleanup = scratch.cleanup().await;
    println!("P1-CLEANUP {tag} {} {cleanup:?}", scratch.ns);
    match outcome {
        Err(panic) => std::panic::resume_unwind(panic),
        Ok(Err(error)) => panic!("{tag}: {error}; cleanup: {cleanup:?}"),
        Ok(Ok(())) => cleanup.unwrap_or_else(|e| panic!("{tag} cleanup: {e}")),
    }
}

/// Business-safety audit over a recording proxy log: every non-GET request
/// the product code sent must target the scratch namespace.
pub fn assert_writes_stay_in(ns: &str, requests: &[String]) {
    for request in requests {
        let (method, target) = request.split_once(' ').expect("METHOD target");
        if method != "GET" {
            let inside = ["persistent", "non-persistent"]
                .iter()
                .any(|kind| target.starts_with(&format!("/admin/v2/{kind}/{ns}/")));
            assert!(inside, "write outside the scratch namespace: {request}");
        }
    }
}
```

- [ ] **Step 2: Write the live tests**

Create `src-tauri/tests/broker_console_p1_live.rs`:

```rust
//! Phase 1 live tests on local Pulsar 4.2.4 (container `broker-pulsar-local`,
//! broker `brokerDeleteInactiveTopicsEnabled=true`, mode
//! `delete_when_no_subscriptions`, 60 s). Each test runs in its own scratch
//! namespace; the product adapter goes through a recording proxy so every
//! request it sends is classified and audited.
//!
//! Run: cd src-tauri && rtk proxy cargo test --test broker_console_p1_live -- --ignored --nocapture --test-threads=1
mod support;

use penguin_lib::broker::adapters::pulsar::admin_rest::PulsarAdminRest;
use penguin_lib::broker::backlog_age::SubscriptionBacklogAge;
use penguin_lib::broker::commands::{
    build_topic_summaries, build_topic_workspace, create_topic_policy_with, create_topic_with, find_topic_in_lists,
    list_topic_names, open_topic_with, CreateTopicErrorCode, CreateTopicRequestDto, CreateTopicResultDto, OpenTopicRequest,
    OpenTopicResultDto, TopicWorkspaceDto, WorkspaceGate, WorkspaceRequestDto,
};
use penguin_lib::broker::observe::ObserveStatus;
use penguin_lib::broker::ports::{AgeScope, BrokerAdmin, TopicRef};
use penguin_lib::broker::runtime_settings::settings_observation;
use penguin_lib::broker::security::WriteGuard;
use penguin_lib::broker::topic_session::TopicSessionRegistry;
use penguin_lib::broker::topic_summary::TopicLoadState;
use std::time::{Duration, Instant};
use support::console_fixture::{assert_non_loading, loading_targets};
use support::recording_broker::RecordingBroker;
use support::scratch::{assert_writes_stay_in, with_scratch, Scratch, ADMIN, BROKER};

fn expect(status: u16, wanted: u16, what: &str) -> Result<(), String> {
    (status == wanted).then_some(()).ok_or_else(|| format!("{what}: HTTP {status}, expected {wanted}"))
}

fn topic(s: &Scratch, name: &str) -> TopicRef {
    TopicRef { tenant: s.tenant().into(), namespace: s.namespace(), topic: name.into(), persistent: true }
}

async fn proxy_admin() -> (RecordingBroker, PulsarAdminRest) {
    let proxy = RecordingBroker::proxy(ADMIN).await;
    let admin = PulsarAdminRest::new(proxy.url.clone(), 10_000, true, None).expect("adapter");
    (proxy, admin)
}

fn workspace_request(scope: AgeScope) -> WorkspaceRequestDto {
    serde_json::from_value(serde_json::json!({
        "ageScope": if scope == AgeScope::Measured { "measured" } else { "notMeasured" },
        "internalStats": true,
        "inactivePolicy": true
    }))
    .unwrap()
}

/// Spec §11 "Invariant 9 live (the Phase 0 V6c shape)".
#[tokio::test]
#[ignore]
async fn live_idle_topic_survives_three_gc_cycles_while_tables_refresh() {
    with_scratch("idle", |s| Box::pin(idle_body(s))).await;
}

async fn idle_body(s: &Scratch) -> Result<(), String> {
    expect(s.put(s.path("idleplain")?).await?, 204, "create idleplain")?;
    expect(s.put(format!("{}/unload", s.path("idleplain")?)).await?, 204, "unload idleplain")?;
    expect(s.put_json(format!("{}/partitions", s.path("idleparted")?), "2").await?, 204, "create idleparted")?;
    let (proxy, admin) = proxy_admin().await;
    let namespace = s.namespace();
    let idle_in = |dto: &penguin_lib::broker::topic_summary::TopicSummariesDto, name: &str| {
        dto.rows.iter().find(|r| r.short_name == name).map(|r| r.load_state)
    };
    // The plain subject was loaded by its create until the unload; wait until
    // the next snapshot no longer lists it (≤ one 60 s stats tick + margin).
    let settle = Instant::now();
    loop {
        let dto = build_topic_summaries(&admin, "public", &namespace, true, None).await.data.ok_or("summaries failed")?;
        if idle_in(&dto, "idleplain") == Some(TopicLoadState::Idle) && idle_in(&dto, "idleparted") == Some(TopicLoadState::Idle) {
            break;
        }
        if settle.elapsed() > Duration::from_secs(150) {
            return Err(format!("subjects never became idle: {:?} {:?}", idle_in(&dto, "idleplain"), idle_in(&dto, "idleparted")));
        }
        tokio::time::sleep(Duration::from_secs(10)).await;
    }
    proxy.clear();
    let observed = Instant::now();
    let mut ticks = 0;
    while observed.elapsed() < Duration::from_secs(200) {
        let dto = build_topic_summaries(&admin, "public", &namespace, true, None).await.data.ok_or("summaries failed")?;
        for name in ["idleplain", "idleparted"] {
            match idle_in(&dto, name) {
                Some(TopicLoadState::Idle) => {}
                other => return Err(format!("{name} is {other:?} after {:?}", observed.elapsed())),
            }
        }
        list_topic_names(&admin, "public", &namespace, true).await.map_err(|e| e.message)?;
        let exists = find_topic_in_lists(&admin, &topic(s, "idleplain")).await.map_err(|e| e.message)?;
        if !exists.exists {
            return Err(format!("idleplain was deleted after {:?}", observed.elapsed()));
        }
        ticks += 1;
        tokio::time::sleep(Duration::from_secs(15)).await;
    }
    let requests = proxy.requests();
    println!("P1-EVIDENCE idle {}", serde_json::json!({"ticks": ticks, "requests": requests.len()}));
    assert_non_loading(&requests);
    assert_writes_stay_in(&s.ns, &requests);
    Ok(())
}

/// Spec §11 "create-topic, including the inactive-topic consequence (the Phase 0 V6b shape)".
#[tokio::test]
#[ignore]
async fn live_create_topic_reads_the_policy_and_gc_deletes_an_unsubscribed_topic() {
    with_scratch("create", |s| Box::pin(create_body(s))).await;
}

async fn create_body(s: &Scratch) -> Result<(), String> {
    let (proxy, admin) = proxy_admin().await;
    let namespace = s.namespace();
    let settings = settings_observation(admin.get_broker_runtime_settings().await);
    let policy = create_topic_policy_with(&admin, "public", &namespace, Some(&settings)).await;
    let policy_value = policy.value.clone().ok_or_else(|| format!("policy unreadable: {policy:?}"))?;
    if !policy_value.deletes {
        return Err("the local broker no longer deletes inactive topics; Phase 0 V6b assumptions changed".into());
    }
    let create = |name: &str, partitions: u32| -> CreateTopicRequestDto {
        serde_json::from_value(serde_json::json!({"tenant": "public", "namespace": namespace, "name": name, "persistent": true, "partitions": partitions})).unwrap()
    };
    for (name, partitions) in [("madeplain", 0), ("madeparted", 2)] {
        match create_topic_with(&admin, &admin, &WriteGuard::new(false), &create(name, partitions)).await {
            CreateTopicResultDto::Created { .. } => {}
            other => return Err(format!("create {name}: {other:?}")),
        }
    }
    let registry = TopicSessionRegistry::new();
    let session = registry.begin("live", 1);
    for name in ["madeplain", "madeparted"] {
        let request = OpenTopicRequest { session_id: session.clone(), connection_id: "live".into(), config_version: 1, topic: topic(s, name), confirmed: true };
        match open_topic_with(&admin, &registry, &request, Some(&settings)).await.map_err(|e| e.message)? {
            OpenTopicResultDto::Opened { .. } => {}
            other => return Err(format!("open {name}: {other:?}")),
        }
    }
    let gate = |name: &str, partitioned: bool| WorkspaceGate { session_id: session.clone(), connection_id: "live".into(), config_version: 1, topic: topic(s, name), partitioned };
    let plain = build_topic_workspace(&admin, &registry, &gate("madeplain", false), &workspace_request(AgeScope::Measured), Some(&settings)).await;
    match plain.data {
        Some(TopicWorkspaceDto::Observed(dto)) => {
            if dto.inactive_policy.status != ObserveStatus::Known || !dto.inactive_policy.value.as_ref().is_some_and(|p| p.deletes) {
                return Err(format!("applied policy: {:?}", dto.inactive_policy));
            }
        }
        other => return Err(format!("madeplain workspace: {other:?} {:?}", plain.error)),
    }
    // The workspace's partitioned-stats read loads both partitions (V6c), exposing them to GC.
    let parted = build_topic_workspace(&admin, &registry, &gate("madeparted", true), &workspace_request(AgeScope::Measured), Some(&settings)).await;
    if !matches!(parted.data, Some(TopicWorkspaceDto::Observed(_))) {
        return Err(format!("madeparted workspace: {:?} {:?}", parted.data.is_some(), parted.error));
    }
    let deadline = Instant::now() + Duration::from_secs(200);
    loop {
        let plain_exists = find_topic_in_lists(&admin, &topic(s, "madeplain")).await.map_err(|e| e.message)?.exists;
        let parted_now = find_topic_in_lists(&admin, &topic(s, "madeparted")).await.map_err(|e| e.message)?;
        if !plain_exists && parted_now.partitions_listed == 0 {
            if !(parted_now.exists && parted_now.partitioned) {
                return Err("partitioned metadata must remain after GC (V6b)".into());
            }
            break;
        }
        if Instant::now() > deadline {
            return Err(format!("GC did not delete within 200 s: plain {plain_exists}, partitions {}", parted_now.partitions_listed));
        }
        tokio::time::sleep(Duration::from_secs(10)).await;
    }
    match build_topic_workspace(&admin, &registry, &gate("madeplain", false), &workspace_request(AgeScope::Measured), Some(&settings)).await.data {
        Some(TopicWorkspaceDto::Gone { deleted_by_inactive_policy: Some(true), .. }) => {}
        other => return Err(format!("expected gone by policy: {other:?}")),
    }
    match build_topic_workspace(&admin, &registry, &gate("madeparted", true), &workspace_request(AgeScope::Measured), Some(&settings)).await.data {
        Some(TopicWorkspaceDto::PartitionsDeleted { deleted_by_inactive_policy: Some(true), .. }) => {}
        other => return Err(format!("expected partitions deleted: {other:?}")),
    }
    match create_topic_with(&admin, &admin, &WriteGuard::new(false), &create("madeparted", 2)).await {
        CreateTopicResultDto::Failed { code: CreateTopicErrorCode::AlreadyExists, .. } => {}
        other => return Err(format!("re-create over metadata must be alreadyExists: {other:?}")),
    }
    let requests = proxy.requests();
    assert_writes_stay_in(&s.ns, &requests);
    let loading = loading_targets(&requests);
    let prefix = format!("/admin/v2/persistent/{}/made", s.ns);
    assert!(loading.iter().all(|t| t.starts_with(&prefix)), "{loading:#?}");
    Ok(())
}

/// Spec §11 "the opened-topic workspace query with getEarliestTimeInBacklog=true (the Phase 0 V4b shape)".
#[tokio::test]
#[ignore]
async fn live_workspace_age_scope_matches_v4b() {
    with_scratch("age", |s| Box::pin(age_body(s))).await;
}

async fn age_body(s: &Scratch) -> Result<(), String> {
    expect(s.put(s.path("aged")?).await?, 204, "create aged")?;
    expect(s.put(format!("{}/subscription/backlogged", s.path("aged")?)).await?, 204, "subscription backlogged")?;
    let client = pulsar::Pulsar::builder(BROKER, pulsar::TokioExecutor).build().await.map_err(|e| e.to_string())?;
    let mut producer = client.producer().with_topic(s.topic_uri("aged")).build().await.map_err(|e| e.to_string())?;
    for i in 0..20 {
        producer.send_non_blocking(format!("m{i}").into_bytes()).await.map_err(|e| e.to_string())?.await.map_err(|e| e.to_string())?;
    }
    drop(producer);
    expect(s.put(format!("{}/subscription/caughtup", s.path("aged")?)).await?, 204, "subscription caughtup")?;
    let (proxy, admin) = proxy_admin().await;
    let registry = TopicSessionRegistry::new();
    let session = registry.begin("live", 1);
    let request = OpenTopicRequest { session_id: session.clone(), connection_id: "live".into(), config_version: 1, topic: topic(s, "aged"), confirmed: true };
    open_topic_with(&admin, &registry, &request, None).await.map_err(|e| e.message)?;
    let gate = WorkspaceGate { session_id: session, connection_id: "live".into(), config_version: 1, topic: topic(s, "aged"), partitioned: false };
    let measured = match build_topic_workspace(&admin, &registry, &gate, &workspace_request(AgeScope::Measured), None).await.data {
        Some(TopicWorkspaceDto::Observed(dto)) => dto,
        other => return Err(format!("measured workspace: {other:?}")),
    };
    let age = |dto: &penguin_lib::broker::commands::ObservedWorkspaceDto, name: &str| {
        dto.subscription_ages.iter().find(|a| a.subscription == name).map(|a| a.age)
    };
    match age(&measured, "backlogged") {
        Some(SubscriptionBacklogAge::Measured { age_ms, .. }) if age_ms < 600_000 => {}
        other => return Err(format!("backlogged age: {other:?}")),
    }
    if age(&measured, "caughtup") != Some(SubscriptionBacklogAge::NoBacklog) {
        return Err(format!("caughtup age: {:?}", age(&measured, "caughtup")));
    }
    let not_measured = match build_topic_workspace(&admin, &registry, &gate, &workspace_request(AgeScope::NotMeasured), None).await.data {
        Some(TopicWorkspaceDto::Observed(dto)) => dto,
        other => return Err(format!("no-age workspace: {other:?}")),
    };
    if !not_measured.subscription_ages.iter().all(|a| a.age == SubscriptionBacklogAge::NotMeasured) {
        return Err(format!("no-age scope: {:?}", not_measured.subscription_ages));
    }
    let requests = proxy.requests();
    assert!(requests.iter().any(|r| r.contains("/aged/stats?") && r.contains("getEarliestTimeInBacklog=true")));
    assert!(requests.iter().any(|r| r.contains("/aged/stats?") && r.contains("getEarliestTimeInBacklog=false")));
    assert_writes_stay_in(&s.ns, &requests);
    Ok(())
}
```

- [ ] **Step 3: Confirm the environment, then run**

Run: `docker --host "${DOCKER_HOST:-unix://$HOME/.colima/default/docker.sock}" ps --filter name=broker-pulsar-local --format '{{.Status}}' && curl -s localhost:8080/admin/v2/brokers/version`
Expected: `Up …` and `4.2.4`.

Run: `curl -s localhost:8080/admin/v2/namespaces/public` and record the output (expected `["public/default","public/functions"]` plus no `penguin-p1-` namespace).

Run: `cd src-tauri && rtk proxy cargo test --test broker_console_p1_live -- --ignored --nocapture --test-threads=1 2>&1 | tee ../evidence/broker-console-p1/rust-live-$(date +%Y%m%d-%H%M%S).log | tail -15`
(create `evidence/broker-console-p1/` first with `mkdir -p evidence/broker-console-p1`.)
Expected: `test result: ok. 3 passed; 0 failed` in roughly 8–10 minutes; three `P1-CLEANUP … Ok(())` lines.

Run again: `curl -s localhost:8080/admin/v2/namespaces/public`
Expected: identical to the pre-run listing (no `penguin-p1-` namespace left).

- [ ] **Step 4: Commit**

The repo-wide `*.log` ignore rule covers the evidence log, and `.gitignore` already carries unrelated uncommitted edits, so do not edit or stage `.gitignore`; force-add only the log file:

```bash
git add src-tauri/tests/support/scratch.rs src-tauri/tests/support/mod.rs src-tauri/tests/broker_console_p1_live.rs
git add -f evidence/broker-console-p1/rust-live-*.log
git commit -m "test(broker): live Phase 1 Invariant 9, create/GC and backlog-age tests in scratch namespaces

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

## Plan 1b exit check

- [ ] Run:

```bash
cd src-tauri && rtk proxy cargo test --lib broker:: 2>&1 | tail -3
for t in broker_console_p1_summaries broker_console_p1_workspace broker_console_p1_sessions broker_console_p1_create; do rtk proxy cargo test --test $t 2>&1 | tail -2; done
cd ..
(cd src-tauri && rtk proxy cargo clippy --lib --tests --message-format=short 2>&1) | rtk proxy grep -E '^(src|tests)/[^ ]+: (warning|error)' | sed -E 's/:[0-9]+:[0-9]+:/:/' | sort -u > evidence/broker-console-p1/clippy-now.txt && comm -13 evidence/broker-console-p1/clippy-baseline.txt evidence/broker-console-p1/clippy-now.txt
pnpm -F @penguin/broker-contracts build && node --test tests/broker-console-registry.test.mjs tests/broker-console-contracts.test.mjs tests/broker-phase-b-docs.test.mjs tests/broker-phase-b-b1-docs.test.mjs tests/broker-phase0-docs.test.mjs && pnpm test:ui 2>&1 | tail -5
```

Expected: every suite passes; the clippy gate prints nothing — no lint beyond the baseline recorded in Plan 1a's pre-flight (review M3, re-review R1); the live suite already passed in Task 9.

## Self-review record (plan author)

- **Spec coverage:** §4.2 open rule incl. unknown load state, partitions-deleted, created-topic-counts-as-confirmed (Tasks 4, 9); §4.2 workspace reads, inactive badge source, gone and partitions-deleted pages (Task 5); §6.1 `getEarliestTimeInBacklog=true`, age mapping, clock skew, `-1`/`0`, age fallback signal (Tasks 1, 5); §6.2 calls, status semantics, guards, existence check with metadata-only, no retry, registration and docs (Tasks 2, 7); §7 create-only (Task 2 test); §8 create error codes (Task 7); §9 Invariants 1, 7, 8, 9 (Tasks 2, 3, 6, 7); §11 Rust restored-tab and opened-topic cases, live V6c/V6b/V4b shapes (Tasks 6, 9). The webview side of sessions (begin on reconnect/switch, restored tabs shown by name) is Plan 1c Task 8.
- **Placeholder scan:** none; the only conditional steps (Task 1 Step 5 grep, Task 5 split) state the exact rule and code.
- **Type consistency:** `OpenTopicResultDto`/`OpenTopicResult`, `TopicWorkspaceDto`/`TopicWorkspace`, `CreateTopicResultDto`/`CreateTopicResult`, `SubscriptionBacklogAge` wire tags and field names match across Rust serde attributes and the TS parsers; `WorkspaceRequestDto` ↔ `WorkspaceRequest` fields `ageScope`, `internalStats`, `inactivePolicy`, `observe`.
