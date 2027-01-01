//! The platform's way against the platform's own recorded answers (`tests/fixtures/platform/`), served by the
//! stand-in platform (`fake`): every adapter with every answer it can get, the error ones included; the dispatch
//! (`try_run`, under `tools::run`); and the callers beside it (PLAN D7, D8, D10, D13).
//!
//! The process has ONE pace for Argo CD reads through the platform (`limit`) and one platform token: a test here
//! that reads Argo CD through the platform, or saves the token, holds `STORE`, so its reads never run beside another
//! test's. Each scenario has its own stand-in (its own address: nothing kept or paused for another is its own). No
//! test sleeps or asserts on a time: a read past four a second only waits its turn in the app-wide pace.
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use chrono::Duration;

use super::super::fake::{self, fixture, Asked, Fixture, Routes, TOKEN};
use super::super::tests::{cp_qat, me_ending, shop, target, At, STORE};
use super::super::{keep_for_tests, me, set_route, Way};
use super::*;
use crate::ai_bridge::{Capability, ConfirmSummary};
use crate::ops::http::creds::{self, SecretKind, System};
use crate::ops::http::mock::{self, Mock, Resp};
use crate::ops::tools::{call_tool, run, Gate};

const APP: &str = "alpha-shop-api";
const NS: &str = "alpha-qat";
const API_POD: &str = "shop-api-6d5f7c9b8d-x2k4q";
const WORKER_POD: &str = "shop-worker-7f8c6d5b4c-m9n3p";
const WORKER_UID: &str = "11111111-1111-4111-8111-000000000006";

const APPS: &str = "/api/v1/argocd/apps";
const APP_AT: &str = "/api/v1/argocd/apps/alpha-shop-api";
const TREE: &str = "/api/v1/argocd/apps/alpha-shop-api/resource-tree";
const HISTORY: &str = "/api/v1/argocd/apps/alpha-shop-api/history";
const RESOURCE: &str = "/api/v1/argocd/apps/alpha-shop-api/resource";
const EVENTS: &str = "/api/v1/argocd/apps/alpha-shop-api/events";
const LOGS: &str = "/api/v1/argocd/logs";
const MOUNTS: &str = "/api/v1/vault/mounts";
const LIST: &str = "/api/v1/vault/list";
const READ: &str = "/api/v1/vault/read";
const VERSIONS: &str = "/api/v1/vault/versions";

// --- what the tests are made of -----------------------------------------------------------------------------

/// `answer` for every request of `path`.
fn on(path: &'static str, answer: Fixture) -> (&'static str, Asked, Fixture) {
    let any: Asked = &[];
    (path, any, answer)
}

/// `answer` for the requests of `path` that ask `asked`.
fn when(path: &'static str, asked: Asked, answer: Fixture) -> (&'static str, Asked, Fixture) {
    (path, asked, answer)
}

fn argo(file: &str) -> Fixture {
    fixture("argocd", file)
}

fn kv(file: &str) -> Fixture {
    fixture("vault", file)
}

fn failed(file: &str) -> Fixture {
    fixture("errors", file)
}

fn qat() -> Link {
    shop("qat")
}

fn body(answer: &Fixture) -> Value {
    serde_json::from_str(&answer.body).unwrap()
}

/// `answer` with its body changed.
fn changed(mut answer: Fixture, change: impl FnOnce(&mut Value)) -> Fixture {
    let mut json = body(&answer);
    change(&mut json);
    answer.body = json.to_string();
    answer
}

fn shown<T: serde::Serialize>(answer: T) -> Value {
    serde_json::to_value(answer).unwrap()
}

fn q(path: &str, query: &str) -> String {
    format!("{path}?{query}")
}

/// What the stand-in was asked, in order: each request's path and what it asked beside its 平台环境 (`site`,
/// `project`, `env`: every request starts with them, and they are `link`'s), as `<path>?<key>=<value>&…`.
fn asked_of(server: &Mock, link: &Link) -> Vec<String> {
    server
        .requests()
        .iter()
        .map(|req| {
            assert_eq!(req.method, "GET", "{}", req.path);
            let (path, query) = req.path.split_once('?').unwrap_or((req.path.as_str(), ""));
            let sent: Vec<(String, String)> = url::form_urlencoded::parse(query.as_bytes()).into_owned().collect();
            let place: Vec<(&str, &str)> = sent.iter().take(3).map(|(k, v)| (k.as_str(), v.as_str())).collect();
            assert_eq!(place, [("site", link.site.as_str()), ("project", link.project.as_str()), ("env", link.env.as_str())], "{}", req.path);
            let more: Vec<String> = sent.iter().skip(3).map(|(k, v)| format!("{k}={v}")).collect();
            if more.is_empty() {
                path.to_owned()
            } else {
                q(path, &more.join("&"))
            }
        })
        .collect()
}

/// `asked_of` alpha / alpha-shop / qat.
fn asked(server: &Mock) -> Vec<String> {
    asked_of(server, &qat())
}

fn sorted(mut names: Vec<String>) -> Vec<String> {
    names.sort();
    names
}

/// A stand-in platform answering `routes`, and its token's target.
async fn platform(routes: Routes) -> (Target, Mock) {
    let server = fake::serve_asked(routes).await;
    (target(&server.url, None), server)
}

/// CP × QAT linked to `link`, its Vault and Argo CD going `vault_way` and `argo_way`, on a stand-in platform that
/// answers `routes` and whose `/me` was read just now (`me-write-token.json`). The caller holds `STORE`: the token is
/// saved, and it clears it when done.
async fn place(link: &Link, vault_way: Way, argo_way: Way, routes: Routes) -> (At, Mock) {
    let server = fake::serve_asked(routes).await;
    (place_at(&server.url, link, vault_way, argo_way), server)
}

/// `place`, with the platform at `url`.
fn place_at(url: &str, link: &Link, vault_way: Way, argo_way: Way) -> At {
    let places = At::new();
    cp_qat(&places);
    places.connect(url);
    let now = Utc::now();
    keep_for_tests(&places.conn(), url, TOKEN, now.timestamp_millis(), &me::parse(body(&me_ending(now + Duration::days(30)))).unwrap());
    set_route(&places.conn(), "CP", "QAT", Some(link), vault_way, argo_way).unwrap();
    places
}

/// The three answers an app's detail is read from, after `more`.
fn app_routes(mut more: Routes) -> Routes {
    more.extend([on(APP_AT, argo("app.ok.200.json")), on(TREE, argo("resource-tree.ok.200.json")), on(HISTORY, argo("history.ok.200.json"))]);
    more
}

/// Arguments `op`'s arm takes, at CP × QAT: its tool's own example, or (an operation only the owner's screen has)
/// ones of its argument type.
fn example(op: &str) -> Value {
    let mut args = match crate::ops::tools::spec(op) {
        Some(spec) => (spec.example)(),
        None if op.starts_with("vault_") => json!({ "site": "CP", "env": "QAT", "mount": "kv-main", "path": "team/app-config", "versions": [1] }),
        None => json!({ "site": "CP", "env": "QAT", "app": APP, "kind": "Deployment", "group": "apps", "version": "v1", "resource": "shop-api", "namespace": NS }),
    };
    if args.get("env").is_some() {
        args["env"] = json!("QAT");
    }
    args
}

/// A direct Vault that holds `kv-main/team/app-config` (two fields, version 2) and nothing else, refuses to read
/// `kv-main/team/locked`, and takes any write.
async fn direct_vault() -> Mock {
    mock::serve(|req| match (req.method.as_str(), req.path.as_str()) {
        ("GET", "/v1/kv-main/data/team/app-config") => Resp::json(
            200,
            json!({ "data": { "data": { "DIRECT_KEY": "direct-1", "SERVICE_URL": "https://direct.example.net" }, "metadata": { "version": 2, "created_time": "2026-12-01T00:00:00Z", "deletion_time": "", "destroyed": false } } }),
        ),
        ("GET", "/v1/kv-main/data/team/locked") => Resp::json(403, json!({ "errors": ["permission denied"] })),
        ("GET", _) => Resp::json(404, json!({ "errors": [] })),
        ("POST", path) if path.starts_with("/v1/kv-main/data/") => Resp::json(200, json!({ "data": { "version": 1 } })),
        _ => Resp::text(204, ""),
    })
    .await
}

/// `METHOD path` of every request a direct Vault got.
fn sent_to(server: &Mock) -> Vec<String> {
    server.requests().iter().map(|req| format!("{} {}", req.method, req.path)).collect()
}

/// An AI's check point that lets every call through and keeps what the owner would have been asked about.
#[derive(Default)]
struct Open(Mutex<Vec<String>>);

#[async_trait]
impl Gate for Open {
    async fn check(&self, _cap: &Capability, _site: Option<&str>, _env: Option<&str>, summary: ConfirmSummary) -> Result<(), BridgeError> {
        self.0.lock().unwrap().push(summary.target);
        Ok(())
    }
    fn refuses(&self, _tool: &str, _cap: &Capability, _site: Option<&str>, _env: Option<&str>) -> bool {
        false
    }
    fn owner_denies(&self, _cap: &Capability, _site: Option<&str>, _env: Option<&str>) -> bool {
        false
    }
}

impl Open {
    fn asked(&self) -> Vec<String> {
        self.0.lock().unwrap().clone()
    }
}

fn code_of<T: std::fmt::Debug>(answer: Result<T, BridgeError>) -> String {
    answer.unwrap_err().code
}

// --- Vault through the platform -----------------------------------------------------------------------------

#[tokio::test]
async fn mounts_are_the_platforms_with_the_version_as_text() {
    let (t, server) = platform(vec![when(MOUNTS, &[("env", "ext")], kv("mounts-prefixes.json")), on(MOUNTS, kv("mounts.json"))]).await;
    assert_eq!(shown(mounts(&t, &qat()).await.unwrap()), json!([{ "path": "kv-main", "version": "2" }, { "path": "kv-old", "version": "1" }, { "path": "kv-team", "version": "2" }]));
    assert_eq!(asked(&server), [MOUNTS]);
    assert_eq!(shown(mounts(&t, &shop("ext")).await.unwrap()), json!([{ "path": "shared", "version": "2" }]));
    // A mount without a version is version 1, as Vault's own; they come sorted by name.
    let (t, _server) = platform(vec![on(MOUNTS, changed(kv("mounts.json"), |answer| answer["mounts"] = json!([{ "mount": "b/" }, { "mount": "a", "version": "2" }])))]).await;
    assert_eq!(shown(mounts(&t, &qat()).await.unwrap()), json!([{ "path": "a", "version": "2" }, { "path": "b", "version": "1" }]));
}

#[tokio::test]
async fn a_folder_lists_its_folders_first_and_the_root_asks_the_mounts_first() {
    let (t, server) = platform(vec![
        on(MOUNTS, kv("mounts.json")),
        when(LIST, &[("mount", "kv-main"), ("version", "2"), ("path", "")], kv("list-root.json")),
        when(LIST, &[("path", "team/")], kv("list-folder.json")),
        when(LIST, &[("path", "team/sub/")], kv("list-folder-noslash.json")),
        when(LIST, &[("path", "gone/")], kv("list-missing-folder.json")),
    ])
    .await;
    let link = qat();
    assert_eq!(list(&t, &link, "kv-main", "").await.unwrap(), ["team/", "tools/", "global"]);
    assert_eq!(asked(&server), [MOUNTS.to_owned(), q(LIST, "mount=kv-main&version=2&path=")]);
    // A folder is asked with a slash after each part, however it was typed; a folder the platform names without
    // one still ends with one.
    let folder = ["app-config/", "app-config", "app-config-new", "old-deleted"];
    assert_eq!(list(&t, &link, "kv-main", "team").await.unwrap(), folder);
    assert_eq!(list(&t, &link, "kv-main", "team/sub/").await.unwrap(), folder);
    assert!(list(&t, &link, "kv-main", "gone").await.unwrap().is_empty());
    assert_eq!(asked(&server)[2..], [q(LIST, "mount=kv-main&version=2&path=team/"), q(LIST, "mount=kv-main&version=2&path=team/sub/"), q(LIST, "mount=kv-main&version=2&path=gone/")]);
}

#[tokio::test]
async fn the_root_of_a_platform_environment_limited_to_folders_is_those_folders() {
    // The platform refuses to list that root: it is never asked.
    let (t, server) = platform(vec![on(MOUNTS, kv("mounts-prefixes.json")), on(LIST, failed("403-no_access.json"))]).await;
    assert_eq!(list(&t, &qat(), "shared", "").await.unwrap(), ["team-a/", "team-b/"]);
    assert_eq!(asked(&server), [MOUNTS]);
    // A folder below is the platform's to answer.
    assert_eq!(code_of(list(&t, &qat(), "shared", "team-a").await), "PLATFORM_NOT_ALLOWED");
    assert_eq!(asked(&server)[1], q(LIST, "mount=shared&version=2&path=team-a/"));
}

#[tokio::test]
async fn a_secret_is_read_whole_and_says_when_its_values_are_masked() {
    let (t, server) = platform(vec![
        when(READ, &[("path", "team/app-config"), ("vault_version", "1")], kv("read-old-version.json")),
        when(READ, &[("path", "team/app-config")], kv("read.json")),
        when(READ, &[("path", "team/view-only")], kv("read-masked.json")),
        when(READ, &[("path", "team/missing")], kv("read-missing-404.json")),
    ])
    .await;
    let link = qat();
    // Every value as the platform gave it; no `masked` where it masked nothing; no time (it gives none).
    assert_eq!(
        shown(read(&t, &link, "kv-main", "team/app-config", None).await.unwrap()),
        json!({ "path": "team/app-config", "data": body(&kv("read.json"))["data"], "version": 3, "createdTime": null, "deleted": false, "destroyed": false })
    );
    assert_eq!(
        shown(read(&t, &link, "kv-main", "team/app-config", Some(1)).await.unwrap()),
        json!({ "path": "team/app-config", "data": { "API_KEY": "dummy-value-0", "SERVICE_URL": "https://service.example.net" }, "version": 1, "createdTime": null, "deleted": false, "destroyed": false })
    );
    let stars = json!({ "API_KEY": "*******", "SERVICE_URL": "*******", "empty": "*******", "enabled": "*******", "retries": "*******" });
    assert_eq!(
        shown(read(&t, &link, "kv-main", "team/view-only", None).await.unwrap()),
        json!({ "path": "team/view-only", "data": stars, "version": 7, "createdTime": null, "deleted": false, "destroyed": false, "masked": true })
    );
    // "Not found" is no secret, not an error.
    assert_eq!(read(&t, &link, "kv-main", "team/missing", None).await.unwrap(), None);
    assert_eq!(
        asked(&server),
        [
            q(READ, "mount=kv-main&version=2&path=team/app-config"),
            q(READ, "mount=kv-main&version=2&path=team/app-config&vault_version=1"),
            q(READ, "mount=kv-main&version=2&path=team/view-only"),
            q(READ, "mount=kv-main&version=2&path=team/missing"),
        ]
    );
}

#[tokio::test]
async fn versions_are_newest_first_with_what_the_platform_says_of_each() {
    // Oldest first, its oldest destroyed with no time left: still newest first, the time empty.
    let turned = changed(kv("versions.json"), |answer| {
        let list = answer["versions"].as_array_mut().unwrap();
        list.reverse();
        list[0] = json!({ "version": 1, "destroyed": true, "created_at": "" });
    });
    let (t, server) = platform(vec![
        when(VERSIONS, &[("path", "team/app-config")], kv("versions.json")),
        when(VERSIONS, &[("path", "team/old-deleted")], kv("versions-latest-deleted.json")),
        when(VERSIONS, &[("path", "team/missing")], kv("versions-missing.json")),
        when(VERSIONS, &[("path", "team/turned")], turned),
    ])
    .await;
    let link = qat();
    let version = |n: u64, created: Value, destroyed: bool, deleted: bool| json!({ "version": n, "createdTime": created, "deletionTime": null, "destroyed": destroyed, "deleted": deleted });
    assert_eq!(
        shown(versions(&t, &link, "kv-main", "team/app-config").await.unwrap()),
        json!({ "path": "team/app-config", "currentVersion": 3, "updatedTime": null, "versions": [
            version(3, json!("2026-12-01T03:00:05.120000001Z"), false, false),
            version(2, json!("2026-12-01T03:00:03.5Z"), false, false),
            version(1, json!("2026-12-01T03:00:01.976250457Z"), false, false),
        ] })
    );
    // The platform says a version is deleted, not when.
    assert_eq!(
        shown(versions(&t, &link, "kv-main", "team/old-deleted").await.unwrap()),
        json!({ "path": "team/old-deleted", "currentVersion": 3, "updatedTime": null, "versions": [
            version(3, json!("2026-07-16T04:22:13.700267961Z"), false, true),
            version(2, json!("2026-07-16T04:22:11.743679757Z"), false, false),
            version(1, json!("2026-07-16T04:22:09.976250457Z"), false, false),
        ] })
    );
    assert_eq!(versions(&t, &link, "kv-main", "team/missing").await.unwrap(), None);
    assert_eq!(
        shown(versions(&t, &link, "kv-main", "team/turned").await.unwrap())["versions"],
        json!([version(3, json!("2026-12-01T03:00:05.120000001Z"), false, false), version(2, json!("2026-12-01T03:00:03.5Z"), false, false), version(1, Value::Null, true, false)])
    );
    assert_eq!(asked(&server)[0], q(VERSIONS, "mount=kv-main&version=2&path=team/app-config"));
}

#[tokio::test]
async fn a_vault_read_the_platform_refuses_says_why_and_pauses_nothing() {
    let link = qat();
    for (file, code, retryable) in [
        ("401-invalid_token.json", "PLATFORM_TOKEN_REJECTED", false),
        ("403-no_access.json", "PLATFORM_NOT_ALLOWED", false),
        ("400-bad_request-detail.json", "INVALID_ARGS", false),
        ("400-bad_request-kv-engine.json", "INVALID_ARGS", false),
        ("400-scope_required.json", "INTERNAL", false),
        ("404-unknown-endpoint.html", "PLATFORM_ADDRESS_WRONG", false),
        ("405-method_not_allowed.json", "INTERNAL", false),
        ("429-rate_limited.json", "RATE_LIMITED", true),
        ("429-vault_quota_exceeded.json", "RATE_LIMITED", true),
        ("502-upstream_error.json", "PLATFORM_UPSTREAM", true),
        ("503-api_tokens_disabled.json", "PLATFORM_OFF", false),
        ("503-unavailable.json", "PLATFORM_UPSTREAM", true),
    ] {
        let (t, server) = platform([MOUNTS, LIST, READ, VERSIONS].into_iter().map(|path| on(path, failed(file))).collect()).await;
        let errors = [
            mounts(&t, &link).await.unwrap_err(),
            list(&t, &link, "kv-main", "team").await.unwrap_err(),
            read(&t, &link, "kv-main", "team/app-config", None).await.unwrap_err(),
            versions(&t, &link, "kv-main", "team/app-config").await.unwrap_err(),
            // The root asks the mounts first: their refusal is the list's.
            list(&t, &link, "kv-main", "").await.unwrap_err(),
        ];
        for e in &errors {
            assert_eq!((e.code.as_str(), e.retryable), (code, retryable), "{file}: {e:?}");
            assert!(!e.message_zh.is_empty() && !e.message_en.is_empty() && !format!("{e:?}").contains(TOKEN), "{file}: {e:?}");
        }
        // Each call was sent: a failed Vault read stops no later one (only Argo CD is paused, `limit`), but a 429 that
        // says how long to wait: the token's reads wait that long, refused at once (the same words, the seconds left).
        let sent = if code == "RATE_LIMITED" { 1 } else { 5 };
        assert_eq!(server.requests().len(), sent, "{file}");
        let read_error = &errors[2];
        match file {
            "400-bad_request-kv-engine.json" => assert!(read_error.message_en.contains("version does not match this KV engine"), "{read_error:?}"),
            "429-rate_limited.json" => {
                assert_eq!(read_error.details.as_deref(), Some(&json!({ "limit": "reads", "retryAfterSeconds": 20 })));
                assert!(read_error.message_zh.contains("20 秒后再试") && read_error.message_en.contains("retry in 20 s"), "{read_error:?}");
            }
            "429-vault_quota_exceeded.json" => {
                assert_eq!(read_error.details.as_deref(), Some(&json!({ "limit": "vault", "retryAfterSeconds": 1800 })));
                assert!(read_error.message_zh.contains("约 30 分钟后再试") && read_error.message_en.contains("retry in about 30 minutes"), "{read_error:?}");
            }
            _ => {}
        }
    }
    // "Not found" is an error for what lists, and no secret for a read.
    let (t, _server) = platform([MOUNTS, LIST, READ, VERSIONS].into_iter().map(|path| on(path, failed("404-not_found.json"))).collect()).await;
    assert_eq!(code_of(mounts(&t, &link).await), "NOT_FOUND");
    assert_eq!(code_of(list(&t, &link, "kv-main", "team").await), "NOT_FOUND");
    assert_eq!(code_of(versions(&t, &link, "kv-main", "team/app-config").await), "NOT_FOUND");
    assert_eq!(read(&t, &link, "kv-main", "team/app-config", None).await.unwrap(), None);
}

#[tokio::test]
async fn a_vault_name_the_platform_could_not_take_is_refused_before_it_is_asked() {
    let (t, server) = platform(Vec::new()).await;
    let link = qat();
    assert_eq!(code_of(list(&t, &link, "kv main", "team").await), "INVALID_ARGS");
    assert_eq!(code_of(read(&t, &link, "kv/main", "team/app-config", None).await), "INVALID_ARGS");
    assert_eq!(code_of(read(&t, &link, "kv-main", "", None).await), "INVALID_ARGS");
    assert_eq!(code_of(versions(&t, &link, "", "team/app-config").await), "INVALID_ARGS");
    assert_eq!(code_of(versions(&t, &link, "kv-main", "/").await), "INVALID_ARGS");
    assert!(server.requests().is_empty());
}

