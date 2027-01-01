//! The Vault page's 「按字段修改」 commands (`patch::ui`) against the fake KV v2 server: a preview writes nothing and
//! shows the values in full; a plan is used once, lives 300 s, and at most 4 wait; a failed second write is finished
//! by previewing the ready repair. Synthetic values only.
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::ops::vault::patch::ui::{apply_in, preview_in, Pending, MAX_PENDING, TTL};
use super::*;

async fn preview(store: &Mutex<Pending>, args: Value, mock: &Mock, now: Instant) -> Result<Value, BridgeError> {
    preview_in(store, args, &FakeVaultPlaces(mock.url.clone()), now).await
}

async fn save(store: &Mutex<Pending>, id: &Value, mock: &Mock, now: Instant) -> Result<Value, BridgeError> {
    apply_in(store, id.as_str().unwrap(), &FakeVaultPlaces(mock.url.clone()), now).await
}

#[tokio::test]
async fn a_preview_writes_nothing_and_shows_the_change_in_full() {
    let (mock, kv) = fake().await;
    seed_pair(&kv, true);
    let store = Mutex::default();
    let view = preview(&store, hmac_json(), &mock, Instant::now()).await.unwrap();
    assert!(posts(&mock).is_empty(), "a preview never writes");
    let key = view["sources"][0]["value"].as_str().unwrap().to_owned();
    assert!(crate::client_signing::valid_signing_key(&key));
    assert_eq!(view["sources"][0]["generated"], true);
    assert_eq!(view["unchanged"], false);
    let auth = &view["targets"][0];
    assert_eq!((auth["path"].clone(), auth["baseVersion"].clone(), auth["writes"].clone()), (json!(AUTH), json!(2), json!(true)));
    let block = &auth["blocks"][0];
    assert_eq!((block["field"].clone(), block["asText"].clone()), (json!("REQUEST_SIGNING"), json!(true)));
    // The text field opened and indented: before without the key, after with it; untouched fields counted, not shown.
    assert!(!block["before"].as_str().unwrap().contains(&key) && block["after"].as_str().unwrap().contains(&key));
    assert!(block["after"].as_str().unwrap().contains("\"verify\""));
    assert_eq!(auth["rest"], 2);
    assert_eq!(auth["scheduledDeletion"], false);
    assert_eq!(view["targets"][1]["baseVersion"], 1);
    assert!(view["readable"]["sections"].to_string().contains(&key));
    assert!(view["diff"]["after"].as_str().unwrap().contains(&key));
    assert_eq!(store.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn a_plan_is_used_once_and_apply_never_replays() {
    let (mock, kv) = fake().await;
    seed_pair(&kv, true);
    let store = Mutex::default();
    let now = Instant::now();
    let view = preview(&store, hmac_json(), &mock, now).await.unwrap();
    let key = view["sources"][0]["value"].as_str().unwrap().to_owned();
    let done = save(&store, &view["planId"], &mock, now).await.unwrap();
    assert_eq!(done["status"], "applied");
    assert_eq!(posts(&mock).len(), 2);
    assert_eq!(auth_key(&kv, 3), key);
    // The same id again: nothing is written, whatever the page does.
    let again = save(&store, &view["planId"], &mock, now).await.unwrap_err();
    assert_eq!(again.code, "PLAN_EXPIRED");
    assert_eq!(posts(&mock).len(), 2);
    assert_eq!(store.lock().unwrap().len(), 0);
}

#[tokio::test]
async fn a_plan_lives_300_seconds() {
    let (mock, kv) = fake().await;
    seed_pair(&kv, true);
    let store = Mutex::default();
    let start = Instant::now();
    let late = preview(&store, hmac_json(), &mock, start).await.unwrap();
    let error = save(&store, &late["planId"], &mock, start + TTL).await.unwrap_err();
    assert_eq!(error.code, "PLAN_EXPIRED");
    assert!(posts(&mock).is_empty());
    let fresh = preview(&store, hmac_json(), &mock, start).await.unwrap();
    assert_eq!(save(&store, &fresh["planId"], &mock, start + TTL - Duration::from_secs(1)).await.unwrap()["status"], "applied");
}

#[tokio::test]
async fn at_most_four_plans_wait_and_the_oldest_goes_first() {
    let (mock, kv) = fake().await;
    seed_pair(&kv, true);
    let store = Mutex::default();
    let start = Instant::now();
    let mut ids = Vec::new();
    for i in 0..=MAX_PENDING {
        let view = preview(&store, hmac_json(), &mock, start + Duration::from_secs(i as u64)).await.unwrap();
        ids.push(view["planId"].clone());
    }
    assert_eq!(store.lock().unwrap().len(), MAX_PENDING);
    let at = start + Duration::from_secs(10);
    assert_eq!(save(&store, &ids[0], &mock, at).await.unwrap_err().code, "PLAN_EXPIRED");
    assert!(posts(&mock).is_empty());
    assert_eq!(save(&store, &ids[MAX_PENDING], &mock, at).await.unwrap()["status"], "applied");
    // The others were planned on the versions just replaced: they write nothing.
    assert_eq!(save(&store, &ids[1], &mock, at).await.unwrap_err().code, "CONFLICT");
    assert_eq!(posts(&mock).len(), 2);
}

#[tokio::test]
async fn a_failed_second_write_is_finished_by_previewing_its_repair() {
    let (mock, kv) = fake().await;
    seed_pair(&kv, true);
    let store = Mutex::default();
    let now = Instant::now();
    let view = preview(&store, hmac_json(), &mock, now).await.unwrap();
    let key = view["sources"][0]["value"].as_str().unwrap().to_owned();
    let mut seen = 0;
    hook(&kv, move |req, _| {
        if req.method != "POST" {
            return None;
        }
        seen += 1;
        (seen == 2).then(|| Resp::json(403, json!({ "errors": ["permission denied"] })))
    });
    let error = save(&store, &view["planId"], &mock, now).await.unwrap_err();
    assert_eq!(error.code, "PARTIAL_APPLY");
    assert_eq!(auth_key(&kv, 3), key);
    kv.lock().unwrap().before_request = None;
    let retry = error.details.as_deref().unwrap()["retry"].clone();

    let before = posts(&mock).len();
    let repair = preview(&store, retry.clone(), &mock, now).await.unwrap();
    assert_eq!(posts(&mock).len(), before, "the repair preview writes nothing");
    assert_eq!((repair["sources"][0]["value"].clone(), repair["sources"][0]["generated"].clone()), (json!(key), json!(false)));
    assert_eq!(repair["sources"][0]["origin"], "copied:ccms_key@v3");
    assert_eq!(repair["targets"].as_array().unwrap().len(), 1);
    assert_eq!(repair["targets"][0]["path"], CCMS);
    assert_eq!(save(&store, &repair["planId"], &mock, now).await.unwrap()["status"], "applied");
    assert_eq!(rs(&stored(&kv, CCMS, 2))["sign"]["receivers"]["player"]["keys"][2], json!(key));
    // The same repair previewed again: already there, nothing to write.
    let again = preview(&store, retry, &mock, now).await.unwrap();
    assert_eq!(again["unchanged"], true);
}

#[tokio::test]
async fn the_owner_may_type_a_literal_value() {
    let (mock, kv) = fake().await;
    put(&kv, "app/conf", r#"{"LOG_LEVEL":"info","PORT":"8080"}"#);
    let store = Mutex::default();
    let args = json!({ "site": "CP", "env": "UAT", "mount": DEFAULT_MOUNT, "targets": [ { "path": "app/conf", "ops": [ { "op": "set", "path": "LOG_LEVEL", "value": "debug" } ] } ] });
    let view = preview(&store, args, &mock, Instant::now()).await.unwrap();
    let block = &view["targets"][0]["blocks"][0];
    assert_eq!((block["before"].clone(), block["after"].clone()), (json!("\"info\""), json!("\"debug\"")));
    assert_eq!(view["targets"][0]["rest"], 1);
    save(&store, &view["planId"], &mock, Instant::now()).await.unwrap();
    assert_eq!(stored(&kv, "app/conf", 2), json!({ "LOG_LEVEL": "debug", "PORT": "8080" }));
}

#[test]
fn the_page_commands_are_never_ai_tools() {
    let manifest = crate::ai_bridge::registry::manifest();
    let forbidden = manifest["aiForbiddenCommands"].as_array().unwrap();
    for command in ["vault_patch_preview", "vault_patch_apply"] {
        assert!(forbidden.iter().any(|f| f == command), "{command} must be UI only");
        assert!(!manifest["tools"].as_array().unwrap().iter().any(|t| t["uiCommand"] == command), "{command}");
    }
}
