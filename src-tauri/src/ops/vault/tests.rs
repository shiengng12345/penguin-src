//! Vault against a fake KV version 2 server that keeps versions, soft deletes, destroys and enforces
//! check-and-set the way Vault does.
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use serde_json::{json, Map, Value};
use zeroize::Zeroizing;

use super::*;
use crate::ops::http::mock::{serve, Mock, Req, Resp};

const DEFAULT_MOUNT: &str = "FPMS-NT-V2";

const TOKEN: &str = "hvs.test-token-0001";

/// One stored version: (data as the JSON text written, deleted, destroyed). Text, as Vault keeps number spellings.
type Stored = (String, bool, bool);

/// Runs before the fake handles a request (fault injection): it may change the store, and an answer it gives is
/// sent instead (status 0 drops the connection unanswered).
type Hook = Box<dyn FnMut(&Req, &mut Kv) -> Option<Resp> + Send>;

#[derive(Default)]
struct Kv {
    /// path -> versions (index = version - 1)
    secrets: HashMap<String, Vec<Stored>>,
    revoked: bool,
    before_request: Option<Hook>,
}

/// The `data` of a POST to `data/`, as sent.
fn posted_data(req: &Req) -> String {
    #[derive(serde::Deserialize)]
    struct Post {
        data: Box<serde_json::value::RawValue>,
    }
    serde_json::from_str::<Post>(&req.body).unwrap().data.get().to_owned()
}

fn json_text(status: u16, body: String) -> Resp {
    Resp { status, headers: vec![("Content-Type".into(), "application/json".into())], body, hold: None }
}

fn meta(version: usize, deleted: bool, destroyed: bool) -> Value {
    json!({ "version": version, "created_time": "2026-11-23T00:00:00Z", "deletion_time": if deleted { "2026-11-23T01:00:00Z" } else { "" }, "destroyed": destroyed })
}