#[tokio::test]
async fn a_vault_answer_of_another_shape_is_said_never_read_as_empty() {
    let link = qat();
    let (t, _server) = platform(vec![
        when(MOUNTS, &[("env", "ext")], changed(kv("mounts.json"), |answer| answer["prefixes"] = json!("team-a/"))),
        on(MOUNTS, changed(kv("mounts.json"), |answer| answer["mounts"] = json!({ "kv-main/": 2 }))),
        when(LIST, &[("path", "dirs/")], changed(kv("list-folder.json"), |answer| answer["dirs"] = json!("app-config/"))),
        on(LIST, changed(kv("list-folder.json"), |answer| answer["keys"] = json!(3))),
        when(READ, &[("path", "team/text")], changed(kv("read.json"), |answer| answer["data"] = json!("{}"))),
        on(READ, changed(kv("read.json"), |answer| answer["data"] = Value::Null)),
        on(VERSIONS, changed(kv("versions.json"), |answer| answer["versions"] = json!({ "3": {} }))),
    ])
    .await;
    assert_eq!(code_of(mounts(&t, &link).await), "BAD_RESPONSE");
    assert_eq!(code_of(list(&t, &shop("ext"), "kv-main", "").await), "BAD_RESPONSE");
    assert_eq!(code_of(list(&t, &link, "kv-main", "dirs").await), "BAD_RESPONSE");
    assert_eq!(code_of(list(&t, &link, "kv-main", "keys").await), "BAD_RESPONSE");
    assert_eq!(code_of(read(&t, &link, "kv-main", "team/text", None).await), "BAD_RESPONSE");
    assert_eq!(code_of(read(&t, &link, "kv-main", "team/app-config", None).await), "BAD_RESPONSE");
    assert_eq!(code_of(versions(&t, &link, "kv-main", "team/app-config").await), "BAD_RESPONSE");
    // The list at a key: written as `[]`, as null or not at all, it is empty; anything else is not the platform's answer.
    let answer = json!({ "none": null, "empty": [], "two": [1, 2], "text": "x" });
    assert_eq!((rows(&answer, "none").unwrap().len(), rows(&answer, "empty").unwrap().len(), rows(&answer, "absent").unwrap().len(), rows(&answer, "two").unwrap().len()), (0, 0, 0, 2));
    let e = rows(&answer, "text").unwrap_err();
    assert!(e.code == "BAD_RESPONSE" && e.message_zh.contains("text") && e.message_en.contains("text"), "{e:?}");
}

// --- Argo CD through the platform ---------------------------------------------------------------------------

#[tokio::test]
async fn the_app_list_is_one_read_with_problems_first_and_no_counts() {
    let _store = STORE.lock().await;
    let (t, server) = platform(vec![when(APPS, &[("env", "ext")], argo("apps.empty.200.json")), on(APPS, argo("apps.ok.200.json"))]).await;
    let row = |name: &str, health: &str, sync: &str, operation: Value, revision: Value, auto_sync: bool, verdict: (&str, &str, &str)| {
        json!({ "name": name, "project": "", "namespace": NS, "health": health, "sync": sync, "operation": operation, "revision": revision, "operationMessage": null, "autoSync": auto_sync,
            "verdict": { "level": verdict.0, "zh": verdict.1, "en": verdict.2 } })
    };
    // The platform's list has no resources: a sentence has no counts ("some resources differ"), a failed sync no reason.
    assert_eq!(
        shown(list_apps(&t, &qat()).await.unwrap()),
        json!([
            row("alpha-shop-jobs", "Progressing", "Unknown", json!("Failed"), json!("89abcde"), false, ("problem", "上次同步失败", "The last sync failed")),
            row("alpha-shop-web", "Degraded", "OutOfSync", json!("Running"), json!("89abcde"), true, ("problem", "应用状态异常（Degraded）", "The app is unhealthy (Degraded)")),
            row("alpha-shop-routes", "Healthy", "OutOfSync", Value::Null, Value::Null, true, ("busy", "和 Git 不一致：有资源待同步", "Out of sync with Git: some resources differ")),
            row("alpha-shop-api", "Healthy", "Synced", json!("Succeeded"), json!("0a1b2c3"), true, ("ok", "正常：已同步，健康", "Fine: synced and healthy")),
        ])
    );
    assert_eq!(asked(&server), [APPS]);
    assert!(list_apps(&t, &shop("ext")).await.unwrap().is_empty());
    assert_eq!(server.requests().len(), 2);
}

#[tokio::test]
async fn an_app_list_the_platform_refuses_says_why() {
    let _store = STORE.lock().await;
    for (file, code, retryable) in [
        ("apps.no-access.403.json", "PLATFORM_NOT_ALLOWED", false),
        ("error.invalid-token.401.json", "PLATFORM_TOKEN_REJECTED", false),
        ("error.scope-required.400.json", "INTERNAL", false),
        ("error.method-not-allowed.405.json", "INTERNAL", false),
        ("error.unknown-path.404.html", "PLATFORM_ADDRESS_WRONG", false),
        ("documented-only/rate-limited.429.json", "RATE_LIMITED", true),
        ("documented-only/api-tokens-disabled.503.json", "PLATFORM_OFF", false),
        ("documented-only/unavailable.503.json", "PLATFORM_UPSTREAM", true),
    ] {
        let (t, server) = platform(vec![on(APPS, argo(file))]).await;
        let e = list_apps(&t, &qat()).await.unwrap_err();
        assert_eq!((e.code.as_str(), e.retryable), (code, retryable), "{file}: {e:?}");
        assert!(!e.message_zh.is_empty() && !e.message_en.is_empty() && !format!("{e:?}").contains(TOKEN), "{file}: {e:?}");
        assert_eq!(asked(&server), [APPS], "{file}");
        if code == "RATE_LIMITED" {
            // No Retry-After from the platform: no seconds are made up.
            assert_eq!(e.details.as_deref(), Some(&json!({ "limit": "reads", "retryAfterSeconds": null })));
        }
    }
    let (t, _server) = platform(vec![on(APPS, changed(argo("apps.ok.200.json"), |answer| answer["apps"] = json!("alpha-shop-api")))]).await;
    assert_eq!(code_of(list_apps(&t, &qat()).await), "BAD_RESPONSE");
}

#[tokio::test]
async fn argo_cd_down_behind_the_platform_stops_that_platform_environments_reads_for_a_while() {
    let _store = STORE.lock().await;
    let (t, server) = platform(vec![when(APPS, &[("env", "ext")], argo("apps.ok.200.json")), on(APPS, argo("apps.argocd-down.502.json")), on(HISTORY, argo("history.ok.200.json"))]).await;
    let down = list_apps(&t, &qat()).await.unwrap_err();
    assert_eq!((down.code.as_str(), down.retryable), ("ARGOCD_UNAVAILABLE", true));
    assert!(down.message_zh.contains("平台暂时连不上 Argo CD") && down.message_en.contains("cannot reach Argo CD"), "{down:?}");
    // The next read of that 平台环境 is refused at once, saying how long is left, and is not sent (PLAN D9).
    let paused = history(&t, &qat(), APP).await.unwrap_err();
    assert_eq!((paused.code.as_str(), paused.retryable), ("ARGOCD_UNAVAILABLE", true));
    let left = paused.details.as_deref().and_then(|details| details["retryAfterSeconds"].as_u64()).unwrap();
    assert!((1..=15).contains(&left), "{paused:?}");
    assert!(paused.message_zh.contains("秒内先不再问它") && paused.message_en.contains("before asking it again"), "{paused:?}");
    assert_eq!(asked(&server), [APPS]);
    // Another 平台环境 of the same platform reads on.
    assert_eq!(list_apps(&t, &shop("ext")).await.unwrap().len(), 4);
    assert_eq!(server.requests().len(), 2);
}

#[tokio::test]
async fn an_app_is_its_detail_tree_and_history_in_the_shape_the_direct_way_answers() {
    let _store = STORE.lock().await;
    let (t, server) = platform(app_routes(Vec::new())).await;
    let mut detail = shown(app(&t, &qat(), APP, true).await.unwrap());
    // Three reads at once, and none for events: nothing is rolling out.
    assert_eq!(sorted(asked(&server)), [APP_AT, HISTORY, TREE]);
    let tree = detail.as_object_mut().unwrap().remove("tree").unwrap();
    let resource = |group: &str, kind: &str, name: &str, health: &str| json!({ "group": group, "kind": kind, "namespace": NS, "name": name, "health": health, "message": "", "sync": "Synced" });
    let repo = "https://git.example.net/alpha/shop-deploy.git";
    assert_eq!(
        detail,
        json!({
            "name": APP, "project": "", "namespace": NS, "health": "Healthy", "sync": "Synced", "operation": "Succeeded", "revision": "0a1b2c3",
            "operationMessage": "successfully synced (all tasks run)", "autoSync": true,
            "verdict": { "level": "ok", "zh": "正常：已同步，健康", "en": "Fine: synced and healthy" },
            "repo": repo, "path": "apps/shop-api/qat", "targetRevision": "main", "operationFinishedAt": "2026-12-21T15:38:27Z", "conditions": [],
            // A row's group comes from the tree; its message only while the tree says the same health as the row.
            "resources": [
                resource("apps", "Deployment", "shop-api", "Healthy"),
                resource("apps", "Deployment", "shop-worker", "Healthy"),
                resource("argoproj.io", "Rollout", "shop-gateway", "Suspended"),
                resource("restate.dev", "RestateDeployment", "shop-flow", ""),
            ],
            "pods": [
                { "name": WORKER_POD, "namespace": NS, "health": "Degraded", "uid": WORKER_UID },
                { "name": API_POD, "namespace": NS, "health": "Healthy", "uid": "11111111-1111-4111-8111-000000000005" },
            ],
            // Newest first, as the platform lists them.
            "history": [
                { "id": 12, "revision": "0a1b2c3d4e5f60718293a4b5c6d7e8f901234567", "deployedAt": "2026-12-21T15:38:27Z", "repo": repo, "path": "apps/shop-api/qat" },
                { "id": 11, "revision": "89abcdef0123456789abcdef0123456789abcdef", "deployedAt": "2026-12-15T07:27:01Z", "repo": repo, "path": "apps/shop-api/qat" },
            ],
            "nextStep": null, "blocking": [],
            "revisions": [
                { "workload": "shop-api", "kind": "Deployment", "revision": "12", "pods": 1, "ready": 1, "zh": "shop-api 第 12 版：1 个 Pod，就绪 1 个", "en": "shop-api revision 12: 1 pods, 1 ready" },
                { "workload": "shop-worker", "kind": "Deployment", "revision": "4", "pods": 1, "ready": 0, "zh": "shop-worker 第 4 版：1 个 Pod，就绪 0 个", "en": "shop-worker revision 4: 1 pods, 0 ready" },
            ],
            "shared": [],
        })
    );
    let nodes = tree.as_array().unwrap();
    let names: Vec<&str> = nodes.iter().map(|node| node["name"].as_str().unwrap()).collect();
    assert_eq!(names, ["shop-api", "shop-api-6d5f7c9b8d", "shop-api-58c9d7f6b5", API_POD, "shop-worker", "shop-worker-7f8c6d5b4c", WORKER_POD, "shop-gateway", "shop-flow"]);
    assert_eq!(
        nodes[6],
        json!({
            "uid": WORKER_UID, "group": "", "kind": "Pod", "namespace": NS, "name": WORKER_POD, "health": "Degraded",
            "message": "Back-off pulling image \"registry.example.net/alpha/shop-worker:2.0.7\"", "reason": "ImagePullBackOff",
            "parents": ["11111111-1111-4111-8111-000000000007"], "createdAt": "2026-12-22T05:44:46Z", "revision": null, "version": "v1",
            "images": ["registry.example.net/alpha/shop-worker:2.0.7"], "nodeName": "node-b.example.net", "containers": "0/1", "workloadState": null,
        })
    );
    assert_eq!((nodes[1]["revision"].clone(), nodes[7]["group"].clone(), nodes[7]["version"].clone(), nodes[7]["workloadState"].clone()), (json!("12"), json!("argoproj.io"), json!("v1alpha1"), json!("paused")));
}

#[tokio::test]
async fn an_app_whose_resources_the_platform_lists_in_part_is_never_counted_as_whole() {
    let _store = STORE.lock().await;
    let link = qat();
    // A sync that keeps failing: the rows the platform gives say what is wrong; no tree, so no group and no pods.
    let (t, server) = platform(vec![on(APP_AT, argo("app.sync-retrying.200.json")), on(TREE, argo("resource-tree.empty.200.json")), on(HISTORY, argo("history.ok.200.json"))]).await;
    let retrying = shown(app(&t, &link, APP, true).await.unwrap());
    assert_eq!((retrying["health"].clone(), retrying["sync"].clone(), retrying["operation"].clone(), retrying["revision"].clone()), (json!("Degraded"), json!("OutOfSync"), json!("Running"), json!("89abcde")));
    assert_eq!(retrying["operationFinishedAt"], "2026-12-22T06:12:19Z");
    assert!(retrying["operationMessage"].as_str().unwrap().starts_with("one or more synchronization tasks completed unsuccessfully"), "{retrying}");
    assert_eq!(
        retrying["verdict"],
        json!({
            "level": "problem",
            "zh": "平台列出的资源中：2 个部署异常，1 个资源未同步。异常：Deployment shop-worker（Missing）、Deployment shop-api（Degraded）。未同步：Deployment shop-worker。",
            "en": "Of the resources the platform lists: 2 deployments unhealthy, 1 resource out of sync. Unhealthy: Deployment shop-worker (Missing), Deployment shop-api (Degraded). Out of sync: Deployment shop-worker.",
        })
    );
    assert_eq!(retrying["conditions"], json!(["SyncError: Failed sync attempt: one or more objects failed to apply (dummy text)"]));
    assert_eq!(
        retrying["resources"],
        json!([
            { "group": "", "kind": "Deployment", "namespace": NS, "name": "shop-worker", "health": "Missing", "message": "", "sync": "OutOfSync" },
            { "group": "", "kind": "Deployment", "namespace": NS, "name": "shop-api", "health": "Degraded", "message": "", "sync": "Synced" },
            { "group": "", "kind": "StatefulSet", "namespace": NS, "name": "shop-cache", "health": "Healthy", "message": "", "sync": "Unknown" },
        ])
    );
    assert_eq!(retrying["nextStep"], json!({ "kind": "missing_resources", "count": 1, "zh": "查看 1 个缺失资源", "en": "See the 1 missing resources" }));
    assert_eq!((retrying["pods"].clone(), retrying["tree"].clone(), retrying["revisions"].clone(), retrying["blocking"].clone()), (json!([]), json!([]), json!([]), json!([])));
    assert_eq!(server.requests().len(), 3, "a failed sync says more than events would: none is read");
    // Out of sync by resources of kinds the platform does not show: no count of them is made up.
    let (t, _server) = platform(vec![on(APP_AT, argo("app.only-hidden-kinds.200.json")), on(TREE, argo("resource-tree.empty.200.json")), on(HISTORY, changed(argo("history.ok.200.json"), |answer| answer["history"] = Value::Null))]).await;
    let hidden = shown(app(&t, &link, APP, true).await.unwrap());
    assert_eq!(hidden["verdict"], json!({ "level": "busy", "zh": "和 Git 不一致：有资源待同步", "en": "Out of sync with Git: some resources differ" }));
    assert_eq!((hidden["name"].clone(), hidden["path"].clone(), hidden["operation"].clone(), hidden["revision"].clone(), hidden["operationFinishedAt"].clone()), (json!("alpha-shop-routes"), json!("apps/shop-routes/qat"), Value::Null, Value::Null, Value::Null));
    assert_eq!((hidden["resources"].clone(), hidden["history"].clone()), (json!([]), json!([])));
}

#[tokio::test]
async fn an_app_the_platform_refuses_is_said_and_one_without_its_tree_still_shows() {
    let _store = STORE.lock().await;
    let link = qat();
    let (t, server) = platform(vec![on(APP_AT, argo("app.no-access.403.json")), on(TREE, argo("resource-tree.ok.200.json")), on(HISTORY, argo("history.ok.200.json")), on(RESOURCE, argo("resource.pod.200.json"))]).await;
    assert_eq!(code_of(app(&t, &link, APP, true).await), "PLATFORM_NOT_ALLOWED");
    // A refusal of something never read before is not Argo CD being down: the next read is sent.
    pod(&t, &link, APP, WORKER_POD, NS).await.unwrap();
    assert_eq!(server.requests().len(), 4);
    // The tree not given: the app shows without pods, groups and the relationship view. (A 403 beside the app's
    // 200 is Argo CD down, D9: limit_tests.)
    let (t, server) = platform(vec![on(APP_AT, argo("app.ok.200.json")), on(TREE, argo("logs.not-found.404.json")), on(HISTORY, argo("history.ok.200.json")), on(APPS, argo("apps.ok.200.json"))]).await;
    let detail = app(&t, &link, APP, true).await.unwrap();
    assert!(detail.tree.is_empty() && detail.pods.is_empty() && detail.revisions.is_empty(), "{detail:?}");
    assert_eq!(detail.resources.iter().map(|r| (r.group.as_str(), r.name.as_str())).collect::<Vec<_>>(), [("", "shop-api"), ("", "shop-worker"), ("", "shop-gateway"), ("", "shop-flow")]);
    assert_eq!((detail.row.verdict.level, detail.history.len()), ("ok", 2));
    assert_eq!(list_apps(&t, &link).await.unwrap().len(), 4);
    assert_eq!(server.requests().len(), 4);
    // The history refused, or an answer that is not the platform's: the whole detail is.
    let (t, _server) = platform(vec![on(APP_AT, argo("app.ok.200.json")), on(TREE, argo("resource-tree.ok.200.json")), on(HISTORY, argo("app.no-access.403.json"))]).await;
    assert_eq!(code_of(app(&t, &link, APP, true).await), "PLATFORM_NOT_ALLOWED");
    let (t, _server) = platform(vec![on(APP_AT, changed(argo("app.ok.200.json"), |answer| answer["app"] = json!(APP))), on(TREE, argo("resource-tree.ok.200.json")), on(HISTORY, argo("history.ok.200.json"))]).await;
    assert_eq!(code_of(app(&t, &link, APP, true).await), "BAD_RESPONSE");
}

#[tokio::test]
async fn a_tree_that_says_argo_cd_is_down_pauses_the_platform_environment() {
    let _store = STORE.lock().await;
    let link = qat();
    let (t, server) = platform(vec![on(APP_AT, argo("app.ok.200.json")), on(TREE, argo("resource-tree.argocd-down.502.json")), on(HISTORY, argo("history.ok.200.json")), on(APPS, argo("apps.ok.200.json"))]).await;
    // The three reads go at once: the detail shows without its tree, or (the tree's answer came first) is refused
    // as paused. Either way Argo CD is not asked again for a while.
    match app(&t, &link, APP, true).await {
        Ok(detail) => assert!(detail.tree.is_empty() && detail.pods.is_empty(), "{detail:?}"),
        Err(e) => assert_eq!(e.code, "ARGOCD_UNAVAILABLE", "{e:?}"),
    }
    let paused = list_apps(&t, &link).await.unwrap_err();
    assert_eq!(paused.code, "ARGOCD_UNAVAILABLE");
    assert!(paused.details.as_deref().is_some_and(|details| (1..=15).contains(&details["retryAfterSeconds"].as_u64().unwrap_or(0))), "{paused:?}");
    assert!(!asked(&server).iter().any(|at| at == APPS), "{:?}", asked(&server));
}

#[tokio::test]
async fn a_rollout_says_what_blocks_it_from_its_workloads_events_where_they_may_be_read() {
    let _store = STORE.lock().await;
    let link = qat();
    let rolling = || {
        changed(argo("app.ok.200.json"), |answer| {
            answer["app"]["health"] = json!("Progressing");
            answer["resources"][0]["health"] = json!("Progressing");
        })
    };
    let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
    let warned = changed(argo("events.warnings.200.json"), |answer| answer["events"][1]["last_ts"] = json!(now));
    let routes = |events: Fixture| vec![on(APP_AT, rolling()), on(TREE, argo("resource-tree.ok.200.json")), on(HISTORY, argo("history.ok.200.json")), on(EVENTS, events)];
    let (t, server) = platform(routes(warned.clone())).await;
    let blocked = shown(app(&t, &link, APP, true).await.unwrap());
    assert_eq!(blocked["blocking"], json!([{ "kind": "Deployment", "name": "shop-api", "namespace": NS, "reason": "Failed", "message": "Error: ImagePullBackOff", "count": 111, "last": now }]));
    let (zh, en) = (blocked["verdict"]["zh"].as_str().unwrap(), blocked["verdict"]["en"].as_str().unwrap());
    assert_eq!(blocked["verdict"]["level"], "busy");
    assert!(zh.starts_with("正在发布，被卡住：Deployment shop-api：Failed（最近一次 ") && zh.ends_with("，共 111 次）：Error: ImagePullBackOff"), "{zh}");
    assert!(en.starts_with("Rolling out, blocked: Deployment shop-api: Failed (last ") && en.ends_with(", 111 times): Error: ImagePullBackOff"), "{en}");
    // The moving workload's events are asked with its kind, after the three reads.
    assert_eq!(asked(&server)[3], q(EVENTS, "namespace=alpha-qat&name=shop-api&kind=Deployment"));
    assert_eq!(server.requests().len(), 4);
    // Events may not be read here (the token has no such feature at this 平台环境): the plain verdict, nothing asked.
    let plain = json!({ "level": "busy", "zh": "正在发布，等资源就绪", "en": "Rolling out; waiting for resources to be ready" });
    let (t, server) = platform(routes(warned)).await;
    let unread = shown(app(&t, &link, APP, false).await.unwrap());
    assert_eq!((unread["verdict"].clone(), unread["blocking"].clone()), (plain.clone(), json!([])));
    assert_eq!(server.requests().len(), 3);
    // Events the platform refuses, and warnings that are old: the plain verdict too.
    for events in [argo("events.no-access.403.json"), argo("events.warnings.200.json")] {
        let (t, server) = platform(routes(events)).await;
        let unblocked = shown(app(&t, &link, APP, true).await.unwrap());
        assert_eq!((unblocked["verdict"].clone(), unblocked["blocking"].clone()), (plain.clone(), json!([])));
        assert_eq!(server.requests().len(), 4);
    }
}

