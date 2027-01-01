//! The reason, the reading of a change's answer and the idempotency key (PLAN D11), against the platform's recorded
//! answers. The dispatch's way of each change, and the AI's, are in `route_tests`.
use std::sync::atomic::{AtomicUsize, Ordering};

use super::*;
use crate::ops::http::mock::{self, Resp};
use crate::ops::platform::fake::{fixture, TOKEN};
use crate::ops::platform::tests::{shop, target};

fn answer(folder: &str, file: &str) -> Value {
    serde_json::from_str(&fixture(folder, file).body).unwrap()
}

#[test]
fn a_reason_is_5_to_500_characters_counted_as_the_platform_counts_them_and_nothing_else_is_taken() {
    let code = |given: Option<&str>| reason(given).map_err(|e| e.code);
    for short in [None, Some(""), Some("    "), Some("abcd"), Some("  abcd  "), Some("abcd\u{200B}"), Some("重启一")] {
        let e = reason(short).unwrap_err();
        assert_eq!((e.code.as_str(), e.retryable), ("REASON_REQUIRED", false), "{short:?}");
        assert!(e.message_zh.contains("5 到 500") && e.message_en.contains("5 to 500") && e.message_en.contains("Nothing was sent"), "{e:?}");
    }
    let e = reason(Some("abc")).unwrap_err();
    assert_eq!(e.details.as_deref(), Some(&json!({ "min": 5, "max": 500, "length": 3 })));
    // Unicode scalar values, not bytes: five Chinese characters are 15 bytes and enough; 500 of them are not too many.
    assert_eq!(code(Some("重启原因一")), Ok("重启原因一".to_owned()));
    let most = "因".repeat(500);
    assert_eq!(code(Some(&most)), Ok(most.clone()));
    assert_eq!(reason(Some(&format!("{most}x"))).unwrap_err().details.as_deref().unwrap()["length"], 501);
    // What is sent is what was counted: trimmed, hidden characters out, lines kept.
    assert_eq!(code(Some("  after\u{200B} the\u{202E} config\nchange  ")), Ok("after the config\nchange".to_owned()));
    // The joiners stay: they are part of how an emoji sequence or a script is written, and the page counts them too.
    let family = "\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}";
    assert_eq!(code(Some(family)), Ok(family.to_owned()), "five characters, as typed");
    assert_eq!(code(Some("می\u{200C}خواهم")), Ok("می\u{200C}خواهم".to_owned()));
    // The platform keeps the reason in its audit log: nothing that reads as a credential goes there. A commit id does.
    for secret in [format!("rotate {TOKEN} now"), "password=hunter22 rotated".to_owned(), "Bearer abcdefghijklmnop".to_owned(), "basic dXNlcjpwYXNz".to_owned(), "token 7f3k2m9q".to_owned()] {
        let e = reason(Some(&secret)).unwrap_err();
        assert_eq!(e.code, "REASON_HAS_SECRET", "{secret}");
        assert!(!format!("{e:?}").contains(TOKEN), "{e:?}");
    }
    assert!(reason(Some("roll out 3f2c9a1b8d7e6f5a4b3c2d1e0f9a8b7c6d5e4f3a")).is_ok());
    // An authorization scheme's word followed by plain words is prose.
    for prose in ["token rotation finished, restart pods", "restart to pick up the new basic configuration", "basic authentication broke after deploy", "更新 basic settings 后重启", "TOKEN ROTATION DONE"] {
        assert_eq!(code(Some(prose)), Ok(prose.to_owned()));
    }
    // The rule's edges (P3 RECHECK N5). Plain words joined by `/`, `-` or `.` are prose, each under 16 small letters;
    // one run of 8 to 15 small letters alone passes too (the price of the rule).
    for prose in ["token refresh/rotation done", "basic re-deploy-after-update", "token config.reload. done", "token abcdefgh", "token abcdefghijklmno"] {
        assert_eq!(code(Some(prose)), Ok(prose.to_owned()), "{prose}");
    }
    // 16 small letters in one run, a digit, small and capital mixed, or one joined word of 16 letters: a credential.
    for secret in ["token abcdefghijklmnop", "token refresh/rotation1", "token refresh/Rotation", "basic abcdefghijklmnopq-done"] {
        assert_eq!(code(Some(secret)), Err("REASON_HAS_SECRET".to_owned()), "{secret}");
    }
}

