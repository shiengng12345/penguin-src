//! `vault_patch` end to end against the fake KV v2 server (versions, soft delete, destroy, check-and-set), with
//! faults injected through its `before_request` hook. Synthetic values only.
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};

use super::super::patch::{apply, plan, PatchArgs, Plan};
use super::{fake, json_text, meta, posted_data, target, Kv, DEFAULT_MOUNT, TOKEN};
use crate::ai_bridge::BridgeError;
use crate::ops::http::mock::{Mock, Req, Resp};

const AUTH: &str = "auth/uat-swim-player-internal-route-hmac-r1";
const CCMS: &str = "ccms/uat-swim-player-internal-route-hmac-r1";

fn put(kv: &Arc<Mutex<Kv>>, path: &str, raw: &str) {
    kv.lock().unwrap().secrets.entry(path.into()).or_default().push((raw.into(), false, false));
}

/// (latest version, its stored text).
fn latest(kv: &Arc<Mutex<Kv>>, path: &str) -> (usize, String) {
    let kv = kv.lock().unwrap();
    let list = &kv.secrets[path];
    (list.len(), list.last().unwrap().0.clone())
}

fn stored(kv: &Arc<Mutex<Kv>>, path: &str, version: usize) -> Value {
    serde_json::from_str(&kv.lock().unwrap().secrets[path][version - 1].0).unwrap()
}

fn hook(kv: &Arc<Mutex<Kv>>, f: impl FnMut(&Req, &mut Kv) -> Option<Resp> + Send + 'static) {
    kv.lock().unwrap().before_request = Some(Box::new(f));
}

fn posts(mock: &Mock) -> Vec<Req> {
    mock.requests().into_iter().filter(|r| r.method == "POST").collect()
}

fn args(v: Value) -> PatchArgs {
    serde_json::from_value(v).unwrap()
}

/// `REQUEST_SIGNING` as a native object, or as JSON text (pretty, as people paste it).
fn signing(value: Value, as_text: bool) -> Value {
    if as_text { Value::String(serde_json::to_string_pretty(&value).unwrap()) } else { value }
}

/// The receiving side (auth) and the sending side (ccms), each with unrelated fields.
fn seed_pair(kv: &Arc<Mutex<Kv>>, as_text: bool) {
    let fpms = "f".repeat(64);
    let auth = json!({ "DB_HOST": "pg-auth-uat", "RATE": 1.5, "REQUEST_SIGNING": signing(json!({ "verify": { "requesters": { "fpms": { "keys": [fpms] } } } }), as_text) });
    put(kv, AUTH, &json!({ "DB_HOST": "pg-auth-uat-old" }).to_string());
    put(kv, AUTH, &auth.to_string());
    let ccms = json!({ "OTHER": "x", "REQUEST_SIGNING": signing(json!({ "sign": { "receivers": { "player": { "keys": ["a".repeat(64), "b".repeat(64)] } } } }), as_text) });
    put(kv, CCMS, &ccms.to_string());
}

fn hmac_args() -> PatchArgs {
    args(json!({
        "site": "CP", "env": "UAT", "mount": DEFAULT_MOUNT,
        "sources": [ { "id": "ccms_key", "generate": { "bytes": 32, "encoding": "hex" } } ],
        "targets": [
            { "path": AUTH, "ops": [
                { "op": "test", "path": "REQUEST_SIGNING.verify.requesters", "type": "object" },
                { "op": "append", "path": "REQUEST_SIGNING.verify.requesters.ccms.keys", "source": "ccms_key", "createParents": true } ] },
            { "path": CCMS, "ops": [ { "op": "append", "path": "REQUEST_SIGNING.sign.receivers.player.keys", "source": "ccms_key" } ] }
        ]
    }))
}

/// `REQUEST_SIGNING` of a stored version, opened when it is text.
fn rs(v: &Value) -> Value {
    match &v["REQUEST_SIGNING"] {
        Value::String(t) => serde_json::from_str(t).unwrap(),
        other => other.clone(),
    }
}

fn generated(p: &Plan) -> String {
    p.sources[0].value.as_str().unwrap().to_owned()
}

/// None of `secrets` appears in anything the AI could see.
fn assert_no_value(secrets: &[&str], seen: &[String]) {
    for secret in secrets {
        for text in seen {
            assert!(!text.contains(secret), "a value leaked into {}", text.chars().take(300).collect::<String>());
        }
    }
}

fn wire(e: &BridgeError) -> String {
    serde_json::to_string(e).unwrap() + &format!("{e:?}")
}

#[tokio::test]
async fn the_hmac_pair_lands_the_same_new_key_on_both_sides_in_both_shapes() {
    for as_text in [false, true] {
        let (mock, kv) = fake().await;
        let t = target(&mock, TOKEN);
        seed_pair(&kv, as_text);
        let (_, auth_before) = latest(&kv, AUTH);
        let p = plan(&t, hmac_args()).await.unwrap();
        let key = generated(&p);
        assert!(crate::client_signing::valid_signing_key(&key));
        let result = apply(&t, &p).await.unwrap();

        let (auth, ccms) = (stored(&kv, AUTH, 3), stored(&kv, CCMS, 2));
        assert_eq!(rs(&auth)["verify"]["requesters"]["ccms"]["keys"], json!([key]));
        assert_eq!(rs(&auth)["verify"]["requesters"]["fpms"]["keys"], json!(["f".repeat(64)]));
        assert_eq!(rs(&ccms)["sign"]["receivers"]["player"]["keys"], json!(["a".repeat(64), "b".repeat(64), key]));
        assert_eq!((auth["DB_HOST"].clone(), ccms["OTHER"].clone()), (json!("pg-auth-uat"), json!("x")));
        if as_text {
            // The text field is the old text with one insertion: no other byte moved.
            let old = serde_json::from_str::<Value>(&auth_before).unwrap()["REQUEST_SIGNING"].as_str().unwrap().to_owned();
            let new = auth["REQUEST_SIGNING"].as_str().unwrap().to_owned();
            let head = old.bytes().zip(new.bytes()).take_while(|(a, b)| a == b).count();
            let tail = old.bytes().rev().zip(new.bytes().rev()).take_while(|(a, b)| a == b).count().min(old.len() - head);
            assert_eq!(head + tail, old.len(), "more than one insertion");
        }

        let sent = posts(&mock);
        assert_eq!(sent.len(), 2);
        assert!(sent[0].path.ends_with(AUTH) && sent[1].path.ends_with(CCMS));
        assert_eq!((sent[0].json()["options"]["cas"].clone(), sent[1].json()["options"]["cas"].clone()), (json!(2), json!(1)));

        assert_eq!(result["status"], "applied");
        let t0 = &result["targets"][0];
        assert_eq!((t0["baseVersion"].clone(), t0["version"].clone()), (json!(2), json!(3)));
        assert_eq!(t0["storedAsText"], if as_text { json!(["REQUEST_SIGNING"]) } else { json!([]) });
        assert_eq!(
            t0["changes"],
            json!([
                { "op": "add", "path": "REQUEST_SIGNING.verify.requesters.ccms", "shape": { "type": "object", "keys": ["keys"] }, "from": "parent" },
                { "op": "add", "path": "REQUEST_SIGNING.verify.requesters.ccms.keys", "shape": { "type": "array", "items": 1 }, "from": "parent" },
                { "op": "append", "path": "REQUEST_SIGNING.verify.requesters.ccms.keys[0]", "shape": { "type": "string", "length": 64 }, "from": "generated:ccms_key" }
            ])
        );
        assert_eq!(result["targets"][1]["changes"][0]["path"], "REQUEST_SIGNING.sign.receivers.player.keys[2]");
        let shown = [result.to_string(), serde_json::to_string_pretty(&hmac_args()).unwrap(), format!("{p:?}")];
        assert_no_value(&[&key, &"f".repeat(64), &"a".repeat(64)], &shown);
    }
}

