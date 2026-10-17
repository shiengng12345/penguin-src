//! Phase 1 live test, spec §11 "create-topic, including the inactive-topic
//! consequence (the Phase 0 V6b shape)": on local Pulsar 4.2.4 the create
//! dialog's policy says the broker deletes inactive topics; topics created
//! through the product's create path and opened in a session (whose
//! workspace read loads them) are deleted by GC without a subscription; the
//! workspace then reports `gone` / `partitionsDeleted` by policy, and a
//! re-create over the remaining partitioned metadata is `alreadyExists`.
//! A keepalive-subscribed control created the same way survives the same GC
//! passes. Runs in its own scratch namespace behind a recording proxy.
//!
//! Run: cd src-tauri && rtk proxy cargo test --test broker_console_p1_live_create -- --ignored --nocapture --test-threads=1
mod support;

use penguin_lib::broker::adapters::pulsar::admin_rest::PulsarAdminRest;
use penguin_lib::broker::commands::{
    create_topic_policy_with, create_topic_with, find_topic_in_lists, CreateTopicErrorCode,
    CreateTopicRequestDto, CreateTopicResultDto, OpenTopicResultDto, TopicWorkspaceDto,
};
use penguin_lib::broker::observe::{ObserveStatus, ObserveValue};
use penguin_lib::broker::ports::{AgeScope, BrokerAdmin};
use penguin_lib::broker::runtime_settings::{settings_observation, BrokerRuntimeSettings};
use penguin_lib::broker::security::WriteGuard;
use std::time::{Duration, Instant};
use support::console_fixture::loading_targets;
use support::live::{expect, proxy_admin, topic, LiveSession};
use support::scratch::{assert_writes_stay_in, with_scratch, Scratch};

const GC_DEADLINE: Duration = Duration::from_secs(200);

fn create_request(s: &Scratch, name: &str, partitions: u32) -> CreateTopicRequestDto {
    CreateTopicRequestDto {
        tenant: s.tenant().into(),
        namespace: s.namespace(),
        name: name.into(),
        persistent: true,
        partitions,
    }
}

async fn create(
    admin: &PulsarAdminRest,
    s: &Scratch,
    name: &str,
    partitions: u32,
) -> CreateTopicResultDto {
    create_topic_with(
        admin,
        admin,
        &WriteGuard::new(false),
        &create_request(s, name, partitions),
    )
    .await
}

#[tokio::test]
#[ignore]
async fn live_create_topic_reads_the_policy_and_gc_deletes_an_unsubscribed_topic() {
    with_scratch("create", |s| Box::pin(create_body(s))).await;
}

async fn create_body(s: &Scratch) -> Result<(), String> {
    let (proxy, admin) = proxy_admin(&s.ns).await;
    let namespace = s.namespace();
    let settings = settings_observation(admin.get_broker_runtime_settings().await);
    let policy = create_topic_policy_with(&admin, "public", &namespace, Some(&settings)).await;
    let policy_value = policy
        .value
        .clone()
        .ok_or_else(|| format!("policy unreadable: {policy:?}"))?;
    println!("P1-EVIDENCE create policy {}", serde_json::json!(policy));
    if !policy_value.deletes {
        return Err(
            "the local broker no longer deletes inactive topics; Phase 0 V6b assumptions changed"
                .into(),
        );
    }
    for (name, partitions) in [("madeplain", 0), ("madeparted", 2), ("madekept", 0)] {
        match create(&admin, s, name, partitions).await {
            CreateTopicResultDto::Created {
                partitioned,
                partitions: made,
                ..
            } if partitioned == (partitions > 0) && made == partitions => {}
            other => return Err(format!("create {name}: {other:?}")),
        }
    }
    // The control keeps a subscription, so GC must leave it alone.
    expect(
        s.put(format!("{}/subscription/keepalive", s.path("madekept")?))
            .await?,
        204,
        "keepalive subscription",
    )?;
    // Invariant 9: nothing before the open (policy, creates) loads a topic.
    let before_open = proxy.requests();
    let early = loading_targets(&before_open);
    if !early.is_empty() {
        return Err(format!("loading read before any open: {early:#?}"));
    }
    let live = LiveSession::begin();
    for name in ["madeplain", "madeparted", "madekept"] {
        match live.open(&admin, s, name, Some(&settings)).await? {
            OpenTopicResultDto::Opened { .. } => {}
            other => return Err(format!("open {name}: {other:?}")),
        }
    }
    check_applied_policy(&admin, s, &live, &settings).await?;
    wait_for_gc(&admin, s).await?;
    let gone = live
        .workspace(
            &admin,
            s,
            "madeplain",
            false,
            AgeScope::Measured,
            Some(&settings),
        )
        .await;
    match gone.data {
        Some(TopicWorkspaceDto::Gone {
            deleted_by_inactive_policy: Some(true),
            ..
        }) => {}
        other => {
            return Err(format!(
                "expected gone by policy: {other:?} {:?}",
                gone.error
            ))
        }
    }
    let parted = live
        .workspace(
            &admin,
            s,
            "madeparted",
            true,
            AgeScope::Measured,
            Some(&settings),
        )
        .await;
    match parted.data {
        Some(TopicWorkspaceDto::PartitionsDeleted {
            deleted_by_inactive_policy: Some(true),
            ..
        }) => {}
        other => {
            return Err(format!(
                "expected partitions deleted: {other:?} {:?}",
                parted.error
            ))
        }
    }
    match create(&admin, s, "madeparted", 2).await {
        CreateTopicResultDto::Failed {
            code: CreateTopicErrorCode::AlreadyExists,
            ..
        } => {}
        other => {
            return Err(format!(
                "re-create over metadata must be alreadyExists: {other:?}"
            ))
        }
    }
    let requests = proxy.requests();
    println!("P1-PRODUCT-REQUESTS create {}", serde_json::json!(requests));
    assert_writes_stay_in(&s.ns, &requests);
    let loading = loading_targets(&requests);
    let opened: Vec<String> = ["madeplain", "madeparted", "madekept"]
        .iter()
        .map(|name| format!("/admin/v2/persistent/{}/{name}", s.ns))
        .collect();
    let in_opened = |target: &String| {
        opened.iter().any(|p| {
            target.starts_with(&format!("{p}/")) || target.starts_with(&format!("{p}-partition-"))
        })
    };
    assert!(
        loading.iter().all(in_opened),
        "loading read of an unopened topic: {loading:#?}"
    );
    Ok(())
}