#[test]
fn the_reason_check_of_a_500_character_reason_is_measured() {
    let longest = "原因".repeat(250);
    let rounds = 10_000;
    let started = Instant::now();
    for _ in 0..rounds {
        std::hint::black_box(reason(Some(std::hint::black_box(&longest))).unwrap());
    }
    let each = started.elapsed() / rounds;
    // Read by the phase notes (`--nocapture`): what one check costs before a change is sent.
    println!("PERF reason check, 500 characters: {} ns each over {rounds} rounds", each.as_nanos());
}

/// The restart of `targets` (kind, name) of the fixtures' app, as the request each restart fixture answered.
fn asking(targets: &[(&str, &str)]) -> Value {
    let targets: Vec<Value> = targets.iter().map(|(kind, name)| json!({ "app": "alpha-shop-api", "kind": kind, "name": name, "namespace": "alpha-qat" })).collect();
    json!({ "targets": targets, "reason": "restart after config change" })
}

/// The list of a change's targets an answer carries (`details.targets`).
fn rows_of(e: &BridgeError) -> Value {
    e.details.as_deref().unwrap()["targets"].clone()
}

/// A row of that list.
fn row(name: &str, kind: Option<&str>, outcome: &str, code: Option<&str>, zh: &str, en: &str) -> Value {
    json!({ "name": name, "kind": kind, "outcome": outcome, "code": code, "zh": zh, "en": en })
}

const NOT_IN_APP: (&str, &str) = ("Argo CD 的这个应用里没有它，请核对应用、类型、名字和命名空间", "Argo CD has no such resource in this app; check the app, kind, name and namespace");
const NOT_SAID: (&str, &str) = ("平台没有说它做成了没有", "the platform did not say whether it happened");

#[test]
fn a_changes_answer_is_done_or_one_list_of_its_targets_each_done_refused_or_not_known() {
    // All done: the platform's answer.
    assert_eq!(outcome(answer("argocd", "restart.done.200.json"), &asking(&[("Deployment", "shop-api")])).unwrap()["status"], "done");
    assert_eq!(outcome(answer("vault", "write-create.json"), &json!({ "mount": "kv-main", "path": "team/app-config-new" })).unwrap()["results"][0]["version"], 1);
    // All refused: FAILED; the sentence only says so, the list says each target, its kind, the platform's word and why.
    let e = outcome(answer("argocd", "restart.failed-not-in-app.200.json"), &asking(&[("Deployment", "does-not-exist")])).unwrap_err();
    assert_eq!((e.code.as_str(), e.retryable, e.message_zh.as_str(), e.message_en.as_str()), ("FAILED", false, "平台没有做成这项修改", "The platform did not make the change"));
    assert_eq!(rows_of(&e), json!([row("does-not-exist", Some("Deployment"), "refused", Some("not_in_app"), NOT_IN_APP.0, NOT_IN_APP.1)]));
    // Argo CD out of the platform's reach: nothing was done, worth pressing again later.
    let e = outcome(answer("argocd", "restart.failed-unavailable.200.json"), &asking(&[("Service", "shop-api-svc")])).unwrap_err();
    assert_eq!((e.code.as_str(), e.retryable), ("FAILED", true));
    let (zh, en) = why("unavailable");
    assert_eq!(rows_of(&e), json!([row("shop-api-svc", Some("Service"), "refused", Some("unavailable"), zh, en)]));
    // Partial: counted in the sentence, each target in the list, the one done too. No target's name or why in the
    // sentence: the AI's answer says each once.
    let e = outcome(answer("argocd", "restart.partial.200.json"), &asking(&[("Deployment", "shop-worker"), ("Deployment", "does-not-exist")])).unwrap_err();
    assert_eq!(
        (e.code.as_str(), e.retryable, e.message_zh.as_str(), e.message_en.as_str()),
        ("PARTIAL", false, "平台只做成了一部分：1 个做成了，1 个没有做成", "The platform made only part of the change: 1 done, 1 not done")
    );
    assert_eq!(
        rows_of(&e),
        json!([row("shop-worker", Some("Deployment"), "done", None, "做成了", "done"), row("does-not-exist", Some("Deployment"), "refused", Some("not_in_app"), NOT_IN_APP.0, NOT_IN_APP.1)])
    );
    // Unknown: maybe done. Look at the state first; a press again sends the first change as it was. Each target is not
    // known, the one the answer does not name included.
    let e = outcome(answer("errors", "envelope-status-unknown.json"), &asking(&[("Deployment", "shop-api")])).unwrap_err();
    assert_eq!((e.code.as_str(), e.retryable), ("UNKNOWN_RESULT", true));
    assert!(e.message_zh.starts_with("平台说不清这次修改做成了没有：请先看一下现在的状态。") && e.message_zh.contains("同一个编号、同一个原因"), "{e:?}");
    assert!(e.message_en.contains(": look at the current state first. If it did not happen, press again") && e.message_en.contains("the same key and reason"), "{e:?}");
    assert_eq!(rows_of(&e), json!([row("shop-api", Some("Deployment"), "unknown", None, NOT_SAID.0, NOT_SAID.1)]));
    // Any other shape is not read as done.
    for other in [json!({ "ok": true }), json!({ "status": "queued" }), json!({ "status": "failed", "results": {} })] {
        assert_eq!(outcome(other.clone(), &asking(&[("Deployment", "shop-api")])).unwrap_err().code, "BAD_RESPONSE", "{other}");
    }
}