#[tokio::test]
async fn untouched_numbers_are_sent_back_byte_for_byte() {
    let (mock, kv) = fake().await;
    let t = target(&mock, TOKEN);
    let raw = r#"{"A":"x","BIG":1234567890123456789012345,"E":1e3,"RATE":1.50,"T":"{\"n\": 1.50, \"e\": 1E+3}"}"#;
    put(&kv, "app/uat", raw);
    let p = plan(&t, args(json!({ "site": "CP", "env": "UAT", "mount": DEFAULT_MOUNT, "targets": [ { "path": "app/uat", "ops": [
        { "op": "add", "path": "B", "value": "y" }, { "op": "add", "path": "T.k", "value": 2 } ] } ] }))).await.unwrap();
    apply(&t, &p).await.unwrap();
    assert_eq!(latest(&kv, "app/uat"), (2, r#"{"A":"x","BIG":1234567890123456789012345,"E":1e3,"RATE":1.50,"T":"{\"n\": 1.50, \"e\": 1E+3, \"k\": 2}","B":"y"}"#.to_owned()));
}

#[tokio::test]
async fn a_change_during_the_dialog_or_a_same_version_delete_writes_nothing() {
    for fault in ["new version", "soft delete"] {
        let (mock, kv) = fake().await;
        let t = target(&mock, TOKEN);
        seed_pair(&kv, true);
        let p = plan(&t, hmac_args()).await.unwrap();
        match fault {
            "new version" => put(&kv, CCMS, &json!({ "OTHER": "someone else" }).to_string()),
            _ => kv.lock().unwrap().secrets.get_mut(AUTH).unwrap().last_mut().unwrap().1 = true,
        }
        assert_eq!(apply(&t, &p).await.unwrap_err().code, "CONFLICT", "{fault}");
        assert!(posts(&mock).is_empty(), "{fault}");
    }
}

#[tokio::test]
async fn a_race_after_the_reread_is_stopped_by_check_and_set() {
    let (mock, kv) = fake().await;
    let t = target(&mock, TOKEN);
    seed_pair(&kv, false);
    let p = plan(&t, hmac_args()).await.unwrap();
    hook(&kv, |req, kv| {
        if req.method == "POST" {
            kv.secrets.get_mut(AUTH).unwrap().push((json!({ "DB_HOST": "raced" }).to_string(), false, false));
        }
        None
    });
    assert_eq!(apply(&t, &p).await.unwrap_err().code, "CONFLICT");
    assert_eq!(posts(&mock).len(), 1);
    assert_eq!(latest(&kv, AUTH).1, json!({ "DB_HOST": "raced" }).to_string());
    assert_eq!(latest(&kv, CCMS).0, 1);
}

/// Target 1 written, target 2 refused: PARTIAL_APPLY, target 1 kept, and a ready repair that copies the key Penguin
/// wrote (pinned to that version) into target 2.
#[tokio::test]
async fn a_failed_second_write_keeps_the_first_and_its_repair_finishes_the_pair() {
    for (fault, code) in [("cas", "CONFLICT"), ("403", "CREDENTIALS_REJECTED")] {
        let (mock, kv) = fake().await;
        let t = target(&mock, TOKEN);
        seed_pair(&kv, true);
        let p = plan(&t, hmac_args()).await.unwrap();
        let key = generated(&p);
        let mut seen = 0;
        hook(&kv, move |req, kv| {
            if req.method != "POST" {
                return None;
            }
            seen += 1;
            match (seen, fault) {
                (2, "cas") => {
                    let bumped = kv.secrets[CCMS][0].0.clone();
                    kv.secrets.get_mut(CCMS).unwrap().push((bumped, false, false));
                    None
                }
                (2, _) => Some(Resp::json(403, json!({ "errors": ["permission denied"] }))),
                _ => None,
            }
        });
        let error = apply(&t, &p).await.unwrap_err();
        assert_eq!(error.code, "PARTIAL_APPLY", "{fault}");
        let details = error.details.as_deref().unwrap().clone();
        assert_eq!(details["failed"]["code"], code);
        assert_eq!((details["written"][0]["path"].clone(), details["written"][0]["version"].clone()), (json!(AUTH), json!(3)));
        assert_eq!(rs(&stored(&kv, AUTH, 3))["verify"]["requesters"]["ccms"]["keys"], json!([key]));
        let retry = details["retry"].clone();
        assert_eq!(retry["sources"], json!([{ "id": "ccms_key", "copyFrom": { "mount": DEFAULT_MOUNT, "path": AUTH, "field": "REQUEST_SIGNING.verify.requesters.ccms.keys[0]", "version": 3 } }]));
        assert_no_value(&[&key], &[wire(&error)]);
        kv.lock().unwrap().before_request = None;

        // Target 1 moves on (v4, its key list changed) before the repair: the repair still copies v3's key.
        let mut moved = stored(&kv, AUTH, 3);
        let mut inner = rs(&moved);
        inner["verify"]["requesters"]["ccms"]["keys"] = json!(["d".repeat(64)]);
        moved["REQUEST_SIGNING"] = json!(inner.to_string());
        put(&kv, AUTH, &moved.to_string());

        let before = posts(&mock).len();
        let repair = plan(&t, args(retry.clone())).await.unwrap();
        assert_eq!(repair.sources[0].origin, "copied:ccms_key@v3");
        let done = apply(&t, &repair).await.unwrap();
        assert_eq!(done["status"], "applied");
        let ccms_now = stored(&kv, CCMS, latest(&kv, CCMS).0);
        assert_eq!(rs(&ccms_now)["sign"]["receivers"]["player"]["keys"][2], json!(key));
        assert_no_value(&[&key], &[done.to_string(), format!("{repair:?}")]);
        assert_eq!(posts(&mock).len(), before + 1);

        // The same repair again: the key is already there, nothing is written.
        let again = plan(&t, args(retry)).await.unwrap();
        assert!(again.unchanged());
        let result = apply(&t, &again).await.unwrap();
        assert_eq!((result["status"].clone(), result["targets"][0]["changes"][0]["skipped"].clone()), (json!("unchanged"), json!(true)));
        assert_eq!(posts(&mock).len(), before + 1);
    }
}

/// A POST whose answer is lost: read back once; only base + 1 holding exactly the proposed data counts as written.
#[tokio::test]
async fn a_lost_answer_is_read_back_and_never_resent() {
    for case in ["committed", "committed, then 503", "not committed", "503, not committed", "third version"] {
        let (mock, kv) = fake().await;
        let t = target(&mock, TOKEN);
        seed_pair(&kv, false);
        let p = plan(&t, hmac_args()).await.unwrap();
        let mut seen = 0;
        hook(&kv, move |req, kv| {
            if req.method != "POST" {
                return None;
            }
            seen += 1;
            if seen > 1 {
                return None;
            }
            let list = kv.secrets.get_mut(AUTH).unwrap();
            match case {
                "committed" | "committed, then 503" => list.push((posted_data(req), false, false)),
                "third version" => {
                    list.push((posted_data(req), false, false));
                    list.push((json!({ "DB_HOST": "after" }).to_string(), false, false));
                }
                _ => {}
            }
            // A 5xx is no definite "not written" either.
            Some(if case.contains("503") { Resp::json(503, json!({ "errors": ["standby"] })) } else { Resp::text(0, "") })
        });
        let result = apply(&t, &p).await;
        match case {
            "committed" | "committed, then 503" => {
                let result = result.unwrap();
                assert_eq!((result["targets"][0]["version"].clone(), result["targets"][1]["version"].clone()), (json!(3), json!(2)));
                assert_eq!(posts(&mock).len(), 2);
            }
            _ => {
                let error = result.unwrap_err();
                assert_eq!(error.code, "OUTCOME_UNKNOWN", "{case}");
                let target = &error.details.as_deref().unwrap()["target"];
                assert_eq!((target["baseVersion"].clone(), target["expectedVersion"].clone()), (json!(2), json!(3)));
                assert_eq!(posts(&mock).len(), 1, "{case}: resent or went on");
                assert_eq!(latest(&kv, CCMS).0, 1);
            }
        }
    }
}

#[tokio::test]
async fn an_unknown_answer_on_the_second_secret_comes_with_the_repair() {
    let (mock, kv) = fake().await;
    let t = target(&mock, TOKEN);
    seed_pair(&kv, false);
    let p = plan(&t, hmac_args()).await.unwrap();
    hook(&kv, |req, _| (req.method == "POST" && req.path.ends_with(CCMS)).then(|| Resp::text(0, "")));
    let error = apply(&t, &p).await.unwrap_err();
    assert_eq!(error.code, "OUTCOME_UNKNOWN");
    let details = error.details.as_deref().unwrap();
    assert_eq!(details["written"][0]["version"], 3);
    assert_eq!(details["retry"]["sources"][0]["copyFrom"]["version"], 3);
    assert_no_value(&[&generated(&p)], &[wire(&error)]);
    assert_eq!(posts(&mock).len(), 2);
}

#[tokio::test]
async fn only_live_kv2_secrets_are_patched() {
    let (mock, kv) = fake().await;
    let t = target(&mock, TOKEN);
    let one = |mount: &str, path: &str| args(json!({ "site": "CP", "env": "UAT", "mount": mount, "targets": [ { "path": path, "ops": [ { "op": "add", "path": "B", "value": "y" } ] } ] }));
    put(&kv, "app/live", &json!({ "A": "1" }).to_string());
    for (a, code) in [(one("old", "app/live"), "UNSUPPORTED_MOUNT"), (one("nope", "app/live"), "UNSUPPORTED_MOUNT"), (one(DEFAULT_MOUNT, "app/never"), "NOT_FOUND")] {
        assert_eq!(plan(&t, a).await.unwrap_err().code, code);
    }
    let copy_v1 = args(json!({ "site": "CP", "env": "UAT", "mount": DEFAULT_MOUNT, "sources": [ { "id": "k", "copyFrom": { "mount": "old", "path": "x/y", "field": "K" } } ],
        "targets": [ { "path": "app/live", "ops": [ { "op": "add", "path": "B", "source": "k" } ] } ] }));
    assert_eq!(plan(&t, copy_v1).await.unwrap_err().code, "UNSUPPORTED_MOUNT");

    put(&kv, "app/destroyed", &json!({ "A": "1" }).to_string());
    put(&kv, "app/destroyed", &json!({ "A": "2" }).to_string());
    kv.lock().unwrap().secrets.get_mut("app/destroyed").unwrap()[1] = ("null".into(), true, true);
    put(&kv, "app/deleted", &json!({ "A": "1" }).to_string());
    kv.lock().unwrap().secrets.get_mut("app/deleted").unwrap()[0].1 = true;
    for path in ["app/destroyed", "app/deleted"] {
        let error = plan(&t, one(DEFAULT_MOUNT, path)).await.unwrap_err();
        assert_eq!(error.code, "NOT_LIVE", "{path}");
    }
    let stale = args(json!({ "site": "CP", "env": "UAT", "mount": DEFAULT_MOUNT, "targets": [ { "path": "app/live", "expectedVersion": 7, "ops": [ { "op": "add", "path": "B", "value": "y" } ] } ] }));
    assert_eq!(plan(&t, stale).await.unwrap_err().code, "CONFLICT");
    assert!(posts(&mock).is_empty());

    // A deletion scheduled for later (data still live) is no reason to refuse.
    put(&kv, "app/scheduled", &json!({ "A": "1" }).to_string());
    hook(&kv, |req, kv| {
        let current = kv.secrets["app/scheduled"].clone();
        (req.method == "GET" && req.path.ends_with("/data/app/scheduled")).then(|| {
            let mut m = meta(current.len(), false, false);
            m["deletion_time"] = json!("2099-01-01T00:00:00Z");
            json_text(200, format!(r#"{{"data":{{"data":{},"metadata":{m}}}}}"#, current.last().unwrap().0))
        })
    });
    let p = plan(&t, one(DEFAULT_MOUNT, "app/scheduled")).await.unwrap();
    assert!(p.targets[0].scheduled_deletion);
    assert_eq!(apply(&t, &p).await.unwrap()["targets"][0]["version"], 2);
}

#[tokio::test]
async fn copies_keep_their_type_and_refuse_anything_but_one_showable_value() {
    let (mock, kv) = fake().await;
    let t = target(&mock, TOKEN);
    let secret_text = "s3cr3t-copied-value";
    put(&kv, "src/a", &json!({ "PORT": 5432, "ON": true, "TEXT": secret_text, "OBJ": { "k": 1 }, "LIST": [1], "HIDDEN": "a\u{200B}b", "LONG": "x".repeat(70_000), "NIL": null }).to_string());
    put(&kv, "src/a", &json!({ "TEXT": "newer" }).to_string());
    put(&kv, "dst/b", &json!({ "A": "1" }).to_string());
    let copy_to = |into: &str, field: &str, version: Option<u64>, path: &str| {
        let mut from = json!({ "path": path, "field": field });
        if let Some(v) = version {
            from["version"] = json!(v);
        }
        args(json!({ "site": "CP", "env": "UAT", "mount": DEFAULT_MOUNT, "sources": [ { "id": "k", "copyFrom": from } ],
            "targets": [ { "path": "dst/b", "ops": [ { "op": "add", "path": into, "source": "k" } ] } ] }))
    };
    let copy = |field: &str, version: Option<u64>, path: &str| copy_to("NEW", field, version, path);
    let p = plan(&t, copy("PORT", Some(1), "src/a")).await.unwrap();
    let result = apply(&t, &p).await.unwrap();
    assert_eq!(stored(&kv, "dst/b", 2)["NEW"], json!(5432));
    assert_eq!(result["targets"][0]["changes"][0]["shape"], json!({ "type": "number" }));
    assert_eq!(result["targets"][0]["changes"][0]["from"], "copied:k@v1");

    let p = plan(&t, copy_to("NEW_TEXT", "TEXT", Some(1), "src/a")).await.unwrap();
    assert_eq!(p.sources[0].value, json!(secret_text));
    let result = apply(&t, &p).await.unwrap();
    assert_eq!(stored(&kv, "dst/b", 3)["NEW_TEXT"], json!(secret_text));
    assert_eq!(result["targets"][0]["changes"][0]["shape"], json!({ "type": "string" }));
    assert_no_value(&[secret_text], &[result.to_string(), format!("{p:?}")]);

    kv.lock().unwrap().secrets.get_mut("src/a").unwrap()[0].1 = true;
    for (field, version, path) in [("OBJ", None, "src/a"), ("LIST", None, "src/a"), ("NIL", None, "src/a"), ("MISSING", None, "src/a"), ("TEXT", Some(1), "src/a"), ("TEXT", Some(9), "src/a"), ("TEXT", None, "src/none")] {
        let error = plan(&t, copy(field, version, path)).await.unwrap_err();
        assert_eq!((error.code.as_str(), error.message_en.as_str()), ("FAILED", "Operation failed: that field is not a single value (text, number or true/false) that Penguin can copy"), "{field} {version:?} {path}");
    }
    kv.lock().unwrap().secrets.get_mut("src/a").unwrap()[0].1 = false;
    for field in ["HIDDEN", "LONG"] {
        assert_eq!(plan(&t, copy(field, Some(1), "src/a")).await.unwrap_err().code, "FAILED", "{field}");
    }
}

#[tokio::test]
async fn a_literal_set_answers_the_same_whether_or_not_it_matched() {
    let mut seen = Vec::new();
    for value in ["stored-guess", "wrong-guess!"] {
        let (mock, kv) = fake().await;
        let t = target(&mock, TOKEN);
        put(&kv, "app/uat", &json!({ "A": "stored-guess" }).to_string());
        let p = plan(&t, args(json!({ "site": "CP", "env": "UAT", "mount": DEFAULT_MOUNT, "targets": [ { "path": "app/uat", "ops": [ { "op": "set", "path": "A", "value": value } ] } ] }))).await.unwrap();
        seen.push(apply(&t, &p).await.unwrap());
        assert_eq!(posts(&mock).len(), 1);
    }
    assert_eq!(seen[0], seen[1]);
}

// --- the MCP tool end to end: call_tool (plan → dialog → apply) against the fake Vault ---------------

/// Every place's Vault is the fake; nothing else is reachable.
struct FakeVaultPlaces(String);

impl crate::ops::Places for FakeVaultPlaces {
    fn vault(&self, _site: &str, _env: &str) -> Result<crate::ops::vault::Target, BridgeError> {
        crate::ops::vault::Target::new(&self.0, zeroize::Zeroizing::new(TOKEN.into()))
    }
    fn argocd(&self, _: &str, _: &str) -> Result<crate::ops::argocd::Target, BridgeError> {
        Err(BridgeError::internal("no Argo CD here"))
    }
    fn jenkins(&self) -> Result<crate::ops::jenkins::Target, BridgeError> {
        Err(BridgeError::internal("no Jenkins here"))
    }
    fn grafana(&self) -> Result<crate::ops::grafana::Target, BridgeError> {
        Err(BridgeError::internal("no Grafana here"))
    }
    fn sls(&self) -> Result<crate::ops::sls::Target, BridgeError> {
        Err(BridgeError::internal("no SLS here"))
    }
    fn address(&self, _: &str, _: &str, _: crate::sites::Endpoint) -> Option<String> {
        None
    }
    fn record(&self, _: &str, _: &str, _: crate::sites::Endpoint, _: &str, _: &'static str) {}
}

/// The check point: refuses the rows in `deny` (owner Deny rows in `owner_deny`), keeps every dialog summary, and
/// runs `during` while the owner would be looking at the dialog.
#[derive(Default)]
struct DialogGate {
    deny: Vec<&'static str>,
    owner_deny: Vec<&'static str>,
    asked: Mutex<Vec<(String, crate::ai_bridge::ConfirmSummary)>>,
    during: Mutex<Option<Box<dyn FnMut() + Send>>>,
}

#[async_trait::async_trait]
impl crate::ops::tools::Gate for DialogGate {
    async fn check(&self, cap: &crate::ai_bridge::Capability, _site: Option<&str>, _env: Option<&str>, summary: crate::ai_bridge::ConfirmSummary) -> Result<(), BridgeError> {
        self.asked.lock().unwrap().push((cap.id(), summary));
        if let Some(during) = self.during.lock().unwrap().as_mut() {
            during();
        }
        if self.deny.contains(&cap.id().as_str()) {
            return Err(BridgeError::denied(cap));
        }
        Ok(())
    }
    fn refuses(&self, _tool: &str, cap: &crate::ai_bridge::Capability, _site: Option<&str>, _env: Option<&str>) -> bool {
        self.deny.contains(&cap.id().as_str())
    }
    fn owner_denies(&self, cap: &crate::ai_bridge::Capability, _site: Option<&str>, _env: Option<&str>) -> bool {
        self.owner_deny.contains(&cap.id().as_str())
    }
}

async fn mcp(args: Value, gate: &DialogGate, mock: &Mock) -> Result<Value, BridgeError> {
    crate::ops::tools::call_tool("vault_patch", args, gate, &FakeVaultPlaces(mock.url.clone())).await
}

fn hmac_json() -> Value {
    serde_json::to_value(hmac_args()).unwrap()
}

/// The generated key, read back from target 1 as stored.
fn auth_key(kv: &Arc<Mutex<Kv>>, version: usize) -> String {
    rs(&stored(kv, AUTH, version))["verify"]["requesters"]["ccms"]["keys"][0].as_str().unwrap().to_owned()
}

#[tokio::test]
async fn mcp_the_pair_is_asked_once_with_the_key_in_full_and_answers_without_it() {
    let (mock, kv) = fake().await;
    seed_pair(&kv, true);
    let gate = DialogGate::default();
    let result = mcp(hmac_json(), &gate, &mock).await.unwrap();
    let key = auth_key(&kv, 3);
    assert!(crate::client_signing::valid_signing_key(&key));
    assert_eq!(rs(&stored(&kv, CCMS, 2))["sign"]["receivers"]["player"]["keys"][2], json!(key));
    assert_eq!(result["status"], "applied");
    let sent = posts(&mock);
    assert_eq!(sent.len(), 2);
    assert_eq!((sent[0].json()["options"]["cas"].clone(), sent[1].json()["options"]["cas"].clone()), (json!(2), json!(1)));

    let asked = gate.asked.lock().unwrap();
    assert_eq!(asked.len(), 1, "one dialog for both secrets");
    let (cap, summary) = &asked[0];
    assert_eq!(cap, "vault.write_value");
    assert_eq!(summary.title, "局部修改 Vault 的值");
    assert_eq!(summary.target, format!("CP × UAT · Vault · {DEFAULT_MOUNT}/{AUTH} + {DEFAULT_MOUNT}/{CCMS}"));
    // The owner sees the key in full (plain view and raw diff); the audit's fields and the AI's answer never hold it.
    let readable = summary.readable.as_ref().unwrap();
    let words = serde_json::to_string(readable).unwrap();
    assert!(words.contains(&key), "{words}");
    assert!(!words.contains("\"remove\""), "never a remove row");
    assert!(summary.diff.as_ref().unwrap().1.contains(&key));
    assert!(summary.operation.chars().count() <= 200 && summary.operation.starts_with("patch v2: "), "{}", summary.operation);
    // The first screen of two secrets: one card each, in write order, the key inside each one's JSON (the text field
    // opened to be read); the generated key has its own card (CHECK.md B1).
    let paths: Vec<(&str, u64)> = readable.cards.iter().map(|c| (c.path.as_str(), c.base)).collect();
    assert_eq!(paths, [(AUTH, 2), (CCMS, 1)]);
    // The text field as Vault keeps it, opened by the UI in its own order.
    let opened = |i: usize| serde_json::from_str::<Value>(readable.cards[i].after["REQUEST_SIGNING"].as_str().unwrap()).unwrap();
    assert!(readable.cards.iter().all(|c| c.opened == [json!(["REQUEST_SIGNING"])]), "{:#?}", readable.cards);
    assert_eq!(opened(0)["verify"]["requesters"]["ccms"]["keys"], json!([key]));
    assert_eq!(opened(1)["sign"]["receivers"]["player"]["keys"][2], json!(key));
    assert!(readable.cards[0].notes[0].zh.contains("REQUEST_SIGNING 存的是一段 JSON 文本"), "{:?}", readable.cards[0].notes);
    assert_eq!(readable.sections.len(), 1, "only the source card: {:#?}", readable.sections);
    assert_eq!(readable.sections[0].rows[0].value, crate::ai_bridge::readable::ReadableValue::Code { text: key.clone() });
    let first = crate::ai_bridge::readable::facts("vault_patch", Some("CP"), Some("UAT"), &summary.cleaned());
    assert!(first.strip.is_empty(), "the cards are the first screen: {:#?}", first.strip);
    assert_eq!((first.object.value.zh.as_str(), first.object.sub.as_ref().unwrap().en.as_str()), (format!("{DEFAULT_MOUNT} 下 2 个").as_str(), "Paths below"));
    let audited = crate::ai_bridge::redact::shape(&summary.payload_preview);
    assert_no_value(&[&key, &"f".repeat(64), &"a".repeat(64)], &[result.to_string(), summary.operation.clone(), summary.target.clone(), summary.payload_preview.clone(), audited]);
}

#[tokio::test]
async fn mcp_a_refused_call_reads_nothing() {
    for (deny, owner_deny, code) in [
        (vec!["vault.write_value"], vec![], "PERMISSION_DENIED"),
        (vec!["vault.list"], vec![], "PERMISSION_DENIED"),
        (vec![], vec!["vault.read_value"], "PERMISSION_DENIED"),
    ] {
        let (mock, kv) = fake().await;
        seed_pair(&kv, false);
        let gate = DialogGate { deny: deny.clone(), owner_deny: owner_deny.clone(), ..Default::default() };
        let error = mcp(hmac_json(), &gate, &mock).await.unwrap_err();
        assert_eq!(error.code, code, "{deny:?} {owner_deny:?}");
        assert!(mock.requests().is_empty(), "{deny:?} {owner_deny:?}: reached Vault");
        // Only a refused write is asked (and so audited); a refused read row stops it before any dialog.
        assert_eq!(gate.asked.lock().unwrap().len(), usize::from(deny.contains(&"vault.write_value")));
    }
}

#[tokio::test]
async fn mcp_a_change_during_the_dialog_writes_nothing() {
    let (mock, kv) = fake().await;
    seed_pair(&kv, false);
    let raced = Arc::clone(&kv);
    let during: Box<dyn FnMut() + Send> = Box::new(move || put(&raced, CCMS, &json!({ "OTHER": "someone else" }).to_string()));
    let gate = DialogGate { during: Mutex::new(Some(during)), ..Default::default() };
    let error = mcp(hmac_json(), &gate, &mock).await.unwrap_err();
    assert_eq!(error.code, "CONFLICT");
    assert!(posts(&mock).is_empty());
    assert_eq!((latest(&kv, AUTH).0, latest(&kv, CCMS).0), (2, 2));
}

#[tokio::test]
async fn mcp_a_failed_second_write_returns_a_repair_that_finishes_the_pair_once() {
    let (mock, kv) = fake().await;
    seed_pair(&kv, true);
    let mut seen = 0;
    hook(&kv, move |req, kv| {
        if req.method == "POST" {
            seen += 1;
            if seen == 2 {
                let bumped = kv.secrets[CCMS][0].0.clone();
                kv.secrets.get_mut(CCMS).unwrap().push((bumped, false, false));
            }
        }
        None
    });
    let gate = DialogGate::default();
    let error = mcp(hmac_json(), &gate, &mock).await.unwrap_err();
    assert_eq!(error.code, "PARTIAL_APPLY");
    let key = auth_key(&kv, 3);
    assert_no_value(&[&key], &[wire(&error)]);
    let retry = error.details.as_deref().unwrap()["retry"].clone();
    kv.lock().unwrap().before_request = None;

    // The repair is an ordinary vault_patch: a fresh dialog showing the copied key in full, one more write.
    let before = posts(&mock).len();
    let done = mcp(retry.clone(), &gate, &mock).await.unwrap();
    assert_eq!(done["status"], "applied");
    let ccms = stored(&kv, CCMS, latest(&kv, CCMS).0);
    assert_eq!(rs(&ccms)["sign"]["receivers"]["player"]["keys"][2], json!(key));
    assert_eq!(posts(&mock).len(), before + 1);
    {
        let asked = gate.asked.lock().unwrap();
        assert_eq!(asked.len(), 2, "the owner confirms the repair again");
        assert!(serde_json::to_string(asked[1].1.readable.as_ref().unwrap()).unwrap().contains(&key));
        assert_no_value(&[&key], &[done.to_string(), asked[1].1.operation.clone(), asked[1].1.payload_preview.clone()]);
    }

    // The same repair again: already there, nothing written.
    let again = mcp(retry, &gate, &mock).await.unwrap();
    assert_eq!(again["status"], "unchanged");
    assert_eq!(posts(&mock).len(), before + 1);
}

#[tokio::test]
async fn mcp_an_ai_vault_write_only_creates() {
    let (mock, kv) = fake().await;
    seed_pair(&kv, false);
    let gate = DialogGate::default();
    let places = FakeVaultPlaces(mock.url.clone());
    let write = |path: &str, cas: u64| json!({ "site": "CP", "env": "UAT", "mount": DEFAULT_MOUNT, "path": path, "data": { "A": "b" }, "cas": cas });
    let error = crate::ops::tools::call_tool("vault_write", write(AUTH, 2), &gate, &places).await.unwrap_err();
    assert_eq!(error.code, "INVALID_ARGS");
    assert!(mock.requests().is_empty() && gate.asked.lock().unwrap().is_empty());
    let created = crate::ops::tools::call_tool("vault_write", write("app/new", 0), &gate, &places).await.unwrap();
    assert_eq!(created, json!({ "version": 1 }));
    // The owner's own save on the Vault page still writes a new version.
    assert_eq!(crate::ops::tools::run("vault_write", write(AUTH, 2), &places).await.unwrap(), json!({ "version": 3 }));

    // cas 0 on a secret that exists: refused after a read, before any dialog, pointing to vault_patch.
    let error = crate::ops::tools::call_tool("vault_write", write(AUTH, 0), &gate, &places).await.unwrap_err();
    assert_eq!(error.code, "INVALID_ARGS");
    assert!(error.details.as_deref().unwrap()["fix"].as_str().unwrap().contains("vault_patch"), "{error:?}");
    assert_eq!((posts(&mock).len(), gate.asked.lock().unwrap().len()), (2, 1), "no dialog, no write");
    // Created by someone else while the owner looks at the dialog: Vault's cas 0 refuses, and the AI is told the same.
    let raced = Arc::clone(&kv);
    let during: Box<dyn FnMut() + Send> = Box::new(move || put(&raced, "app/raced", r#"{"X":"1"}"#));
    let racing = DialogGate { during: Mutex::new(Some(during)), ..Default::default() };
    let error = crate::ops::tools::call_tool("vault_write", write("app/raced", 0), &racing, &places).await.unwrap_err();
    assert_eq!(error.code, "INVALID_ARGS");
    assert!(error.message_en.contains("vault_patch"), "{error:?}");
    assert_eq!(latest(&kv, "app/raced"), (1, r#"{"X":"1"}"#.to_owned()));
}

/// One field changed: the popup's first screen holds that field, its old and its new value in full (owner rule: the
/// values are the decision). Also the golden fixture of the dialog's Vault change case.
#[tokio::test]
async fn mcp_one_field_change_shows_old_and_new_on_the_first_screen() {
    let (mock, kv) = fake().await;
    put(&kv, "auth/uat", &json!({ "DB_HOST": "pg-old.example.net:5432", "DB_USER": "auth_svc", "TOKEN_TTL_SECONDS": "7200" }).to_string());
    let gate = DialogGate::default();
    let one = json!({ "site": "CP", "env": "UAT", "mount": DEFAULT_MOUNT, "targets": [ { "path": "auth/uat", "ops": [ { "op": "set", "path": "DB_HOST", "value": "pg-new.example.net:5432" } ] } ] });
    mcp(one, &gate, &mock).await.unwrap();
    let asked = gate.asked.lock().unwrap();
    let summary = &asked[0].1;
    let first = crate::ai_bridge::readable::facts("vault_patch", Some("CP"), Some("UAT"), &summary.cleaned());
    let card = &summary.readable.as_ref().unwrap().cards[0];
    assert_eq!((card.before["DB_HOST"].as_str(), card.after["DB_HOST"].as_str(), card.after["DB_USER"].as_str()), (Some("pg-old.example.net:5432"), Some("pg-new.example.net:5432"), Some("auth_svc")));
    assert_eq!((card.base, card.writes), (1, true));
    assert!(first.strip.is_empty(), "{:#?}", first.strip);
    assert_eq!((first.chips.join(" "), first.object.value.zh.as_str(), first.action.value.zh.as_str()), ("CP UAT".to_owned(), format!("{DEFAULT_MOUNT}/auth/uat").as_str(), "改 Vault 的值"));
    assert!(!first.sentence.zh.starts_with("在 CP UAT"), "the 环境 cell says the place: {}", first.sentence.zh);
    // Only counts that are not zero in the big line.
    assert_eq!((first.sentence.zh.as_str(), first.sentence.en.as_str()), ("改 1 个 Vault secret：改 1 个值，不删除任何内容", "Change 1 Vault secret: change 1 value, remove nothing"));
    crate::ai_bridge::readable::assert_fixture("vault-patch", "vault_patch", summary);
}

// --- the confirm popup's cards (owner 12-27, look A 左右对比): golden fixtures of the mock's scenes ----------------

const BROKERS: &str = "kafka-broker-1-vpc.mq-demo.example.internal:9092,kafka-broker-2-vpc.mq-demo.example.internal:9092,kafka-broker-3-vpc.mq-demo.example.internal:9092";
const PAY: &str = "payment/uat";
const LANE: &str = "payment/uat-lane-risk-guard-phase1";

/// The mock's first secret (57 fields, no KAFKA yet) and second (27 fields, KAFKA with MAIN): invented values.
fn pay_secret() -> Value {
    serde_json::from_str(r#"{
        "APP_ENV": "uat", "APP_NAME": "payment-service", "APP_PORT": 8080, "AUDIT_LOG_ENABLED": true, "AUTH_ISSUER": "https://auth.demo.example.internal",
        "AUTH_JWKS_URL": "https://auth.demo.example.internal/.well-known/jwks.json", "CACHE_TTL_SECONDS": 300, "CALLBACK_BASE_URL": "https://pay-callback.demo.example.internal",
        "CORS_ORIGINS": "https://admin.demo.example.internal", "CRON_SETTLE": "0 5 * * *", "CURRENCY_DEFAULT": "USD",
        "DB": { "HOST": "pay-db.demo.example.internal", "NAME": "payment", "PORT": 5432, "USER": "payment_app" },
        "DB_POOL_MAX": 20, "DB_POOL_MIN": 2, "EMAIL_FROM": "no-reply@demo.example.internal",
        "FEATURE_FLAGS": { "NEW_CHECKOUT": true, "SPLIT_REFUND": false }, "FEE_RATE": "0.006", "GRPC_PORT": 9090, "HEALTH_PATH": "/healthz",
        "HTTP_TIMEOUT_MS": 5000, "I18N_DEFAULT": "en", "JWT_TTL_SECONDS": 3600, "LOG_FORMAT": "json", "LOG_LEVEL": "info", "MAX_RETRY": 3,
        "METRICS_PORT": 9100, "MQ_PREFETCH": 50, "NOTIFY_URL": "https://notify.demo.example.internal/v1/send", "OTEL_ENDPOINT": "http://otel.demo.example.internal:4317",
        "PAGE_SIZE": 50, "PAYOUT_LIMIT": 100000, "RATE_LIMIT_RPS": 200, "REDIS": { "DB": 2, "HOST": "pay-redis.demo.example.internal", "PORT": 6379 },
        "REFUND_WINDOW_DAYS": 30, "REGION": "demo-1", "RETRY_BACKOFF_MS": 800, "RISK_SCORE_MIN": 40, "SENTRY_DSN": "https://sentry.demo.example.internal/12",
        "SESSION_TTL_SECONDS": 1800, "SETTLE_BATCH_SIZE": 500, "SIGN_ALGO": "HMAC-SHA256", "SMS_PROVIDER": "demo-sms", "STATEMENT_DAY": 1,
        "SUPPORT_EMAIL": "support@demo.example.internal", "TIMEZONE": "UTC", "TRACE_SAMPLE_RATE": "0.1", "UPLOAD_MAX_MB": 10, "WALLET_URL": "https://wallet.demo.example.internal",
        "WEBHOOK_RETRY": 5, "WEBHOOK_SECRET_NAME": "payment-webhook", "WEBHOOK_TIMEOUT_MS": 3000, "WITHDRAW_MAX": 50000, "WITHDRAW_MIN": 10, "WORKER_COUNT": 4, "ZONE": "demo-1a",
        "BANK_CODE_DEFAULT": "DEMO01", "PARTNER_ID": "demo-partner-7"
    }"#)
    .unwrap()
}

fn lane_secret() -> Value {
    serde_json::from_str(r#"{
        "APP_ENV": "uat", "APP_NAME": "risk-guard", "APP_PORT": 8080, "CACHE_TTL_SECONDS": 120, "DB_POOL_MAX": 10, "FEATURE_FLAGS": { "SHADOW_MODE": true },
        "GRPC_PORT": 9090, "HEALTH_PATH": "/healthz", "HTTP_TIMEOUT_MS": 3000,
        "KAFKA": { "MAIN": { "TOPIC": "demo_main_uat" } },
        "LANE": "uat-lane-risk-guard-phase1", "LOG_LEVEL": "debug", "MAX_RETRY": 2, "METRICS_PORT": 9100, "OTEL_ENDPOINT": "http://otel.demo.example.internal:4317",
        "RATE_LIMIT_RPS": 50, "REDIS_HOST": "risk-redis.demo.example.internal", "REDIS_PORT": 6379, "REGION": "demo-1", "RULES_VERSION": "v7", "SCORE_THRESHOLD": 70,
        "SENTRY_DSN": "https://sentry.demo.example.internal/31", "TIMEZONE": "UTC", "TRACE_SAMPLE_RATE": "1.0", "WORKER_COUNT": 2, "ZONE": "demo-1a", "BATCH_SIZE": 100
    }"#)
    .unwrap()
}

/// Both secrets as Vault keeps them (keys sorted: `to_string` of a `Value`): the first at version 2, the second at 1.
fn seed_kafka(kv: &Arc<Mutex<Kv>>, lane: Value) {
    put(kv, PAY, r#"{"APP_ENV":"uat"}"#);
    put(kv, PAY, &pay_secret().to_string());
    put(kv, LANE, &lane.to_string());
}

/// The owner's 12-27 request: both secrets get KAFKA.RISK.BROKERS and KAFKA.RISK.TOPIC, parents made where missing.
fn kafka_args() -> Value {
    let ops = json!([
        { "op": "add", "path": "KAFKA.RISK.BROKERS", "value": BROKERS, "createParents": true },
        { "op": "add", "path": "KAFKA.RISK.TOPIC", "value": "risk_guard_events_uat", "createParents": true }
    ]);
    json!({ "site": "CP", "env": "UAT", "mount": DEFAULT_MOUNT, "targets": [ { "path": PAY, "ops": ops }, { "path": LANE, "ops": ops } ] })
}

async fn asked_summary(args: Value, mock: &Mock, gate: &DialogGate) -> crate::ai_bridge::ConfirmSummary {
    mcp(args, gate, mock).await.unwrap();
    gate.asked.lock().unwrap().last().unwrap().1.clone()
}

/// `keys` stand in this order in the JSON text the dialog receives for `v` (its members as written, `"KEY":`).
fn in_order(v: &Value, keys: &[&str]) -> bool {
    let text = serde_json::to_string(v).unwrap();
    let at: Vec<usize> = keys.iter().map(|k| text.find(&format!("\"{k}\":")).unwrap_or_else(|| panic!("{k} not in {text}"))).collect();
    at.windows(2).all(|w| w[0] < w[1])
}

#[tokio::test]
async fn cards_the_owners_case_counts_four_values_and_shows_each_secret_in_vaults_order() {
    let (mock, kv) = fake().await;
    seed_kafka(&kv, lane_secret());
    let gate = DialogGate::default();
    let summary = asked_summary(kafka_args(), &mock, &gate).await;
    let r = summary.readable.as_ref().unwrap();
    // 4 values, not 7: KAFKA and KAFKA.RISK made on the way are no values (MOCK.md 3).
    assert_eq!(r.headline.zh, "在 CP UAT 改 2 个 Vault secret：新增 4 个值，不删除任何内容");
    assert_eq!(r.headline.en, "Change 2 Vault secrets on CP UAT: add 4 values, remove nothing");
    assert_eq!(r.note.as_ref().unwrap().zh, "这 4 个值都是 AI 给的，请核对。键的顺序就是写入后 Vault 里的顺序（Vault 按字母排，大写在前）");
    assert!(r.sections.is_empty(), "no source: no extra card");
    let [pay, lane] = &r.cards[..] else { panic!("{:#?}", r.cards) };
    assert_eq!((pay.mount.as_str(), pay.path.as_str(), pay.base, lane.path.as_str(), lane.base), (DEFAULT_MOUNT, PAY, 2, LANE, 1));
    // KAFKA lands between JWT_TTL_SECONDS and LOG_FORMAT, as Vault keeps it; Penguin's own text has it last.
    assert!(in_order(&pay.after, &["I18N_DEFAULT", "JWT_TTL_SECONDS", "KAFKA", "LOG_FORMAT", "LOG_LEVEL"]));
    assert_eq!(pay.after.as_object().unwrap().len(), 58);
    let sent = latest(&kv, PAY).1;
    assert!(sent.find("\"KAFKA\"").unwrap() > sent.find("\"ZONE\"").unwrap(), "Penguin's text puts it last: {sent}");
    assert_eq!(pay.after["KAFKA"], json!({ "RISK": { "BROKERS": BROKERS, "TOPIC": "risk_guard_events_uat" } }));
    assert!(in_order(&lane.after["KAFKA"], &["MAIN", "RISK"]));
    assert_eq!(pay.before, pay_secret());
    let first = crate::ai_bridge::readable::facts("vault_patch", Some("CP"), Some("UAT"), &summary.cleaned());
    assert_eq!(first.sentence.zh, "改 2 个 Vault secret：新增 4 个值，不删除任何内容");
    crate::ai_bridge::readable::assert_fixture("vault-patch-two", "vault_patch", &summary);
}

#[tokio::test]
async fn cards_a_key_into_an_existing_object_sorts_first_and_a_change_is_counted_once() {
    let (mock, kv) = fake().await;
    let mut lane = lane_secret();
    lane["KAFKA"]["RISK"] = json!({ "GROUP_ID": "risk-guard-uat", "RETRIES": 3, "TOPIC": "risk_old_events_uat" });
    seed_kafka(&kv, lane);
    let gate = DialogGate::default();
    let mut args = kafka_args();
    args["targets"][1]["ops"] = json!([
        { "op": "add", "path": "KAFKA.RISK.BROKERS", "value": BROKERS },
        { "op": "set", "path": "KAFKA.RISK.TOPIC", "value": "risk_guard_events_uat" }
    ]);
    let summary = asked_summary(args, &mock, &gate).await;
    let r = summary.readable.as_ref().unwrap();
    assert_eq!(r.headline.zh, "在 CP UAT 改 2 个 Vault secret：新增 3 个值、改 1 个值，不删除任何内容");
    assert_eq!(r.headline.en, "Change 2 Vault secrets on CP UAT: add 3 values, change 1 value, remove nothing");
    // BROKERS first inside KAFKA.RISK (Vault's order), not after TOPIC where Penguin's text puts it.
    assert!(in_order(&r.cards[1].after["KAFKA"]["RISK"], &["BROKERS", "GROUP_ID", "RETRIES", "TOPIC"]));
    let sent = latest(&kv, LANE).1;
    assert!(sent.find("\"BROKERS\"").unwrap() > sent.find("\"TOPIC\"").unwrap(), "Penguin's text keeps every byte and puts the new key last: {sent}");
    assert_eq!(r.cards[1].before["KAFKA"]["RISK"]["TOPIC"], json!("risk_old_events_uat"));
    let warns: Vec<(&str, &str)> = r.warnings.iter().map(|w| (w.text.zh.as_str(), w.text.en.as_str())).collect();
    assert!(warns.contains(&("有 1 个已有值会被改掉，旧值仍在上一版历史里", "1 existing value is changed; the old one stays in the previous version")), "{warns:?}");
    crate::ai_bridge::readable::assert_fixture("vault-patch-existing", "vault_patch", &summary);
}

/// A value Penguin made or copied gets its own card with the value in full (CHECK.md B1). The generated key is random:
/// it is replaced by a fixed fake one before the golden check, everywhere it appears.
#[tokio::test]
async fn cards_generated_and_copied_values_each_get_a_source_card() {
    let (mock, kv) = fake().await;
    put(&kv, "auth/uat", &json!({ "DB_HOST": "pg-auth.example.net", "SIGNING": { "KEYS": ["k-old-0001"] } }).to_string());
    put(&kv, "shared/uat", &json!({ "WEBHOOK_TOKEN": "tok-example-0001" }).to_string());
    let gate = DialogGate::default();
    let args = json!({
        "site": "CP", "env": "UAT", "mount": DEFAULT_MOUNT,
        "sources": [ { "id": "new_key", "generate": { "bytes": 32, "encoding": "hex" } }, { "id": "token", "copyFrom": { "path": "shared/uat", "field": "WEBHOOK_TOKEN" } } ],
        "targets": [ { "path": "auth/uat", "ops": [
            { "op": "append", "path": "SIGNING.KEYS", "source": "new_key" },
            { "op": "add", "path": "WEBHOOK_TOKEN", "source": "token" } ] } ]
    });
    let summary = asked_summary(args, &mock, &gate).await;
    let r = summary.readable.as_ref().unwrap();
    let key = r.cards[0].after["SIGNING"]["KEYS"][1].as_str().unwrap().to_owned();
    assert!(crate::client_signing::valid_signing_key(&key));
    let titles: Vec<(&str, &str)> = r.sections.iter().map(|s| (s.title.zh.as_str(), s.title.en.as_str())).collect();
    assert_eq!(titles, [("Penguin 生成的新密钥 new_key", "New key made by Penguin: new_key"), ("从 Vault 复制的值 token", "Value copied from Vault: token")]);
    let notes: Vec<(&str, &str)> = r.sections.iter().map(|s| s.note.as_ref().map(|n| (n.zh.as_str(), n.en.as_str())).unwrap()).collect();
    assert_eq!(notes, [
        ("32 字节，64 位小写十六进制，写入 1 处，AI 看不到", "32 bytes, 64 lowercase hex characters, written to 1 place; the AI never sees it"),
        ("从第 1 版复制，写入 1 处，AI 看不到", "Copied from version 1, written to 1 place; the AI never sees it"),
    ]);
    use crate::ai_bridge::readable::ReadableValue;
    assert_eq!(r.sections[0].rows[0].value, ReadableValue::Code { text: key.clone() });
    assert_eq!(r.sections[1].rows.iter().map(|row| row.value.clone()).collect::<Vec<_>>(), [ReadableValue::Code { text: "tok-example-0001".into() }, ReadableValue::Text { text: format!("{DEFAULT_MOUNT}/shared/uat · WEBHOOK_TOKEN") }]);
    // Neither value is the AI's: the quiet line says only whose order the keys are in.
    assert_eq!(r.note.as_ref().unwrap().en, "Keys are in the order Vault keeps them after the write (sorted A to Z, capitals first)");
    assert_eq!(r.headline.en, "Change 1 Vault secret on CP UAT: add 2 values, remove nothing");
    let fixed: crate::ai_bridge::ConfirmSummary = serde_json::from_str(&serde_json::to_string(&summary).unwrap().replace(&key, &"0123456789abcdef".repeat(4))).unwrap();
    crate::ai_bridge::readable::assert_fixture("vault-patch-generate", "vault_patch", &fixed);
}

/// Vault keeps numbers as floats: a whole number past 2^53 is rounded, and the popup says so before it is written.
#[tokio::test]
async fn cards_a_whole_number_vault_would_round_is_warned_about() {
    let (mock, kv) = fake().await;
    put(&kv, "ids/uat", &json!({ "MAX_ID": 9_007_199_254_740_992_u64, "NAME": "ids" }).to_string());
    let gate = DialogGate::default();
    let args = json!({ "site": "CP", "env": "UAT", "mount": DEFAULT_MOUNT, "targets": [ { "path": "ids/uat", "ops": [ { "op": "add", "path": "NEXT_ID", "value": 9_007_199_254_740_993_u64 } ] } ] });
    let summary = asked_summary(args, &mock, &gate).await;
    let r = summary.readable.as_ref().unwrap();
    let warns: Vec<(&str, &str)> = r.warnings.iter().map(|w| (w.text.zh.as_str(), w.text.en.as_str())).collect();
    // 2^53 itself is exact (MAX_ID): only NEXT_ID.
    assert_eq!(warns, [("NEXT_ID 的数字 9007199254740993 太大，Vault 会存成 9007199254740992", "NEXT_ID: the number 9007199254740993 is too big for Vault, which keeps it as 9007199254740992")]);
    crate::ai_bridge::readable::assert_fixture("vault-patch-bigint", "vault_patch", &summary);
}

/// The states the first shots lacked (vp REVIEW-owner-ui 8): JSON held as text opened in its own order (the new
/// receiver last, as Vault keeps the text) and one kept shut (a number JS would round), a value set to what it already
/// is, and a key with a character that does not show.
#[tokio::test]
async fn cards_json_text_an_equal_set_and_a_hidden_character() {
    let (mock, kv) = fake().await;
    let signing = r#"{"receivers":{"zeta":{"keys":["k-zeta-0001"]},"alpha":{"keys":["k-alpha-0001"]}}}"#;
    put(&kv, "gw/uat", &json!({ "DB_HOST": "pg-gw.example.net", "LIMITS": r#"{"max_id":9007199254740993}"#, "REQUEST_SIGNING": signing, "TRACE": "off", "TRACE\u{200B}": "on" }).to_string());
    let gate = DialogGate::default();
    let args = json!({ "site": "CP", "env": "UAT", "mount": DEFAULT_MOUNT, "targets": [ { "path": "gw/uat", "ops": [
        { "op": "add", "path": "REQUEST_SIGNING.receivers.beta", "value": { "keys": ["k-beta-0001"] } },
        { "op": "add", "path": "LIMITS.burst", "value": 20 },
        { "op": "set", "path": "DB_HOST", "value": "pg-gw.example.net" }
    ] } ] });
    let summary = asked_summary(args, &mock, &gate).await;
    let r = summary.readable.as_ref().unwrap();
    assert_eq!(r.headline.zh, "在 CP UAT 改 1 个 Vault secret：新增 2 个值、改 1 个值，不删除任何内容");
    let card = &r.cards[0];
    assert_eq!((card.opened.clone(), card.sets.clone()), (vec![json!(["REQUEST_SIGNING"])], vec![json!(["DB_HOST"])]));
    let text = card.after["REQUEST_SIGNING"].as_str().unwrap();
    assert!(text.find("zeta").unwrap() < text.find("alpha").unwrap() && text.find("alpha").unwrap() < text.find("beta\"").unwrap(), "{text}");
    assert!(card.after["LIMITS"].as_str().unwrap().contains("9007199254740993"));
    let notes: Vec<&str> = card.notes.iter().map(|n| n.en.as_str()).collect();
    assert_eq!(notes, [
        "DB_HOST: the value written is the same as now; Vault still makes a new version",
        "REQUEST_SIGNING holds JSON as text, opened here in its own order to read; Penguin only inserts or changes inside it and leaves the rest as it is",
        "LIMITS holds JSON as text; opened, some of it would read differently, so it is shown as the text itself",
    ]);
    let shown = summary.cleaned();
    assert_eq!(shown.readable.as_ref().unwrap().cards[0].after["TRACE<U+200B>"], json!("on"));
    assert!(shown.diff.as_ref().unwrap().1.contains("\"TRACE<U+200B>\": \"on\""), "the raw view writes it out too");
    assert!(r.warnings.iter().any(|w| w.text.en.starts_with("Some characters do not show")), "{:#?}", r.warnings);
    // The order line says an opened text keeps its own order, not Vault's (vp RECHECK nit 1).
    let note = r.note.as_ref().unwrap();
    assert!(note.zh.ends_with("（Vault 按字母排，大写在前；展开的 JSON 文本按它原来的顺序）") && note.en.ends_with("(sorted A to Z, capitals first; JSON text opened here keeps its own order)"), "{note:?}");
    crate::ai_bridge::readable::assert_fixture("vault-patch-text", "vault_patch", &summary);
}

#[tokio::test]
async fn the_ai_and_the_ui_run_the_same_patch() {
    let mut results = Vec::new();
    for ai in [true, false] {
        let (mock, kv) = fake().await;
        seed_pair(&kv, true);
        let places = FakeVaultPlaces(mock.url.clone());
        let result = if ai {
            crate::ops::tools::call_tool("vault_patch", hmac_json(), &DialogGate::default(), &places).await
        } else {
            crate::ops::tools::run("vault_patch", hmac_json(), &places).await
        }
        .unwrap();
        let key = auth_key(&kv, 3);
        assert_eq!(rs(&stored(&kv, CCMS, 2))["sign"]["receivers"]["player"]["keys"][2], json!(key), "ai: {ai}");
        assert_eq!(posts(&mock).len(), 2, "ai: {ai}");
        assert_no_value(&[&key], &[result.to_string()]);
        results.push(result);
    }
    // The generated key differs per run and is in neither answer: the answers are equal.
    assert_eq!(results[0], results[1]);
}

#[tokio::test]
async fn a_number_is_copied_only_as_it_is_stored() {
    let (mock, kv) = fake().await;
    let t = target(&mock, TOKEN);
    put(&kv, "src/n", r#"{"BIG":12345678901234567890123,"DEC":1.50,"E":1e3,"NEG0":-0,"INT":42,"T":"{\"P\":2.50,\"Q\":7}"}"#);
    put(&kv, "dst/b", r#"{"A":"1"}"#);
    let copy = |field: &str, into: &str| {
        args(json!({ "site": "CP", "env": "UAT", "mount": DEFAULT_MOUNT, "sources": [ { "id": "k", "copyFrom": { "path": "src/n", "field": field } } ],
            "targets": [ { "path": "dst/b", "ops": [ { "op": "add", "path": into, "source": "k" } ] } ] }))
    };
    // Respelled (1.5, 1000.0) or rounded past 64 bits: refused, as any value Penguin cannot copy exactly.
    for field in ["BIG", "DEC", "E", "NEG0", "T.P"] {
        assert_eq!(plan(&t, copy(field, "NEW")).await.unwrap_err().code, "FAILED", "{field}");
    }
    for (field, into) in [("INT", "NEW_INT"), ("T.Q", "NEW_Q")] {
        apply(&t, &plan(&t, copy(field, into)).await.unwrap()).await.unwrap();
    }
    assert_eq!(latest(&kv, "dst/b"), (3, r#"{"A":"1","NEW_INT":42,"NEW_Q":7}"#.to_owned()));
}

// --- the real bridge: permission row, dialog, audit row, trace and MCP answer line --------------------

/// The owner at the dialog: approves, rejects, or never answers (`None`); keeps what was shown.
struct Owner {
    answer: Option<bool>,
    shown: Mutex<Vec<crate::ai_bridge::confirm::Request>>,
}

impl crate::ai_bridge::confirm::Presenter for Owner {
    fn present(&self, request: &crate::ai_bridge::confirm::Request) -> bool {
        self.shown.lock().unwrap().push(request.clone());
        if let Some(approve) = self.answer {
            let id = request.id.clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(5));
                crate::ai_bridge::confirm::respond(&id, approve, false);
            });
        }
        true
    }
    fn withdraw(&self, _id: &str) {}
}

#[test]
fn bridge_the_pair_is_approved_rejected_or_timed_out_with_no_value_in_audit_or_answer() {
    crate::ai_bridge::tools::tests::isolated_at("ops::vault::tests::patch_fake::bridge_the_pair_is_approved_rejected_or_timed_out_with_no_value_in_audit_or_answer", || {
        crate::ai_bridge::tools::tests::setup();
        let conn = crate::ai_bridge::store::open().unwrap();
        crate::ai_bridge::permissions::set(&conn, &crate::ops::tools::VAULT_WRITE, None, None, Some(crate::ai_bridge::Perm::Ask)).unwrap();
        crate::ai_bridge::confirm::set_timeout_for_tests(std::time::Duration::from_millis(500));
        let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
        rt.block_on(async {
            for (answer, code, decision) in [(Some(true), None, "approved"), (Some(false), Some("CONFIRM_REJECTED"), "rejected"), (None, Some("CONFIRM_TIMEOUT"), "timed_out")] {
                let (mock, kv) = fake().await;
                seed_pair(&kv, true);
                crate::ops::set_places_for_tests(Some(Arc::new(FakeVaultPlaces(mock.url.clone()))));
                let owner = Arc::new(Owner { answer, shown: Mutex::new(Vec::new()) });
                crate::ai_bridge::confirm::set_presenter(Some(owner.clone() as Arc<dyn crate::ai_bridge::confirm::Presenter>));
                let (result, extra) = crate::ai_bridge::dispatch_traced("bridge-test", "vault_patch", hmac_json(), None, None).await;
                let line = crate::ai_bridge::server::call_result_line("r1", "vault_patch", result.clone(), &extra);
                let row = crate::ai_bridge::audit::list(&conn, &Default::default()).unwrap().entries.remove(0);

                // The key Penguin generated, as the owner saw it in the raw view: new in the after text.
                let (before, after) = owner.shown.lock().unwrap()[0].summary.diff.clone().unwrap();
                let key = after.split(|c: char| !c.is_ascii_hexdigit()).find(|w| w.len() == 64 && !before.contains(*w)).unwrap().to_owned();
                assert!(crate::client_signing::valid_signing_key(&key));
                assert_eq!((row.tool.as_str(), row.decision.as_str()), ("vault_patch", decision), "{row:?}");
                assert!(row.operation.starts_with("patch v2: "), "{}", row.operation);
                assert_no_value(&[&key, &"f".repeat(64), &"a".repeat(64)], &[line.clone(), serde_json::to_string(&row).unwrap()]);
                match code {
                    None => {
                        assert_eq!(result.unwrap()["status"], "applied");
                        assert_eq!((auth_key(&kv, 3), posts(&mock).len()), (key, 2));
                        let link = extra.open.expect("meta.openInPenguin");
                        assert!(link.starts_with(crate::ai_bridge::open_link::PREFIX) && line.contains(&link), "{link}");
                        let query: Vec<(String, String)> = url::form_urlencoded::parse(link.split_once('?').unwrap().1.as_bytes()).into_owned().collect();
                        for pair in [("site", "CP"), ("env", "UAT"), ("mount", DEFAULT_MOUNT), ("path", AUTH)] {
                            assert!(query.contains(&(pair.0.to_owned(), pair.1.to_owned())), "{pair:?} in {link}");
                        }
                    }
                    Some(code) => {
                        // The plan read both secrets; nothing was written.
                        assert_eq!(result.unwrap_err().code, code);
                        assert!(mock.requests().iter().any(|r| r.method == "GET"));
                        assert!(posts(&mock).is_empty(), "{code}");
                        assert_eq!((latest(&kv, AUTH).0, latest(&kv, CCMS).0), (2, 1), "{code}");
                    }
                }
            }
            crate::ops::set_places_for_tests(None);
        });
    });
}

#[path = "patch_ui_tests.rs"]
mod ui;

#[path = "values_tests.rs"]
mod values;