#[tokio::test]
async fn history_is_the_platforms_newest_first_and_not_turned_around() {
    let _store = STORE.lock().await;
    let link = qat();
    let (t, server) = platform(vec![on(HISTORY, argo("history.ok.200.json"))]).await;
    let repo = "https://git.example.net/alpha/shop-deploy.git";
    assert_eq!(
        shown(history(&t, &link, APP).await.unwrap()),
        json!([
            { "id": 12, "revision": "0a1b2c3d4e5f60718293a4b5c6d7e8f901234567", "deployedAt": "2026-12-21T15:38:27Z", "repo": repo, "path": "apps/shop-api/qat" },
            { "id": 11, "revision": "89abcdef0123456789abcdef0123456789abcdef", "deployedAt": "2026-12-15T07:27:01Z", "repo": repo, "path": "apps/shop-api/qat" },
        ])
    );
    assert_eq!(asked(&server), [HISTORY]);
    assert_eq!(code_of(history(&t, &link, "Not A Name").await), "INVALID_ARGS");
    assert_eq!(server.requests().len(), 1);
    for (answer, code) in [(argo("app.no-access.403.json"), "PLATFORM_NOT_ALLOWED"), (changed(argo("history.ok.200.json"), |answer| answer["history"] = json!({ "id": 12 })), "BAD_RESPONSE")] {
        let (t, _server) = platform(vec![on(HISTORY, answer)]).await;
        assert_eq!(code_of(history(&t, &link, APP).await), code);
    }
}

#[tokio::test]
async fn a_pod_is_read_from_its_live_manifest_whatever_the_platform_hid_in_it() {
    let _store = STORE.lock().await;
    let link = qat();
    let (t, server) = platform(vec![when(RESOURCE, &[("name", API_POD)], argo("resource.pod-env-hidden.200.json")), on(RESOURCE, argo("resource.pod.200.json"))]).await;
    let back_off = "back-off 5m0s restarting failed container=shop-worker pod=shop-worker-7f8c6d5b4c-m9n3p_alpha-qat(11111111-1111-4111-8111-000000000006)";
    let detail = |name: &str| {
        json!({
            "name": name, "namespace": NS, "uid": WORKER_UID, "phase": "Running", "nodeName": "node-b.example.net", "startedAt": "2026-12-21T08:50:01Z",
            "state": "CrashLoopBackOff", "stateMessage": back_off, "readinessGatesFalse": [], "readinessGatesMissing": [],
            "containers": [{
                "name": "shop-worker", "image": "registry.example.net/alpha/shop-worker:2.0.7", "ready": false, "restarts": 254, "state": "waiting", "reason": "CrashLoopBackOff",
                "message": back_off, "since": null, "started": false, "exitCode": null,
                "last": { "finishedAt": "2026-12-22T06:18:12Z", "exitCode": 1, "reason": "Error", "message": null },
            }],
        })
    };
    assert_eq!(shown(pod(&t, &link, APP, WORKER_POD, NS).await.unwrap()), detail(WORKER_POD));
    // With its environment values left out by the platform, the pod's state reads the same.
    assert_eq!(shown(pod(&t, &link, APP, API_POD, NS).await.unwrap()), detail(API_POD));
    // A Pod is of the core group: its version and no group.
    assert_eq!(asked(&server), [q(RESOURCE, &format!("kind=Pod&version=v1&name={WORKER_POD}&namespace={NS}")), q(RESOURCE, &format!("kind=Pod&version=v1&name={API_POD}&namespace={NS}"))]);
    assert_eq!(code_of(pod(&t, &link, APP, "Bad Pod", NS).await), "INVALID_ARGS");
    assert_eq!(code_of(pod(&t, &link, APP, API_POD, "").await), "INVALID_ARGS");
    assert_eq!(server.requests().len(), 2);
}

#[tokio::test]
async fn a_resource_the_platform_cannot_give_is_an_error_and_never_argo_cd_down() {
    let _store = STORE.lock().await;
    let link = qat();
    let (t, server) = platform(vec![
        when(RESOURCE, &[("name", "gone-pod")], argo("resource.upstream-error.502.json")),
        when(RESOURCE, &[("name", "hidden-pod")], argo("resource.hidden-kind.403.json")),
        when(RESOURCE, &[("name", "bad-pod")], argo("resource.no-kind.400.json")),
        on(RESOURCE, changed(argo("resource.pod.200.json"), |answer| answer["manifest"] = json!("apiVersion: v1"))),
    ])
    .await;
    // One object that is gone answers as an upstream error: said, and the next read is still sent.
    let gone = pod(&t, &link, APP, "gone-pod", NS).await.unwrap_err();
    assert_eq!((gone.code.as_str(), gone.retryable), ("PLATFORM_UPSTREAM", true));
    assert_eq!(code_of(pod(&t, &link, APP, "hidden-pod", NS).await), "PLATFORM_NOT_ALLOWED");
    assert_eq!(code_of(pod(&t, &link, APP, "bad-pod", NS).await), "INVALID_ARGS");
    assert_eq!(code_of(pod(&t, &link, APP, "text-pod", NS).await), "BAD_RESPONSE");
    assert_eq!(server.requests().len(), 4);
}

#[tokio::test]
async fn a_manifest_is_the_live_one_with_what_the_platform_hid_said_beside_it() {
    let _store = STORE.lock().await;
    let link = qat();
    let managed = changed(argo("resource.deployment.200.json"), |answer| answer["manifest"]["metadata"]["managedFields"] = json!([{ "manager": "kubectl" }]));
    let (t, server) = platform(vec![
        when(RESOURCE, &[("kind", "Deployment"), ("name", "shop-api")], managed),
        when(RESOURCE, &[("kind", "Deployment")], argo("resource.deployment-env-hidden.200.json")),
        when(RESOURCE, &[("kind", "Pod")], argo("resource.pod-env-hidden.200.json")),
        on(RESOURCE, argo("resource.hidden-kind.403.json")),
    ])
    .await;
    let of = |kind: &str, group: &str, resource: &str, namespace: &str| -> ArgoManifestArgs {
        parse(json!({ "site": "CP", "env": "QAT", "app": APP, "kind": kind, "group": group, "version": "v1", "resource": resource, "namespace": namespace })).unwrap()
    };
    // As the direct way shows it (no managedFields), and nothing said where the platform hid nothing.
    assert_eq!(manifest(&t, &link, &of("Deployment", "apps", "shop-api", NS)).await.unwrap(), body(&argo("resource.deployment.200.json"))["manifest"]);
    let mut hidden = body(&argo("resource.deployment-env-hidden.200.json"))["manifest"].clone();
    hidden["masked"] = json!(true);
    hidden["envHidden"] = json!(true);
    assert_eq!(manifest(&t, &link, &of("Deployment", "apps", "shop-worker", NS)).await.unwrap(), hidden);
    // The core group is no group to the platform, and a resource of no namespace is asked without one.
    let mut pod_shown = body(&argo("resource.pod-env-hidden.200.json"))["manifest"].clone();
    pod_shown["masked"] = json!(true);
    pod_shown["envHidden"] = json!(true);
    assert_eq!(manifest(&t, &link, &of("Pod", "", WORKER_POD, "")).await.unwrap(), pod_shown);
    assert_eq!(code_of(manifest(&t, &link, &of("ConfigMap", "", "shop-config", NS)).await), "PLATFORM_NOT_ALLOWED");
    assert_eq!(
        asked(&server),
        [
            q(RESOURCE, "kind=Deployment&version=v1&name=shop-api&group=apps&namespace=alpha-qat"),
            q(RESOURCE, "kind=Deployment&version=v1&name=shop-worker&group=apps&namespace=alpha-qat"),
            q(RESOURCE, &format!("kind=Pod&version=v1&name={WORKER_POD}")),
            q(RESOURCE, "kind=ConfigMap&version=v1&name=shop-config&namespace=alpha-qat"),
        ]
    );
    for bad in [of("Deploy ment", "apps", "shop-api", NS), of("Deployment", "apps/v1", "shop-api", NS), of("Deployment", "apps", "Shop Api", NS), of("Deployment", "apps", "shop-api", "Bad NS")] {
        assert_eq!(code_of(manifest(&t, &link, &bad).await), "INVALID_ARGS");
    }
    assert_eq!(server.requests().len(), 4);
}

#[tokio::test]
async fn events_are_asked_with_the_resources_kind_and_come_newest_first() {
    let _store = STORE.lock().await;
    let link = qat();
    let (t, server) = platform(vec![
        when(EVENTS, &[("name", API_POD)], argo("events.pod.200.json")),
        when(EVENTS, &[("name", "shop-api")], argo("events.workload.200.json")),
        when(EVENTS, &[("name", WORKER_POD)], argo("events.warnings.200.json")),
        on(EVENTS, argo("events.empty.200.json")),
    ])
    .await;
    let api_uid = "11111111-1111-4111-8111-000000000005";
    let of_pod = shown(events(&t, &link, APP, API_POD, NS, Some("Pod"), Some(api_uid)).await.unwrap());
    assert_eq!(
        of_pod[0],
        json!({ "kind": "Normal", "reason": "Pulled", "message": "Successfully pulled image \"registry.example.net/alpha/shop-api:1.4.2\" in 615ms (615ms including waiting). Image size: 25361649 bytes.",
            "count": 1, "first": "2026-12-22T06:17:11Z", "last": "2026-12-22T06:17:11Z" })
    );
    let reasons = |list: &Value| list.as_array().unwrap().iter().map(|e| e["reason"].as_str().unwrap().to_owned()).collect::<Vec<_>>();
    assert_eq!(reasons(&of_pod), ["Pulled", "Created", "Started", "Pulling", "Scheduled"]);
    let of_workload = shown(events(&t, &link, APP, "shop-api", NS, Some("Deployment"), None).await.unwrap());
    assert_eq!(
        of_workload.as_array().unwrap().iter().map(|e| (e["last"].as_str().unwrap(), e["message"].as_str().unwrap())).collect::<Vec<_>>(),
        [
            ("2026-12-22T06:17:11Z", "Scaled down replica set shop-api-58c9d7f6b5 from 1 to 0"),
            ("2026-12-22T06:17:09Z", "platform-agent ran action restart"),
            ("2026-12-22T06:17:09Z", "Scaled up replica set shop-api-6d5f7c9b8d from 0 to 1"),
        ]
    );
    let warnings = shown(events(&t, &link, APP, WORKER_POD, NS, Some("Pod"), None).await.unwrap());
    assert_eq!(
        warnings.as_array().unwrap().iter().map(|e| (e["kind"].as_str().unwrap(), e["reason"].as_str().unwrap(), e["count"].as_u64().unwrap(), e["first"].as_str().unwrap())).collect::<Vec<_>>(),
        [
            ("Normal", "BackOff", 111, "2026-12-22T05:44:54Z"),
            ("Warning", "Failed", 111, "2026-12-22T05:44:54Z"),
            ("Warning", "BackOff", 1412, "2026-12-21T08:50:23Z"),
            ("Warning", "Unhealthy", 93154, "2026-12-17T08:12:11Z"),
            ("Normal", "Pulling", 5, "2026-12-22T05:44:53Z"),
        ]
    );
    assert!(events(&t, &link, APP, "shop-api-6d5f7c9b8d", NS, Some("ReplicaSet"), None).await.unwrap().is_empty());
    assert_eq!(
        asked(&server),
        [
            q(EVENTS, &format!("namespace={NS}&name={API_POD}&kind=Pod&uid={api_uid}")),
            q(EVENTS, &format!("namespace={NS}&name=shop-api&kind=Deployment")),
            q(EVENTS, &format!("namespace={NS}&name={WORKER_POD}&kind=Pod")),
            q(EVENTS, &format!("namespace={NS}&name=shop-api-6d5f7c9b8d&kind=ReplicaSet")),
        ]
    );
    // The platform asks the kind: without one the call is refused here, in words that say so, and nothing is sent.
    for kind in [None, Some("")] {
        let e = events(&t, &link, APP, API_POD, NS, kind, None).await.unwrap_err();
        assert_eq!(e.code, "INVALID_ARGS");
        assert!(e.message_zh.contains("经过平台") && e.message_zh.contains("kind") && e.message_en.contains("kind is required here"), "{e:?}");
    }
    assert!(events(&t, &link, APP, API_POD, NS, Some("Pod"), Some("not a uid")).await.unwrap_err().message_en.contains("uid must be a Kubernetes uid"));
    assert_eq!(code_of(events(&t, &link, APP, API_POD, NS, Some("Po d"), None).await), "INVALID_ARGS");
    assert_eq!(code_of(events(&t, &link, APP, API_POD, "", Some("Pod"), None).await), "INVALID_ARGS");
    assert_eq!(server.requests().len(), 4);
}

#[tokio::test]
async fn events_the_platform_refuses_say_why_and_pause_nothing() {
    let _store = STORE.lock().await;
    let link = qat();
    let (t, server) = platform(vec![
        when(EVENTS, &[("name", "denied-pod")], argo("events.no-access.403.json")),
        when(EVENTS, &[("name", "bad-pod")], argo("events.bad-request.400.json")),
        on(EVENTS, changed(argo("events.pod.200.json"), |answer| answer["events"] = json!(5))),
        on(HISTORY, argo("history.ok.200.json")),
    ])
    .await;
    assert_eq!(code_of(events(&t, &link, APP, "denied-pod", NS, Some("Pod"), None).await), "PLATFORM_NOT_ALLOWED");
    assert_eq!(code_of(events(&t, &link, APP, "bad-pod", NS, Some("Pod"), None).await), "INVALID_ARGS");
    assert_eq!(code_of(events(&t, &link, APP, "text-pod", NS, Some("Pod"), None).await), "BAD_RESPONSE");
    assert_eq!(history(&t, &link, APP).await.unwrap().len(), 2);
    assert_eq!(server.requests().len(), 4);
}

#[tokio::test]
async fn logs_are_the_platforms_lines_asked_with_the_pods_namespace() {
    let _store = STORE.lock().await;
    let link = qat();
    let (t, server) = platform(vec![
        on(APP_AT, argo("app.ok.200.json")),
        when(LOGS, &[("pod", API_POD)], argo("logs.ok.200.json")),
        when(LOGS, &[("pod", WORKER_POD)], argo("logs.previous.200.json")),
        on(LOGS, argo("logs.empty.200.json")),
    ])
    .await;
    assert_eq!(
        shown(logs(&t, &link, APP, API_POD, Some(NS), None, 200).await.unwrap()),
        json!([
            { "content": "2026/12/22 06:17:19 [notice] 1#1: start worker process 10", "time": "2026-12-22T14:17:19.784621726+08:00" },
            { "content": "2026/12/22 06:17:19 [notice] 1#1: start worker process 11", "time": "2026-12-22T14:17:19.78506043+08:00" },
            { "content": "2026/12/22 06:17:19 [notice] 1#1: start worker process 12", "time": "2026-12-22T14:17:19.785173894+08:00" },
            { "content": "2026/12/22 06:17:19 [notice] 1#1: start worker process 13", "time": "2026-12-22T14:17:19.785313618+08:00" },
        ])
    );
    // A container is asked by name; more lines than the most Penguin reads are not asked.
    assert_eq!(
        shown(logs(&t, &link, APP, WORKER_POD, Some(NS), Some("shop-worker"), 9_000).await.unwrap()),
        json!([{ "content": "starting shop-worker", "time": "2026-12-22T14:18:12.793905065+08:00" }, { "content": "fatal: config EXAMPLE_KEY is missing", "time": "2026-12-22T14:18:12.9143931+08:00" }])
    );
    // No namespace given (or an empty one): the app's own, from one more read; no container given as an empty one.
    assert!(logs(&t, &link, APP, "quiet-pod", Some(""), Some(""), 0).await.unwrap().is_empty());
    assert_eq!(
        asked(&server),
        [
            q(LOGS, &format!("app={APP}&namespace={NS}&pod={API_POD}&tail_lines=200")),
            q(LOGS, &format!("app={APP}&namespace={NS}&pod={WORKER_POD}&tail_lines=5000&container=shop-worker")),
            APP_AT.to_owned(),
            q(LOGS, &format!("app={APP}&namespace={NS}&pod=quiet-pod&tail_lines=1")),
        ]
    );
    for (app_name, pod_name, namespace, container) in [("Bad App", API_POD, NS, "c"), (APP, "Bad Pod", NS, "c"), (APP, API_POD, "Bad NS", "c"), (APP, API_POD, NS, "Bad_Container")] {
        assert_eq!(code_of(logs(&t, &link, app_name, pod_name, Some(namespace), Some(container), 10).await), "INVALID_ARGS", "{app_name} {pod_name} {namespace} {container}");
    }
    assert_eq!(server.requests().len(), 4);
}

#[tokio::test]
async fn what_kubernetes_says_in_place_of_logs_is_an_error_never_a_log_line() {
    let _store = STORE.lock().await;
    let link = qat();
    let not_logs = |pod_answer: Fixture| vec![when(LOGS, &[("container", "does-not-exist")], argo("logs.wrong-container.200.json")), when(LOGS, &[("pod", WORKER_POD)], argo("logs.not-started.200.json")), on(RESOURCE, pod_answer)];
    // With the pod's own containers and states when it reads.
    let (t, server) = platform(not_logs(argo("resource.pod.200.json"))).await;
    let wrong = logs(&t, &link, APP, API_POD, Some(NS), Some("does-not-exist"), 100).await.unwrap_err();
    assert_eq!((wrong.code.as_str(), wrong.retryable), ("CONTAINER_INVALID", false));
    assert_eq!(wrong.message_zh, "容器名无效：does-not-exist。这个 Pod 的容器：shop-worker。没有读到业务日志。");
    assert_eq!(wrong.message_en, "Container name not valid: does-not-exist. This pod's containers: shop-worker. No log lines were read.");
    let waiting = logs(&t, &link, APP, WORKER_POD, Some(NS), None, 100).await.unwrap_err();
    assert_eq!((waiting.code.as_str(), waiting.retryable), ("CONTAINER_NOT_STARTED", true));
    assert_eq!(waiting.message_zh, "容器尚未启动：shop-worker（CrashLoopBackOff：trying and failing to pull image）。没有业务日志。");
    assert_eq!(waiting.message_en, "Container not started yet: shop-worker (CrashLoopBackOff: trying and failing to pull image). No log lines.");
    assert_eq!(
        asked(&server),
        [
            q(LOGS, &format!("app={APP}&namespace={NS}&pod={API_POD}&tail_lines=100&container=does-not-exist")),
            q(RESOURCE, &format!("kind=Pod&version=v1&name={API_POD}&namespace={NS}")),
            q(LOGS, &format!("app={APP}&namespace={NS}&pod={WORKER_POD}&tail_lines=100")),
            q(RESOURCE, &format!("kind=Pod&version=v1&name={WORKER_POD}&namespace={NS}")),
        ]
    );
    // The pod does not read: the same two outcomes, from Kubernetes' words alone.
    let (t, server) = platform(not_logs(argo("resource.hidden-kind.403.json"))).await;
    let wrong = logs(&t, &link, APP, API_POD, Some(NS), Some("does-not-exist"), 100).await.unwrap_err();
    assert_eq!((wrong.code.as_str(), wrong.message_zh.as_str()), ("CONTAINER_INVALID", "容器名无效：does-not-exist。这个 Pod 的容器：。没有读到业务日志。"));
    let waiting = logs(&t, &link, APP, WORKER_POD, Some(NS), None, 100).await.unwrap_err();
    assert_eq!((waiting.code.as_str(), waiting.message_zh.as_str()), ("CONTAINER_NOT_STARTED", "容器尚未启动：shop-worker（trying and failing to pull image：trying and failing to pull image）。没有业务日志。"));
    assert_eq!(server.requests().len(), 4);
    // Anything else said in place of logs: said as it is, and the pod is not read for it.
    let coloured = changed(argo("logs.ok.200.json"), |answer| {
        answer["entries"] = json!([{ "text": "\u{1b}[31mred\u{1b}[0m line", "time": "2026-12-22T14:17:19+08:00" }, { "text": "second line", "time": NO_TIME }]);
    });
    let (t, server) = platform(vec![
        when(LOGS, &[("pod", "prev-pod")], argo("logs.previous-not-found.200.json")),
        when(LOGS, &[("pod", "gone-pod")], argo("logs.not-found.404.json")),
        when(LOGS, &[("pod", "bad-pod")], argo("logs.bad-request.400.json")),
        when(LOGS, &[("pod", "text-pod")], changed(argo("logs.ok.200.json"), |answer| answer["entries"] = json!("no lines"))),
        on(LOGS, coloured),
    ])
    .await;
    let said = logs(&t, &link, APP, "prev-pod", Some(NS), None, 100).await.unwrap_err();
    assert_eq!((said.code.as_str(), said.retryable), ("NO_LOGS", false));
    assert_eq!(said.message_zh, "平台没有给出日志，只说：previous terminated container \"shop-api\" in pod \"shop-api-6d5f7c9b8d-x2k4q\" not found");
    assert_eq!(said.message_en, "The platform gave no log lines, only this: previous terminated container \"shop-api\" in pod \"shop-api-6d5f7c9b8d-x2k4q\" not found");
    assert_eq!(code_of(logs(&t, &link, APP, "gone-pod", Some(NS), None, 100).await), "NOT_FOUND");
    assert_eq!(code_of(logs(&t, &link, APP, "bad-pod", Some(NS), None, 100).await), "INVALID_ARGS");
    assert_eq!(code_of(logs(&t, &link, APP, "text-pod", Some(NS), None, 100).await), "BAD_RESPONSE");
    // A line among others is a line whatever its time, and comes without its terminal colours.
    assert_eq!(
        shown(logs(&t, &link, APP, "coloured-pod", Some(NS), None, 100).await.unwrap()),
        json!([{ "content": "red line", "time": "2026-12-22T14:17:19+08:00" }, { "content": "second line", "time": NO_TIME }])
    );
    assert_eq!(server.requests().len(), 5);
}

