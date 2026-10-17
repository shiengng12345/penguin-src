//! Phase 1 live test, spec §11 "Invariant 9 live (the Phase 0 V6c shape)":
//! on local Pulsar 4.2.4 (container `broker-pulsar-local`,
//! `brokerDeleteInactiveTopicsEnabled=true`, mode
//! `delete_when_no_subscriptions`, 60 s) an idle, subscription-less topic —
//! plain and partitioned — survives three or more inactive-topic GC passes
//! while the table, topic-name and existence reads refresh it, because none
//! of those reads loads it. A positive control in the same run (V6c shape,
//! review m8) is loaded once by the test itself and must be deleted inside
//! the same window, proving GC ran. Runs in its own scratch namespace; the
//! product adapter goes through a recording proxy so every request is
//! classified.
//!
//! Run: cd src-tauri && rtk proxy cargo test --test broker_console_p1_live_idle -- --ignored --nocapture --test-threads=1
mod support;

use penguin_lib::broker::commands::{build_topic_summaries, find_topic_in_lists, list_topic_names};
use penguin_lib::broker::topic_summary::{TopicLoadState, TopicSummariesDto};
use std::time::{Duration, Instant};
use support::console_fixture::assert_non_loading;
use support::live::{expect, proxy_admin, topic};
use support::scratch::{assert_writes_stay_in, with_scratch, Scratch};

/// Longer than three GC passes (60 s frequency, 60 s max inactivity).
const OBSERVE: Duration = Duration::from_secs(200);
const SUBJECTS: [&str; 2] = ["idleplain", "idleparted"];
/// Subscription-less like the subjects, but loaded once by `/stats`.
const CONTROL: &str = "gcpositive";

fn row(dto: &TopicSummariesDto, name: &str) -> Option<(TopicLoadState, u32)> {
    dto.rows
        .iter()
        .find(|r| r.short_name == name)
        .map(|r| (r.load_state, r.partitions_listed))
}

fn all_idle(dto: &TopicSummariesDto) -> bool {
    row(dto, "idleplain") == Some((TopicLoadState::Idle, 0))
        && row(dto, "idleparted") == Some((TopicLoadState::Idle, 2))
}

#[tokio::test]
#[ignore]
async fn live_idle_topic_survives_three_gc_cycles_while_tables_refresh() {
    with_scratch("idle", |s| Box::pin(idle_body(s))).await;
}

async fn idle_body(s: &Scratch) -> Result<(), String> {
    // No subscription on purpose: a load would get these deleted (V6c).
    expect(s.put(s.path("idleplain")?).await?, 204, "create idleplain")?;
    expect(
        s.put(format!("{}/unload", s.path("idleplain")?)).await?,
        204,
        "unload idleplain",
    )?;
    expect(
        s.put_json(format!("{}/partitions", s.path("idleparted")?), "2")
            .await?,
        204,
        "create idleparted",
    )?;
    expect(s.put(s.path(CONTROL)?).await?, 204, "create gcpositive")?;
    expect(
        s.put(format!("{}/unload", s.path(CONTROL)?)).await?,
        204,
        "unload gcpositive",
    )?;
    let (proxy, admin) = proxy_admin(&s.ns).await;
    let namespace = s.namespace();
    let summaries = || async {
        build_topic_summaries(&admin, "public", &namespace, true, None)
            .await
            .data
            .ok_or_else(|| "summaries failed".to_string())
    };
    // The plain subject was loaded by its create until the unload; the
    // snapshot drops it within one 60 s stats tick (+ margin).
    let settle = Instant::now();
    loop {
        let dto = summaries().await?;
        if all_idle(&dto) {
            break;
        }
        if settle.elapsed() > Duration::from_secs(150) {
            return Err(format!(
                "subjects never became idle: {:?} {:?}",
                row(&dto, "idleplain"),
                row(&dto, "idleparted")
            ));
        }
        tokio::time::sleep(Duration::from_secs(10)).await;
    }
    println!("P1-EVIDENCE idle settled after {:?}", settle.elapsed());
    let control_exists = || async {
        find_topic_in_lists(&admin, &topic(s, CONTROL))
            .await
            .map(|existence| existence.exists)
            .map_err(|e| e.message)
    };
    if !control_exists().await? {
        return Err("gcpositive was gone before its load".into());
    }
    // The one loading read of this run, sent by the test (not the product).
    let control_stats = format!("{}/stats", s.path(CONTROL)?);
    expect(s.get(control_stats).await?, 200, "load gcpositive")?;
    let mut control_deleted_after = None;
    let observed = Instant::now();
    let mut ticks = 0;
    while observed.elapsed() < OBSERVE {
        let dto = summaries().await?;
        if !all_idle(&dto) {
            return Err(format!(
                "after {:?}: idleplain {:?}, idleparted {:?}",
                observed.elapsed(),
                row(&dto, "idleplain"),
                row(&dto, "idleparted")
            ));
        }
        let names = list_topic_names(&admin, "public", &namespace, true)
            .await
            .map_err(|e| e.message)?;
        for name in SUBJECTS {
            if !names.names.iter().any(|n| n.short_name == name) {
                return Err(format!("{name} not in the topic names: {:?}", names.names));
            }
            let existence = find_topic_in_lists(&admin, &topic(s, name))
                .await
                .map_err(|e| e.message)?;
            if !existence.exists {
                return Err(format!("{name} was deleted after {:?}", observed.elapsed()));
            }
        }
        if control_deleted_after.is_none() && !control_exists().await? {
            control_deleted_after = Some(observed.elapsed().as_secs());
        }
        ticks += 1;
        tokio::time::sleep(Duration::from_secs(15)).await;
    }
    let Some(control_deleted_after) = control_deleted_after else {
        return Err(format!(
            "positive control: gcpositive (loaded once) survived {OBSERVE:?}; GC may not have run"
        ));
    };
    let requests = proxy.requests();
    println!(
        "P1-EVIDENCE idle {}",
        serde_json::json!({"ticks": ticks, "observedSecs": observed.elapsed().as_secs(), "requests": requests.len(), "controlDeletedAfterSecs": control_deleted_after})
    );
    println!("P1-PRODUCT-REQUESTS idle {}", serde_json::json!(requests));
    // Every request since the subjects were created, settle loop included.
    assert_non_loading(&requests);
    assert_writes_stay_in(&s.ns, &requests);
    Ok(())
}