/// A target the platform's row names, done (`ok`) or not.
fn said(name: &str, ok: bool) -> Value {
    json!({ "app": "alpha-shop-api", "kind": "Deployment", "name": name, "namespace": "alpha-qat", "ok": ok })
}

/// The code of an answer of `status` with `results` to the change `sent`, and each row as "<name> <outcome> <code>".
fn verdict(status: &str, results: Value, sent: &Value) -> (String, Vec<String>) {
    let e = outcome(json!({ "status": status, "results": results }), sent).unwrap_err();
    let rows = rows_of(&e).as_array().unwrap().iter().map(|r| format!("{} {} {}", r["name"].as_str().unwrap(), r["outcome"].as_str().unwrap(), r["code"].as_str().unwrap_or("-"))).collect();
    (e.code, rows)
}

/// The restart of shop-api alone, and of shop-api and shop-worker.
fn one_and_two() -> (Value, Value) {
    (asking(&[("Deployment", "shop-api")]), asking(&[("Deployment", "shop-api"), ("Deployment", "shop-worker")]))
}

const NO_ACCESS: (&str, &str) = ("平台不让这个令牌做这件事", "the platform does not let this token do this");

#[test]
fn never_done_while_a_target_was_refused_or_is_not_known_whatever_the_status_word_says() {
    let (one, two) = one_and_two();
    // "done" with a target refused: by its targets.
    assert_eq!(verdict("done", json!([said("shop-api", false)]), &one), ("FAILED".into(), vec!["shop-api refused -".to_owned()]));
    assert_eq!(verdict("done", json!([said("shop-api", true), said("shop-worker", false)]), &two).0, "PARTIAL");
    // An answer naming no target says of each what its status says of all: done, refused, or not known.
    assert!(outcome(json!({ "status": "done", "results": [] }), &one).is_ok());
    assert_eq!(verdict("failed", json!([]), &one), ("FAILED".into(), vec!["shop-api refused -".to_owned()]));
    assert_eq!(verdict("partial", json!([]), &one), ("UNKNOWN_RESULT".into(), vec!["shop-api unknown -".to_owned()]));
    let e = outcome(json!({ "status": "partial", "results": [said("shop-api", false)] }), &two).unwrap_err();
    assert_eq!((e.code.as_str(), rows_of(&e)[1]["outcome"].as_str()), ("PARTIAL", Some("unknown")));
    // A status its targets do not bear out: not known. "unknown" is not known whatever a target says.
    assert_eq!(verdict("partial", json!([said("shop-api", true)]), &one).0, "UNKNOWN_RESULT");
    assert_eq!(verdict("failed", json!([said("shop-api", true)]), &one).0, "UNKNOWN_RESULT");
    assert_eq!(verdict("unknown", json!([said("shop-api", true), said("shop-worker", false)]), &two), ("UNKNOWN_RESULT".into(), vec!["shop-api done -".to_owned(), "shop-worker refused -".to_owned()]));
    // A Vault result says no `ok`: what the status says, by its path; it has no kind.
    let vault = json!({ "mount": "kv-main", "path": "team/a", "reason": "r" });
    assert_eq!(verdict("unknown", json!([{ "mount": "kv-main", "path": "team/a" }]), &vault), ("UNKNOWN_RESULT".into(), vec!["team/a unknown -".to_owned()]));
    let e = outcome(json!({ "status": "failed", "results": [{ "mount": "kv-main/", "path": "team/a" }] }), &vault).unwrap_err();
    assert_eq!(rows_of(&e), json!([row("team/a", None, "refused", None, "没有做成", "it failed")]));
    // A word no list knows is its code, said as not done; `reason` before `error`.
    let mut new_word = said("shop-api", false);
    new_word["reason"] = json!("new_word");
    new_word["error"] = json!("failed");
    assert_eq!(rows_of(&outcome(json!({ "status": "failed", "results": [new_word] }), &one).unwrap_err())[0], row("shop-api", Some("Deployment"), "refused", Some("new_word"), "没有做成", "it failed"));
    // Worth pressing again later only when each refusal says Argo CD was out of reach.
    let mut unavailable = said("shop-worker", false);
    unavailable["reason"] = json!("unavailable");
    let e = outcome(json!({ "status": "partial", "results": [said("shop-api", true), unavailable.clone()] }), &two).unwrap_err();
    assert_eq!((e.code.as_str(), e.retryable), ("PARTIAL", true));
    assert!(!outcome(json!({ "status": "failed", "results": [unavailable, said("shop-api", false)] }), &two).unwrap_err().retryable);
    // What the platform says of a target goes to the page and the AI scrubbed: nothing that reads as a credential.
    let mut leaky = said(&format!("x {TOKEN}"), false);
    leaky["reason"] = json!(format!("Bearer {TOKEN}"));
    let e = outcome(json!({ "status": "failed", "results": [leaky] }), &one).unwrap_err();
    assert!(!rows_of(&e).to_string().contains(TOKEN), "{:?}", rows_of(&e));
}

