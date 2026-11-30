//! Live test. Requires: docker compose -f infra/broker/docker-compose.local.yml up -d
//!
//! Proves the Phase 0 gate item "Topic list proves Rust-side pagination and
//! partition folding against live Pulsar" by exercising the exact sequence
//! `broker_list_topics` (src/broker/commands.rs) runs — `PulsarAdminRest`'s
//! `list_topics` + `list_partitioned_topics`, folded and paginated by
//! `topic_folding` — against the real `pulsar` container, not a mock.
//!
//! This calls that sequence directly rather than the `#[tauri::command]`
//! wrapper itself, mirroring `broker_capability_discovery.rs` (which tests
//! `capability::discover` rather than `broker_test_connection`): the wrapper
//! only adds a SQLite connection-row lookup on top, which is unrelated to
//! what this test proves and is already covered, in-memory, by
//! `broker_store.rs` (see that file's header: "Store tests run against an
//! in-memory SQLite so they never touch the user's DB" — the same reason
//! this test does not touch it either).
//!
//! Single `#[tokio::test]` function, deliberately not split into several:
//! splitting would let cargo's default concurrent test execution interleave
//! the run-scoped fixture ownership and cleanup, which is exactly the kind of
//! self-inflicted flake this file must not have.
use penguin_lib::broker::adapters::pulsar::admin_rest::PulsarAdminRest;
use penguin_lib::broker::ports::BrokerAdmin;
use penguin_lib::broker::topic_folding::{self, PageQueryDto};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

mod pulsar_ns;
use pulsar_ns::{live_ns, LiveNs};

const ADMIN: &str = "http://localhost:8080";
static FIXTURE_COUNTER: AtomicU64 = AtomicU64::new(0);

fn fixture_prefix() -> String {
    let sequence = FIXTURE_COUNTER.fetch_add(1, Ordering::Relaxed);
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("system clock must be after the Unix epoch")
        .as_nanos();
    format!("broker-probe-e2e-{}-{nonce}-{sequence}", std::process::id())
}

fn full_name(ns: &LiveNs, short_name: &str) -> String {
    format!("persistent://{}/{short_name}", ns.full())
}

fn admin() -> PulsarAdminRest {
    PulsarAdminRest::new(ADMIN.to_string(), 10_000, true, None).expect("admin client")
}

async fn fetch_folded(ns: &LiveNs) -> Vec<topic_folding::TopicSummaryDto> {
    let client = admin();
    let all = client
        .list_topics(&ns.tenant, &ns.name)
        .await
        .expect("list_topics against live broker");
    let partitioned = client
        .list_partitioned_topics(&ns.tenant, &ns.name)
        .await
        .expect("list_partitioned_topics against live broker");
    topic_folding::fold_topics(&all, &partitioned)
}

/// PUT .../partitions with body "3" — same call the brief's manual checklist
/// (Step 5.4) makes with curl.
async fn create_plain_probe_topic(ns: &LiveNs, short_name: &str) {
    let http = reqwest::Client::new();
    let res = http
        .put(format!(
            "{ADMIN}/admin/v2/persistent/{}/{short_name}",
            ns.full()
        ))
        .send()
        .await
        .expect("create plain probe topic: request failed");
    assert!(
        res.status().is_success(),
        "failed to create plain probe topic: HTTP {}",
        res.status()
    );
}

async fn delete_plain_probe_topic(ns: &LiveNs, short_name: &str) {
    let http = reqwest::Client::new();
    let _ = http
        .delete(format!(
            "{ADMIN}/admin/v2/persistent/{}/{short_name}",
            ns.full()
        ))
        .send()
        .await;
}

async fn create_partitioned_probe_topic(ns: &LiveNs, short_name: &str) {
    let http = reqwest::Client::new();
    let res = http
        .put(format!(
            "{ADMIN}/admin/v2/persistent/{}/{short_name}/partitions",
            ns.full()
        ))
        .header("Content-Type", "application/json")
        .body("3")
        .send()
        .await
        .expect("create probe topic: request failed");
    assert!(
        res.status().is_success(),
        "failed to create 3-partition probe topic: HTTP {}",
        res.status()
    );
}

/// DELETE .../partitions?force=true — same call the brief's cleanup step
/// makes. Best-effort: called from a cleanup path that must run even if an
/// earlier assertion already failed.
async fn delete_partitioned_probe_topic(ns: &LiveNs, short_name: &str) {
    let http = reqwest::Client::new();
    let _ = http
        .delete(format!(
            "{ADMIN}/admin/v2/persistent/{}/{short_name}/partitions?force=true",
            ns.full()
        ))
        .send()
        .await;
}