/// The opened workspaces read the applied policy (topic level included) and
/// observe the subjects; this read is also what loads both partitions (V6c).
async fn check_applied_policy(
    admin: &PulsarAdminRest,
    s: &Scratch,
    live: &LiveSession,
    settings: &ObserveValue<BrokerRuntimeSettings>,
) -> Result<(), String> {
    for (name, partitioned) in [
        ("madeplain", false),
        ("madeparted", true),
        ("madekept", false),
    ] {
        let envelope = live
            .workspace(
                admin,
                s,
                name,
                partitioned,
                AgeScope::Measured,
                Some(settings),
            )
            .await;
        let dto = match envelope.data {
            Some(TopicWorkspaceDto::Observed(dto)) => dto,
            other => return Err(format!("{name} workspace: {other:?} {:?}", envelope.error)),
        };
        let applied = &dto.inactive_policy;
        if applied.status != ObserveStatus::Known
            || !applied
                .value
                .as_ref()
                .is_some_and(|p| p.deletes && !p.topic_policy_may_differ)
        {
            return Err(format!("{name} applied policy: {applied:?}"));
        }
    }
    Ok(())
}

/// Polls the (non-loading) topic lists until GC has deleted the plain topic
/// and both partitions; the partitioned metadata and the subscribed control
/// must remain throughout (V6b).
async fn wait_for_gc(admin: &PulsarAdminRest, s: &Scratch) -> Result<(), String> {
    let started = Instant::now();
    loop {
        let plain = find_topic_in_lists(admin, &topic(s, "madeplain"))
            .await
            .map_err(|e| e.message)?;
        let parted = find_topic_in_lists(admin, &topic(s, "madeparted"))
            .await
            .map_err(|e| e.message)?;
        let kept = find_topic_in_lists(admin, &topic(s, "madekept"))
            .await
            .map_err(|e| e.message)?;
        if !kept.exists {
            return Err(format!(
                "the subscribed control was deleted after {:?}",
                started.elapsed()
            ));
        }
        if !(parted.exists && parted.partitioned) {
            return Err("partitioned metadata must remain after GC (V6b)".into());
        }
        if !plain.exists && parted.partitions_listed == 0 {
            println!(
                "P1-EVIDENCE create gc {}",
                serde_json::json!({"deletedAfterSecs": started.elapsed().as_secs()})
            );
            return Ok(());
        }
        if started.elapsed() > GC_DEADLINE {
            return Err(format!(
                "GC did not delete within {GC_DEADLINE:?}: plain {}, partitions {}",
                plain.exists, parted.partitions_listed
            ));
        }
        tokio::time::sleep(Duration::from_secs(10)).await;
    }
}