fn handle(kv: &Mutex<Kv>, req: &Req) -> Resp {
    let mut kv = kv.lock().unwrap();
    if let Some(mut hook) = kv.before_request.take() {
        let answer = hook(req, &mut kv);
        kv.before_request.get_or_insert(hook);
        if let Some(answer) = answer {
            return answer;
        }
    }
    if req.header("x-vault-token") != Some(TOKEN) || kv.revoked {
        return Resp::json(403, json!({ "errors": ["permission denied"] }));
    }
    let (path, query) = req.path.split_once('?').unwrap_or((&req.path, ""));
    let path = path.replace("%20", " ");
    if path == "/v1/sys/internal/ui/mounts" {
        return Resp::json(200, json!({ "data": { "secret": {
            "FPMS-NT-V2/": { "type": "kv", "options": { "version": "2" } },
            "cubbyhole/": { "type": "cubbyhole" },
            "old/": { "type": "kv", "options": null }
        } } }));
    }
    if path == "/v1/auth/token/lookup-self" {
        return Resp::json(200, json!({ "data": { "policies": ["root"] } }));
    }
    let Some(rest) = path.strip_prefix("/v1/FPMS-NT-V2/") else { return Resp::json(404, json!({ "errors": [] })) };
    let (kind, key) = rest.split_once('/').unwrap_or((rest, ""));
    let body = req.json();
    let versions_of = |b: &Value| -> Vec<usize> { b["versions"].as_array().map(|a| a.iter().filter_map(Value::as_u64).map(|v| v as usize).collect()).unwrap_or_default() };
    match (req.method.as_str(), kind) {
        ("GET", "metadata") if query.contains("list=true") => {
            let prefix = key.to_string();
            let mut names: Vec<String> = kv
                .secrets
                .keys()
                .filter_map(|p| p.strip_prefix(&prefix))
                .map(|rest| match rest.split_once('/') { Some((dir, _)) => format!("{dir}/"), None => rest.to_string() })
                .collect();
            names.sort();
            names.dedup();
            if names.is_empty() {
                return Resp::json(404, json!({ "errors": [] }));
            }
            Resp::json(200, json!({ "data": { "keys": names } }))
        }
        ("GET", "metadata") => match kv.secrets.get(key) {
            None => Resp::json(404, json!({ "errors": [] })),
            Some(list) => {
                let versions: Map<String, Value> = list.iter().enumerate().map(|(i, (_, d, x))| ((i + 1).to_string(), meta(i + 1, *d, *x))).collect();
                Resp::json(200, json!({ "data": { "current_version": list.len(), "updated_time": "2026-11-23T02:00:00Z", "versions": versions } }))
            }
        },
        ("GET", "data") => {
            let Some(list) = kv.secrets.get(key) else { return Resp::json(404, json!({ "errors": [] })) };
            let wanted = query.strip_prefix("version=").and_then(|v| v.parse::<usize>().ok()).unwrap_or(list.len());
            let Some((data, deleted, destroyed)) = list.get(wanted - 1) else { return Resp::json(404, json!({ "errors": [] })) };
            if *deleted || *destroyed {
                return Resp::json(404, json!({ "data": { "data": null, "metadata": meta(wanted, *deleted, *destroyed) } }));
            }
            json_text(200, format!(r#"{{"data":{{"data":{data},"metadata":{}}}}}"#, meta(wanted, false, false)))
        }
        ("POST", "data") => {
            let cas = body["options"]["cas"].as_u64().unwrap() as usize;
            let current = kv.secrets.get(key).map(Vec::len).unwrap_or(0);
            if cas != current {
                return Resp::json(400, json!({ "errors": ["check-and-set parameter did not match the current version"] }));
            }
            let list = kv.secrets.entry(key.to_string()).or_default();
            list.push((posted_data(req), false, false));
            Resp::json(200, json!({ "data": { "version": list.len() } }))
        }
        ("DELETE", "data") => {
            if let Some(last) = kv.secrets.get_mut(key).and_then(|l| l.last_mut()) {
                last.1 = true;
            }
            Resp::text(204, "")
        }
        ("POST", "delete") | ("POST", "undelete") | ("PUT", "destroy") => {
            let list = kv.secrets.get_mut(key).unwrap();
            for v in versions_of(&body) {
                let entry = &mut list[v - 1];
                match kind {
                    "delete" => entry.1 = true,
                    "undelete" => entry.1 = false,
                    _ => {
                        entry.2 = true;
                        entry.0 = "null".into();
                    }
                }
            }
            Resp::text(204, "")
        }
        _ => Resp::json(405, json!({ "errors": ["unsupported"] })),
    }
}

async fn fake() -> (Mock, Arc<Mutex<Kv>>) {
    let kv: Arc<Mutex<Kv>> = Arc::default();
    let state = Arc::clone(&kv);
    (serve(move |req| handle(&state, req)).await, kv)
}

fn target(mock: &Mock, token: &str) -> Target {
    Target::new(&mock.url, Zeroizing::new(token.to_string())).unwrap()
}

fn data(pairs: &[(&str, &str)]) -> Map<String, Value> {
    pairs.iter().map(|(k, v)| ((*k).to_string(), Value::String((*v).to_string()))).collect()
}

#[tokio::test]
async fn write_uses_check_and_set_and_never_overwrites_a_newer_version() {
    let (mock, _) = fake().await;
    let t = target(&mock, TOKEN);
    assert_eq!(write(&t, DEFAULT_MOUNT, "auth/uat", &data(&[("A", "1")]), 0).await.unwrap(), 1);
    // A create on an existing secret is refused.
    assert_eq!(write(&t, DEFAULT_MOUNT, "auth/uat", &data(&[("A", "x")]), 0).await.unwrap_err().code, "CONFLICT");
    assert_eq!(write(&t, DEFAULT_MOUNT, "auth/uat", &data(&[("A", "2")]), 1).await.unwrap(), 2);
    // Someone else wrote version 2 meanwhile: an edit made on version 1 does not land.
    let stale = write(&t, DEFAULT_MOUNT, "auth/uat", &data(&[("A", "stale")]), 1).await.unwrap_err();
    assert_eq!(stale.code, "CONFLICT");
    assert!(stale.message_zh.contains("第 1 版"));
    let now = read(&t, DEFAULT_MOUNT, "auth/uat", None).await.unwrap().unwrap();
    assert_eq!((now.version, now.data.unwrap()["A"].as_str().unwrap()), (2, "2"));
    let sent = mock.requests().into_iter().find(|r| r.method == "POST").unwrap();
    assert_eq!(sent.header("x-vault-token"), Some(TOKEN));
    assert_eq!(sent.json()["options"]["cas"], json!(0));
}

#[tokio::test]
async fn read_versions_delete_undelete_and_destroy() {
    let (mock, _) = fake().await;
    let t = target(&mock, TOKEN);
    write(&t, DEFAULT_MOUNT, "auth/uat", &data(&[("A", "1")]), 0).await.unwrap();
    write(&t, DEFAULT_MOUNT, "auth/uat", &data(&[("A", "2")]), 1).await.unwrap();
    assert_eq!(read(&t, DEFAULT_MOUNT, "auth/uat", Some(1)).await.unwrap().unwrap().data.unwrap()["A"], json!("1"));

    delete(&t, DEFAULT_MOUNT, "auth/uat", &[]).await.unwrap();
    let gone = read(&t, DEFAULT_MOUNT, "auth/uat", None).await.unwrap().unwrap();
    assert!(gone.deleted && gone.data.is_none() && gone.version == 2);
    undelete(&t, DEFAULT_MOUNT, "auth/uat", &[2]).await.unwrap();
    assert!(!read(&t, DEFAULT_MOUNT, "auth/uat", None).await.unwrap().unwrap().deleted);

    delete(&t, DEFAULT_MOUNT, "auth/uat", &[1]).await.unwrap();
    destroy(&t, DEFAULT_MOUNT, "auth/uat", &[1]).await.unwrap();
    let history = versions(&t, DEFAULT_MOUNT, "auth/uat").await.unwrap().unwrap();
    assert_eq!(history.current_version, 2);
    assert_eq!(history.versions.iter().map(|v| (v.version, v.destroyed, v.deletion_time.is_some(), v.deleted)).collect::<Vec<_>>(), vec![(2, false, false, false), (1, true, true, true)]);
    assert!(read(&t, DEFAULT_MOUNT, "auth/uat", Some(1)).await.unwrap().unwrap().destroyed);

    assert!(read(&t, DEFAULT_MOUNT, "never/there", None).await.unwrap().is_none());
    assert!(versions(&t, DEFAULT_MOUNT, "never/there").await.unwrap().is_none());
    assert_eq!(undelete(&t, DEFAULT_MOUNT, "auth/uat", &[]).await.unwrap_err().code, "INVALID_ARGS");
    assert_eq!(destroy(&t, DEFAULT_MOUNT, "auth/uat", &[0]).await.unwrap_err().code, "INVALID_ARGS");
}

#[tokio::test]
async fn list_shows_folders_first_and_an_unknown_folder_as_empty() {
    let (mock, _) = fake().await;
    let t = target(&mock, TOKEN);
    for path in ["auth/uat", "auth/uat-st", "captcha/uat", "top"] {
        write(&t, DEFAULT_MOUNT, path, &data(&[("K", "v")]), 0).await.unwrap();
    }
    assert_eq!(list(&t, DEFAULT_MOUNT, "").await.unwrap(), vec!["auth/", "captcha/", "top"]);
    assert_eq!(list(&t, DEFAULT_MOUNT, "auth").await.unwrap(), vec!["uat", "uat-st"]);
    assert!(list(&t, DEFAULT_MOUNT, "nothing").await.unwrap().is_empty());
    let asked = mock.requests().into_iter().rev().find(|r| r.method == "GET").unwrap();
    assert_eq!(asked.path, "/v1/FPMS-NT-V2/metadata/nothing/?list=true");
    assert!(list(&t, "bad/mount", "").await.is_err());
    assert!(list(&t, DEFAULT_MOUNT, "../sys").await.is_err());
}

#[tokio::test]
async fn an_expired_or_wrong_token_is_reported_as_rejected_credentials() {
    let (mock, kv) = fake().await;
    assert_eq!(list(&target(&mock, "hvs.wrong-token-000"), DEFAULT_MOUNT, "").await.unwrap_err().code, "CREDENTIALS_REJECTED");
    let t = target(&mock, TOKEN);
    check(&t).await.unwrap();
    kv.lock().unwrap().revoked = true;
    let error = read(&t, DEFAULT_MOUNT, "auth/uat", None).await.unwrap_err();
    assert_eq!(error.code, "CREDENTIALS_REJECTED");
    assert!(!error.message_en.contains(TOKEN));
    assert_eq!(check(&t).await.unwrap_err().code, "CREDENTIALS_REJECTED");
}

#[tokio::test]
async fn compare_keys_returns_field_names_only() {
    let (left_mock, _) = fake().await;
    let (right_mock, _) = fake().await;
    let (l, r) = (target(&left_mock, TOKEN), target(&right_mock, TOKEN));
    write(&l, DEFAULT_MOUNT, "auth/uat", &data(&[("DB_HOST", "left-host"), ("PASSKEY_ORIGIN", "left-origin"), ("SHARED", "left-shared")]), 0).await.unwrap();
    write(&r, DEFAULT_MOUNT, "auth/uat", &data(&[("SHARED", "right-shared"), ("LEGACY", "right-legacy")]), 0).await.unwrap();
    let compared = compare_keys((&l, DEFAULT_MOUNT, "auth/uat"), (&r, DEFAULT_MOUNT, "auth/uat")).await.unwrap();
    assert_eq!(compared.missing_on_right, vec!["DB_HOST", "PASSKEY_ORIGIN"]);
    assert_eq!(compared.only_on_right, vec!["LEGACY"]);
    assert_eq!(compared.in_both, vec!["SHARED"]);
    let wire = serde_json::to_string(&compared).unwrap();
    for value in ["left-host", "left-origin", "left-shared", "right-shared", "right-legacy"] {
        assert!(!wire.contains(value), "value {value} leaked into {wire}");
    }
    let absent = compare_keys((&l, DEFAULT_MOUNT, "only/left"), (&r, DEFAULT_MOUNT, "only/left")).await.unwrap();
    assert!(!absent.left_exists && !absent.right_exists);
    // Nothing on either side: no field at all, not an unnamed one.
    assert!(absent.fields.is_empty(), "{:?}", absent.fields);
}

#[tokio::test]
async fn compare_keys_reads_each_side_at_its_own_path_and_gives_every_nested_field_a_status_without_values() {
    let (mock, _) = fake().await;
    let t = target(&mock, TOKEN);
    let left: Map<String, Value> = json!({
        "DB_HOST": "pg-left", "PORT": 5432,
        "SIGNING": { "verify": { "requesters": { "jackpot": { "keys": ["left-key"] }, "fpms": { "keys": ["fpms-key"] } } } },
        "ONLY_LEFT": "left-only-value"
    }).as_object().unwrap().clone();
    let right: Map<String, Value> = json!({
        "DB_HOST": "pg-right", "PORT": 5432,
        "SIGNING": { "verify": { "requesters": { "jackpot": { "keys": ["right-key"] } } } },
        "ONLY_RIGHT": { "a": 1 }
    }).as_object().unwrap().clone();
    write(&t, DEFAULT_MOUNT, "admin/local", &left, 0).await.unwrap();
    write(&t, DEFAULT_MOUNT, "admin/qat-swim", &right, 0).await.unwrap();
    let compared = compare_keys((&t, DEFAULT_MOUNT, "admin/local"), (&t, DEFAULT_MOUNT, "admin/qat-swim")).await.unwrap();
    assert!(compared.left_exists && compared.right_exists);
    assert_eq!((compared.path.as_str(), compared.right_path.as_str()), ("admin/local", "admin/qat-swim"));
    let got: Vec<(String, &str)> = compared.fields.iter().map(|f| (f.path.clone(), f.status)).collect();
    assert_eq!(got, vec![
        ("DB_HOST".to_owned(), "different"),
        ("ONLY_LEFT".to_owned(), "left_only"),
        ("ONLY_RIGHT".to_owned(), "right_only"),
        ("PORT".to_owned(), "same"),
        ("SIGNING.verify.requesters.fpms".to_owned(), "left_only"),
        ("SIGNING.verify.requesters.jackpot.keys[0]".to_owned(), "different"),
    ]);
    let wire = serde_json::to_string(&compared).unwrap();
    for value in ["pg-left", "pg-right", "left-key", "right-key", "fpms-key", "left-only-value", "5432"] {
        assert!(!wire.contains(value), "value {value} leaked into {wire}");
    }
}

#[tokio::test]
async fn mounts_lists_kv_mounts_with_their_version() {
    let (mock, _) = fake().await;
    let found = mounts(&target(&mock, TOKEN)).await.unwrap();
    assert_eq!(found, vec![Mount { path: "FPMS-NT-V2".into(), version: "2".into() }, Mount { path: "old".into(), version: "1".into() }]);
}

#[tokio::test]
async fn an_address_nobody_answers_is_unreachable_not_a_hang() {
    // Bind and drop: nothing listens on this port now.
    let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    let t = Target::new(&format!("http://127.0.0.1:{port}"), Zeroizing::new(TOKEN.into())).unwrap();
    let error = list(&t, DEFAULT_MOUNT, "").await.unwrap_err();
    assert_eq!(error.code, "UNREACHABLE", "{error:?}");
}

#[test]
fn oversized_or_odd_secrets_are_refused_before_sending() {
    let mut big = Map::new();
    for i in 0..=MAX_FIELDS {
        big.insert(format!("K{i}"), json!("v"));
    }
    assert!(check_data(&big).is_err());
    assert!(check_data(&data(&[("", "v")])).is_err());
    assert!(check_data(&data(&[("A\nB", "v")])).is_err());
    assert!(check_data(&data(&[("OK", "v")])).is_ok());
}

/// A short check against a real Vault (`docker run hashicorp/vault server -dev`), so the fake above is not the only
/// judge of the wire format. Run with PENGUIN_REAL_VAULT_ADDR and PENGUIN_REAL_VAULT_TOKEN set to a throwaway dev
/// server's address and root token; it mounts its own KV v2 `FPMS-NT-V2` there.
#[tokio::test]
#[ignore = "needs a throwaway dev Vault: PENGUIN_REAL_VAULT_ADDR / PENGUIN_REAL_VAULT_TOKEN"]
async fn a_real_dev_vault_agrees_with_the_fake() {
    let address = std::env::var("PENGUIN_REAL_VAULT_ADDR").expect("PENGUIN_REAL_VAULT_ADDR");
    let token = std::env::var("PENGUIN_REAL_VAULT_TOKEN").expect("PENGUIN_REAL_VAULT_TOKEN");
    let mounted = reqwest::Client::new()
        .post(format!("{address}/v1/sys/mounts/{DEFAULT_MOUNT}"))
        .header("X-Vault-Token", &token)
        .json(&json!({ "type": "kv", "options": { "version": "2" } }))
        .send()
        .await
        .unwrap();
    assert!(mounted.status().is_success() || mounted.status().as_u16() == 400, "mount: {}", mounted.status());
    let t = Target::new(&address, Zeroizing::new(token.clone())).unwrap();
    check(&t).await.unwrap();
    assert!(mounts(&t).await.unwrap().iter().any(|m| m.path == DEFAULT_MOUNT && m.version == "2"));

    let v1 = write(&t, DEFAULT_MOUNT, "auth/uat", &data(&[("DB_HOST", "pg-uat"), ("PASSKEY_ORIGIN", "https://uat.example.invalid")]), 0).await.unwrap();
    assert_eq!(v1, 1);
    // Creating again with cas 0, or changing on a stale base, is refused: nothing is overwritten.
    assert_eq!(write(&t, DEFAULT_MOUNT, "auth/uat", &data(&[("X", "y")]), 0).await.unwrap_err().code, "CONFLICT");
    let v2 = write(&t, DEFAULT_MOUNT, "auth/uat", &data(&[("DB_HOST", "pg-uat-2")]), 1).await.unwrap();
    assert_eq!(v2, 2);
    assert_eq!(write(&t, DEFAULT_MOUNT, "auth/uat", &data(&[("DB_HOST", "lost")]), 1).await.unwrap_err().code, "CONFLICT");
    write(&t, DEFAULT_MOUNT, "auth/uat-swim-kyc", &data(&[("DB_HOST", "pg-swim")]), 0).await.unwrap();

    assert_eq!(list(&t, DEFAULT_MOUNT, "").await.unwrap(), vec!["auth/"]);
    assert_eq!(list(&t, DEFAULT_MOUNT, "auth").await.unwrap(), vec!["uat", "uat-swim-kyc"]);
    let latest = read(&t, DEFAULT_MOUNT, "auth/uat", None).await.unwrap().unwrap();
    assert_eq!((latest.version, latest.data.unwrap()["DB_HOST"].clone()), (2, json!("pg-uat-2")));
    assert_eq!(read(&t, DEFAULT_MOUNT, "auth/uat", Some(1)).await.unwrap().unwrap().data.unwrap()["DB_HOST"], json!("pg-uat"));
    assert!(read(&t, DEFAULT_MOUNT, "auth/never", None).await.unwrap().is_none());

    delete(&t, DEFAULT_MOUNT, "auth/uat", &[]).await.unwrap();
    let gone = read(&t, DEFAULT_MOUNT, "auth/uat", None).await.unwrap().unwrap();
    assert!(gone.deleted && gone.data.is_none(), "{gone:?}");
    undelete(&t, DEFAULT_MOUNT, "auth/uat", &[2]).await.unwrap();
    assert!(read(&t, DEFAULT_MOUNT, "auth/uat", None).await.unwrap().unwrap().data.is_some());
    destroy(&t, DEFAULT_MOUNT, "auth/uat", &[1]).await.unwrap();
    let history = versions(&t, DEFAULT_MOUNT, "auth/uat").await.unwrap().unwrap();
    assert_eq!(history.current_version, 2);
    assert!(history.versions.iter().any(|v| v.version == 1 && v.destroyed));

    let compared = compare_keys((&t, DEFAULT_MOUNT, "auth/uat-swim-kyc"), (&t, DEFAULT_MOUNT, "auth/uat-swim-kyc")).await.unwrap();
    assert_eq!(compared.in_both, vec!["DB_HOST"]);
    assert!(!serde_json::to_string(&compared).unwrap().contains("pg-swim"));

    let wrong = Target::new(&address, Zeroizing::new("not-the-token".into())).unwrap();
    let refused = list(&wrong, DEFAULT_MOUNT, "").await.unwrap_err();
    assert_eq!(refused.code, "CREDENTIALS_REJECTED");
    assert!(!format!("{refused:?}").contains(&token));
}

#[test]
fn a_mount_is_one_kv_name_never_a_vault_api_root() {
    assert_eq!(check_mount("/FPMS-NT-V2/").unwrap(), "FPMS-NT-V2");
    for bad in ["sys", "SYS", "auth", "identity", "a/b", "..", "", "x y"] {
        assert_eq!(check_mount(bad).unwrap_err().code, "INVALID_ARGS", "{bad:?}");
    }
}

#[test]
fn a_field_path_reads_one_text_and_never_shows_a_value() {
    let key = "ab".repeat(32);
    let signing = json!({ "verify": { "requesters": { "fpms-nt-payment": { "keys": [key, "older"] } } } });
    let data: Map<String, Value> = serde_json::from_value(json!({
        "REQUEST_SIGNING": signing,
        // Vault often keeps JSON as text: a step into it reads the JSON.
        "AS_TEXT": signing.to_string(),
        "PLAIN": "x",
    }))
    .unwrap();
    for field in ["REQUEST_SIGNING.verify.requesters.fpms-nt-payment.keys[0]", "AS_TEXT.verify.requesters.fpms-nt-payment.keys[0]"] {
        assert_eq!(text_at(&data, field).unwrap().as_str(), key, "{field}");
    }
    assert_eq!(text_at(&data, "REQUEST_SIGNING.verify.requesters.fpms-nt-payment.keys[1]").unwrap().as_str(), "older");
    for (field, code) in [
        ("REQUEST_SIGNING.verify.requesters.other.keys[0]", "FAILED"),
        ("REQUEST_SIGNING.verify.requesters.fpms-nt-payment.keys[9]", "FAILED"),
        ("REQUEST_SIGNING.verify", "FAILED"),
        ("PLAIN.deeper", "FAILED"),
        ("", "INVALID_ARGS"),
        ("a..b", "INVALID_ARGS"),
        ("[0]", "INVALID_ARGS"),
        ("a[x]", "INVALID_ARGS"),
        ("a[0", "INVALID_ARGS"),
        ("a[]", "INVALID_ARGS"),
    ] {
        let error = text_at(&data, field).unwrap_err();
        assert_eq!(error.code, code, "{field}: {error:?}");
        assert!(!format!("{error:?}").contains(&key), "{field}");
    }
}

#[path = "patch_fake_tests.rs"]
mod patch_fake;