#[tokio::test]
async fn a_workload_says_how_it_stands_from_the_apps_row_its_live_manifest_and_its_events() {
    let _store = STORE.lock().await;
    let link = qat();
    // A Rollout paused at a step.
    let (t, server) = platform(vec![on(APP_AT, argo("app.ok.200.json")), on(RESOURCE, argo("resource.rollout-paused.200.json")), on(EVENTS, argo("events.empty.200.json"))]).await;
    assert_eq!(
        workload(&t, &link, APP, "Rollout", "shop-gateway", NS, true).await.unwrap(),
        json!({
            "kind": "Rollout", "ready": 2, "desired": 2, "step": 2, "steps": 3, "weight": 25, "since": "2026-12-22T05:42:00Z", "inGit": null, "state": "paused",
            "zh": "已暂停 2/2：发布停在第 2 步（新版本先接 25% 的请求），从 12-22 13:42 MYT 停到现在。旧版本的 Pod 还在跑、还在打日志；要继续发布，需要有人点「继续」。",
            "en": "Paused 2/2: the rollout stopped at step 2 (the new version takes 25% of requests), since 12-22 13:42 MYT. The old version's Pods still run and log; someone has to press Resume to go on.",
            "name": "shop-gateway", "namespace": NS,
        })
    );
    assert_eq!(
        asked(&server),
        [APP_AT.to_owned(), q(RESOURCE, "kind=Rollout&group=argoproj.io&version=v1alpha1&name=shop-gateway&namespace=alpha-qat"), q(EVENTS, "namespace=alpha-qat&name=shop-gateway&kind=Rollout")]
    );
    // A Deployment that runs, where events may not be read: none is asked.
    let (t, server) = platform(vec![on(APP_AT, argo("app.ok.200.json")), on(RESOURCE, argo("resource.deployment.200.json")), on(EVENTS, argo("events.warnings.200.json"))]).await;
    assert_eq!(
        workload(&t, &link, APP, "Deployment", "shop-api", "", false).await.unwrap(),
        json!({
            "kind": "Deployment", "ready": 1, "desired": 1, "step": null, "steps": null, "weight": null, "since": null, "inGit": null, "state": "running",
            "zh": "在跑 1/1：1 个 Pod 都好好的。如果查不到日志，是程序这段时间自己没打日志，不是停了。",
            "en": "Running 1/1: every Pod is fine. No logs means the app wrote none in that time, not that it stopped.",
            "name": "shop-api", "namespace": NS,
        })
    );
    assert_eq!(asked(&server), [APP_AT.to_owned(), q(RESOURCE, "kind=Deployment&group=apps&version=v1&name=shop-api&namespace=alpha-qat")]);
}

#[tokio::test]
async fn a_workload_argo_cd_shows_missing_is_not_read_and_one_that_cannot_be_read_is_not_called_deleted() {
    let _store = STORE.lock().await;
    let link = qat();
    // Missing in the app's own rows: no live manifest is asked. Never seen in an event: missing; seen: deleted.
    let (t, server) = platform(vec![on(APP_AT, argo("app.sync-retrying.200.json")), on(EVENTS, argo("events.empty.200.json"))]).await;
    assert_eq!(
        workload(&t, &link, APP, "Deployment", "shop-worker", NS, true).await.unwrap(),
        json!({
            "kind": "Deployment", "state": "missing", "lastSeen": null,
            "zh": "缺失：这个 Deployment 不在集群里（Argo 显示「缺失」）——可能从没建出来，也可能已经删掉了。它没有 Pod，所以没有日志。",
            "en": "Missing: this Deployment is not in the cluster (Argo CD shows it Missing): maybe never created, maybe deleted. It has no Pods, so there are no logs.",
            "name": "shop-worker", "namespace": NS,
        })
    );
    assert_eq!(asked(&server), [APP_AT.to_owned(), q(EVENTS, "namespace=alpha-qat&name=shop-worker&kind=Deployment")]);
    let (t, _server) = platform(vec![on(APP_AT, argo("app.sync-retrying.200.json")), on(EVENTS, argo("events.workload.200.json"))]).await;
    assert_eq!(
        workload(&t, &link, APP, "Deployment", "shop-worker", NS, true).await.unwrap(),
        json!({
            "kind": "Deployment", "state": "deleted", "lastSeen": "2026-12-22T06:17:11Z",
            "zh": "已删除：这个 Deployment 已经不在集群里了（Argo 显示「缺失」）。它没有 Pod，所以没有日志。最后一次看到它：12-22 14:17 MYT。",
            "en": "Deleted: this Deployment is no longer in the cluster (Argo CD shows it Missing); it has no Pods, so there are no logs. Last seen 12-22 14:17 MYT.",
            "name": "shop-worker", "namespace": NS,
        })
    );
    // The platform answers "not found" for it: gone, as above. Any other failure of that read is the answer.
    let (t, _server) = platform(vec![on(APP_AT, argo("app.ok.200.json")), on(RESOURCE, failed("404-not_found.json")), on(EVENTS, argo("events.workload.200.json"))]).await;
    assert_eq!(workload(&t, &link, APP, "Deployment", "shop-api", NS, true).await.unwrap()["state"], "deleted");
    let (t, server) = platform(vec![on(APP_AT, argo("app.ok.200.json")), on(RESOURCE, argo("resource.upstream-error.502.json")), on(EVENTS, argo("events.workload.200.json"))]).await;
    assert_eq!(code_of(workload(&t, &link, APP, "Deployment", "shop-api", NS, true).await), "PLATFORM_UPSTREAM");
    assert_eq!(server.requests().len(), 2, "no events are read for an answer that is an error");
    // Not one of the app's rows (the platform lists only the kinds it shows): with its namespace it is still read;
    // without one there is nowhere to look.
    let (t, server) = platform(vec![on(APP_AT, argo("app.only-hidden-kinds.200.json")), on(RESOURCE, argo("resource.deployment.200.json"))]).await;
    let unlisted = workload(&t, &link, APP, "Deployment", "shop-api", NS, false).await.unwrap();
    assert_eq!((unlisted["state"].clone(), unlisted["ready"].clone(), unlisted["desired"].clone()), (json!("running"), json!(1), json!(1)));
    // Another kind is no workload: refused before anything is asked.
    assert_eq!(code_of(workload(&t, &link, APP, "DaemonSet", "shop-agent", NS, true).await), "INVALID_ARGS");
    assert_eq!(server.requests().len(), 2);
    let (t, server) = platform(vec![on(APP_AT, argo("app.only-hidden-kinds.200.json")), on(RESOURCE, argo("resource.deployment.200.json"))]).await;
    let nowhere = workload(&t, &link, APP, "Deployment", "shop-api", "", false).await.unwrap_err();
    assert_eq!(nowhere.code, "NOT_FOUND");
    assert!(nowhere.message_zh.contains("应用 alpha-shop-api 里没有叫 shop-api 的 Deployment") && nowhere.message_en.contains("app alpha-shop-api has no Deployment named shop-api"), "{nowhere:?}");
    assert_eq!(asked(&server), [APP_AT]);
    let (t, _server) = platform(vec![on(APP_AT, argo("app.no-access.403.json"))]).await;
    assert_eq!(code_of(workload(&t, &link, APP, "Deployment", "shop-api", NS, true).await), "PLATFORM_NOT_ALLOWED");
}

// --- the dispatch: `try_run` under `tools::run` -------------------------------------------------------------

fn at_qat(more: Value) -> Value {
    let mut args = json!({ "site": "CP", "env": "QAT" });
    for (key, value) in more.as_object().into_iter().flatten() {
        args[key.as_str()] = value.clone();
    }
    args
}

#[tokio::test]
async fn a_call_goes_through_the_platform_only_where_its_place_is_set_so_and_keeps_no_word_for_the_direct_address() {
    let _store = STORE.lock().await;
    let direct = direct_vault().await;
    let (mut places, server) = place(&qat(), Way::Platform, Way::Direct, vec![on(READ, kv("read.json"))]).await;
    places.vault = Some(direct.url.clone());
    let args = at_qat(json!({ "mount": "kv-main", "path": "team/app-config" }));
    let through = run("vault_read", args.clone(), &places).await.unwrap();
    assert_eq!((through["version"].clone(), through["data"]["API_KEY"].clone()), (json!(3), json!("dummy-value-1")));
    assert_eq!(asked(&server), [q(READ, "mount=kv-main&version=2&path=team/app-config")]);
    // Nothing went to the direct Vault, and no word is kept for its address (`tools::recorded` is for direct calls).
    assert!(direct.requests().is_empty() && places.recorded.lock().unwrap().is_empty());
    // The place as an AI may write it is the same place.
    run("vault_read", json!({ "site": " cp ", "env": "qat", "mount": "kv-main", "path": "team/app-config" }), &places).await.unwrap();
    assert_eq!(server.requests().len(), 2);
    // Set back to 直连 (its link kept): the same call reads the direct Vault, and the word for its address is kept.
    set_route(&places.conn(), "CP", "QAT", Some(&qat()), Way::Direct, Way::Platform).unwrap();
    let straight = run("vault_read", args, &places).await.unwrap();
    assert_eq!((straight["version"].clone(), straight["data"]["DIRECT_KEY"].clone()), (json!(2), json!("direct-1")));
    assert_eq!((server.requests().len(), sent_to(&direct)), (2, vec!["GET /v1/kv-main/data/team/app-config".to_owned()]));
    assert_eq!(*places.recorded.lock().unwrap(), [direct.url.as_str()]);
    creds::clear(System::Platform, None, None).unwrap();
}

#[tokio::test]
async fn arguments_an_arm_refuses_are_refused_in_its_own_words_and_never_reach_the_platform() {
    let _store = STORE.lock().await;
    let (places, server) = place(&qat(), Way::Platform, Way::Platform, Vec::new()).await;
    for (name, args) in [
        // A missing argument, an unknown one, one of another type.
        ("vault_read", at_qat(json!({ "mount": "kv-main" }))),
        ("vault_read", at_qat(json!({ "mount": "kv-main", "path": "team/app-config", "extra": 1 }))),
        ("vault_list", at_qat(json!({ "mount": 5 }))),
        ("vault_versions", at_qat(json!({ "mount": "kv-main", "path": "team/app-config", "versions": "all" }))),
        ("argocd_pod", at_qat(json!({ "app": APP, "pod": API_POD }))),
        ("argocd_manifest", at_qat(json!({ "app": APP, "kind": "Deployment", "resource": "shop-api" }))),
        ("argocd_logs", at_qat(json!({ "app": APP, "pod": API_POD, "tail_lines": "many" }))),
        // What the platform does not do: bad arguments are still the arm's to refuse, not "no direct connection".
        ("argocd_diff", at_qat(json!({}))),
        ("vault_write", at_qat(json!({ "mount": "kv-main", "path": "team/new", "data": "text", "cas": 0 }))),
        ("vault_compare_keys", json!({ "left": { "site": "CP", "env": "QAT" }, "mount": "kv-main", "path": "team/app-config" })),
        // No place to ask the way of.
        ("vault_mounts", json!({ "site": "C P", "env": "QAT" })),
        ("vault_mounts", json!({ "site": "CP" })),
        ("vault_compare_keys", json!({ "left": { "site": "CP", "env": "QAT" }, "right": { "site": "CP", "env": "U AT" }, "mount": "kv-main", "path": "team/app-config" })),
    ] {
        let e = run(name, args.clone(), &places).await.unwrap_err();
        assert_eq!(e.code, "INVALID_ARGS", "{name} {args}: {e:?}");
    }
    assert!(server.requests().is_empty());
    creds::clear(System::Platform, None, None).unwrap();
}

#[tokio::test]
async fn what_the_platform_does_not_do_says_a_direct_connection_is_needed_where_none_is_added() {
    let _store = STORE.lock().await;
    let direct = direct_vault().await;
    let (mut places, server) = place(&qat(), Way::Platform, Way::Platform, vec![on(READ, kv("read.json"))]).await;
    let with = |op: &str, key: &str, value: Value| {
        let mut args = example(op);
        args[key] = value;
        args
    };
    for (name, args) in [
        // Every change the platform does not make (a new secret and a Deployment's restart go through it, PLAN D11),
        // and an AI's whole write of an existing secret.
        ("vault_write", with("vault_write", "cas", json!(3))),
        ("vault_patch", example("vault_patch")),
        ("vault_delete", example("vault_delete")),
        ("vault_undelete", example("vault_undelete")),
        ("vault_destroy", example("vault_destroy")),
        ("argocd_sync", example("argocd_sync")),
        ("argocd_sync_resource", example("argocd_sync_resource")),
        ("argocd_rollback", example("argocd_rollback")),
        ("argocd_restart", example("argocd_restart")),
        ("argocd_restart_pod", example("argocd_restart_pod")),
        // Reads the platform has no way for, and kinds it does not show.
        ("argocd_diff", example("argocd_diff")),
        ("argocd_links", example("argocd_links")),
        ("argocd_manifest", with("argocd_manifest", "kind", json!("Service"))),
        ("argocd_events", with("argocd_events", "kind", json!("Service"))),
    ] {
        let e = run(name, args.clone(), &places).await.unwrap_err();
        assert_eq!((e.code.as_str(), e.retryable), ("NO_DIRECT", false), "{name} {args}: {e:?}");
        assert!(e.message_zh.contains("未添加直连") && e.message_en.contains("no direct connection is added here"), "{name}: {e:?}");
        assert!(e.message_zh.contains("平台不做这件事"), "{name} {args}: {e:?}");
    }
    assert!(server.requests().is_empty() && places.recorded.lock().unwrap().is_empty());
    // With a direct Vault added, what the platform does not do goes direct, while a read still goes through it.
    places.vault = Some(direct.url.clone());
    assert_eq!(run("vault_delete", at_qat(json!({ "mount": "kv-main", "path": "team/app-config", "versions": [1] })), &places).await.unwrap(), json!({ "done": true }));
    assert_eq!(run("vault_write", at_qat(json!({ "mount": "kv-main", "path": "team/app-config", "data": { "A": "1" }, "cas": 3 })), &places).await.unwrap(), json!({ "version": 1 }));
    assert_eq!(run("vault_read", at_qat(json!({ "mount": "kv-main", "path": "team/app-config" })), &places).await.unwrap()["version"], 3);
    assert_eq!(sent_to(&direct), ["POST /v1/kv-main/delete/team/app-config", "POST /v1/kv-main/data/team/app-config"]);
    assert_eq!(direct.requests()[1].json(), json!({ "options": { "cas": 3 }, "data": { "A": "1" } }));
    assert_eq!(asked(&server), [q(READ, "mount=kv-main&version=2&path=team/app-config")]);
    assert_eq!(places.recorded.lock().unwrap().len(), 2, "one word for each direct call, none for the read through the platform");
    creds::clear(System::Platform, None, None).unwrap();
}

#[tokio::test]
async fn what_the_token_may_not_do_at_its_platform_environment_is_refused_before_it_is_asked() {
    let _store = STORE.lock().await;
    // alpha / alpha-pay / ext gives this token Argo CD reads and nothing else.
    let pay = Link { site: "alpha".into(), project: "alpha-pay".into(), env: "ext".into() };
    let direct = direct_vault().await;
    let routes = vec![on(APPS, argo("apps.ok.200.json")), on(APP_AT, argo("app.ok.200.json")), on(RESOURCE, argo("resource.deployment.200.json")), on(EVENTS, argo("events.warnings.200.json"))];
    let (mut places, server) = place(&pay, Way::Platform, Way::Platform, routes).await;
    for (name, args) in [
        ("vault_mounts", at_qat(json!({}))),
        ("vault_read", at_qat(json!({ "mount": "kv-main", "path": "team/app-config" }))),
        ("argocd_logs", at_qat(json!({ "app": APP, "pod": API_POD, "namespace": NS }))),
        ("argocd_events", at_qat(json!({ "app": APP, "resource": API_POD, "namespace": NS, "kind": "Pod" }))),
    ] {
        let e = run(name, args, &places).await.unwrap_err();
        assert_eq!(e.code, "PLATFORM_NOT_ALLOWED", "{name}: {e:?}");
        assert!(e.message_zh.contains("平台不允许这个令牌在这个平台环境做这件事") && e.message_en.contains("does not allow this token to do this in this platform environment"), "{name}: {e:?}");
    }
    assert!(server.requests().is_empty());
    // What it may do there goes through; a workload is read without the events it may not read.
    assert_eq!(run("argocd_list_apps", at_qat(json!({})), &places).await.unwrap().as_array().unwrap().len(), 4);
    let state = run("argocd_workload", at_qat(json!({ "app": APP, "kind": "Deployment", "resource": "shop-api", "namespace": NS })), &places).await.unwrap();
    assert_eq!(state["state"], "running");
    assert_eq!(asked_of(&server, &pay), [APPS.to_owned(), APP_AT.to_owned(), q(RESOURCE, "kind=Deployment&group=apps&version=v1&name=shop-api&namespace=alpha-qat")]);
    // With a direct connection added, what the token may not do through the platform goes direct (仍用直连).
    places.vault = Some(direct.url.clone());
    assert_eq!(run("vault_read", at_qat(json!({ "mount": "kv-main", "path": "team/app-config" })), &places).await.unwrap()["version"], 2);
    assert_eq!((server.requests().len(), sent_to(&direct).len()), (3, 1));
    creds::clear(System::Platform, None, None).unwrap();
}

#[tokio::test]
async fn a_token_that_ended_or_was_never_read_is_said_before_the_platform_is_asked() {
    let _store = STORE.lock().await;
    let (places, server) = place(&qat(), Way::Platform, Way::Platform, vec![on(MOUNTS, kv("mounts.json")), on(APPS, argo("apps.ok.200.json"))]).await;
    let now = Utc::now();
    keep_for_tests(&places.conn(), &server.url, TOKEN, now.timestamp_millis(), &me::parse(body(&me_ending(now - Duration::minutes(1)))).unwrap());
    for name in ["vault_mounts", "argocd_list_apps"] {
        let ended = run(name, at_qat(json!({})), &places).await.unwrap_err();
        assert_eq!(ended.code, "PLATFORM_TOKEN_EXPIRED", "{name}: {ended:?}");
        assert!(ended.message_zh.contains("换令牌") && ended.message_en.contains("expired"), "{ended:?}");
    }
    // The token was saved again and `/me` not read yet.
    super::super::forget(&places.conn()).unwrap();
    for name in ["vault_mounts", "argocd_list_apps"] {
        let unread = run(name, at_qat(json!({})), &places).await.unwrap_err();
        assert_eq!((unread.code.as_str(), unread.retryable), ("PLATFORM_UNREAD", true), "{name}: {unread:?}");
        assert!(unread.message_zh.contains("测试连接") && unread.message_en.contains("Test connection"), "{unread:?}");
    }
    assert!(server.requests().is_empty());
    creds::clear(System::Platform, None, None).unwrap();
}

#[tokio::test]
async fn a_token_the_platform_refuses_on_any_read_stops_the_next_reads_before_they_are_sent() {
    let _store = STORE.lock().await;
    let routes = vec![on(MOUNTS, failed("401-invalid_token.json")), on(READ, failed("401-invalid_token.json")), on(APPS, argo("apps.ok.200.json"))];
    let (places, server) = place(&qat(), Way::Platform, Way::Platform, routes).await;
    // A refusal for a token that is no longer the saved one (a late answer) is not kept.
    let other = Target::new(&server.url, zeroize::Zeroizing::new("pa_test_0009".into()), None).unwrap();
    let rejected = BridgeError::new("PLATFORM_TOKEN_REJECTED", "平台不认", "Refused", false);
    assert!(super::super::noted::<()>(&places, &other, Err(rejected)).is_err());
    assert_eq!(run("argocd_list_apps", at_qat(json!({})), &places).await.unwrap().as_array().unwrap().len(), 4);
    // A Vault read refused: every read with that token is refused at once, Argo CD's too, and nothing more is sent.
    assert_eq!(code_of(run("vault_mounts", at_qat(json!({})), &places).await), "PLATFORM_TOKEN_REJECTED");
    for name in ["vault_mounts", "argocd_list_apps"] {
        assert_eq!(code_of(run(name, at_qat(json!({})), &places).await), "PLATFORM_TOKEN_REJECTED", "{name}");
    }
    assert_eq!(asked(&server), [APPS, MOUNTS]);
    // A compare's side read through the platform says it the same way.
    super::super::keep_for_tests(&places.conn(), &server.url, TOKEN, Utc::now().timestamp_millis(), &me::parse(body(&me_ending(Utc::now() + Duration::days(30)))).unwrap());
    let args = json!({ "left": { "site": "CP", "env": "QAT" }, "right": { "site": "CP", "env": "QAT" }, "mount": "kv-main", "path": "team/app-config", "right_path": "team/app-config-new" });
    assert_eq!(code_of(run("vault_compare_keys", args, &places).await), "PLATFORM_TOKEN_REJECTED");
    assert_eq!(code_of(run("argocd_list_apps", at_qat(json!({})), &places).await), "PLATFORM_TOKEN_REJECTED");
    assert_eq!(server.requests().len(), 4, "the two sides, then nothing");
    creds::clear(System::Platform, None, None).unwrap();
}

/// An AI's `vault_read_values` goes the way vault_read goes at the place; a secret the platform masks gives no value,
/// and is never read another way instead (PORT-NOTES §2.1, §2.2).
#[tokio::test]
async fn an_ai_reads_values_through_the_platform_and_never_a_masked_one() {
    let _store = STORE.lock().await;
    let link = qat();
    let routes = vec![when(READ, &[("path", "team/view-only")], kv("read-masked.json")), on(READ, kv("read.json"))];
    let (places, server) = place(&link, Way::Platform, Way::Platform, routes).await;
    let got = run("vault_read_values", at_qat(json!({ "mount": "kv-main", "path": "team/app-config", "keys": ["API_KEY", "nope"] })), &places).await.unwrap();
    assert_eq!((got["values"].clone(), got["missing"].clone(), got["version"].clone()), (json!({ "API_KEY": "dummy-value-1" }), json!(["nope"]), json!(3)), "{got}");
    let e = run("vault_read_values", at_qat(json!({ "mount": "kv-main", "path": "team/view-only", "keys": ["API_KEY"] })), &places).await.unwrap_err();
    assert_eq!(e.code, "PLATFORM_MASKED", "{e:?}");
    // A path the dialog would show in another form than is read: refused by the arm, nothing sent.
    assert_eq!(code_of(run("vault_read_values", at_qat(json!({ "mount": "kv-main", "path": "/team/app-config", "keys": ["API_KEY"] })), &places).await), "INVALID_ARGS");
    assert_eq!(asked(&server), [q(READ, "mount=kv-main&version=2&path=team/app-config"), q(READ, "mount=kv-main&version=2&path=team/view-only")]);
    assert!(places.recorded.lock().unwrap().is_empty(), "a platform call is never recorded as a direct one");
}