#[test]
fn next_to_rows_naming_other_targets_a_sent_target_none_names_is_not_known_whatever_the_status() {
    let (one, two) = one_and_two();
    // Never done without a row saying so.
    assert_eq!(verdict("done", json!([said("shop-api", true)]), &two), ("UNKNOWN_RESULT".into(), vec!["shop-api done -".to_owned(), "shop-worker unknown -".to_owned()]));
    assert_eq!(verdict("done", json!([said("other", true)]), &one), ("UNKNOWN_RESULT".into(), vec!["other done -".to_owned(), "shop-api unknown -".to_owned()]));
    // Nor refused.
    assert_eq!(verdict("failed", json!([said("other", false)]), &one), ("PARTIAL".into(), vec!["other refused -".to_owned(), "shop-api unknown -".to_owned()]));
}

#[test]
fn with_none_done_the_head_line_does_not_say_a_part_was_made() {
    let (_, two) = one_and_two();
    let e = outcome(json!({ "status": "partial", "results": [said("shop-api", false)] }), &two).unwrap_err();
    assert_eq!((e.code.as_str(), e.message_zh.as_str(), e.message_en.as_str()), ("PARTIAL", "平台没有做成这项修改：1 个没有做成，1 个不知道做成了没有", "The platform did not make the change: 1 not done, 1 not known"));
    // One done: a part was made.
    let e = outcome(json!({ "status": "partial", "results": [said("shop-api", true), said("shop-worker", false)] }), &two).unwrap_err();
    assert_eq!(e.message_zh, "平台只做成了一部分：1 个做成了，1 个没有做成");
}

#[test]
fn a_row_naming_nothing_is_the_one_target_sent_and_with_two_sent_a_row_of_its_own() {
    let (one, two) = one_and_two();
    // One sent: that target, with the row's why; one naming another is a row of its own.
    let e = outcome(json!({ "status": "failed", "results": [{ "ok": false, "error": "no_access" }, said("other", false)] }), &one).unwrap_err();
    assert_eq!(e.code, "FAILED");
    assert_eq!(
        rows_of(&e),
        json!([row("shop-api", Some("Deployment"), "refused", Some("no_access"), NO_ACCESS.0, NO_ACCESS.1), row("other", Some("Deployment"), "refused", None, "没有做成", "it failed")])
    );
    // Two sent: it could be either, so a row of its own, and both sent are not known.
    let e = outcome(json!({ "status": "failed", "results": [{ "ok": false, "error": "no_access" }] }), &two).unwrap_err();
    assert_eq!(
        rows_of(&e),
        json!([
            row("", None, "refused", Some("no_access"), NO_ACCESS.0, NO_ACCESS.1),
            row("shop-api", Some("Deployment"), "unknown", None, NOT_SAID.0, NOT_SAID.1),
            row("shop-worker", Some("Deployment"), "unknown", None, NOT_SAID.0, NOT_SAID.1),
        ])
    );
}

