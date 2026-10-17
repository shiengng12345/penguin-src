//! Phase 1 live test, spec §11 "the opened-topic workspace query with
//! getEarliestTimeInBacklog=true (the Phase 0 V4b shape)": on local Pulsar
//! 4.2.4 a backlogged subscription gets a measured age, a caught-up one
//! "no backlog", and the not-measured fallback scope asks the broker for no
//! age at all. The topic keeps two subscriptions, so GC never deletes it.
//! Runs in its own scratch namespace behind a recording proxy.
//!
//! Run: cd src-tauri && rtk proxy cargo test --test broker_console_p1_live_age -- --ignored --nocapture --test-threads=1
mod support;

use penguin_lib::broker::backlog_age::SubscriptionBacklogAge;
use penguin_lib::broker::commands::{ObservedWorkspaceDto, OpenTopicResultDto, TopicWorkspaceDto};
use penguin_lib::broker::ports::AgeScope;
use support::live::{expect, proxy_admin, LiveSession};
use support::scratch::{assert_writes_stay_in, with_scratch, Scratch, BROKER};

const PRODUCED: usize = 20;

fn age(dto: &ObservedWorkspaceDto, subscription: &str) -> Option<SubscriptionBacklogAge> {
    dto.subscription_ages
        .iter()
        .find(|a| a.subscription == subscription)
        .map(|a| a.age)
}

#[tokio::test]
#[ignore]
async fn live_workspace_age_scope_matches_v4b() {
    with_scratch("age", |s| Box::pin(age_body(s))).await;
}

/// Produces `PRODUCED` messages to the scratch topic over the binary
/// protocol; the client and producer are dropped before returning.
async fn produce(s: &Scratch, name: &str) -> Result<(), String> {
    let client = pulsar::Pulsar::builder(BROKER, pulsar::TokioExecutor)
        .build()
        .await
        .map_err(|e| e.to_string())?;
    let mut producer = client
        .producer()
        .with_topic(s.topic_uri(name))
        .build()
        .await
        .map_err(|e| e.to_string())?;
    for i in 0..PRODUCED {
        producer
            .send_non_blocking(format!("m{i}").into_bytes())
            .await
            .map_err(|e| e.to_string())?
            .await
            .map_err(|e| e.to_string())?;
    }
    producer.close().await.map_err(|e| e.to_string())?;
    Ok(())
}

async fn age_body(s: &Scratch) -> Result<(), String> {
    let aged = s.path("aged")?;
    expect(s.put(aged.clone()).await?, 204, "create aged")?;
    // Created before producing: it holds every message as backlog.
    expect(
        s.put(format!("{aged}/subscription/backlogged")).await?,
        204,
        "subscription backlogged",
    )?;
    produce(s, "aged").await?;
    // Created at the end (the default position is latest): no backlog.
    expect(
        s.put(format!("{aged}/subscription/caughtup")).await?,
        204,
        "subscription caughtup",
    )?;
    let (proxy, admin) = proxy_admin(&s.ns).await;
    let live = LiveSession::begin();
    match live.open(&admin, s, "aged", None).await? {
        OpenTopicResultDto::Opened { .. } => {}
        other => return Err(format!("open aged: {other:?}")),
    }
    let measured = match live
        .workspace(&admin, s, "aged", false, AgeScope::Measured, None)
        .await
        .data
    {
        Some(TopicWorkspaceDto::Observed(dto)) => dto,
        other => return Err(format!("measured workspace: {other:?}")),
    };
    println!(
        "P1-EVIDENCE age measured {}",
        serde_json::json!(measured.subscription_ages)
    );
    match age(&measured, "backlogged") {
        Some(SubscriptionBacklogAge::Measured { age_ms, .. }) if age_ms < 600_000 => {}
        other => return Err(format!("backlogged age: {other:?}")),
    }
    if age(&measured, "caughtup") != Some(SubscriptionBacklogAge::NoBacklog) {
        return Err(format!("caughtup age: {:?}", age(&measured, "caughtup")));
    }
    let not_measured = match live
        .workspace(&admin, s, "aged", false, AgeScope::NotMeasured, None)
        .await
        .data
    {
        Some(TopicWorkspaceDto::Observed(dto)) => dto,
        other => return Err(format!("no-age workspace: {other:?}")),
    };
    if not_measured.subscription_ages.len() != 2
        || !not_measured
            .subscription_ages
            .iter()
            .all(|a| a.age == SubscriptionBacklogAge::NotMeasured)
    {
        return Err(format!(
            "no-age scope: {:?}",
            not_measured.subscription_ages
        ));
    }
    let requests = proxy.requests();
    println!("P1-PRODUCT-REQUESTS age {}", serde_json::json!(requests));
    let stats_with = |flag: &str| {
        requests.iter().any(|r| {
            r.contains("/aged/stats?") && r.contains(&format!("getEarliestTimeInBacklog={flag}"))
        })
    };
    if !stats_with("true") || !stats_with("false") {
        return Err(format!("expected one stats read per scope: {requests:#?}"));
    }
    assert_writes_stay_in(&s.ns, &requests);
    Ok(())
}