#[tokio::test]
async fn every_read_the_platform_does_answers_through_it_under_run() {
    let _store = STORE.lock().await;
    let link = qat();
    // Vault (never paced), then the app list and one app.
    let routes = app_routes(vec![
        on(MOUNTS, kv("mounts.json")),
        when(LIST, &[("path", "")], kv("list-root.json")),
        on(LIST, kv("list-folder.json")),
        when(READ, &[("path", "team/missing")], kv("read-missing-404.json")),
        on(READ, kv("read-old-version.json")),
        on(VERSIONS, kv("versions.json")),
        on(APPS, argo("apps.ok.200.json")),
    ]);
    let (places, server) = place(&link, Way::Platform, Way::Platform, routes).await;
    assert_eq!(run("vault_mounts", at_qat(json!({})), &places).await.unwrap()[0], json!({ "path": "kv-main", "version": "2" }));
    assert_eq!(run("vault_list", at_qat(json!({ "mount": "kv-main" })), &places).await.unwrap(), json!(["team/", "tools/", "global"]));
    assert_eq!(run("vault_list", at_qat(json!({ "mount": "kv-main", "path": "team" })), &places).await.unwrap()[0], "app-config/");
    assert_eq!(run("vault_read", at_qat(json!({ "mount": "kv-main", "path": "team/app-config", "version": 1 })), &places).await.unwrap()["version"], 1);
    assert_eq!(run("vault_read", at_qat(json!({ "mount": "kv-main", "path": "team/missing" })), &places).await.unwrap(), Value::Null);
    assert_eq!(run("vault_versions", at_qat(json!({ "mount": "kv-main", "path": "team/app-config" })), &places).await.unwrap()["currentVersion"], 3);
    // The root's list takes the mounts the page read just before (kept 5 s, `limit`).
    assert_eq!(
        asked(&server),
        [
            MOUNTS.to_owned(),
            q(LIST, "mount=kv-main&version=2&path="),
            q(LIST, "mount=kv-main&version=2&path=team/"),
            q(READ, "mount=kv-main&version=2&path=team/app-config&vault_version=1"),
            q(READ, "mount=kv-main&version=2&path=team/missing"),
            q(VERSIONS, "mount=kv-main&version=2&path=team/app-config"),
        ]
    );
    assert_eq!(run("argocd_list_apps", at_qat(json!({})), &places).await.unwrap()[3]["name"], APP);
    let detail = run("argocd_app", at_qat(json!({ "app": APP })), &places).await.unwrap();
    assert_eq!((detail["name"].clone(), detail["tree"].as_array().unwrap().len(), detail["history"][0]["id"].clone()), (json!(APP), 9, json!(12)));
    assert_eq!(sorted(asked(&server)[6..].to_vec()), [APPS, APP_AT, HISTORY, TREE]);
    assert!(places.recorded.lock().unwrap().is_empty());
    // One read each: history, a pod, events (with their kind), logs (500 lines unless told).
    let routes = vec![on(HISTORY, argo("history.ok.200.json")), on(RESOURCE, argo("resource.pod.200.json")), on(EVENTS, argo("events.pod.200.json")), on(LOGS, argo("logs.ok.200.json"))];
    let (places, server) = place(&link, Way::Platform, Way::Platform, routes).await;
    assert_eq!(run("argocd_history", at_qat(json!({ "app": APP })), &places).await.unwrap()[1]["id"], 11);
    assert_eq!(run("argocd_pod", at_qat(json!({ "app": APP, "pod": WORKER_POD, "namespace": NS })), &places).await.unwrap()["state"], "CrashLoopBackOff");
    assert_eq!(run("argocd_events", at_qat(json!({ "app": APP, "resource": API_POD, "namespace": NS, "kind": "Pod" })), &places).await.unwrap().as_array().unwrap().len(), 5);
    let page = run("argocd_logs", at_qat(json!({ "app": APP, "pod": API_POD, "namespace": NS })), &places).await.unwrap();
    assert_eq!((page["lines"].as_array().unwrap().len(), page["lines"][3]["content"].clone(), page["olderOmitted"].clone()), (4, json!("2026/12/22 06:17:19 [notice] 1#1: start worker process 13"), json!(0)));
    assert_eq!(
        asked(&server),
        [
            HISTORY.to_owned(),
            q(RESOURCE, &format!("kind=Pod&version=v1&name={WORKER_POD}&namespace={NS}")),
            q(EVENTS, &format!("namespace={NS}&name={API_POD}&kind=Pod")),
            q(LOGS, &format!("app={APP}&namespace={NS}&pod={API_POD}&tail_lines=500")),
        ]
    );
    // Events without their kind: refused through the platform, in words that say what to give; nothing is sent.
    let e = run("argocd_events", at_qat(json!({ "app": APP, "resource": API_POD, "namespace": NS })), &places).await.unwrap_err();
    assert!(e.code == "INVALID_ARGS" && e.message_zh.contains("经过平台") && e.message_en.contains("kind is required here"), "{e:?}");
    assert_eq!(server.requests().len(), 4);
    // A workload (its events too, where the token may read them) and a live manifest.
    let routes = vec![on(APP_AT, argo("app.ok.200.json")), when(RESOURCE, &[("kind", "Rollout")], argo("resource.rollout-paused.200.json")), on(RESOURCE, argo("resource.deployment.200.json")), on(EVENTS, argo("events.empty.200.json"))];
    let (places, server) = place(&link, Way::Platform, Way::Platform, routes).await;
    assert_eq!(run("argocd_workload", at_qat(json!({ "app": APP, "kind": "Rollout", "resource": "shop-gateway", "namespace": NS })), &places).await.unwrap()["state"], "paused");
    let live = run("argocd_manifest", at_qat(json!({ "app": APP, "kind": "Deployment", "group": "apps", "version": "v1", "resource": "shop-api", "namespace": NS })), &places).await.unwrap();
    assert_eq!((live["kind"].clone(), live["metadata"]["name"].clone(), live.get("masked")), (json!("Deployment"), json!("shop-api"), None));
    assert_eq!(
        asked(&server),
        [
            APP_AT.to_owned(),
            q(RESOURCE, "kind=Rollout&group=argoproj.io&version=v1alpha1&name=shop-gateway&namespace=alpha-qat"),
            q(EVENTS, "namespace=alpha-qat&name=shop-gateway&kind=Rollout"),
            q(RESOURCE, "kind=Deployment&version=v1&name=shop-api&group=apps&namespace=alpha-qat"),
        ]
    );
    creds::clear(System::Platform, None, None).unwrap();
}

#[test]
fn an_arm_takes_its_own_arguments_and_nothing_it_does_not_know() {
    for row in capability::TABLE {
        if row.op == "vault_compare_keys" {
            continue;
        }
        let args = example(row.op);
        assert!(taken(row.op, &args), "{}: {args}", row.op);
        let mut unknown = args.clone();
        unknown["extra"] = json!(1);
        assert!(!taken(row.op, &unknown), "{}", row.op);
        assert!(!taken(row.op, &json!({ "site": "CP", "env": "QAT", "app": 7, "mount": 7 })), "{}", row.op);
    }
    // `vault_compare_keys` names two places (`compare`); what is no Vault or Argo CD operation is never taken.
    assert!(!taken("vault_compare_keys", &example("vault_compare_keys")) && !taken("jenkins_builds", &json!({ "job": "a" })));
}

#[test]
fn the_way_is_said_after_the_place_only_for_a_call_that_goes_through_the_platform() {
    assert_eq!(said(Some(&Via::Platform(qat()))), " · 经过平台 · alpha / alpha-shop / qat");
    assert_eq!(said(Some(&Via::Direct)), "");
    assert_eq!(said(Some(&Via::None(BridgeError::internal("no way")))), "");
    assert_eq!(said(None), "");
}

#[tokio::test]
async fn what_is_kept_for_an_ai_through_the_platform_is_kept_for_that_address_token_and_platform_environment() {
    let _store = STORE.lock().await;
    let places = At::new();
    creds::clear(System::Platform, None, None).unwrap();
    assert_eq!(cache_identity(&places, &qat()), None);
    let address = "https://platform.example.net";
    places.connect(address);
    let first = cache_identity(&places, &qat()).unwrap();
    assert_eq!(cache_identity(&places, &qat()).unwrap(), first);
    assert!(first.len() == 64 && !first.contains(TOKEN), "{first}");
    assert_ne!(cache_identity(&places, &shop("uat")).unwrap(), first);
    assert_ne!(cache_identity(&places, &Link { project: "alpha-pay".into(), ..qat() }).unwrap(), first);
    assert_ne!(cache_identity(&places, &Link { site: "beta".into(), ..qat() }).unwrap(), first);
    // Another token at that address, then that token at another address.
    creds::set(System::Platform, None, None, None, "pa_test_0001".into(), SecretKind::Token, Some(address)).unwrap();
    assert_ne!(cache_identity(&places, &qat()).unwrap(), first);
    places.connect("https://other.example.net");
    assert_ne!(cache_identity(&places, &qat()).unwrap(), first);
    places.connect(address);
    assert_eq!(cache_identity(&places, &qat()).unwrap(), first);
    creds::clear(System::Platform, None, None).unwrap();
}

// --- the callers beside the dispatch ------------------------------------------------------------------------

#[tokio::test]
async fn a_compare_reads_each_side_its_own_way_and_refuses_a_side_the_platform_masked() {
    let _store = STORE.lock().await;
    let direct = direct_vault().await;
    let (mut places, server) = place(&qat(), Way::Platform, Way::Direct, vec![when(READ, &[("path", "team/view-only")], kv("read-masked.json")), on(READ, kv("read.json"))]).await;
    let mut conn = places.conn();
    crate::sites::upsert_site_env(&mut conn, &crate::sites::SiteEnvInput { site: "CP".into(), env: "UAT".into(), ..Default::default() }).unwrap();
    set_route(&conn, "CP", "UAT", Some(&shop("uat")), Way::Platform, Way::Direct).unwrap();
    let args = json!({ "left": { "site": "CP", "env": "QAT" }, "right": { "site": "CP", "env": "UAT" }, "mount": "kv-main", "path": "team/app-config" });
    let mut masked = args.clone();
    masked["right_path"] = json!("team/view-only");
    let field = |path: &str, status: &str| json!({ "path": path, "status": status });
    let refused = |e: BridgeError| {
        assert!(e.code == "PLATFORM_MASKED" && !e.retryable, "{e:?}");
        assert!(e.message_zh.contains("CP × UAT 的密钥值显示为 *******") && e.message_zh.contains("不能对比"), "{e:?}");
        assert!(e.message_en.contains("CP × UAT be viewed") && e.message_en.contains("cannot be compared"), "{e:?}");
    };
    // Both sides through the platform: compared as read; the right one masked: refused, saying which.
    let gate = Open::default();
    let same = call_tool("vault_compare_keys", args.clone(), &gate, &places).await.unwrap();
    assert_eq!((same["fields"].as_array().unwrap().len(), same["missingOnRight"].clone()), (12, json!([])));
    assert!(same["fields"].as_array().unwrap().iter().all(|f| f["status"] == "same"), "{same}");
    refused(call_tool("vault_compare_keys", masked.clone(), &gate, &places).await.unwrap_err());
    // The owner is asked about both places, each said with its own way.
    let target = "CP × QAT · 经过平台 · alpha / alpha-shop / qat · kv-main/team/app-config ↔ CP × UAT · 经过平台 · alpha / alpha-shop / uat · kv-main/team/app-config · Vault";
    assert_eq!(gate.asked()[..2], [target, target]);
    assert_eq!(server.requests().len(), 4);
    // The left side direct, the right through the platform.
    places.vault = Some(direct.url.clone());
    set_route(&conn, "CP", "QAT", Some(&qat()), Way::Direct, Way::Direct).unwrap();
    assert_eq!(
        run("vault_compare_keys", args.clone(), &places).await.unwrap(),
        json!({
            "path": "team/app-config", "rightPath": "team/app-config", "leftExists": true, "rightExists": true,
            "missingOnRight": ["DIRECT_KEY"], "onlyOnRight": ["API_KEY", "empty", "enabled", "label", "nested", "ports", "retries"], "inBoth": ["SERVICE_URL"],
            "fields": [
                field("API_KEY", "right_only"), field("DIRECT_KEY", "left_only"), field("SERVICE_URL", "different"), field("empty", "right_only"),
                field("enabled", "right_only"), field("label", "right_only"), field("nested", "right_only"), field("ports", "right_only"), field("retries", "right_only"),
            ],
        })
    );
    refused(run("vault_compare_keys", masked, &places).await.unwrap_err());
    assert_eq!((server.requests().len(), sent_to(&direct).len()), (6, 2));
    // Both direct: the arm's own compare, and the platform is not asked.
    set_route(&conn, "CP", "UAT", Some(&shop("uat")), Way::Direct, Way::Direct).unwrap();
    let same = run("vault_compare_keys", args.clone(), &places).await.unwrap();
    assert_eq!(same["fields"], json!([field("DIRECT_KEY", "same"), field("SERVICE_URL", "same")]));
    assert_eq!((server.requests().len(), sent_to(&direct).len()), (6, 4));
    // A side that can go neither way: why, as that side's own read would say.
    places.vault = None;
    let pay = Link { site: "alpha".into(), project: "alpha-pay".into(), env: "ext".into() };
    set_route(&conn, "CP", "QAT", Some(&qat()), Way::Platform, Way::Direct).unwrap();
    set_route(&conn, "CP", "UAT", Some(&pay), Way::Platform, Way::Direct).unwrap();
    assert_eq!(code_of(run("vault_compare_keys", args, &places).await), "PLATFORM_NOT_ALLOWED");
    creds::clear(System::Platform, None, None).unwrap();
}

#[tokio::test]
async fn an_ais_write_asks_whether_the_secret_exists_the_way_the_write_goes_and_only_not_found_is_absent() {
    let _store = STORE.lock().await;
    let direct = direct_vault().await;
    // The platform's 平台环境 refuses a folder (as one limited to `prefixes` does) and holds a secret the direct Vault does not.
    let routes = vec![when(READ, &[("path", "team/app-config")], kv("read.json")), when(READ, &[("path", "team/denied")], failed("403-no_access.json")), on(READ, kv("read.json"))];
    // alpha / alpha-shop / ext lets this token read Vault, never change it: a create goes direct, or nowhere.
    let ext = shop("ext");
    let (mut places, server) = place(&ext, Way::Platform, Way::Direct, routes).await;
    let write = |path: &str, cas: u64| at_qat(json!({ "mount": "kv-main", "path": path, "data": { "A": "1" }, "cas": cas }));
    let gate = Open::default();
    // No direct connection: a create cannot go, said before anything is read and before the owner is asked.
    let e = call_tool("vault_write", write("team/new", 0), &gate, &places).await.unwrap_err();
    assert!(e.code == "PLATFORM_NOT_ALLOWED" && e.message_zh.contains("未添加直连"), "{e:?}");
    // A change of an existing version is refused before anything is read.
    assert_eq!(code_of(call_tool("vault_write", write("team/app-config", 3), &gate, &places).await), "INVALID_ARGS");
    assert!(gate.asked().is_empty() && server.requests().is_empty());
    // With one added, the secret is looked for where the write goes: direct, never through the platform.
    places.vault = Some(direct.url.clone());
    let exists = call_tool("vault_write", write("team/app-config", 0), &gate, &places).await.unwrap_err();
    assert!(exists.code == "INVALID_ARGS" && exists.message_en.contains("only creates a new secret"), "{exists:?}");
    // The direct read failed another way: that is said, never taken as "it does not exist".
    assert_eq!(code_of(call_tool("vault_write", write("team/locked", 0), &gate, &places).await), "CREDENTIALS_REJECTED");
    assert!(gate.asked().is_empty());
    // A folder the platform refuses, and one only the platform holds: not in the direct Vault, so created there.
    for path in ["team/denied", "team/only-on-the-platform"] {
        assert_eq!(call_tool("vault_write", write(path, 0), &gate, &places).await.unwrap(), json!({ "version": 1 }), "{path}");
    }
    assert_eq!(gate.asked(), ["CP × QAT · Vault · kv-main/team/denied", "CP × QAT · Vault · kv-main/team/only-on-the-platform"]);
    assert_eq!(
        sent_to(&direct),
        [
            "GET /v1/kv-main/data/team/app-config",
            "GET /v1/kv-main/data/team/locked",
            "GET /v1/kv-main/data/team/denied",
            "POST /v1/kv-main/data/team/denied",
            "GET /v1/kv-main/data/team/only-on-the-platform",
            "POST /v1/kv-main/data/team/only-on-the-platform",
        ]
    );
    assert!(server.requests().is_empty(), "nothing was read through the platform for a write that goes direct");
    // An AI's read gets the names, never a value, whichever way it went: a read still goes through the platform.
    let names = call_tool("vault_read", at_qat(json!({ "mount": "kv-main", "path": "team/app-config" })), &gate, &places).await.unwrap();
    assert_eq!(names["keys"], json!(["API_KEY", "SERVICE_URL", "empty", "enabled", "label", "nested", "ports", "retries"]));
    assert!(names.get("data").is_none() && !names.to_string().contains("dummy-value-1"), "{names}");
    assert_eq!(gate.asked()[2], "CP × QAT · 经过平台 · alpha / alpha-shop / ext · Vault · kv-main/team/app-config");
    assert_eq!(asked_of(&server, &ext), [q(READ, "mount=kv-main&version=2&path=team/app-config")]);
    creds::clear(System::Platform, None, None).unwrap();
}

#[tokio::test]
async fn a_patch_stays_direct_and_says_so_where_only_the_platform_is_connected() {
    let _store = STORE.lock().await;
    let (places, server) = place(&qat(), Way::Platform, Way::Direct, Vec::new()).await;
    let gate = Open::default();
    let e = call_tool("vault_patch", example("vault_patch"), &gate, &places).await.unwrap_err();
    assert_eq!(e.code, "NO_DIRECT", "{e:?}");
    assert!(e.message_zh.contains("未添加直连"), "{e:?}");
    assert_eq!(code_of(crate::ops::vault::patch::ui::preview(example("vault_patch"), &places).await), "NO_DIRECT");
    assert_eq!(refusal(&places, "vault_patch", "CP", "QAT").unwrap_err().code, "NO_DIRECT");
    // What does go through the platform there is not refused.
    assert!(refusal(&places, "vault_read", "CP", "QAT").is_ok() && refusal(&places, "jenkins_builds", "CP", "QAT").is_ok());
    // Nothing was read, and the owner was not asked about a change that cannot be made.
    assert!(gate.asked().is_empty() && server.requests().is_empty());
    // Left direct with no direct connection: "not set", as before.
    set_route(&places.conn(), "CP", "QAT", Some(&qat()), Way::Direct, Way::Direct).unwrap();
    assert!(refusal(&places, "vault_patch", "CP", "QAT").is_ok());
    assert_eq!(code_of(call_tool("vault_patch", example("vault_patch"), &gate, &places).await), "NOT_CONFIGURED");
    assert_eq!(code_of(crate::ops::vault::patch::ui::preview(example("vault_patch"), &places).await), "NOT_CONFIGURED");
    creds::clear(System::Platform, None, None).unwrap();
}

#[tokio::test]
async fn an_investigation_reads_a_pods_events_through_the_platform_with_their_kind() {
    let _store = STORE.lock().await;
    let (places, server) = place(&qat(), Way::Direct, Way::Platform, app_routes(vec![on(EVENTS, argo("events.warnings.200.json"))])).await;
    let second = |at: &str| chrono::DateTime::parse_from_rfc3339(at).unwrap().timestamp();
    let args = at_qat(json!({ "service": "shop-worker", "from": second("2026-12-22T05:00:00Z"), "to": second("2026-12-22T07:00:00Z"), "argo_app": APP }));
    let answer = run("ops_investigate", args, &places).await.unwrap();
    let section = &answer["sections"]["argocd"];
    assert_eq!((section["status"].clone(), section["pods_scope"].clone()), (json!("ok"), json!("service")), "{answer}");
    let kinds: Vec<&str> = section["items"].as_array().unwrap().iter().map(|item| item["kind"].as_str().unwrap_or_default()).collect();
    // The pod that is not healthy: its five events of that window, and no "events could not be read".
    assert_eq!((kinds.iter().filter(|kind| **kind == "event").count(), kinds.contains(&"event_error")), (5, false), "{answer}");
    assert_eq!(asked(&server)[3], q(EVENTS, &format!("namespace={NS}&name={WORKER_POD}&kind=Pod&uid={WORKER_UID}")));
    assert_eq!(server.requests().len(), 4);
    creds::clear(System::Platform, None, None).unwrap();
}

/// `ops_env_changes`' children: the app list given, every history empty; keeps the apps whose history was asked.
struct Lists {
    rows: Value,
    asked: Mutex<Vec<String>>,
}

#[async_trait]
impl crate::ops::investigate::Children for Lists {
    async fn call(&self, tool: &'static str, args: Value) -> Result<Value, BridgeError> {
        match tool {
            "argocd_list_apps" => Ok(self.rows.clone()),
            "argocd_history" => {
                self.asked.lock().unwrap().push(args["app"].as_str().unwrap_or_default().to_owned());
                Ok(json!([]))
            }
            other => Err(BridgeError::internal(format!("{other} is not read where nothing changed"))),
        }
    }
}