#[test]
fn the_list_of_a_changes_targets_is_measured() {
    let (partial, sent) = (answer("argocd", "restart.partial.200.json"), asking(&[("Deployment", "shop-worker"), ("Deployment", "does-not-exist")]));
    let rounds = 10_000;
    let started = Instant::now();
    for _ in 0..rounds {
        std::hint::black_box(outcome(std::hint::black_box(partial.clone()), &sent).unwrap_err());
    }
    let each = started.elapsed() / rounds;
    // Read by the phase notes (`--nocapture`): what reading a two-target answer costs (its copy included), and what the
    // AI gets for it (the error as the bridge sends it, before its own envelope).
    let bytes = serde_json::to_string(&outcome(partial, &sent).unwrap_err()).unwrap().len();
    println!("PERF per-target list of a 2-target answer: {} ns each over {rounds} rounds; PARTIAL error {bytes} bytes", each.as_nanos());
}

/// A stand-in platform whose answers to `/api/v1/argocd/restart` come from `answers` in turn (status 0: the
/// connection drops without one), and every key it got.
async fn turns(answers: Vec<Resp>) -> (mock::Mock, Target) {
    let next = AtomicUsize::new(0);
    let answers = std::sync::Mutex::new(answers.into_iter().map(Some).collect::<Vec<_>>());
    let server = mock::serve(move |_req| answers.lock().unwrap()[next.fetch_add(1, Ordering::SeqCst)].take().unwrap()).await;
    let t = target(&server.url, None);
    (server, t)
}

fn keys_sent(server: &mock::Mock) -> Vec<String> {
    server.requests().iter().map(|req| req.json()["idempotency_key"].as_str().unwrap().to_owned()).collect()
}

/// The platform's done answer to the restart of `name` (the recorded one names shop-api).
fn done_for(name: &str) -> Resp {
    let mut done = answer("argocd", "restart.done.200.json");
    done["results"][0]["name"] = json!(name);
    Resp::json(200, done)
}

fn restart_body(name: &str) -> Value {
    json!({ "targets": [{ "app": "alpha-shop-api", "kind": "Deployment", "name": name, "namespace": "alpha-qat" }], "reason": "restart after config change" })
}

#[tokio::test]
async fn the_same_change_pressed_again_while_its_answer_is_unknown_has_the_same_key_and_a_new_press_a_new_one() {
    let done = || Resp::json(200, answer("argocd", "restart.done.200.json"));
    let unknown = Resp::json(200, answer("errors", "envelope-status-unknown.json"));
    let busy = Resp::json(409, answer("argocd", "restart.in-progress.409.json"));
    let (server, t) = turns(vec![Resp::text(0, ""), unknown, busy, done(), done(), Resp::json(409, answer("argocd", "restart.idempotency-conflict.409.json")), done()]).await;
    let link = shop("qat");
    let press = || change(&t, &link, &["argocd", "restart"], restart_body("shop-api"));
    // No answer, then unknown, then still running: each time pressed again with the same key; then done.
    assert_eq!(press().await.unwrap_err().code, "UNREACHABLE");
    assert_eq!(press().await.unwrap_err().code, "UNKNOWN_RESULT");
    assert_eq!(press().await.unwrap_err().code, "BUSY");
    assert_eq!(press().await.unwrap()["status"], "done");
    // Done: the next press is a new change with a new key, and so after the platform refused a key.
    assert_eq!(press().await.unwrap()["status"], "done");
    assert_eq!(press().await.unwrap_err().code, "IDEMPOTENCY_CONFLICT");
    assert_eq!(press().await.unwrap()["status"], "done");
    let sent = keys_sent(&server);
    assert_eq!(sent.len(), 7);
    assert!(sent[..4].iter().all(|k| *k == sent[0]), "{sent:?}");
    assert!(sent[4] != sent[0] && sent[5] != sent[4] && sent[6] != sent[5], "{sent:?}");
    assert!(sent.iter().all(|k| uuid::Uuid::parse_str(k).is_ok() && k.len() <= 100), "{sent:?}");
    // Each request is the change itself with its key, sent once as a POST with the token and the 平台环境.
    for req in server.requests() {
        assert_eq!((req.method.as_str(), req.path.as_str()), ("POST", "/api/v1/argocd/restart?site=alpha&project=alpha-shop&env=qat"));
        assert_eq!(req.header("authorization"), Some(&*format!("Bearer {TOKEN}")));
        assert_eq!(req.header("content-type"), Some("application/json"));
        let mut body = req.json();
        body.as_object_mut().unwrap().remove("idempotency_key");
        assert_eq!(body, restart_body("shop-api"));
    }
}