#[tokio::test]
async fn topic_list_folds_partitions_and_paginates_in_rust_against_live_pulsar() {
    let ns = live_ns();
    let prefix = fixture_prefix();
    let plain_topics: Vec<String> = (0..3)
        .map(|index| format!("{prefix}-plain-{index}"))
        .collect();
    let partitioned_topic = format!("{prefix}-partitions");
    let partitioned_full_name = full_name(&ns, &partitioned_topic);

    // --- Step 1: establish a self-owned baseline, with no business-topic
    // assumptions and no leftover fixture from an earlier failed run. ---
    let baseline = fetch_folded(&ns).await;
    assert!(
        baseline.iter().all(|t| !t.full_name.contains(&prefix)),
        "a scratch topic already exists before this test created one: {:?}",
        baseline.iter().map(|t| &t.full_name).collect::<Vec<_>>()
    );

    for topic in &plain_topics {
        create_plain_probe_topic(&ns, topic).await;
    }

    // --- Step 2: a 3-partition topic folds to ONE row with three partition
    //     names, never one row per partition. Wrapped so cleanup (Step 4)
    //     always runs, even if an assertion below fails. ---
    create_partitioned_probe_topic(&ns, &partitioned_topic).await;
    let result: Result<(), String> = async {
        let folded = fetch_folded(&ns).await;

        let probe_rows: Vec<_> = folded
            .iter()
            .filter(|t| t.full_name == partitioned_full_name)
            .collect();
        if probe_rows.len() != 1 {
            return Err(format!(
                "expected exactly one folded row for the probe topic, got {}: {:?}",
                probe_rows.len(),
                folded.iter().map(|t| &t.full_name).collect::<Vec<_>>()
            ));
        }
        let probe = probe_rows[0];
        if probe.partitions != 3 {
            return Err(format!("expected 3 partitions, got {}", probe.partitions));
        }
        if probe.partition_names.len() != 3 {
            return Err(format!(
                "expected 3 partition names, got {:?}",
                probe.partition_names
            ));
        }
        for i in 0..3 {
            let expected_name = format!("{partitioned_full_name}-partition-{i}");
            if !probe.partition_names.contains(&expected_name) {
                return Err(format!(
                    "missing partition name {expected_name:?} in {:?}",
                    probe.partition_names
                ));
            }
        }
        // No row anywhere in the folded list is one of the raw expanded
        // partitions — folding must have consumed them, not left them
        // standing alongside the parent.
        if folded.iter().any(|t| {
            t.full_name
                .contains(&format!("{partitioned_full_name}-partition-"))
        }) {
            return Err("a raw partition name leaked through as its own row".to_string());
        }

        // --- Step 3: changing offset returns different rows with a stable
        //     total — pagination happens in Rust, over the same folded
        //     snapshot, since Admin REST ignores paging entirely. ---
        let total_topics = folded.len();
        if total_topics < 4 {
            return Err(format!(
                "need at least 4 folded topics to prove paging across pages, got {total_topics}"
            ));
        }
        let page_limit = total_topics / 2;

        let query_a = PageQueryDto {
            offset: 0,
            limit: page_limit,
            search: None,
            sort_by: Some("fullName".into()),
            sort_dir: None,
        };
        let query_b = PageQueryDto {
            offset: page_limit,
            limit: page_limit,
            search: None,
            sort_by: Some("fullName".into()),
            sort_dir: None,
        };

        let page_a = topic_folding::paginate(folded.clone(), &query_a);
        let page_b = topic_folding::paginate(folded.clone(), &query_b);

        if page_a.total != page_b.total {
            return Err(format!(
                "total must be stable across pages: page_a.total={} page_b.total={}",
                page_a.total, page_b.total
            ));
        }
        if page_a.total != total_topics {
            return Err(format!(
                "total must describe the full folded set: {} != {total_topics}",
                page_a.total
            ));
        }
        let names_a: Vec<&str> = page_a.items.iter().map(|t| t.full_name.as_str()).collect();
        let names_b: Vec<&str> = page_b.items.iter().map(|t| t.full_name.as_str()).collect();
        if names_a.is_empty() || names_b.is_empty() {
            return Err("both pages must be non-empty for this to prove anything".to_string());
        }
        if names_a.iter().any(|n| names_b.contains(n)) {
            return Err(format!(
                "pages must not overlap: page_a={names_a:?} page_b={names_b:?}"
            ));
        }

        Ok(())
    }
    .await;

    // --- Step 4: cleanup, unconditionally. ---
    delete_partitioned_probe_topic(&ns, &partitioned_topic).await;
    for topic in &plain_topics {
        delete_plain_probe_topic(&ns, topic).await;
    }

    result.expect("assertion failed (see message) — probe topic has already been cleaned up");

    // --- Step 5: confirm all owned fixture topics are gone. ---
    let after_cleanup = fetch_folded(&ns).await;
    assert!(
        after_cleanup.iter().all(|t| !t.full_name.contains(&prefix)),
        "probe topic survived cleanup: {:?}",
        after_cleanup
            .iter()
            .map(|t| &t.full_name)
            .collect::<Vec<_>>()
    );
}