#[tokio::test]
async fn env_changes_reads_at_most_twenty_histories_through_the_platform_and_says_how_many_it_left_out() {
    let _store = STORE.lock().await;
    let (places, server) = place(&qat(), Way::Direct, Way::Platform, Vec::new()).await;
    let mut rows: Vec<Value> = (0..25).map(|n| json!({ "name": format!("app-{n:02}"), "health": "Healthy", "sync": "Synced", "operation": "Succeeded" })).collect();
    rows[21]["operation"] = json!("Running");
    rows[22]["health"] = json!("Progressing");
    rows[23]["operation"] = json!("Failed");
    rows[24]["sync"] = json!("OutOfSync");
    let children = Lists { rows: json!(rows), asked: Mutex::new(Vec::new()) };
    let name = |n: usize| format!("app-{n:02}");
    let answer = crate::ops::composite::env_changes(at_qat(json!({})), &children, &places, Utc::now().timestamp()).await.unwrap();
    // The apps whose own row says something is happening first, then the list's order: twenty of the twenty-five.
    assert_eq!(*children.asked.lock().unwrap(), [21, 22, 23, 24].into_iter().chain(0..16).map(name).collect::<Vec<_>>());
    assert_eq!(answer["parts"]["argocd_list_apps"], json!({ "status": "ok", "apps": 25, "notRead": (16..21).map(name).collect::<Vec<_>>() }));
    assert_eq!(answer["parts"]["argocd_history"], json!({ "status": "ok", "read": 20, "failed": [] }));
    let (zh, en) = (answer["verdict"]["zh"].as_str().unwrap(), answer["verdict"]["en"].as_str().unwrap());
    assert!(zh.ends_with("没有 Argo CD 同步记录（读了 20 个应用）。经过平台最多读 20 个应用的同步记录，另有 5 个没有读，它们有没有变更未知"), "{zh}");
    assert!(en.ends_with("(20 apps read). Through the platform at most 20 apps' sync histories are read: 5 more were not read, so whether they changed is unknown"), "{en}");
    // Direct, every app's history is read, as before.
    set_route(&places.conn(), "CP", "QAT", Some(&qat()), Way::Direct, Way::Direct).unwrap();
    children.asked.lock().unwrap().clear();
    let answer = crate::ops::composite::env_changes(at_qat(json!({})), &children, &places, Utc::now().timestamp()).await.unwrap();
    assert_eq!(*children.asked.lock().unwrap(), (0..25).map(name).collect::<Vec<_>>());
    assert_eq!(answer["parts"]["argocd_list_apps"], json!({ "status": "ok", "apps": 25, "notRead": [] }));
    assert!(answer["verdict"]["zh"].as_str().unwrap().ends_with("（读了 25 个应用）") && !answer["verdict"]["en"].as_str().unwrap().contains("platform"), "{answer}");
    assert!(server.requests().is_empty());
    creds::clear(System::Platform, None, None).unwrap();
}

#[test]
fn the_network_check_of_a_place_that_goes_through_the_platform_is_the_platforms_own_row() {
    use crate::sase_gate::machine::Phase;
    use crate::sase_gate::{refusal_at, Check, Status};
    let places = At::new();
    cp_qat(&places);
    // Vault through the platform, Argo CD left direct.
    crate::sites::set_platform_route(&places.conn(), "CP", "QAT", Some(&qat()), Way::Platform, Way::Direct).unwrap();
    assert_eq!(network_module(&places, None, "vault", Some("CP"), Some("QAT")), "platform");
    assert_eq!(network_module(&places, None, "vault", Some("cp"), Some("qat")), "platform");
    assert_eq!(network_module(&places, None, "argocd", Some("CP"), Some("QAT")), "argocd");
    assert_eq!(network_module(&places, None, "jenkins", Some("CP"), Some("QAT")), "jenkins");
    // A place that is not linked, and a call that names no place: the module's own.
    assert_eq!(network_module(&places, None, "vault", Some("NP"), Some("QAT")), "vault");
    assert_eq!(network_module(&places, None, "vault", None, None), "vault");
    let now = 1_000_000;
    let row = |module: &'static str, site: Option<&str>, state: Phase| Check {
        module,
        site: site.map(str::to_owned),
        env: site.map(|_| "QAT".to_owned()),
        extra: None,
        target: "address.example.net:443".into(),
        state,
        ok: Some(state == Phase::Up),
        latency_ms: None,
        reason: None,
        fails: 0,
        down_since: None,
        checked_at: Some(now - 1_000),
        opened_anyway: false,
    };
    let status = |checks: Vec<Check>| Status { last_round_at: Some(now - 1_000), round_every_seconds: 5, fails_to_down: 3, up: 0, total: checks.len() as u32, checks, timeline: Vec::new() };
    let refused = |status: &Status, module: &str, site: &str| refusal_at(&places, status, now, None, module, Some(site), Some("QAT"));
    // The place's own Vault address is down, the platform is up: its Vault calls get out, nothing is refused.
    let own_down = status(vec![row("vault", Some("CP"), Phase::Down), row("vault", Some("NP"), Phase::Down), row("argocd", Some("CP"), Phase::Down), row("platform", None, Phase::Up)]);
    assert_eq!(refused(&own_down, "vault", "CP"), None);
    // What is left direct there, and a place that is not linked, are judged by their own rows.
    assert!(refused(&own_down, "argocd", "CP").unwrap().message_zh.starts_with("Argo CD（CP · QAT）现在连不上"));
    assert!(refused(&own_down, "vault", "NP").unwrap().message_zh.starts_with("Vault（NP · QAT）现在连不上"));
    // The platform is down, the place's own addresses are up: its Vault calls are refused, in the platform's name.
    let platform_down = status(vec![row("vault", Some("CP"), Phase::Up), row("vault", Some("NP"), Phase::Up), row("argocd", Some("CP"), Phase::Up), row("platform", None, Phase::Down)]);
    for site in ["CP", "cp"] {
        let e = refused(&platform_down, "vault", site).unwrap();
        assert_eq!((e.code.as_str(), e.retryable), ("NETWORK_DOWN", true));
        assert!(e.message_zh.starts_with("平台 现在连不上") && e.message_en.starts_with("Platform cannot be reached right now"), "{e:?}");
    }
    assert_eq!((refused(&platform_down, "argocd", "CP"), refused(&platform_down, "vault", "NP")), (None, None));
}

#[tokio::test]
async fn the_network_check_of_a_call_is_the_row_of_the_way_that_call_goes() {
    let _store = STORE.lock().await;
    let (mut places, _server) = place(&qat(), Way::Platform, Way::Direct, Vec::new()).await;
    let module = |places: &At, tool: &str| network_module(places, Some(tool), "vault", Some("cp"), Some(" qat "));
    // No direct Vault: what the platform does not do can go nowhere, and the place's route decides.
    assert_eq!((module(&places, "vault_read"), module(&places, "vault_patch")), ("platform", "platform"));
    // A direct Vault added: a read and a create still go through the platform; a patch and a delete go direct.
    places.vault = Some("https://vault.example.net".into());
    for tool in ["vault_read", "vault_write", "vault_copy_to_keychain"] {
        assert_eq!(module(&places, tool), "platform", "{tool}");
    }
    for tool in ["vault_patch", "vault_delete"] {
        assert_eq!(module(&places, tool), "vault", "{tool}");
    }
    // A token that may not read Vault there: a read goes direct too, and so does a copy into Penguin, which reads it
    // that way (one row for the check before its dialog and the bridge's own, RECHECK-2 R2).
    let pay = Link { site: "alpha".into(), project: "alpha-pay".into(), env: "ext".into() };
    set_route(&places.conn(), "CP", "QAT", Some(&pay), Way::Platform, Way::Direct).unwrap();
    for tool in ["vault_read", "vault_write", "vault_copy_to_keychain"] {
        assert_eq!(module(&places, tool), "vault", "{tool}");
    }
    // What is no Vault or Argo CD operation, and no place: the module's own.
    assert_eq!((network_module(&places, Some("jenkins_builds"), "jenkins", Some("CP"), Some("QAT")), network_module(&places, Some("vault_read"), "vault", None, None)), ("jenkins", "vault"));
    creds::clear(System::Platform, None, None).unwrap();
}

#[tokio::test]
async fn an_answer_read_while_the_way_changed_is_not_kept_for_the_ai() {
    let _store = STORE.lock().await;
    let places = At::new();
    cp_qat(&places);
    // The platform's app list, read while the owner sets Argo CD back to 直连 in Settings.
    let flip = std::sync::Mutex::new(places.conn());
    let apps = body(&argo("apps.ok.200.json"));
    let server = mock::serve(move |_req| {
        flip.lock().unwrap().execute("UPDATE site_envs SET argo_route = 'direct'", []).unwrap();
        Resp::json(200, apps.clone())
    })
    .await;
    places.connect(&server.url);
    super::super::limit::LIMITS.forget(&super::super::key_of(&server.url, TOKEN));
    let now = Utc::now();
    keep_for_tests(&places.conn(), &server.url, TOKEN, now.timestamp_millis(), &me::parse(body(&me_ending(now + Duration::days(30)))).unwrap());
    let through = || set_route(&places.conn(), "CP", "QAT", Some(&qat()), Way::Direct, Way::Platform).unwrap();
    through();
    let gate = Open::default();
    assert_eq!(call_tool("argocd_list_apps", at_qat(json!({})), &gate, &places).await.unwrap().as_array().unwrap().len(), 4);
    // Through the platform again within the cache's 45 s and the limit's 5 s: asked again, not answered from a read
    // whose way changed meanwhile.
    super::super::limit::LIMITS.forget(&super::super::key_of(&server.url, TOKEN));
    through();
    call_tool("argocd_list_apps", at_qat(json!({})), &gate, &places).await.unwrap();
    assert_eq!(server.requests().len(), 2);
    creds::clear(System::Platform, None, None).unwrap();
}

// --- an AI's call through the real bridge: `meta.via`, the audit's target, the kept answer ---------------------

/// The owner at the dialog, saying yes; keeps what was shown.
#[derive(Default)]
struct Yes(Mutex<Vec<crate::ai_bridge::confirm::Request>>);

impl crate::ai_bridge::confirm::Presenter for Yes {
    fn present(&self, request: &crate::ai_bridge::confirm::Request) -> bool {
        self.0.lock().unwrap().push(request.clone());
        let id = request.id.clone();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(5));
            crate::ai_bridge::confirm::respond(&id, true, false);
        });
        true
    }
    fn withdraw(&self, _id: &str) {}
}