#[tokio::test]
async fn another_change_while_one_is_unknown_has_its_own_key() {
    let (server, t) = turns(vec![Resp::text(0, ""), done_for("shop-worker"), Resp::json(200, answer("argocd", "restart.done.200.json"))]).await;
    let (qat, uat) = (shop("qat"), shop("uat"));
    assert_eq!(change(&t, &qat, &["argocd", "restart"], restart_body("shop-api")).await.unwrap_err().code, "UNREACHABLE");
    // Another workload, or the same one in another 平台环境: not the same change.
    change(&t, &qat, &["argocd", "restart"], restart_body("shop-worker")).await.unwrap();
    change(&t, &uat, &["argocd", "restart"], restart_body("shop-api")).await.unwrap();
    let sent = keys_sent(&server);
    assert!(sent[0] != sent[1] && sent[1] != sent[2] && sent[0] != sent[2], "{sent:?}");
    // The one still unknown keeps its key, kept for as long as the platform remembers one.
    let kept: Vec<String> = keys().values().map(|(body, _)| body["idempotency_key"].as_str().unwrap().to_owned()).collect();
    assert!(kept.contains(&sent[0]) && !kept.contains(&sent[1]) && !kept.contains(&sent[2]));
    assert_eq!(KEY_KEPT, Duration::from_secs(600));
}

#[tokio::test]
async fn a_change_is_sent_although_the_reads_of_its_environment_wait() {
    let _store = crate::ops::platform::tests::STORE.lock().await;
    // Argo CD reads at this 平台环境 are paused after the platform said it cannot reach Argo CD; a change is no read.
    let server = mock::serve(|req| {
        if req.method == "GET" {
            return Resp::json(502, json!({ "error": "argocd_unavailable", "ok": false }));
        }
        Resp::json(200, answer("argocd", "restart.done.200.json"))
    })
    .await;
    let t = target(&server.url, None);
    super::super::limit::LIMITS.forget(&super::super::key_of(&server.url, TOKEN));
    let link = shop("qat");
    assert_eq!(client::get(&t, &link, &["argocd", "apps"], &[]).await.unwrap_err().code, "ARGOCD_UNAVAILABLE");
    assert_eq!(client::get(&t, &link, &["argocd", "apps"], &[]).await.unwrap_err().code, "ARGOCD_UNAVAILABLE");
    assert_eq!(server.requests().len(), 1, "the second read waits, unsent");
    let sent = change(&t, &link, &["argocd", "restart"], restart_body("shop-api")).await.unwrap();
    assert_eq!((sent["status"].as_str(), server.requests().len()), (Some("done"), 2));
}

