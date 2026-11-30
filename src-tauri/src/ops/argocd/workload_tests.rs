//! How a Rollout / Deployment / StatefulSet stands (P2): running, paused at a step since when, scaled to 0 (by Git or
//! by hand, and when), deleted; and the small tag a graph card shows.
use serde_json::json;

use super::workload::*;
use super::{Event, TreeNode};

fn ev(message: &str, last: &str) -> Event {
    Event { kind: "Normal".into(), reason: "ScalingReplicaSet".into(), message: message.into(), count: 1, first: None, last: Some(last.into()) }
}

#[test]
fn a_rollout_with_all_its_pods_ready_is_running() {
    let live = json!({ "spec": { "replicas": 2 }, "status": { "availableReplicas": 2, "phase": "Healthy" } });
    let s = state_of("Rollout", Some(&live), &Seen { health: "Healthy", sync: Some("Synced"), message: "" }, &[]);
    assert_eq!((s["state"].as_str(), s["ready"].as_i64(), s["desired"].as_i64()), (Some("running"), Some(2), Some(2)));
    assert!(s["zh"].as_str().unwrap().contains("不是停了"), "{}", s["zh"]);
}

#[test]
fn a_paused_rollout_says_its_step_its_weight_and_since_when() {
    let live = json!({
        "spec": { "replicas": 2, "strategy": { "canary": { "steps": [{ "setWeight": 10 }, { "setWeight": 25 }, { "pause": {} }, { "setWeight": 50 }] } } },
        "status": { "availableReplicas": 1, "currentStepIndex": 2, "pauseConditions": [{ "reason": "CanaryPauseStep", "startTime": "2026-11-25T10:42:00Z" }] }
    });
    let s = state_of("Rollout", Some(&live), &Seen { health: "Suspended", sync: Some("Synced"), message: "" }, &[]);
    assert_eq!(s["state"], "paused");
    assert_eq!((s["step"].as_i64(), s["steps"].as_i64(), s["weight"].as_i64()), (Some(3), Some(4), Some(25)));
    assert_eq!(s["since"], "2026-11-25T10:42:00Z");
    assert!(s["zh"].as_str().unwrap().contains("18:42 MYT"), "{}", s["zh"]);
    // A Deployment paused by hand.
    let d = state_of("Deployment", Some(&json!({ "spec": { "replicas": 3, "paused": true }, "status": { "availableReplicas": 3 } })), &Seen { health: "Suspended", sync: None, message: "" }, &[]);
    assert_eq!(d["state"], "paused");
}

#[test]
fn scaled_to_zero_says_when_and_whether_git_says_zero() {
    let live = json!({ "spec": { "replicas": 0 }, "status": {} });
    let events = [ev("Scaled up replica set x-1 to 2", "2026-11-25T08:00:00Z"), ev("Scaled down replica set x-1 to 0", "2026-11-25T09:05:00Z")];
    let s = state_of("Deployment", Some(&live), &Seen { health: "Healthy", sync: Some("Synced"), message: "" }, &events);
    assert_eq!(s["state"], "zero");
    assert_eq!(s["since"], "2026-11-25T09:05:00Z");
    assert_eq!(s["inGit"], true);
    assert!(s["zh"].as_str().unwrap().contains("17:05 MYT"), "{}", s["zh"]);
    let by_hand = state_of("Deployment", Some(&live), &Seen { health: "Healthy", sync: Some("OutOfSync"), message: "" }, &[]);
    assert_eq!(by_hand["inGit"], false);
    assert!(by_hand["since"].is_null());
}

#[test]
fn one_argo_shows_missing_is_deleted() {
    let s = state_of("Rollout", None, &Seen { health: "Missing", sync: Some("OutOfSync"), message: "" }, &[ev("Scaled down replica set x-1 to 0", "2026-11-25T08:40:00Z")]);
    assert_eq!(s["state"], "deleted");
    assert_eq!(s["lastSeen"], "2026-11-25T08:40:00Z");
    assert!(s["zh"].as_str().unwrap().contains("缺失"), "{}", s["zh"]);
    // Never seen running (no event at all): it may never have been created, so "deleted" is not said for sure.
    let never = state_of("Rollout", None, &Seen { health: "Missing", sync: Some("OutOfSync"), message: "" }, &[]);
    assert_eq!(never["state"], "missing");
    assert!(never["zh"].as_str().unwrap().starts_with("缺失"), "{}", never["zh"]);
    assert!(never["zh"].as_str().unwrap().contains("从没建出来"), "{}", never["zh"]);
}