#[test]
fn bridge_an_answer_through_the_platform_says_so_in_meta_and_the_audit_names_the_way() {
    crate::ai_bridge::tools::tests::isolated_at("ops::platform::route::tests::bridge_an_answer_through_the_platform_says_so_in_meta_and_the_audit_names_the_way", || {
        crate::ai_bridge::tools::tests::setup();
        let conn = crate::ai_bridge::store::open().unwrap();
        let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
        rt.block_on(async {
            let direct = direct_vault().await;
            let (mut places, server) = place(&qat(), Way::Platform, Way::Platform, vec![on(LIST, kv("list-folder.json")), on(APPS, argo("apps.ok.200.json"))]).await;
            places.vault = Some(direct.url.clone());
            let places = Arc::new(places);
            crate::ops::set_places_for_tests(Some(places.clone() as Arc<dyn Places>));
            let newest = || crate::ai_bridge::audit::list(&conn, &Default::default()).unwrap().entries.remove(0);
            let call = |tool: &'static str, args: Value| async move { crate::ai_bridge::dispatch_traced("bridge-test", tool, args, None, None).await };

            // A Vault list through the platform: the answer says the way beside its data, the audit after the place.
            let folder = at_qat(json!({ "mount": "kv-main", "path": "team" }));
            let (result, extra) = call("vault_list", folder.clone()).await;
            assert_eq!(result.clone().unwrap()[0], "app-config/");
            assert_eq!(extra.via, Some("platform"));
            let line = crate::ai_bridge::server::call_result_line("r1", "vault_list", result, &extra);
            assert!(line.contains(r#""via":"platform""#), "{line}");
            let row = newest();
            assert_eq!((row.tool.as_str(), row.target.as_str()), ("vault_list", "CP × QAT · 经过平台 · alpha / alpha-shop / qat · Vault · kv-main/team"));

            // The app list is kept for an AI: the second answer comes from what was kept, and still says its way.
            let (first, extra) = call("argocd_list_apps", at_qat(json!({}))).await;
            assert_eq!((first.unwrap().as_array().unwrap().len(), extra.cache, extra.via), (4, Some("miss"), Some("platform")));
            let (again, extra) = call("argocd_list_apps", at_qat(json!({}))).await;
            assert_eq!((again.unwrap().as_array().unwrap().len(), extra.cache, extra.via), (4, Some("hit"), Some("platform")));
            assert!(newest().target.starts_with("CP × QAT · 经过平台 · alpha / alpha-shop / qat · Argo CD"), "{}", newest().target);
            assert_eq!(server.requests().len(), 2, "one list of the folder, one of the apps");

            // Set back to 直连: no way is said, by the answer or by the audit.
            set_route(&places.conn(), "CP", "QAT", Some(&qat()), Way::Direct, Way::Direct).unwrap();
            let (result, extra) = call("vault_list", folder).await;
            assert_eq!(extra.via, None);
            let line = crate::ai_bridge::server::call_result_line("r2", "vault_list", result, &extra);
            assert!(line.contains(r#""ok":true"#) && !line.contains(r#""via""#), "{line}");
            assert_eq!(newest().target, "CP × QAT · Vault · kv-main/team");
            assert_eq!((server.requests().len(), sent_to(&direct).len()), (2, 1));
            crate::ops::set_places_for_tests(None);
        });
    });
}

#[test]
fn bridge_a_value_the_platform_masked_is_never_saved_as_a_signing_key() {
    crate::ai_bridge::tools::tests::isolated_at("ops::platform::route::tests::bridge_a_value_the_platform_masked_is_never_saved_as_a_signing_key", || {
        crate::ai_bridge::tools::tests::setup();
        let conn = crate::ai_bridge::store::open().unwrap();
        let owner = Arc::new(Yes::default());
        crate::ai_bridge::confirm::set_presenter(Some(owner.clone() as Arc<dyn crate::ai_bridge::confirm::Presenter>));
        let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
        rt.block_on(async {
            let (places, server) = place(&qat(), Way::Platform, Way::Direct, vec![on(READ, kv("read-masked.json"))]).await;
            crate::ops::set_places_for_tests(Some(Arc::new(places) as Arc<dyn Places>));
            let args = at_qat(json!({ "mount": "kv-main", "path": "team/app-config", "field": "API_KEY", "target": { "kind": "client_signing", "service": "shop-api" } }));
            let (result, _extra) = crate::ai_bridge::dispatch_traced("bridge-test", "vault_copy_to_keychain", args, None, None).await;
            // `*******` is not the key: refused after the read, in words that say why, and nothing is saved.
            let e = result.unwrap_err();
            assert_eq!((e.code.as_str(), e.retryable), ("PLATFORM_MASKED", false), "{e:?}");
            assert!(e.message_zh.contains("*******") && e.message_zh.contains("没有保存") && e.message_en.contains("masked") && e.message_en.contains("nothing was saved"), "{e:?}");
            assert_eq!(asked(&server), [q(READ, "mount=kv-main&version=2&path=team/app-config")]);
            // The owner was asked first, and both the dialog and the audit say the read goes through the platform.
            let source = "CP × QAT · 经过平台 · alpha / alpha-shop / qat · Vault · kv-main/team/app-config · API_KEY → Penguin · Client 请求签名 · CP × QAT · shop-api";
            let shown = owner.0.lock().unwrap();
            assert_eq!(shown.len(), 1);
            assert!(shown[0].capability == "vault.copy_to_keychain" && shown[0].summary.target.starts_with(source), "{:?}", shown[0]);
            let row = crate::ai_bridge::audit::list(&conn, &Default::default()).unwrap().entries.remove(0);
            assert!(row.tool == "vault_copy_to_keychain" && row.target.starts_with(source), "{row:?}");
            crate::ops::set_places_for_tests(None);
        });
    });
}

#[test]
fn bridge_a_copy_from_a_place_whose_token_ended_is_refused_before_the_owner_is_asked() {
    crate::ai_bridge::tools::tests::isolated_at("ops::platform::route::tests::bridge_a_copy_from_a_place_whose_token_ended_is_refused_before_the_owner_is_asked", || {
        crate::ai_bridge::tools::tests::setup();
        let owner = Arc::new(Yes::default());
        crate::ai_bridge::confirm::set_presenter(Some(owner.clone() as Arc<dyn crate::ai_bridge::confirm::Presenter>));
        let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
        rt.block_on(async {
            // Vault only through the platform (no direct connection), and the kept /me ended a minute ago.
            let (places, server) = place(&qat(), Way::Platform, Way::Direct, vec![on(READ, kv("read-masked.json"))]).await;
            keep_for_tests(&places.conn(), &server.url, TOKEN, Utc::now().timestamp_millis(), &me::parse(body(&me_ending(Utc::now() - Duration::minutes(1)))).unwrap());
            crate::ops::set_places_for_tests(Some(Arc::new(places) as Arc<dyn Places>));
            let args = at_qat(json!({ "mount": "kv-main", "path": "team/app-config", "field": "API_KEY", "target": { "kind": "client_signing", "service": "shop-api" } }));
            let (result, _extra) = crate::ai_bridge::dispatch_traced("bridge-test", "vault_copy_to_keychain", args, None, None).await;
            assert_expired(&result.unwrap_err(), "vault_copy_to_keychain");
            // No dialog for a copy that cannot happen, and nothing asked of the platform.
            assert!(owner.0.lock().unwrap().is_empty(), "{:?}", owner.0.lock().unwrap());
            assert!(asked(&server).is_empty());
            crate::ops::set_places_for_tests(None);
        });
    });
}

#[test]
fn bridge_a_change_that_goes_direct_is_checked_before_its_dialog_by_the_row_the_bridge_then_reads() {
    use crate::sase_gate::machine::Phase;
    crate::ai_bridge::tools::tests::isolated_at("ops::platform::route::tests::bridge_a_change_that_goes_direct_is_checked_before_its_dialog_by_the_row_the_bridge_then_reads", || {
        crate::ai_bridge::tools::tests::setup();
        let conn = crate::ai_bridge::store::open().unwrap();
        crate::ai_bridge::permissions::set(&conn, &crate::ops::tools::VAULT_WRITE, None, None, Some(crate::ai_bridge::Perm::Ask)).unwrap();
        let owner = Arc::new(Yes::default());
        crate::ai_bridge::confirm::set_presenter(Some(owner.clone() as Arc<dyn crate::ai_bridge::confirm::Presenter>));
        // The network status is kept per thread: everything runs on this one.
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        rt.block_on(async {
            let direct = direct_vault().await;
            // Vault 经过平台 with a direct Vault saved: reads go through the platform, changes go direct.
            let (mut places, server) = place(&qat(), Way::Platform, Way::Direct, Vec::new()).await;
            places.vault = Some(direct.url.clone());
            crate::ops::set_places_for_tests(Some(Arc::new(places) as Arc<dyn Places>));
            // The platform's row is down, the place's own Vault row is up.
            let row = |module: &'static str, site: Option<&str>, state: Phase| crate::sase_gate::Check {
                module,
                site: site.map(str::to_owned),
                env: site.map(|_| "QAT".to_owned()),
                extra: None,
                target: "address.example.net:443".into(),
                state,
                ok: Some(state == Phase::Up),
                latency_ms: None,
                reason: None,
                fails: 0,
                down_since: None,
                checked_at: Some(1),
                opened_anyway: false,
            };
            let checks = vec![row("vault", Some("CP"), Phase::Up), row("platform", None, Phase::Down)];
            let status = crate::sase_gate::Status { last_round_at: Some(Utc::now().timestamp_millis()), round_every_seconds: 5, fails_to_down: 3, up: 1, total: 2, checks, timeline: Vec::new() };
            crate::sase_gate::force_status_for_tests(Some(status));
            let call = |tool: &'static str, args: Value| async move { crate::ai_bridge::dispatch_traced("bridge-test", tool, args, Some("a new secret for the shop api".into()), None).await.0 };

            // A patch is planned before its dialog (the direct Vault is read), never approved with no plan (INTERNAL).
            let e = call("vault_patch", example("vault_patch")).await.unwrap_err();
            assert_ne!(e.code, "INTERNAL", "{e:?}");
            assert_eq!(sent_to(&direct), ["GET /v1/sys/internal/ui/mounts"]);
            // A create goes through the platform (PLAN D11), whose row is down: refused before its pre-read and dialog.
            let write = at_qat(json!({ "mount": "kv-main", "path": "team/app-config", "data": { "A": "1" }, "cas": 0 }));
            let e = call("vault_write", write).await.unwrap_err();
            assert!(e.code == "NETWORK_DOWN" && e.message_en.starts_with("Platform cannot be reached right now"), "{e:?}");
            assert_eq!(sent_to(&direct).len(), 1);
            assert!(owner.0.lock().unwrap().is_empty(), "no dialog for a patch with no plan or a create that cannot get out");
            // A read does go through the platform: its row is down, so it is refused before anything is sent.
            let e = call("vault_read", at_qat(json!({ "mount": "kv-main", "path": "team/app-config" }))).await.unwrap_err();
            assert!(e.code == "NETWORK_DOWN" && e.message_en.starts_with("Platform cannot be reached right now"), "{e:?}");
            assert!(server.requests().is_empty());
            crate::sase_gate::force_status_for_tests(None);
            crate::ops::set_places_for_tests(None);
        });
    });
}

// --- changes through the platform (PLAN D11) -----------------------------------------------------------------

const RESTART: &str = "/api/v1/argocd/restart";
const WRITE: &str = "/api/v1/vault/write";
const REASON: &str = "restart after config change";

/// The arguments of a Deployment's restart at CP × QAT, with `reason` (the page's, or what `call_tool` puts there).
fn restart_args(reason: Option<&str>) -> Value {
    let mut args = at_qat(json!({ "app": APP, "kind": "Deployment", "resource": "shop-api", "namespace": NS }));
    if let Some(reason) = reason {
        args["reason"] = json!(reason);
    }
    args
}

/// A request the platform's own documentation recorded (`<folder>/<file>`, no answer of its own).
fn recorded_request(folder: &str, file: &str) -> Value {
    serde_json::from_str(&std::fs::read_to_string(std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/platform").join(folder).join(file)).unwrap()).unwrap()
}

/// `METHOD path` of every request, its query aside.
fn methods(server: &Mock) -> Vec<String> {
    server.requests().iter().map(|req| format!("{} {}", req.method, req.path.split('?').next().unwrap())).collect()
}

/// An AI's check point that lets every call through with `reason` as the AI's reason for it, keeps each summary the
/// owner would see, and runs `then` once the owner said yes (Settings changed meanwhile).
#[derive(Default)]
struct Giving {
    reason: Option<&'static str>,
    seen: Mutex<Vec<ConfirmSummary>>,
    then: Option<Box<dyn Fn() + Send + Sync>>,
}

#[async_trait]
impl Gate for Giving {
    async fn check(&self, _cap: &Capability, _site: Option<&str>, _env: Option<&str>, summary: ConfirmSummary) -> Result<(), BridgeError> {
        self.seen.lock().unwrap().push(summary);
        if let Some(then) = &self.then {
            then();
        }
        Ok(())
    }
    fn refuses(&self, _tool: &str, _cap: &Capability, _site: Option<&str>, _env: Option<&str>) -> bool {
        false
    }
    fn owner_denies(&self, _cap: &Capability, _site: Option<&str>, _env: Option<&str>) -> bool {
        false
    }
    fn reason(&self) -> Option<String> {
        self.reason.map(str::to_owned)
    }
}

#[tokio::test]
async fn a_deployment_restarts_through_the_platform_once_with_its_reason_and_key_and_every_answer_is_said() {
    let _store = STORE.lock().await;
    let documented = |file: &str| argo(&format!("documented-only/{file}"));
    for (answer, code, retryable) in [
        (argo("restart.done.200.json"), "", false),
        // Recorded for another Deployment: said here of the one sent (next to a row naming only another target, the one
        // sent is not known).
        (changed(argo("restart.failed-not-in-app.200.json"), |b| b["results"][0]["name"] = json!("shop-api")), "FAILED", false),
        // Recorded for a Service; said here of the Deployment sent (an answer naming only another target says nothing
        // of why this one failed: not worth pressing again).
        (
            changed(argo("restart.failed-unavailable.200.json"), |b| {
                b["results"][0]["kind"] = json!("Deployment");
                b["results"][0]["name"] = json!("shop-api");
            }),
            "FAILED",
            true,
        ),
        (argo("restart.partial.200.json"), "PARTIAL", false),
        (failed("envelope-status-unknown.json"), "UNKNOWN_RESULT", true),
        (argo("restart.in-progress.409.json"), "BUSY", true),
        (argo("restart.idempotency-conflict.409.json"), "IDEMPOTENCY_CONFLICT", false),
        (argo("restart.reason-required.400.json"), "REASON_REQUIRED", false),
        (argo("restart.no-targets.400.json"), "INVALID_ARGS", false),
        (documented("write-not-allowed.403.json"), "PLATFORM_NOT_ALLOWED", false),
        (documented("prod-read-only.403.json"), "PLATFORM_NOT_ALLOWED", false),
        (documented("not-enabled-here.403.json"), "PLATFORM_NOT_ALLOWED", false),
        (documented("write-rate-limited.429.json"), "RATE_LIMITED", true),
        (documented("unavailable.503.json"), "PLATFORM_UPSTREAM", true),
        (documented("api-tokens-disabled.503.json"), "PLATFORM_OFF", false),
    ] {
        let (places, server) = place(&qat(), Way::Direct, Way::Platform, vec![on(RESTART, answer)]).await;
        match run("argocd_restart", restart_args(Some(REASON)), &places).await {
            Ok(done) => assert_eq!((done, code), (json!({ "done": true }), "")),
            Err(e) => {
                assert_eq!((e.code.as_str(), e.retryable), (code, retryable), "{e:?}");
                assert!(e.message_zh.chars().any(|c| ('\u{4e00}'..='\u{9fff}').contains(&c)) && !e.message_en.is_empty(), "{e:?}");
                if code == "RATE_LIMITED" {
                    assert_eq!(e.details.as_deref().unwrap()["limit"], "writes", "{e:?}");
                }
            }
        }
        // Sent once (never again by Penguin), a POST to the linked 平台环境: the Deployment by app, kind, name and
        // namespace, the reason, and a fresh key.
        let sent = server.requests();
        assert_eq!(sent.len(), 1, "{code}");
        assert_eq!((sent[0].method.as_str(), sent[0].path.as_str()), ("POST", "/api/v1/argocd/restart?site=alpha&project=alpha-shop&env=qat"));
        let mut body = sent[0].json();
        let key = body.as_object_mut().unwrap().remove("idempotency_key").unwrap();
        assert!(uuid::Uuid::parse_str(key.as_str().unwrap()).is_ok(), "{key}");
        assert_eq!(body, json!({ "targets": [{ "app": APP, "kind": "Deployment", "name": "shop-api", "namespace": NS }], "reason": REASON }));
        assert!(places.recorded.lock().unwrap().is_empty(), "no word for a direct address");
    }
    // A reason too short, or none, is refused before anything is sent; so is a kind the platform does not restart,
    // which goes direct, and with no direct connection nowhere.
    let (places, server) = place(&qat(), Way::Direct, Way::Platform, vec![on(RESTART, argo("restart.done.200.json"))]).await;
    for reason in [None, Some("abcd"), Some("  重启  ")] {
        assert_eq!(code_of(run("argocd_restart", restart_args(reason), &places).await), "REASON_REQUIRED", "{reason:?}");
    }
    let mut set = restart_args(Some(REASON));
    set["kind"] = json!("StatefulSet");
    assert_eq!(code_of(run("argocd_restart", set, &places).await), "NO_DIRECT");
    // No kind named is the platform's row (kinds it restarts), and refused by its arm.
    let mut unnamed = restart_args(Some(REASON));
    unnamed["kind"] = json!("");
    assert_eq!(code_of(run("argocd_restart", unnamed, &places).await), "INVALID_ARGS");
    assert!(server.requests().is_empty());
    creds::clear(System::Platform, None, None).unwrap();
}

/// What a restart (and a new secret) through the platform answers the page and the AI, per answer the stand-in gives
/// (`argocd_restart` / `vault_write` through the dispatch): done; one list of the targets, each done, refused (the
/// platform's word, why in both languages) or not known, under PARTIAL, FAILED or UNKNOWN_RESULT; the first reason held;
/// a reason too short. The UI's tests and the screenshot harness draw the 原因 line and the per-target rows from these
/// answers (`tests/fixtures/platform/changes/answers.json`), written by this test only:
/// `UPDATE_CHANGE_FIXTURE=1 cargo test --lib the_fixture_of_a_changes_answers`.
#[tokio::test]
async fn the_fixture_of_a_changes_answers_is_what_a_change_through_the_platform_answers() {
    let _store = STORE.lock().await;
    let restart = |resource: &str, reason: &str| {
        let mut args = restart_args(Some(reason));
        args["resource"] = json!(resource);
        args
    };
    let given = |answer: Result<Value, BridgeError>| answer.map_or_else(|e| json!({ "error": e }), |data| json!({ "ok": data }));
    let targets = |answer: &Value| answer["error"]["details"]["targets"].clone();
    let row = |name: &str, kind: Value, outcome: &str, code: Value| json!({ "name": name, "kind": kind, "outcome": outcome, "code": code });
    // Each row without its words (`write_tests` checks those).
    let bare = |rows: Value| Value::Array(rows.as_array().unwrap().iter().map(|r| row(r["name"].as_str().unwrap(), r["kind"].clone(), r["outcome"].as_str().unwrap(), r["code"].clone())).collect());
    let mut answers = serde_json::Map::new();
    // Each restart names its target as the fixture's request did. Argo CD out of the platform's reach is recorded for
    // a Service, which Penguin never sends the platform: the same answer for a Deployment.
    let unavailable = changed(argo("restart.failed-unavailable.200.json"), |b| b["results"][0]["kind"] = json!("Deployment"));
    // A stand-in answering `first`, then done: a change whose answer was not known is sent again with its first reason
    // at the end, so no key is left behind for another test on the same port.
    let then_done = |first: Fixture, done: Fixture| {
        let turns = Mutex::new(vec![first, done]);
        mock::serve(move |_req| turns.lock().unwrap().remove(0).resp())
    };
    for (case, answer, resource) in [
        ("done", argo("restart.done.200.json"), "shop-api"),
        ("partial", argo("restart.partial.200.json"), "shop-worker"),
        ("refused", argo("restart.failed-not-in-app.200.json"), "does-not-exist"),
        ("unavailable", unavailable, "shop-api-svc"),
        ("unknown", failed("envelope-status-unknown.json"), "shop-api"),
    ] {
        let server = then_done(answer, argo("restart.done.200.json")).await;
        let places = place_at(&server.url, &qat(), Way::Direct, Way::Platform);
        answers.insert(case.into(), given(run("argocd_restart", restart(resource, REASON), &places).await));
        if case == "unknown" {
            // Another reason for the change whose answer is not known: not sent, the first reason said.
            answers.insert("held".into(), given(run("argocd_restart", restart(resource, "another reason for it"), &places).await));
            assert_eq!(run("argocd_restart", restart(resource, REASON), &places).await.unwrap(), json!({ "done": true }));
        }
        creds::clear(System::Platform, None, None).unwrap();
    }
    let (places, server) = place(&qat(), Way::Direct, Way::Platform, vec![on(RESTART, argo("restart.done.200.json"))]).await;
    answers.insert("reasonShort".into(), given(run("argocd_restart", restart("shop-api", "更新"), &places).await));
    assert!(server.requests().is_empty());
    creds::clear(System::Platform, None, None).unwrap();
    let server = then_done(failed("envelope-status-unknown.json"), kv("write-create.json")).await;
    let places = place_at(&server.url, &qat(), Way::Platform, Way::Direct);
    let create = at_qat(json!({ "mount": "kv-main", "path": "team/app-config-new", "data": { "API_KEY": "dummy-value-1" }, "cas": 0, "reason": REASON }));
    answers.insert("createUnknown".into(), given(run("vault_write", create.clone(), &places).await));
    assert_eq!(run("vault_write", create, &places).await.unwrap(), json!({ "version": 1 }));
    creds::clear(System::Platform, None, None).unwrap();

    let deployment = || json!("Deployment");
    assert_eq!(answers["done"], json!({ "ok": { "done": true } }));
    assert_eq!(answers["partial"]["error"]["code"], "PARTIAL");
    assert_eq!(bare(targets(&answers["partial"])), json!([row("shop-worker", deployment(), "done", Value::Null), row("does-not-exist", deployment(), "refused", json!("not_in_app"))]));
    assert_eq!((answers["refused"]["error"]["code"].clone(), answers["refused"]["error"]["retryable"].clone()), (json!("FAILED"), json!(false)));
    assert_eq!(bare(targets(&answers["refused"])), json!([row("does-not-exist", deployment(), "refused", json!("not_in_app"))]));
    assert_eq!((answers["unavailable"]["error"]["code"].clone(), answers["unavailable"]["error"]["retryable"].clone()), (json!("FAILED"), json!(true)));
    assert_eq!(bare(targets(&answers["unavailable"])), json!([row("shop-api-svc", deployment(), "refused", json!("unavailable"))]));
    // Not known: the list, and what the next press sends (the first reason, held in the 原因 field).
    let unknown = &answers["unknown"]["error"];
    assert_eq!((unknown["code"].clone(), unknown["details"]["resendsFirst"].clone(), unknown["details"]["reason"].clone()), (json!("UNKNOWN_RESULT"), json!(true), json!(REASON)));
    assert_eq!(bare(targets(&answers["unknown"])), json!([row("shop-api", deployment(), "unknown", Value::Null)]));
    assert_eq!(answers["held"]["error"]["details"], json!({ "resendsFirst": true, "reason": REASON }));
    assert_eq!((answers["held"]["error"]["code"].clone(), answers["reasonShort"]["error"]["code"].clone()), (json!("FIRST_REASON_HELD"), json!("REASON_REQUIRED")));
    assert_eq!(answers["reasonShort"]["error"]["details"], json!({ "min": 5, "max": 500, "length": 2 }));
    // A new secret: one row, its path, no kind.
    assert_eq!(bare(targets(&answers["createUnknown"])), json!([row("team/app-config-new", Value::Null, "unknown", Value::Null)]));

    let text = format!("{}\n", serde_json::to_string_pretty(&answers).unwrap());
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/platform/changes/answers.json");
    if std::env::var_os("UPDATE_CHANGE_FIXTURE").is_some() {
        std::fs::write(&path, &text).unwrap();
    }
    let on_disk = std::fs::read_to_string(&path).unwrap_or_default();
    assert_eq!(on_disk, text, "tests/fixtures/platform/changes/answers.json is stale: run UPDATE_CHANGE_FIXTURE=1 cargo test --lib the_fixture_of_a_changes_answers");
}

#[tokio::test]
async fn a_new_secret_is_created_through_the_platform_as_its_recorded_request_with_its_reason_and_key() {
    let _store = STORE.lock().await;
    let recorded = recorded_request("vault", "write-create.request.json");
    let (places, server) = place(&qat(), Way::Platform, Way::Direct, vec![on(WRITE, kv("write-create.json"))]).await;
    // The mount as the page may give it, with its slash.
    let create = at_qat(json!({ "mount": "kv-main/", "path": "team/app-config-new", "data": recorded["data"], "cas": 0, "reason": recorded["reason"] }));
    assert_eq!(run("vault_write", create.clone(), &places).await.unwrap(), json!({ "version": 1 }));
    let sent = server.requests();
    assert_eq!((sent[0].method.as_str(), sent[0].path.as_str()), ("POST", "/api/v1/vault/write?site=alpha&project=alpha-shop&env=qat"));
    let mut body = sent[0].json();
    assert!(uuid::Uuid::parse_str(body["idempotency_key"].as_str().unwrap()).is_ok());
    body["idempotency_key"] = recorded["idempotency_key"].clone();
    assert_eq!(body, recorded, "the request the platform documented, with Penguin's own key");
    // No reason: nothing is sent.
    let mut unexplained = create.clone();
    unexplained.as_object_mut().unwrap().remove("reason");
    assert_eq!(code_of(run("vault_write", unexplained, &places).await), "REASON_REQUIRED");
    assert_eq!(server.requests().len(), 1);
    creds::clear(System::Platform, None, None).unwrap();
    // What the platform refuses, said; a done answer without its version is not read as one.
    for (answer, code) in [(kv("write-no-cas-400.json"), "INVALID_ARGS"), (kv("write-kv-engine-400.json"), "INVALID_ARGS"), (changed(kv("write-create.json"), |b| b["results"] = json!([])), "BAD_RESPONSE")] {
        let (places, _server) = place(&qat(), Way::Platform, Way::Direct, vec![on(WRITE, answer)]).await;
        assert_eq!(code_of(run("vault_write", create.clone(), &places).await), code);
        creds::clear(System::Platform, None, None).unwrap();
    }
}

#[tokio::test]
async fn a_create_of_a_secret_that_is_there_follows_direct_and_says_so_in_one_sentence_where_none_is_added() {
    let _store = STORE.lock().await;
    let direct = direct_vault().await;
    let (mut places, server) = place(&qat(), Way::Platform, Way::Direct, vec![on(WRITE, kv("write-exists-409.json"))]).await;
    let write = |cas: u64| at_qat(json!({ "mount": "kv-main", "path": "team/app-config", "data": { "A": "1" }, "cas": cas, "reason": "a new secret for the shop api" }));
    // No direct connection: changing it could go nowhere, so no compare is offered: one sentence, nothing written.
    let e = run("vault_write", write(0), &places).await.unwrap_err();
    assert_eq!((e.code.as_str(), e.retryable), ("NO_DIRECT", false), "{e:?}");
    assert!(e.message_zh.contains("已经有密钥了（第 1 版），什么都没写") && e.message_zh.contains("未添加直连") && e.message_en.contains("(version 1); nothing was written"), "{e:?}");
    // A direct connection added: CONFLICT, as a direct create of it; the change made after comparing (cas 1) goes direct.
    places.vault = Some(direct.url.clone());
    let e = run("vault_write", write(0), &places).await.unwrap_err();
    assert!(e.code == "CONFLICT" && e.message_zh.contains("（第 1 版），什么都没写。请重新读取、对比后再保存"), "{e:?}");
    assert_eq!(run("vault_write", write(1), &places).await.unwrap(), json!({ "version": 1 }));
    assert_eq!(sent_to(&direct), ["POST /v1/kv-main/data/team/app-config"]);
    assert_eq!(methods(&server), [format!("POST {WRITE}"), format!("POST {WRITE}")], "the two creates, never the change");
    // A direct connection added that cannot be used now: what happened, then why, in that reason's own code.
    places.vault = Some("ftp://vault.example.net".into());
    let e = run("vault_write", write(0), &places).await.unwrap_err();
    assert_eq!(e.code, "INVALID_ARGS", "{e:?}");
    assert!(e.message_zh.starts_with("这个路径上已经有密钥了（第 1 版），什么都没写，改它要直连：") && !e.message_zh.contains("未添加直连"), "{e:?}");
    assert!(e.message_en.starts_with("A secret is already at this path (version 1); nothing was written, and changing it needs the direct connection: "), "{e:?}");
    creds::clear(System::Platform, None, None).unwrap();
    // A conflict that names no version says none.
    let (mut places, _server) = place(&qat(), Way::Platform, Way::Direct, vec![on(WRITE, kv("write-cas-missing-secret-409.json"))]).await;
    places.vault = Some(direct.url.clone());
    let e = run("vault_write", write(0), &places).await.unwrap_err();
    assert!(e.code == "CONFLICT" && e.message_zh.starts_with("这个路径上已经有密钥了，什么都没写") && !e.message_en.contains("version"), "{e:?}");
    creds::clear(System::Platform, None, None).unwrap();
}

#[tokio::test]
async fn an_ais_change_through_the_platform_carries_its_reason_checked_before_anything_is_read_or_asked() {
    let _store = STORE.lock().await;
    let routes = vec![on(RESTART, argo("restart.done.200.json")), on(READ, failed("404-not_found.json")), on(WRITE, kv("write-create.json"))];
    let (places, server) = place(&qat(), Way::Platform, Way::Platform, routes).await;
    let create = at_qat(json!({ "mount": "kv-main", "path": "team/app-config-new", "data": { "API_KEY": "dummy-value-1" }, "cas": 0 }));
    for reason in [None, Some("abc"), Some("    ")] {
        let gate = Giving { reason, ..Giving::default() };
        for (name, args) in [("argocd_restart", restart_args(None)), ("vault_write", create.clone())] {
            assert_eq!(code_of(call_tool(name, args, &gate, &places).await), "REASON_REQUIRED", "{name} {reason:?}");
        }
        assert!(gate.seen.lock().unwrap().is_empty(), "the owner is not asked");
    }
    assert!(server.requests().is_empty(), "nothing read, nothing sent");
    let gate = Giving { reason: Some(REASON), ..Giving::default() };
    assert_eq!(call_tool("argocd_restart", restart_args(None), &gate, &places).await.unwrap(), json!({ "done": true }));
    assert_eq!(call_tool("vault_write", create, &gate, &places).await.unwrap(), json!({ "version": 1 }));
    // The secret is looked for the way the create goes (through the platform: not there), then created; each change
    // carries the reason the owner saw.
    assert_eq!(methods(&server), [format!("POST {RESTART}"), format!("GET {READ}"), format!("POST {WRITE}")]);
    for i in [0, 2] {
        assert_eq!(server.requests()[i].json()["reason"], REASON);
    }
    let seen = gate.seen.lock().unwrap().clone();
    assert_eq!(seen[0].target, "CP × QAT · 经过平台 · alpha / alpha-shop / qat · Argo CD · alpha-shop-api · Deployment shop-api");
    assert_eq!(seen[1].target, "CP × QAT · 经过平台 · alpha / alpha-shop / qat · Vault · kv-main/team/app-config-new");
    for summary in &seen {
        assert_eq!(summary.ai_reason.as_deref(), Some(REASON));
        let card = summary.readable.as_ref().unwrap();
        assert_eq!(card.reason_title, Some(crate::ai_bridge::readable::t("原因", "Reason")));
        let through = card.sections[0].rows.last().unwrap();
        assert_eq!((through.label.zh.as_str(), &through.value, through.source), ("经过平台", &crate::ai_bridge::readable::text("alpha / alpha-shop / qat"), crate::ai_bridge::readable::Source::Penguin));
    }
    // On the first screen too, under 环境 (PLAN D11, ui-1), not only inside 详情.
    for (summary, tool) in seen.iter().zip(["argocd_restart", "vault_write"]) {
        let first = crate::ai_bridge::readable::facts(tool, Some("CP"), Some("QAT"), &summary.cleaned());
        assert_eq!(first.place.sub, Some(crate::ai_bridge::readable::t("经过平台 · alpha / alpha-shop / qat", "Through the platform · alpha / alpha-shop / qat")), "{tool}");
    }
    crate::ai_bridge::readable::assert_fixture("argocd-restart-platform", "argocd_restart", &seen[0]);
    crate::ai_bridge::readable::assert_fixture("vault-create-platform", "vault_write", &seen[1]);
    creds::clear(System::Platform, None, None).unwrap();
}

#[tokio::test]
async fn an_ais_change_whose_way_changed_after_the_owner_said_yes_is_not_sent_the_other_way() {
    let _store = STORE.lock().await;
    let (places, server) = place(&qat(), Way::Direct, Way::Platform, vec![on(RESTART, argo("restart.done.200.json"))]).await;
    // Approved 经过平台, then set to 直连; approved 直连, then set to 经过平台.
    for (after, way) in [(Way::Direct, "经过平台"), (Way::Platform, "CP × QAT · Argo CD")] {
        let conn = Mutex::new(places.conn());
        let gate = Giving { reason: Some(REASON), then: Some(Box::new(move || set_route(&conn.lock().unwrap(), "CP", "QAT", Some(&qat()), Way::Direct, after).unwrap())), ..Giving::default() };
        let e = call_tool("argocd_restart", restart_args(None), &gate, &places).await.unwrap_err();
        assert_eq!((e.code.as_str(), e.retryable), ("WAY_CHANGED", false), "{e:?}");
        assert!(e.message_zh.contains("什么都没有发出") && e.message_en.contains("nothing was sent"), "{e:?}");
        // Not only Settings moves it (the token's end, a `/me` read again): the words name no cause.
        assert!(!e.message_zh.contains("设置") && !e.message_en.contains("Settings"), "{e:?}");
        assert!(gate.seen.lock().unwrap()[0].target.contains(way));
    }
    // Approved 经过平台, and the token ended meanwhile: it can go nowhere now, and says why (换令牌), not that the way moved.
    set_route(&places.conn(), "CP", "QAT", Some(&qat()), Way::Direct, Way::Platform).unwrap();
    let (conn, url) = (Mutex::new(places.conn()), server.url.clone());
    let ended = me::parse(body(&me_ending(Utc::now() - Duration::days(1)))).unwrap();
    let gate = Giving { reason: Some(REASON), then: Some(Box::new(move || keep_for_tests(&conn.lock().unwrap(), &url, TOKEN, Utc::now().timestamp_millis(), &ended))), ..Giving::default() };
    let e = call_tool("argocd_restart", restart_args(None), &gate, &places).await.unwrap_err();
    assert_eq!(e.code, "PLATFORM_TOKEN_EXPIRED", "{e:?}");
    assert!(gate.seen.lock().unwrap()[0].target.contains("经过平台"));
    assert!(server.requests().is_empty());
    creds::clear(System::Platform, None, None).unwrap();
}

#[tokio::test]
async fn an_ais_change_with_another_reason_than_the_one_held_is_refused_before_the_owner_is_asked_whoever_sent_it_first() {
    let _store = STORE.lock().await;
    // Every change's answer is not known: its key and first reason stay held.
    let unknown = failed("envelope-status-unknown.json");
    let routes = vec![on(RESTART, unknown.clone()), on(READ, failed("404-not_found.json")), on(WRITE, unknown)];
    let (places, server) = place(&qat(), Way::Platform, Way::Platform, routes).await;
    const OTHER: &str = "the first answer was not known";
    let ai = |reason: &'static str| Giving { reason: Some(reason), ..Giving::default() };
    let held = |e: BridgeError| (e.code, e.details.map(|d| d["reason"].clone()));
    let page = |args: &Value, reason: &str| {
        let mut args = args.clone();
        args["reason"] = json!(reason);
        args
    };
    let create = |path: &str| at_qat(json!({ "mount": "kv-main", "path": path, "data": { "API_KEY": "dummy-value-1" }, "cas": 0 }));
    let mut worker = restart_args(None);
    worker["resource"] = json!("shop-worker");
    // The owner's page first, then an AI; an AI first, then another AI and the page. Each pair is its own change.
    for (name, page_first, ai_first) in [("argocd_restart", restart_args(None), worker), ("vault_write", create("team/app-config-new"), create("team/app-config-other"))] {
        assert_eq!(code_of(run(name, page(&page_first, REASON), &places).await), "UNKNOWN_RESULT", "{name}");
        let (other, sent) = (ai(OTHER), server.requests().len());
        assert_eq!(held(call_tool(name, page_first.clone(), &other, &places).await.unwrap_err()), ("FIRST_REASON_HELD".to_owned(), Some(json!(REASON))), "{name}");
        assert!(other.seen.lock().unwrap().is_empty(), "{name}: the owner is not asked");
        assert_eq!(server.requests().len(), sent, "{name}: nothing read, nothing sent");
        // With the reason held: asked, then sent as it was first sent.
        let same = ai(REASON);
        assert_eq!(code_of(call_tool(name, page_first, &same, &places).await), "UNKNOWN_RESULT", "{name}");
        assert_eq!(same.seen.lock().unwrap().len(), 1, "{name}");

        let first = ai(REASON);
        assert_eq!(code_of(call_tool(name, ai_first.clone(), &first, &places).await), "UNKNOWN_RESULT", "{name}");
        let (other, sent) = (ai(OTHER), server.requests().len());
        assert_eq!(held(call_tool(name, ai_first.clone(), &other, &places).await.unwrap_err()), ("FIRST_REASON_HELD".to_owned(), Some(json!(REASON))), "{name}");
        assert!(other.seen.lock().unwrap().is_empty(), "{name}: the owner is not asked");
        assert_eq!(held(run(name, page(&ai_first, OTHER), &places).await.unwrap_err()), ("FIRST_REASON_HELD".to_owned(), Some(json!(REASON))), "{name}");
        assert_eq!(server.requests().len(), sent, "{name}: nothing read, nothing sent");
        assert_eq!(code_of(run(name, page(&ai_first, REASON), &places).await), "UNKNOWN_RESULT", "{name}");
    }
    // Every change went as it was first sent: one key and one reason per change.
    let changes: Vec<mock::Req> = server.requests().into_iter().filter(|req| req.method == "POST").collect();
    assert_eq!(changes.iter().map(|req| req.path.split('?').next().unwrap()).collect::<Vec<_>>(), [RESTART, RESTART, RESTART, RESTART, WRITE, WRITE, WRITE, WRITE]);
    for pair in changes.chunks(2) {
        assert_eq!(pair[0].json(), pair[1].json());
        assert_eq!(pair[0].json()["reason"], REASON);
    }
    creds::clear(System::Platform, None, None).unwrap();
}

#[tokio::test]
async fn an_approval_remembered_for_one_way_is_not_one_for_the_other() {
    use crate::ai_bridge::confirm;
    let _store = STORE.lock().await;
    let (places, _server) = place(&qat(), Way::Direct, Way::Platform, vec![on(RESTART, argo("restart.done.200.json"))]).await;
    let gate = Giving { reason: Some(REASON), ..Giving::default() };
    call_tool("argocd_restart", restart_args(None), &gate, &places).await.unwrap();
    set_route(&places.conn(), "CP", "QAT", Some(&qat()), Way::Direct, Way::Direct).unwrap();
    // Asked, then refused: no direct Argo CD here.
    assert_eq!(code_of(call_tool("argocd_restart", restart_args(None), &gate, &places).await), "NOT_CONFIGURED");
    let targets: Vec<String> = gate.seen.lock().unwrap().iter().map(|s| s.target.clone()).collect();
    assert_eq!(targets[1], "CP × QAT · Argo CD · alpha-shop-api · Deployment shop-api");
    // The way is said right after the place: kept however long the names after it are.
    assert!(targets[0].starts_with("CP × QAT · 经过平台 · alpha / alpha-shop / qat · "), "{}", targets[0]);
    let cap = &crate::ops::tools::ARGO_RESTART;
    for (remembered, asked) in [(&targets[0], &targets[1]), (&targets[1], &targets[0])] {
        confirm::forget_all();
        confirm::remember(cap, Some("CP"), Some("QAT"), remembered);
        assert!(!confirm::remembered(cap, Some("CP"), Some("QAT"), asked), "{remembered} covers {asked}");
    }
    confirm::forget_all();
    creds::clear(System::Platform, None, None).unwrap();
}

#[tokio::test]
async fn the_requests_and_the_time_of_a_change_through_the_platform_are_measured() {
    let _store = STORE.lock().await;
    let routes = app_routes(vec![on(RESTART, argo("restart.done.200.json")), on(WRITE, kv("write-create.json")), on(READ, kv("read.json"))]);
    let (places, server) = place(&qat(), Way::Platform, Way::Platform, routes).await;
    let app = at_qat(json!({ "app": APP }));
    let create = at_qat(json!({ "mount": "kv-main", "path": "team/app-config-new", "data": { "API_KEY": "dummy-value-1" }, "cas": 0, "reason": REASON }));
    let read = at_qat(json!({ "mount": "kv-main", "path": "team/app-config-new" }));
    // The page has the app open (its reads kept 5 s), restarts a Deployment, then reads the app again.
    run("argocd_app", app.clone(), &places).await.unwrap();
    let app_reads = server.requests().len();
    run("argocd_restart", restart_args(Some(REASON)), &places).await.unwrap();
    run("argocd_app", app.clone(), &places).await.unwrap();
    let restart_flow = server.requests().len() - app_reads;
    assert_eq!(restart_flow, 1 + app_reads, "the restart, then the app asked again: nothing kept from before it stands in");
    // A new secret, then the page reads it again.
    let before = server.requests().len();
    run("vault_write", create.clone(), &places).await.unwrap();
    run("vault_read", read, &places).await.unwrap();
    let create_flow = server.requests().len() - before;
    assert_eq!(create_flow, 2);
    println!("PERF platform requests: restart one Deployment + the page's re-read = {restart_flow} (1 POST + {app_reads} GETs); create one secret + its re-read = {create_flow}");
    creds::clear(System::Platform, None, None).unwrap();
    // From the press to the answer, on a platform that takes 50 ms to answer.
    let (restart, created) = (argo("restart.done.200.json"), kv("write-create.json"));
    let slow = mock::serve_slow(std::time::Duration::from_millis(50), move |req| if req.path.starts_with(RESTART) { restart.resp() } else { created.resp() }).await;
    let places = place_at(&slow.url, &qat(), Way::Platform, Way::Platform);
    let timed = |name: &'static str, args: Value| {
        let places = &places;
        async move {
            let started = std::time::Instant::now();
            run(name, args, places).await.unwrap();
            started.elapsed().as_millis()
        }
    };
    let (restart_ms, create_ms) = (timed("argocd_restart", restart_args(Some(REASON))).await, timed("vault_write", create).await);
    println!("PERF press to answer at 50 ms latency: restart {restart_ms} ms, create {create_ms} ms");
    assert_eq!(slow.requests().len(), 2);
    creds::clear(System::Platform, None, None).unwrap();
}

#[test]
fn bridge_an_ais_reason_for_the_call_is_what_a_restart_through_the_platform_carries() {
    crate::ai_bridge::tools::tests::isolated_at("ops::platform::route::tests::bridge_an_ais_reason_for_the_call_is_what_a_restart_through_the_platform_carries", || {
        crate::ai_bridge::tools::tests::setup();
        let owner = Arc::new(Yes::default());
        crate::ai_bridge::confirm::set_presenter(Some(owner.clone() as Arc<dyn crate::ai_bridge::confirm::Presenter>));
        let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
        rt.block_on(async {
            let (places, server) = place(&qat(), Way::Direct, Way::Platform, vec![on(RESTART, argo("restart.done.200.json"))]).await;
            crate::ops::set_places_for_tests(Some(Arc::new(places) as Arc<dyn Places>));
            let call = |reason: Option<&str>| {
                let reason = reason.map(str::to_owned);
                async move { crate::ai_bridge::dispatch_traced("bridge-test", "argocd_restart", restart_args(None), reason, None).await.0 }
            };
            // The MCP server takes `reason` out of the arguments as the call's reason: too short, refused before the dialog.
            for reason in [None, Some("abc")] {
                assert_eq!(code_of(call(reason).await), "REASON_REQUIRED", "{reason:?}");
            }
            // Counted whole: the call's reason is not cut before it is counted.
            let e = call(Some(&"原".repeat(600))).await.unwrap_err();
            assert_eq!((e.code.as_str(), e.details.as_deref().unwrap()["length"].clone()), ("REASON_REQUIRED", json!(600)));
            assert!(owner.0.lock().unwrap().is_empty() && server.requests().is_empty());
            assert_eq!(call(Some(REASON)).await.unwrap(), json!({ "done": true }));
            {
                let shown = owner.0.lock().unwrap();
                assert_eq!(shown.len(), 1);
                assert_eq!(shown[0].summary.ai_reason.as_deref(), Some(REASON));
                assert_eq!(shown[0].summary.readable.as_ref().unwrap().reason_title, Some(crate::ai_bridge::readable::t("原因", "Reason")));
            }
            assert_eq!(server.requests()[0].json()["reason"], REASON);
            // 500 characters after spaces: sent and shown as written, nothing cut or added.
            let most = "x".repeat(500);
            call(Some(&format!("     {most}"))).await.unwrap();
            assert_eq!(server.requests()[1].json()["reason"], most);
            assert_eq!(owner.0.lock().unwrap()[1].summary.ai_reason.as_deref(), Some(most.as_str()));
            crate::ops::set_places_for_tests(None);
        });
    });
}

// --- an expired token (PLAN D4, P4) -------------------------------------------------------------------------

/// The refusal of an expired token: its code, words that point to 换令牌, and for an AI what to tell the user.
fn assert_expired(e: &BridgeError, what: &str) {
    assert_eq!((e.code.as_str(), e.retryable), ("PLATFORM_TOKEN_EXPIRED", false), "{what}: {e:?}");
    assert!(e.message_zh.contains("换令牌") && e.message_en.contains("Replace token"), "{what}: {e:?}");
    let fix = e.details.as_deref().unwrap()["fix"].as_str().unwrap().to_owned();
    assert!(fix.contains("tell the user to replace it in Penguin") && fix.contains("换令牌"), "{what}: {fix}");
}

#[tokio::test]
async fn an_expired_token_is_refused_before_any_request_on_every_platform_path_and_no_way_moves() {
    let _store = STORE.lock().await;
    // A stand-in that answers nothing: any request at all would be seen.
    let (places, server) = place(&qat(), Way::Platform, Way::Platform, vec![]).await;
    let now = Utc::now();
    // Its end came a second ago.
    keep_for_tests(&places.conn(), &server.url, TOKEN, now.timestamp_millis(), &me::parse(body(&me_ending(now - Duration::seconds(1)))).unwrap());
    let mut calls = 0;
    // Every operation the platform does, read or change, the way the page calls it.
    for row in capability::TABLE.iter().filter(|row| row.by != capability::By::DirectOnly && row.op != "vault_compare_keys") {
        let mut args = example(row.op);
        match row.of {
            capability::Of::Kinds(kinds) => args["kind"] = json!(kinds[0]),
            capability::Of::New => args["cas"] = json!(0),
            _ => {}
        }
        if matches!(row.by, capability::By::Change(_)) {
            args["reason"] = json!(REASON);
        }
        assert_expired(&run(row.op, args, &places).await.unwrap_err(), row.op);
        calls += 1;
    }
    let compare = json!({ "left": { "site": "CP", "env": "QAT" }, "right": { "site": "CP", "env": "QAT" }, "mount": "kv-main", "path": "team/app-config", "right_path": "team/app-config-new" });
    assert_expired(&run("vault_compare_keys", compare, &places).await.unwrap_err(), "vault_compare_keys");
    // An AI's read, and its change: refused before the owner is asked.
    let gate = Giving { reason: Some(REASON), ..Giving::default() };
    assert_expired(&call_tool("vault_mounts", at_qat(json!({})), &gate, &places).await.unwrap_err(), "an AI's vault_mounts");
    let asked = gate.seen.lock().unwrap().len();
    assert_expired(&call_tool("argocd_restart", restart_args(None), &gate, &places).await.unwrap_err(), "an AI's argocd_restart");
    assert_eq!(gate.seen.lock().unwrap().len(), asked, "the change asks no one");
    calls += 3;
    // What the pages read: the ways (each platform row refused, the place counted as stopped), the card (no /me read),
    // and 测试连接 (no /me sent either).
    let caps = capability::capabilities_at(&places, "CP", "QAT", now).await.unwrap();
    assert_eq!((caps["token"].clone(), caps["stopped"].clone()), (json!("expired"), json!(true)));
    for system in ["vault", "argocd"] {
        for row in caps[system]["rows"].as_array().unwrap().iter().filter(|row| row["platform"] == true) {
            assert_eq!((row["via"].clone(), row["why"]["code"].clone()), (json!("none"), json!("PLATFORM_TOKEN_EXPIRED")), "{row}");
        }
    }
    let card = super::super::state_at(&places, true, now).await.unwrap();
    assert_eq!((card.token, card.me.unwrap().state), (super::super::TokenState::Expired, super::super::TokenState::Expired));
    let checked = crate::ops::commands::check_at(&places, System::Platform, None, None).await;
    assert_eq!((checked.status, checked.error.as_ref().map(|e| e.code.as_str())), ("credentials_rejected", Some("PLATFORM_TOKEN_EXPIRED")));
    calls += 3;
    // The client's one send, asked directly with the expired token: refused there too (reads, /me and a change).
    let t = target(&server.url, Some(now - Duration::seconds(1)));
    assert_expired(&client::me(&t).await.unwrap_err(), "GET /me");
    assert_expired(&client::get(&t, &qat(), &["vault", "mounts"], &[]).await.unwrap_err(), "GET");
    assert_expired(&client::post(&t, &qat(), &["argocd", "restart"], &json!({})).await.unwrap_err(), "POST");
    calls += 3;
    println!("PERF requests sent with an expired token: {} over {calls} platform calls", server.requests().len());
    assert!(server.requests().is_empty(), "{:?}", server.requests().iter().map(|r| r.path.clone()).collect::<Vec<_>>());
    // Penguin moved no way by itself: both systems still go through the platform, to the same 平台环境.
    for kind in [Endpoint::Vault, Endpoint::ArgoCd] {
        assert_eq!(places.route("CP", "QAT", kind).unwrap(), Route::Platform(qat()), "{kind:?}");
    }
    // The AI's view says it in plain words.
    let status = super::super::status_for_ai(&places.conn(), now).unwrap();
    assert_eq!(status["token"], "expired");
    assert!(status["says"].as_str().unwrap().contains("tell the user to replace it in Penguin"), "{status}");
    creds::clear(System::Platform, None, None).unwrap();
}

/// An AI's `vault_read_values` at a place whose Vault goes through the platform (rust-1, security-1, rules-1, ui-1):
/// the popup's first screen says the read goes through the platform and names the 平台环境 (under 环境, both
/// languages), and never that a saved Vault login reads it; a read is not a change, so its card has no 原因.
#[tokio::test]
async fn an_ais_values_read_through_the_platform_says_so_on_the_first_screen() {
    use crate::ai_bridge::readable::{facts, t};
    let _store = STORE.lock().await;
    let (places, _server) = place(&qat(), Way::Platform, Way::Direct, vec![on(READ, kv("read.json"))]).await;
    let gate = Giving::default();
    let got = call_tool("vault_read_values", at_qat(json!({ "mount": "kv-main", "path": "team/app-config", "keys": ["API_KEY"] })), &gate, &places).await.unwrap();
    assert_eq!(got["values"], json!({ "API_KEY": "dummy-value-1" }));
    let summary = gate.seen.lock().unwrap()[0].clone();
    crate::ai_bridge::readable::assert_fixture("vault-read-values-platform", "vault_read_values", &summary);
    assert_eq!(summary.target, "CP × QAT · 经过平台 · alpha / alpha-shop / qat · Vault · kv-main/team/app-config");
    let card = summary.readable.as_ref().unwrap();
    assert_eq!(card.reason_title, None, "a read has no 原因 card");
    let warnings: Vec<(&str, &str)> = card.warnings.iter().map(|w| (w.text.zh.as_str(), w.text.en.as_str())).collect();
    assert!(warnings.contains(&("经过平台读：用平台令牌读平台环境 alpha / alpha-shop / qat；挂载点和路径是 AI 指定的", "Read through the platform with the platform token, at platform environment alpha / alpha-shop / qat; the mount and path are the AI's choice")), "{warnings:?}");
    assert!(warnings.iter().all(|(zh, en)| !zh.contains("保存的 Vault 登录") && !en.contains("Vault login saved")), "{warnings:?}");
    let first = facts("vault_read_values", Some("CP"), Some("QAT"), &summary.cleaned());
    assert_eq!(first.place.sub, Some(t("经过平台 · alpha / alpha-shop / qat", "Through the platform · alpha / alpha-shop / qat")));
    creds::clear(System::Platform, None, None).unwrap();
}

/// rust-2: a values read that can go neither way (the token ended, no direct Vault) is refused before the owner is
/// asked, in that reason's own code; nothing is read.
#[tokio::test]
async fn an_ais_values_read_that_can_go_nowhere_never_asks_the_owner() {
    let _store = STORE.lock().await;
    let (places, server) = place(&qat(), Way::Platform, Way::Direct, vec![on(READ, kv("read.json"))]).await;
    let ended = me::parse(body(&me_ending(Utc::now() - Duration::days(1)))).unwrap();
    keep_for_tests(&places.conn(), &server.url, TOKEN, Utc::now().timestamp_millis(), &ended);
    let gate = Giving::default();
    let e = call_tool("vault_read_values", at_qat(json!({ "mount": "kv-main", "path": "team/app-config", "keys": ["API_KEY"] })), &gate, &places).await.unwrap_err();
    assert_eq!(e.code, "PLATFORM_TOKEN_EXPIRED", "{e:?}");
    assert!(gate.seen.lock().unwrap().is_empty(), "the owner is not asked");
    assert!(server.requests().is_empty(), "nothing read");
    creds::clear(System::Platform, None, None).unwrap();
}

/// security-2 / C2: a values read whose way moved while the owner was asked (经过平台 approved, then 直连; and the
/// other way round) is refused with WAY_CHANGED, and nothing is read either way.
#[tokio::test]
async fn an_ais_values_read_whose_way_changed_after_the_owner_said_yes_reads_nothing() {
    let _store = STORE.lock().await;
    let (mut places, server) = place(&qat(), Way::Platform, Way::Direct, vec![on(READ, kv("read.json"))]).await;
    let direct = mock::serve(|_| Resp::json(200, json!({ "data": { "data": { "API_KEY": "direct-value-0001" }, "metadata": { "version": 1 } } }))).await;
    places.vault = Some(direct.url.clone());
    for (before, after, shown) in [(Way::Platform, Way::Direct, true), (Way::Direct, Way::Platform, false)] {
        set_route(&places.conn(), "CP", "QAT", Some(&qat()), before, Way::Direct).unwrap();
        let conn = Mutex::new(places.conn());
        let gate = Giving { then: Some(Box::new(move || set_route(&conn.lock().unwrap(), "CP", "QAT", Some(&qat()), after, Way::Direct).unwrap())), ..Giving::default() };
        let e = call_tool("vault_read_values", at_qat(json!({ "mount": "kv-main", "path": "team/app-config", "keys": ["API_KEY"] })), &gate, &places).await.unwrap_err();
        assert_eq!((e.code.as_str(), e.retryable), ("WAY_CHANGED", false), "{e:?}");
        assert_eq!(gate.seen.lock().unwrap()[0].target.contains("经过平台"), shown);
    }
    assert!(server.requests().is_empty() && direct.requests().is_empty(), "nothing read either way");
    creds::clear(System::Platform, None, None).unwrap();
}

/// rust-3: an AI's vault_read of a secret the platform masks says so (`masked: true`, key names only), so the AI knows
/// vault_read_values would give no values before the owner is asked; an unmasked one carries no flag.
#[tokio::test]
async fn an_ais_key_names_say_when_the_platform_masks_the_values() {
    let _store = STORE.lock().await;
    let routes = vec![when(READ, &[("path", "team/view-only")], kv("read-masked.json")), on(READ, kv("read.json"))];
    let (places, _server) = place(&qat(), Way::Platform, Way::Direct, routes).await;
    let gate = Giving::default();
    let masked = call_tool("vault_read", at_qat(json!({ "mount": "kv-main", "path": "team/view-only" })), &gate, &places).await.unwrap();
    assert_eq!((masked["masked"].clone(), masked.get("data").is_none()), (json!(true), true), "{masked}");
    let plain = call_tool("vault_read", at_qat(json!({ "mount": "kv-main", "path": "team/app-config" })), &gate, &places).await.unwrap();
    assert!(plain.get("masked").is_none() && plain["keys"].as_array().is_some_and(|k| !k.is_empty()), "{plain}");
    assert!(!masked.to_string().contains("*******"), "never a masked value either");
    creds::clear(System::Platform, None, None).unwrap();
}