#[tokio::test]
async fn a_known_answer_lets_the_key_go_and_one_that_says_nothing_of_the_change_keeps_it() {
    let json = |status: u16, folder: &str, file: &str| Resp::json(status, answer(folder, file));
    let error = |status: u16, word: &str| Resp::json(status, json!({ "error": word, "ok": false }));
    // Any HTTP 200 and any other 4xx is an answer the platform keeps for the key: pressed again, the same key would get
    // it again (a failed restart would fail for 10 minutes without being tried), so the next press is a new change.
    let known = [
        json(200, "argocd", "restart.failed-unavailable.200.json"),
        json(200, "argocd", "restart.failed-not-in-app.200.json"),
        json(200, "argocd", "restart.partial.200.json"),
        json(409, "argocd", "restart.idempotency-conflict.409.json"),
        json(400, "argocd", "restart.reason-required.400.json"),
        error(403, "write_not_allowed"),
        error(429, "write_rate_limited"),
        // Refused before anything ran (P3 RECHECK N2): the key goes, or the platform could give that refusal again for
        // 10 minutes.
        error(503, "unavailable"),
        error(503, "api_tokens_disabled"),
    ];
    // No answer, one not read, unknown, still running, any 5xx: it may have run, so the same key goes again.
    let unknown = [
        Resp::text(0, ""),
        Resp::text(200, "not json"),
        json(200, "errors", "envelope-status-unknown.json"),
        json(409, "argocd", "restart.in-progress.409.json"),
        error(500, "internal"),
        error(502, "argocd_unavailable"),
        error(502, "upstream_error"),
        error(504, "gateway_timeout"),
    ];
    for (first, kept) in known.into_iter().map(|r| (r, false)).chain(unknown.into_iter().map(|r| (r, true))) {
        let (status, body) = (first.status, first.body.clone());
        let (server, t) = turns(vec![first, Resp::json(200, answer("argocd", "restart.done.200.json"))]).await;
        let link = shop("qat");
        let press = || change(&t, &link, &["argocd", "restart"], restart_body("shop-api"));
        let refused = press().await.unwrap_err();
        let code = refused.code.clone();
        assert!(kept == not_known(&refused), "{status} {body}: {code}");
        // The page is told the next press sends the first reason again (its 原因 cannot be changed then).
        assert_eq!(refused.details.as_deref().is_some_and(|d| d["resendsFirst"] == true), kept, "{status} {body}: {refused:?}");
        press().await.unwrap();
        let sent = keys_sent(&server);
        assert_eq!(sent[0] == sent[1], kept, "{status} {body}: {code}");
    }
}

#[tokio::test]
async fn pressed_again_while_the_answer_is_unknown_the_first_change_is_sent_as_it_was_and_with_another_reason_not_at_all() {
    let unknown = Resp::json(200, answer("errors", "envelope-status-unknown.json"));
    let done = || Resp::json(200, answer("argocd", "restart.done.200.json"));
    let (server, t) = turns(vec![unknown, done(), done()]).await;
    let with = |reason: &str| {
        let mut body = restart_body("shop-api");
        body["reason"] = json!(reason);
        body
    };
    let link = shop("qat");
    let press = |reason: &str| change(&t, &link, &["argocd", "restart"], with(reason));
    let first = |e: &BridgeError| e.details.as_deref().map(|d| (d["resendsFirst"].clone(), d["reason"].clone()));
    let unknown = press("restart after config change").await.unwrap_err();
    // The page holds that reason in its 原因 (RECHECK N3): the answer says which.
    assert_eq!((unknown.code.as_str(), first(&unknown)), ("UNKNOWN_RESULT", Some((json!(true), json!("restart after config change")))));
    // The owner reworded the reason in a dialog opened again (or an AI wrote a new one for its call): not sent, since
    // the platform would answer the first change and keep the first reason in its audit log; the answer says which.
    let held = press("restart again, the first answer was unknown").await.unwrap_err();
    assert_eq!((held.code.as_str(), held.retryable, first(&held)), ("FIRST_REASON_HELD", true, Some((json!(true), json!("restart after config change")))));
    assert!(held.message_zh.contains("「restart after config change」") && held.message_zh.contains("什么都没有发出"), "{held:?}");
    assert!(held.message_en.contains("\"restart after config change\"") && held.message_en.contains("Nothing was sent"), "{held:?}");
    assert_eq!(server.requests().len(), 1);
    // Sent again with the first reason: the first body goes, key and reason, so the platform answers that first change
    // and never makes a second one.
    press("restart after config change").await.unwrap();
    // Known now: the next press is a new change, with its own reason.
    press("another restart later on").await.unwrap();
    let bodies: Vec<Value> = server.requests().iter().map(|req| req.json()).collect();
    assert_eq!(bodies[1], bodies[0]);
    assert_eq!(bodies[0]["reason"], "restart after config change");
    assert_ne!(bodies[2]["idempotency_key"], bodies[0]["idempotency_key"]);
    assert_eq!(bodies[2]["reason"], "another restart later on");
    // Another target is another change, whatever reason it shares.
    let (server, t) = turns(vec![Resp::text(0, ""), done_for("shop-worker")]).await;
    assert_eq!(change(&t, &shop("qat"), &["argocd", "restart"], restart_body("shop-api")).await.unwrap_err().code, "UNREACHABLE");
    change(&t, &shop("qat"), &["argocd", "restart"], restart_body("shop-worker")).await.unwrap();
    let sent = keys_sent(&server);
    assert_ne!(sent[0], sent[1]);
}