fn node(uid: &str, kind: &str, health: &str, parents: &[&str]) -> TreeNode {
    TreeNode {
        uid: uid.into(), group: String::new(), kind: kind.into(), namespace: "apps".into(), name: uid.into(), health: health.into(), message: String::new(), reason: None,
        parents: parents.iter().map(|p| (*p).to_owned()).collect(), created_at: None, revision: None, version: "v1".into(), images: vec![], node_name: None, containers: None, workload_state: None,
    }
}

#[test]
fn a_graph_card_tags_a_paused_or_empty_workload() {
    let mut tree = vec![
        node("ro", "Rollout", "Suspended", &[]),
        node("ro-rs", "ReplicaSet", "Healthy", &["ro"]),
        node("ro-p", "Pod", "Healthy", &["ro-rs"]),
        node("dep", "Deployment", "Healthy", &[]),
        node("dep-rs", "ReplicaSet", "Healthy", &["dep"]),
        node("sts", "StatefulSet", "Healthy", &[]),
        node("sts-p", "Pod", "Healthy", &["sts"]),
        node("svc", "Service", "Healthy", &[]),
    ];
    tag_workloads(&mut tree);
    let tag = |uid: &str| tree.iter().find(|n| n.uid == uid).unwrap().workload_state.clone();
    assert_eq!(tag("ro").as_deref(), Some("paused"));
    assert_eq!(tag("dep").as_deref(), Some("zero"));
    assert_eq!(tag("sts"), None, "running: no tag");
    assert_eq!(tag("svc"), None);
}

/// CP UAT 1.16.0: config-internal had 1/1 Pods ready (the OLD revision) while Argo CD showed the Rollout Progressing
/// ("more replicas need to be updated") and it failed ~21,000 times with ApisixRouteCreateError; the answer said
/// running, "every Pod is fine". Argo CD's health and the newest warning now decide, not the Pod count alone.
#[test]
fn ready_pods_under_a_progressing_or_degraded_rollout_are_not_running() {
    let live = json!({ "spec": { "replicas": 1 }, "status": { "availableReplicas": 1, "phase": "Progressing" } });
    let warning = Event { kind: "Warning".into(), reason: "ApisixRouteCreateError".into(), message: "apisixroutes.apisix.apache.org is forbidden".into(), count: 20954, first: None, last: Some("2026-11-29T14:50:36Z".into()) };
    let events = [ev("Rollout updated to revision 2", "2026-11-29T14:20:00Z"), warning];
    let s = state_of("Rollout", Some(&live), &Seen { health: "Progressing", sync: Some("Synced"), message: "more replicas need to be updated" }, &events);
    assert_eq!(s["state"], "progressing", "{s}");
    assert_eq!((s["ready"].as_i64(), s["desired"].as_i64()), (Some(1), Some(1)));
    assert_eq!(s["argoHealth"], "Progressing");
    assert_eq!(s["blocking"]["reason"], "ApisixRouteCreateError");
    assert_eq!(s["blocking"]["count"], 20954);
    let (zh, en) = (s["zh"].as_str().unwrap(), s["en"].as_str().unwrap());
    for part in ["ApisixRouteCreateError", "20954", "22:50 MYT", "more replicas need to be updated"] {
        assert!(zh.contains(part) && en.contains(part), "{part}: {zh} / {en}");
    }
    assert!(!en.contains("every Pod is fine"), "{en}");

    let degraded = state_of("Rollout", Some(&live), &Seen { health: "Degraded", sync: Some("Synced"), message: "ProgressDeadlineExceeded" }, &[]);
    assert_eq!(degraded["state"], "degraded", "{degraded}");
    assert!(degraded["en"].as_str().unwrap().contains("ProgressDeadlineExceeded"), "{degraded}");

    // No warning event: a Rollout condition that failed says why instead.
    let stuck = json!({ "spec": { "replicas": 1 }, "status": { "availableReplicas": 1, "conditions": [
        { "type": "Available", "status": "True", "reason": "AvailableReason", "message": "Rollout has minimum availability" },
        { "type": "Paused", "status": "False", "reason": "RolloutResumed", "message": "Rollout is resumed" },
        { "type": "Progressing", "status": "False", "reason": "ProgressDeadlineExceeded", "message": "ReplicaSet x has timed out progressing." } ] } });
    let s = state_of("Rollout", Some(&stuck), &Seen { health: "Progressing", sync: Some("Synced"), message: "" }, &[]);
    assert_eq!(s["state"], "progressing");
    assert_eq!(s["blocking"]["reason"], "ProgressDeadlineExceeded");
    assert!(s["zh"].as_str().unwrap().contains("timed out progressing"), "{s}");

    // Healthy in Argo CD with every Pod ready stays running.
    let ok = state_of("Rollout", Some(&live), &Seen { health: "Healthy", sync: Some("Synced"), message: "" }, &events);
    assert_eq!(ok["state"], "running");
}
