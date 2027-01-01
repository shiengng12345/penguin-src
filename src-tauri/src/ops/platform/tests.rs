use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use chrono::Duration;
use serde_json::json;

use super::fake::{self, fixture, Fixture, TOKEN};
use super::*;
use crate::ops::http::creds::SecretKind;
use crate::ops::http::mock::{self, Resp};
use crate::ops::{argocd, grafana, jenkins, sls, vault};
use crate::sites::Endpoint;

/// The secret store is one per test process: every test here that saves or clears the platform token holds this.
pub(super) static STORE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// A test's own settings database (in memory, alive while `keep` is) with the app's schema, and its platform read
/// the way the app reads it (`target_in`).
pub(super) struct At {
    uri: String,
    _keep: std::sync::Mutex<Connection>,
    /// The direct Vault of every place here (none: no direct connection is saved at any place).
    pub(super) vault: Option<String>,
    /// Each `record` call's address: only a direct call keeps a word for one.
    pub(super) recorded: std::sync::Mutex<Vec<String>>,
    /// Each state the windows were told (`watch`), in order.
    pub(super) told: std::sync::Mutex<Vec<TokenState>>,
}

impl At {
    pub(super) fn new() -> At {
        static N: AtomicUsize = AtomicUsize::new(0);
        let uri = format!("file:platform-test-{}-{}?mode=memory&cache=shared", std::process::id(), N.fetch_add(1, Ordering::SeqCst));
        let keep = Connection::open(&uri).unwrap();
        crate::db::apply_schema(&keep).unwrap();
        At { uri, _keep: std::sync::Mutex::new(keep), vault: None, recorded: Default::default(), told: Default::default() }
    }

    pub(super) fn conn(&self) -> Connection {
        Connection::open(&self.uri).unwrap()
    }

    /// The owner saved `url` and then the token for it.
    pub(super) fn connect(&self, url: &str) {
        crate::sites::set_platform_url(&self.conn(), Some(url)).unwrap();
        creds::set(System::Platform, None, None, None, TOKEN.into(), SecretKind::Password, Some(url)).unwrap();
    }
}

fn unused() -> BridgeError {
    BridgeError::internal("not part of the platform tests")
}

impl Places for At {
    fn vault(&self, _site: &str, _env: &str) -> Result<vault::Target, BridgeError> {
        match &self.vault {
            Some(url) => vault::Target::new(url, Zeroizing::new("direct-token-0000".into())),
            None => Err(crate::ops::http::not_configured("直连", "The direct connection")),
        }
    }
    fn argocd(&self, _site: &str, _env: &str) -> Result<argocd::Target, BridgeError> {
        Err(crate::ops::http::not_configured("直连", "The direct connection"))
    }
    fn jenkins(&self) -> Result<jenkins::Target, BridgeError> {
        Err(unused())
    }
    fn grafana(&self) -> Result<grafana::Target, BridgeError> {
        Err(unused())
    }
    fn sls(&self) -> Result<sls::Target, BridgeError> {
        Err(unused())
    }
    fn platform(&self) -> Result<Target, BridgeError> {
        target_in(&self.conn())
    }
    fn address(&self, _site: &str, _env: &str, kind: Endpoint) -> Option<String> {
        self.vault.clone().filter(|_| kind == Endpoint::Vault)
    }
    fn record(&self, _site: &str, _env: &str, _kind: Endpoint, url: &str, _status: &'static str) {
        self.recorded.lock().unwrap().push(url.to_owned());
    }
    fn db(&self) -> Result<Connection, BridgeError> {
        Ok(self.conn())
    }
    fn route(&self, site: &str, env: &str, kind: Endpoint) -> Result<Route, BridgeError> {
        crate::sites::route(&self.conn(), site, env, kind)
    }
    fn token_told(&self, state: TokenState) {
        self.told.lock().unwrap().push(state);
    }
}

/// A 平台环境 of the fixtures' `/me` (`me-write-token.json` lists alpha / alpha-shop / ext, qat and uat).
pub(super) fn shop(env: &str) -> Link {
    Link { site: "alpha".into(), project: "alpha-shop".into(), env: env.into() }
}

/// The place CP × QAT, with no address of its own.
pub(super) fn cp_qat(places: &At) {
    let mut conn = places.conn();
    crate::sites::upsert_site(&mut conn, "CP", None).unwrap();
    crate::sites::upsert_site_env(&mut conn, &crate::sites::SiteEnvInput { site: "CP".into(), env: "QAT".into(), ..Default::default() }).unwrap();
}

fn at(text: &str) -> DateTime<Utc> {
    DateTime::parse_from_rfc3339(text).unwrap().with_timezone(&Utc)
}

fn me_of(file: &str) -> Me {
    me::parse(serde_json::from_str(&fixture("me", file).body).unwrap()).unwrap()
}

/// `me-write-token.json` with its token ending `expires_at` (the real clock decides 已过期 on the wire).
pub(super) fn me_ending(expires_at: DateTime<Utc>) -> Fixture {
    let mut f = fixture("me", "me-write-token.json");
    let mut body: Value = serde_json::from_str(&f.body).unwrap();
    body["token"]["expires_at"] = json!(expires_at.to_rfc3339_opts(chrono::SecondsFormat::Secs, true));
    f.body = body.to_string();
    f
}

pub(super) fn target(url: &str, expires_at: Option<DateTime<Utc>>) -> Target {
    Target::new(url, Zeroizing::new(TOKEN.into()), expires_at).unwrap()
}

// --- /me ----------------------------------------------------------------------------------------------------

#[test]
fn every_me_fixture_reads_and_keeps_only_what_penguin_knows() {
    let listed = fake::listed("me");
    assert_eq!(listed.len(), 4, "{listed:?}");
    for file in &listed {
        let me = me_of(file);
        assert!(me.expires().is_some(), "{file}");
        assert!(!me.scopes.is_empty(), "{file}");
        // Kept as read: the person (`user`) and keys Penguin does not know are not in it.
        let kept = serde_json::to_string(&me).unwrap();
        for never in ["user", "sam@example.net", "last4", "future_field", "\"ok\""] {
            assert!(!kept.contains(never), "{file} keeps {never}");
        }
        assert_eq!(me::parse(serde_json::from_str(&kept).unwrap()).unwrap(), me, "{file}: a kept answer reads back the same");
    }
    let write = me_of("me-write-token.json");
    assert_eq!((write.token.name.as_str(), write.token.can_write, write.token.all_scopes, write.token.expires_in_days), ("demo-token", true, true, Some(0)));
    assert_eq!(write.token.features, ["argocd", "vault"]);
    assert_eq!(write.scopes.len(), 6);
    assert_eq!((write.scopes[3].site.as_str(), write.scopes[3].project.as_str(), write.scopes[3].env.as_str()), ("alpha", "alpha-shop", "qat"));
    assert_eq!((write.limits.per_minute, write.limits.vault_per_hour), (Some(600), Some(1000)));
    assert_eq!((write.quota.read_per_min_left, write.quota.write_per_min_left, write.quota.vault_per_hour_left), (Some(599), Some(60), Some(1000)));
    assert!(!me_of("me-view-token.json").token.can_write);
    assert_eq!(me_of("me-vault-only-token.json").token.features, ["vault"]);
    let extra = me_of("me-extra-keys.json");
    assert!(!extra.token.all_scopes);
    assert!(extra.scopes[0].features.iter().any(|f| f == "endpoints_read"));
}

#[test]
fn a_me_answer_needs_its_token_and_a_valid_expiry_and_reads_the_rest_loosely() {
    let token = json!({ "name": "t", "expires_at": "2027-01-01T00:00:00Z", "can_write": true, "features": ["vault"] });
    for (broken, what) in [(json!({ "scopes": [] }), "token"), (json!({ "token": { "name": "t" } }), "token"), (json!({ "token": { "expires_at": "next week" } }), "token.expires_at"), (json!([]), "token")] {
        let e = me::parse(broken).unwrap_err();
        assert_eq!(e.code, "BAD_RESPONSE");
        assert!(e.message_en.contains(what), "{}", e.message_en);
    }
    let me = me::parse(json!({
        "token": token,
        "scopes": [{ "site": "alpha", "project": "alpha-shop", "env": "qat", "features": ["vault_read"] }, { "site": "alpha", "project": "alpha-shop" }, "not an object", { "site": "beta", "project": "beta-shop", "env": "ext", "features": "vault_read" }],
        "limits": { "per_minute": "600", "vault_per_hour": 1000 },
        "quota": 7,
    }))
    .unwrap();
    // The entry without env and the string are left out; a features word that is not a list reads as none.
    assert_eq!(me.scopes.iter().map(|s| (s.env.as_str(), s.features.len())).collect::<Vec<_>>(), [("qat", 1), ("ext", 0)]);
    assert_eq!((me.limits.per_minute, me.limits.vault_per_hour), (None, Some(1000)));
    assert_eq!(me.quota, me::Quota::default());
    let loose = me::parse(json!({ "token": { "expires_at": "2027-01-01T08:00:00+08:00", "name": 5, "can_write": "yes", "features": "vault" }, "scopes": {} })).unwrap();
    assert_eq!((loose.token.name.as_str(), loose.token.can_write, loose.token.features.len(), loose.scopes.len()), ("", false, 0, 0));
    assert_eq!(loose.expires(), Some(at("2027-01-01T00:00:00Z")));
}

#[test]
fn expiry_is_valid_beyond_seven_days_expiring_within_and_expired_from_its_second_on() {
    let now = at("2026-12-23T00:00:00Z");
    assert_eq!(me::expiry(now + Duration::days(90), now), (TokenState::Valid, 90, 2160));
    // Days are counted up (a day begun is a day left), so the count and the word agree: 8 is 有效, 7 is 快过期了.
    assert_eq!(me::expiry(now + Duration::days(7) + Duration::seconds(1), now), (TokenState::Valid, 8, 168));
    assert_eq!(me::expiry(now + Duration::days(7), now), (TokenState::Expiring, 7, 168));
    assert_eq!(me::expiry(now + Duration::days(6) + Duration::hours(1), now), (TokenState::Expiring, 7, 145));
    // Hours are whole hours: under one is 0 (the card says 不到 1 小时).
    assert_eq!(me::expiry(now + Duration::minutes(59), now), (TokenState::Expiring, 1, 0));
    assert_eq!(me::expiry(now + Duration::milliseconds(1), now), (TokenState::Expiring, 1, 0));
    assert_eq!(me::expiry(now + Duration::hours(30), now), (TokenState::Expiring, 2, 30));
    assert_eq!(me::expiry(now + Duration::hours(24), now), (TokenState::Expiring, 1, 24));
    assert_eq!(me::expiry(now, now), (TokenState::Expired, 0, 0));
    assert_eq!(me::expiry(now - Duration::days(3), now), (TokenState::Expired, 0, 0));
}

#[test]
fn what_is_shown_of_a_token_changes_a_moment_after_7_days_are_left_after_each_whole_hour_and_at_its_end() {
    let end = at("2026-12-30T00:00:00Z");
    let moment = Duration::milliseconds(1);
    let next = |now| TokenState::next_change(end, now);
    // 有效: a moment after 7 days are left, when it is 快过期了 with 167 whole hours.
    assert_eq!(next(end - Duration::days(30)), Some(end - Duration::days(7) + moment));
    assert_eq!(me::expiry(end, end - Duration::days(7) + moment), (TokenState::Expiring, 7, 167));
    // Running out: a moment after each whole hour left; the days counted up follow them.
    assert_eq!(next(end - Duration::days(7)), Some(end - Duration::hours(168) + moment));
    assert_eq!(next(end - Duration::days(7) + moment), Some(end - Duration::hours(167) + moment));
    assert_eq!(next(end - Duration::hours(48)), Some(end - Duration::hours(48) + moment));
    assert_eq!(me::expiry(end, end - Duration::hours(48)).1, 2);
    assert_eq!(me::expiry(end, end - Duration::hours(48) + moment).1, 2);
    assert_eq!(me::expiry(end, end - Duration::hours(24)).1, 1);
    // In its last hour: its end. Then nothing more.
    assert_eq!(next(end - Duration::minutes(59)), Some(end));
    assert_eq!(next(end), None);
    // Always after now: the watch never wakes for nothing.
    for now in [end - Duration::days(7) - moment, end - Duration::days(7), end - Duration::hours(1), end - moment] {
        assert!(next(now).unwrap() > now, "{now}");
    }
}

#[test]
fn the_card_view_says_what_the_token_may_do_and_where() {
    // Captured just under an hour before it ended: its last day, no whole hour left.
    let write = me_of("me-write-token.json").view(at("2026-12-22T06:05:52Z"));
    assert_eq!((write.token_name.as_str(), write.state, write.days_left, write.hours_left, write.can_write), ("demo-token", TokenState::Expiring, 1, 0, true));
    assert_eq!(write.expires_at, "2026-12-22T07:05:42Z");
    let systems = |v: &MeView| v.systems.iter().map(|s| (s.system, s.can_view, s.can_change)).collect::<Vec<_>>();
    assert_eq!(systems(&write), [("argocd", true, true), ("vault", true, true)]);
    assert_eq!(write.environments.len(), 6);
    assert_eq!(write.environments.iter().filter(|e| !e.usable).map(|e| (e.project.as_str(), e.env.as_str())).collect::<Vec<_>>(), [("alpha-pay", "qat")]);
    assert_eq!(write.environments[5].features, ["vault_read"]);
    assert_eq!((write.quota.reads_per_minute, write.quota.reads_left, write.quota.writes_left, write.quota.vault_reads_per_hour, write.quota.vault_reads_left), (Some(600), Some(599), Some(60), Some(1000), Some(1000)));
    assert_eq!(me_of("me-write-token.json").view(at("2026-12-22T07:05:42Z")).state, TokenState::Expired);

    let view = me_of("me-view-token.json").view(at("2026-12-23T06:05:42Z"));
    assert_eq!((view.state, view.days_left), (TokenState::Valid, 29));
    assert_eq!(systems(&view), [("argocd", true, false), ("vault", true, false)]);
    let vault_only = me_of("me-vault-only-token.json").view(at("2026-12-23T06:05:42Z"));
    assert_eq!(systems(&vault_only), [("argocd", false, false), ("vault", true, true)]);
    // Allowed changes in a 平台环境 do not make a token without Allow changes a writing one.
    let mut no_write = me_of("me-write-token.json");
    no_write.token.can_write = false;
    assert_eq!(systems(&no_write.view(at("2026-12-22T06:05:52Z"))), [("argocd", true, false), ("vault", true, false)]);
    let shape = serde_json::to_value(&write).unwrap();
    for key in ["tokenName", "expiresAt", "daysLeft", "hoursLeft", "state", "canWrite", "allScopes", "features", "systems", "environments", "quota"] {
        assert!(shape.get(key).is_some(), "{key}");
    }
    assert_eq!(shape["systems"][0], json!({ "system": "argocd", "canView": true, "canChange": true }));
    assert_eq!(shape["quota"]["vaultReadsLeft"], 1000);
}

// --- the wire -----------------------------------------------------------------------------------------------

#[tokio::test]
async fn me_goes_out_as_one_get_with_the_token_as_a_bearer_header_only() {
    let server = fake::serve(vec![("/api/v1/me", fixture("me", "me-write-token.json"))]).await;
    let me = client::me(&target(&server.url, None)).await.unwrap();
    assert_eq!(me.token.name, "demo-token");
    let sent = server.requests();
    assert_eq!(sent.len(), 1);
    assert_eq!((sent[0].method.as_str(), sent[0].path.as_str()), ("GET", "/api/v1/me"));
    assert_eq!(sent[0].header("authorization"), Some("Bearer pa_test_0000"));
    assert_eq!(sent[0].header("accept"), Some("application/json"));
    // An address with a path keeps it in front of the API's.
    let prefixed = fake::serve(vec![("/platform/api/v1/me", fixture("me", "me-write-token.json"))]).await;
    client::me(&target(&format!("{}/platform", prefixed.url), None)).await.unwrap();
    // The wrong token gets the platform's 401.
    let wrong = Target::new(&server.url, Zeroizing::new("pa_test_wrong".into()), None).unwrap();
    assert_eq!(client::me(&wrong).await.unwrap_err().code, "PLATFORM_TOKEN_REJECTED");
}

#[tokio::test]
async fn every_error_fixture_maps_to_its_code_and_none_carries_the_token() {
    let expected: &[(&str, &str, bool)] = &[
        ("401-invalid_token.json", "PLATFORM_TOKEN_REJECTED", false),
        ("403-no_access.json", "PLATFORM_NOT_ALLOWED", false),
        ("403-write_not_allowed.json", "PLATFORM_NOT_ALLOWED", false),
        ("403-prod_read_only.json", "PLATFORM_NOT_ALLOWED", false),
        ("403-not_enabled_here.json", "PLATFORM_NOT_ALLOWED", false),
        ("400-scope_required.json", "INTERNAL", false),
        ("400-bad_request-detail.json", "INVALID_ARGS", false),
        ("400-bad_request-kv-engine.json", "INVALID_ARGS", false),
        ("400-bad_request-plain.json", "INVALID_ARGS", false),
        ("400-reason_required.json", "REASON_REQUIRED", false),
        ("400-write-bad_request.json", "INVALID_ARGS", false),
        ("404-not_found.json", "NOT_FOUND", false),
        ("404-unknown-endpoint.html", "PLATFORM_ADDRESS_WRONG", false),
        ("405-method_not_allowed.json", "INTERNAL", false),
        ("409-conflict.json", "CONFLICT", false),
        ("409-version_deleted.json", "NOT_FOUND", false),
        ("409-idempotency_conflict.json", "IDEMPOTENCY_CONFLICT", false),
        ("409-in_progress.json", "BUSY", true),
        ("429-rate_limited.json", "RATE_LIMITED", true),
        ("429-vault_quota_exceeded.json", "RATE_LIMITED", true),
        ("429-write_rate_limited.json", "RATE_LIMITED", true),
        ("502-upstream_error.json", "PLATFORM_UPSTREAM", true),
        ("502-argocd_unavailable.json", "ARGOCD_UNAVAILABLE", true),
        ("503-api_tokens_disabled.json", "PLATFORM_OFF", false),
        ("503-unavailable.json", "PLATFORM_UPSTREAM", true),
    ];
    let failing: Vec<String> = fake::listed("errors").into_iter().filter(|f| fixture("errors", f).status >= 400).collect();
    assert_eq!(failing.len(), expected.len(), "every failing fixture has its expected code: {failing:?}");
    let mut seen = Vec::new();
    for file in &failing {
        let (_, code, retryable) = expected.iter().find(|(f, _, _)| f == file).unwrap_or_else(|| panic!("{file} has no expected code"));
        let server = fake::serve(vec![("/api/v1/me", fixture("errors", file))]).await;
        let e = client::me(&target(&server.url, None)).await.unwrap_err();
        assert_eq!((e.code.as_str(), e.retryable), (*code, *retryable), "{file}: {e:?}");
        assert!(!e.message_zh.is_empty() && !e.message_en.is_empty(), "{file}");
        assert!(e.message_zh.chars().any(|c| ('\u{4e00}'..='\u{9fff}').contains(&c)), "{file}: {}", e.message_zh);
        let all = format!("{e:?}");
        assert!(!all.contains(TOKEN) && !all.contains("Bearer"), "{file}: {all}");
        // Penguin's own sentences pass the scrubber whole: no word of them reads as a credential.
        assert!(!e.message_zh.contains(crate::ai_bridge::redact::REDACTED) && !e.message_en.contains(crate::ai_bridge::redact::REDACTED), "{file}: {e:?}");
        seen.push((file.as_str(), e));
    }
    let details = |file: &str| seen.iter().find(|(f, _)| *f == file).unwrap().1.details.as_deref().cloned().unwrap();
    assert_eq!(details("429-rate_limited.json"), json!({ "limit": "reads", "retryAfterSeconds": 20 }));
    assert_eq!(details("429-write_rate_limited.json"), json!({ "limit": "writes", "retryAfterSeconds": 20 }));
    assert_eq!(details("429-vault_quota_exceeded.json"), json!({ "limit": "vault", "retryAfterSeconds": 1800 }));
    let said = |file: &str| seen.iter().find(|(f, _)| *f == file).unwrap().1.message_en.clone();
    assert!(said("429-vault_quota_exceeded.json").contains("about 30 minutes"), "{}", said("429-vault_quota_exceeded.json"));
    assert!(said("429-rate_limited.json").contains("retry in 20 s"));
    assert!(said("400-bad_request-kv-engine.json").contains("version does not match this KV engine"));
    // 403 is never a dead token, and the tokens-off switch is not this token's expiry.
    for file in ["403-no_access.json", "503-api_tokens_disabled.json"] {
        assert_eq!(crate::ops::http::status_word(&Err(&seen.iter().find(|(f, _)| *f == file).unwrap().1)), "error", "{file}");
    }
    assert_eq!(crate::ops::http::status_word(&Err(&seen[0].1)), "credentials_rejected");
}

#[test]
fn a_status_no_row_names_is_a_server_error_from_500_and_a_plain_failure_below() {
    let now = Utc::now();
    for (status, body, code, retryable) in [
        (500, "", "SERVER_ERROR", true),
        (503, r#"{"error":"x"}"#, "SERVER_ERROR", true),
        (418, r#"{"error":"teapot","detail":"short and stout"}"#, "FAILED", false),
        (422, "", "FAILED", false),
    ] {
        let e = error::status_error(None, now, status, None, body);
        assert_eq!((e.code.as_str(), e.retryable), (code, retryable), "{status}: {e:?}");
        assert!(e.message_zh.contains(&status.to_string()) && e.message_en.contains(&status.to_string()), "{status}: {e:?}");
    }
    assert!(error::status_error(None, now, 418, None, r#"{"error":"teapot","detail":"short and stout"}"#).message_en.ends_with(": short and stout"));
    // A gateway that gave up waiting: what is behind the platform is overloaded or down (an outage sign, `limit`).
    let e = error::status_error(None, now, 504, None, "<html>gateway timeout</html>");
    assert_eq!((e.code.as_str(), e.retryable), ("PLATFORM_UPSTREAM", true), "{e:?}");
    assert!(e.message_zh.contains("超时") && e.message_en.contains("timed out"), "{e:?}");
    // A 429 without Retry-After (or with a date instead of seconds) says to retry later, with no count.
    for retry_after in [None, Some("Wed, 23 Dec 2026 07:28:00 GMT")] {
        let e = error::status_error(None, now, 429, retry_after, r#"{"error":"rate_limited"}"#);
        assert_eq!((e.code.as_str(), e.retryable), ("RATE_LIMITED", true));
        assert_eq!(e.details.as_deref(), Some(&json!({ "limit": "reads", "retryAfterSeconds": null })));
        assert!(e.message_zh.ends_with("稍后再试") && e.message_en.ends_with("retry later"), "{e:?}");
    }
    // The platform's word goes into a wrong-request message cut short, as its detail is.
    let long = error::status_error(None, now, 405, None, &json!({ "error": "x".repeat(500) }).to_string());
    assert_eq!(long.code, "INTERNAL");
    assert!(long.message_en.chars().count() < 200 && long.message_zh.chars().count() < 200, "{long:?}");
}

#[tokio::test]
async fn a_connection_closed_without_an_answer_is_unreachable_and_retryable() {
    let server = mock::serve(|_| Resp::json(0, json!(null))).await;
    let e = client::me(&target(&server.url, None)).await.unwrap_err();
    assert_eq!((e.code.as_str(), e.retryable), ("UNREACHABLE", true), "{e:?}");
    assert!(e.message_zh.contains("没有正常应答") && e.message_en.contains("did not answer properly"), "{e:?}");
    // Sent once: a second try would reach the platform outside the turn its limits gave the first (PLAN D9).
    assert_eq!(server.requests().len(), 1);
}

#[tokio::test]
async fn an_answer_too_large_or_cut_off_is_said_in_the_owners_words() {
    let big = mock::serve(|_| Resp::text(200, &"x".repeat(crate::ops::http::MAX_BODY + 1))).await;
    let cut = {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let _ = socket.read(&mut [0u8; 4096]).await;
                let _ = socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{\"tok").await;
            }
        });
        url
    };
    for (url, code) in [(&big.url, "TOO_LARGE"), (&cut, "BAD_RESPONSE")] {
        let e = client::me(&target(url, None)).await.unwrap_err();
        assert_eq!(e.code, code, "{e:?}");
        // No English word in the Chinese sentence, and the other way round.
        assert!(e.message_zh.contains("平台") && !e.message_zh.chars().any(|c| c.is_ascii_alphabetic()), "{e:?}");
        assert!(e.message_en.contains("platform") && !e.message_en.contains("平台"), "{e:?}");
    }
}

#[tokio::test]
async fn a_success_never_carries_the_token_back_even_when_the_platform_echoes_it() {
    use base64::Engine;
    let encoded = base64::engine::general_purpose::STANDARD.encode(format!("user:{TOKEN}"));
    let server = mock::serve(move |_| Resp::json(200, json!({ "seen": format!("Authorization: Bearer {TOKEN}"), "nested": [{ "token": TOKEN }], "basic": encoded, "ok": true }))).await;
    let answer = client::get(&target(&server.url, None), &shop("qat"), &["vault", "mounts"], &[]).await.unwrap();
    let text = answer.to_string();
    assert!(!text.contains(TOKEN) && !text.contains(&base64::engine::general_purpose::STANDARD.encode(format!("user:{TOKEN}"))), "{text}");
    assert_eq!(answer["ok"], json!(true), "the rest of the answer is kept");
}

#[tokio::test]
async fn a_refused_token_past_its_kept_expiry_is_expired_and_before_it_rejected() {
    let server = fake::serve(vec![]).await;
    let wrong = |expires_at| Target::new(&server.url, Zeroizing::new("pa_test_revoked".into()), expires_at).unwrap();
    let now = Utc::now();
    let e = client::me(&wrong(Some(now - Duration::minutes(1)))).await.unwrap_err();
    assert_eq!((e.code.as_str(), e.retryable), ("PLATFORM_TOKEN_EXPIRED", false));
    assert!(e.message_zh.contains("换令牌") && e.message_en.contains("Settings › Connections and credentials › Platform"));
    assert_eq!(client::me(&wrong(Some(now + Duration::days(3)))).await.unwrap_err().code, "PLATFORM_TOKEN_REJECTED");
    assert_eq!(client::me(&wrong(None)).await.unwrap_err().code, "PLATFORM_TOKEN_REJECTED");
    assert_eq!(crate::ops::http::status_word(&Err(&e)), "credentials_rejected");
}

#[tokio::test]
async fn the_token_never_reaches_an_error_even_when_the_platform_echoes_it() {
    let echo = format!("Authorization: Bearer {TOKEN}, token {TOKEN} and another pa_live_9f8e7d6c5b4a");
    let server = mock::serve(move |_| Resp::json(400, json!({ "error": "bad_request", "detail": echo, "ok": false }))).await;
    let e = client::me(&target(&server.url, None)).await.unwrap_err();
    let all = format!("{e:?}");
    for never in [TOKEN, "pa_live_9f8e7d6c5b4a"] {
        assert!(!all.contains(never), "{all}");
    }
    assert_eq!(e.code, "INVALID_ARGS");
}

#[tokio::test]
async fn a_redirect_is_not_followed_and_a_non_json_success_is_a_bad_answer() {
    let server = mock::serve(|req| if req.path.ends_with("/me") { Resp::text(302, "").with("Location", "http://elsewhere.example.net/login") } else { Resp::text(200, "") }).await;
    let e = client::me(&target(&server.url, None)).await.unwrap_err();
    assert_eq!(e.code, "PLATFORM_ADDRESS_WRONG");
    assert_eq!(server.requests().len(), 1, "the token never follows a redirect");
    let html = mock::serve(|_| Resp::text(200, "<html>login</html>")).await;
    assert_eq!(client::me(&target(&html.url, None)).await.unwrap_err().code, "BAD_RESPONSE");
}

#[tokio::test]
async fn an_address_nobody_answers_is_unreachable_and_an_untrusted_certificate_is_said_plainly() {
    let closed = {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port())
    };
    let e = client::me(&target(&closed, None)).await.unwrap_err();
    assert_eq!((e.code.as_str(), e.retryable), ("UNREACHABLE", true));
    assert!(e.message_zh.contains("连不上平台") && e.message_en.contains("Cannot reach the platform"), "{e:?}");
    let (url, _) = crate::ops::grafana::tests::tls_grafana(false);
    let e = client::me(&target(&url, None)).await.unwrap_err();
    assert_eq!((e.code.as_str(), e.retryable), ("CERTIFICATE_UNTRUSTED", false), "{e:?}");
    assert!(e.message_zh.contains("证书不受信任"));
}

// --- stored: address, token, kept /me -----------------------------------------------------------------------

#[tokio::test]
async fn the_token_goes_only_to_the_address_it_was_entered_for() {
    let _store = STORE.lock().await;
    let places = At::new();
    let conn = places.conn();
    assert_eq!(target_in(&conn).err().unwrap().code, "NOT_CONFIGURED");
    crate::sites::set_platform_url(&conn, Some("https://platform.example.net")).unwrap();
    creds::clear(System::Platform, None, None).unwrap();
    let missing = target_in(&conn).err().unwrap();
    assert_eq!(missing.code, "NO_CREDENTIALS");
    assert!(missing.message_zh.contains("平台令牌") && missing.message_en.contains("platform token"), "{missing:?}");
    places.connect("https://platform.example.net");
    assert_eq!(target_in(&conn).unwrap().base.as_str(), "https://platform.example.net/");
    // The address moved without the owner saving the token for it (another port, another host): not sent there.
    for elsewhere in ["https://platform.example.net:8443", "http://platform.example.net", "https://other.example.net"] {
        crate::sites::set_platform_url(&conn, Some(elsewhere)).unwrap();
        let moved = target_in(&conn).err().unwrap();
        assert_eq!(moved.code, "CREDENTIAL_ADDRESS_CHANGED", "{elsewhere}");
        assert!(moved.message_zh.contains("平台令牌") && !moved.message_zh.contains(TOKEN), "{moved:?}");
    }
    // The owner saves it (`platform_url_set` rebinds): it follows.
    creds::rebind(System::Platform, None, None, Some("https://other.example.net")).unwrap();
    assert!(target_in(&conn).is_ok());
    // A path on the same host is the same origin.
    crate::sites::set_platform_url(&conn, Some("https://other.example.net/platform")).unwrap();
    assert!(target_in(&conn).is_ok());
    creds::clear(System::Platform, None, None).unwrap();
}

#[tokio::test]
async fn the_same_address_saved_again_keeps_what_me_said_and_a_new_one_forgets_it() {
    let _store = STORE.lock().await;
    let places = At::new();
    let conn = places.conn();
    let address = "https://platform.example.net";
    places.connect(address);
    let now = at("2026-12-23T00:00:00Z");
    // The token's end has come: 已过期, and nothing would be sent to learn it.
    keep_for_tests(&conn, address, TOKEN, 1_000, &me_of("me-write-token.json"));
    remember(&conn, key_of(address, TOKEN), 2_000, Err(&error::token_expired())).unwrap();
    assert_eq!(set_address(&conn, Some("https://platform.example.net/api/v1")).unwrap().as_deref(), Some(address));
    assert_eq!(state_at(&places, false, now).await.unwrap().token, TokenState::Expired, "the same address: still 已过期, not unread");
    // A failure this save may have mended (the token entered for another address) goes; the /me stays.
    remember(&conn, key_of(address, TOKEN), 3_000, Err(&BridgeError::new("CREDENTIAL_ADDRESS_CHANGED", "地址变了", "The address changed", false))).unwrap();
    set_address(&conn, Some(address)).unwrap();
    let card = state_at(&places, false, now).await.unwrap();
    assert_eq!((card.token, card.error, card.checked_at), (TokenState::Expired, None, Some(1_000)));
    // A refusal by the platform stays too.
    remember(&conn, key_of(address, TOKEN), 4_000, Err(&error::token_rejected())).unwrap();
    set_address(&conn, Some(address)).unwrap();
    assert_eq!(last_failure(&conn, Some(address), Some(TOKEN)).map(|(_, e)| e.code).as_deref(), Some("PLATFORM_TOKEN_REJECTED"));
    // Another address: what /me said was about the old one, and so is the token's binding.
    assert_eq!(set_address(&conn, Some("https://other.example.net")).unwrap().as_deref(), Some("https://other.example.net"));
    assert!(crate::sites::kv_text(&conn, ME_KEY).is_none());
    assert!(target_in(&conn).is_ok(), "the token follows the address the owner saved");
    creds::clear(System::Platform, None, None).unwrap();
}

#[test]
fn a_pasted_api_address_is_saved_as_the_platforms_own() {
    let places = At::new();
    let conn = places.conn();
    // `/api/v1` is cut from the path only: in `https://api/v1` the host is `api` and `/v1` its path.
    for (typed, saved) in [("https://platform.example.net/api/v1/", Some("https://platform.example.net")), ("http://platform.example.net/tools/api/v1", Some("http://platform.example.net/tools")), ("https://platform.example.net/", Some("https://platform.example.net")), ("https://api/v1", Some("https://api/v1")), ("https://api/api/v1", Some("https://api")), ("  ", None)] {
        assert_eq!(crate::sites::set_platform_url(&conn, Some(typed)).unwrap().as_deref(), saved, "{typed}");
        assert_eq!(crate::sites::platform_url(&conn).as_deref(), saved);
    }
    for bad in ["ftp://platform.example.net", "https://user:pw@platform.example.net", "https://platform.example.net/?a=1"] {
        assert!(crate::sites::set_platform_url(&conn, Some(bad)).is_err(), "{bad}");
    }
}

#[test]
fn a_kept_me_is_for_its_address_and_token_only_and_never_holds_the_token() {
    let places = At::new();
    let conn = places.conn();
    let me = me_of("me-extra-keys.json");
    remember(&conn, key_of("https://platform.example.net", TOKEN), 1_000, Ok(&me)).unwrap();
    assert_eq!(remembered(&conn, "https://platform.example.net", TOKEN), Some((1_000, me)));
    assert_eq!(remembered(&conn, "https://platform.example.net", "pa_test_other"), None);
    assert_eq!(remembered(&conn, "https://other.example.net", TOKEN), None);
    let raw = crate::sites::kv_text(&conn, ME_KEY).unwrap();
    for never in [TOKEN, "sam@example.net", "last4"] {
        assert!(!raw.contains(never), "{raw}");
    }
    forget(&conn).unwrap();
    assert_eq!(remembered(&conn, "https://platform.example.net", TOKEN), None);
}

#[tokio::test]
async fn testing_the_connection_reads_me_and_keeps_it_for_the_card() {
    let _store = STORE.lock().await;
    let places = At::new();
    let server = fake::serve(vec![("/api/v1/me", me_ending(Utc::now() + Duration::days(30)))]).await;
    places.connect(&server.url);
    let checked = crate::ops::commands::check_at(&places, System::Platform, None, None).await;
    assert_eq!((checked.status, checked.error.as_ref().map(|e| e.code.as_str())), ("ok", None));
    let (_, kept) = remembered(&places.conn(), &server.url, TOKEN).unwrap();
    assert_eq!(kept.token.name, "demo-token");
    // Kept, the expiry now tells 已过期 from 被拒 for every call with this token.
    assert!(places.platform().unwrap().expires_at.is_some());

    let refused = fake::serve(vec![]).await;
    places.connect(&refused.url);
    creds::set(System::Platform, None, None, None, "pa_test_revoked".into(), SecretKind::Token, Some(&refused.url)).unwrap();
    let checked = crate::ops::commands::check_at(&places, System::Platform, None, None).await;
    assert_eq!((checked.status, checked.error.as_ref().map(|e| e.code.as_str())), ("credentials_rejected", Some("PLATFORM_TOKEN_REJECTED")));
    assert!(!serde_json::to_string(&checked).unwrap().contains("pa_test_revoked"));
    creds::clear(System::Platform, None, None).unwrap();
    let checked = crate::ops::commands::check_at(&places, System::Platform, None, None).await;
    assert_eq!(checked.status, "no_credentials");
    assert_eq!(crate::ops::commands::check_at(&At::new(), System::Platform, None, None).await.status, "not_configured");
}

#[tokio::test]
async fn the_card_refreshes_a_me_older_than_ten_minutes_only_when_asked() {
    let _store = STORE.lock().await;
    let places = At::new();
    creds::clear(System::Platform, None, None).unwrap();
    assert_eq!(state_at(&places, true, Utc::now()).await.unwrap(), State { address: None, token_saved: false, token: TokenState::None, routed: false, me: None, checked_at: None, error: None, status: None });

    let server = fake::serve(vec![("/api/v1/me", me_ending(Utc::now() + Duration::days(30)))]).await;
    places.connect(&server.url);
    let now = Utc::now();
    let unasked = state_at(&places, false, now).await.unwrap();
    assert_eq!((unasked.address.as_deref(), unasked.token_saved, unasked.me.is_none()), (Some(server.url.as_str()), true, true));
    assert!(server.requests().is_empty(), "no refresh unless asked");
    let first = state_at(&places, true, now).await.unwrap();
    assert_eq!((first.checked_at, first.error.as_ref()), (Some(now.timestamp_millis()), None));
    assert_eq!(first.status, Some(crate::sites::EndpointStatus { status: "ok".into(), checked_at: now.timestamp_millis() }));
    let me = first.me.unwrap();
    // Just under 30 days left: day 30 has begun.
    assert_eq!((me.state, me.days_left), (TokenState::Valid, 30));
    assert_eq!(server.requests().len(), 1);
    assert_eq!(state_at(&places, true, now + Duration::minutes(9)).await.unwrap().checked_at, Some(now.timestamp_millis()));
    assert_eq!(server.requests().len(), 1, "fresh: not read again");
    let later = now + Duration::minutes(10);
    assert_eq!(state_at(&places, true, later).await.unwrap().checked_at, Some(later.timestamp_millis()));
    assert_eq!(server.requests().len(), 2);
    // Days left are counted by the clock, from the kept answer.
    assert_eq!(state_at(&places, false, now + Duration::days(25)).await.unwrap().me.unwrap().state, TokenState::Expiring);
    assert!(!format!("{:?}", state_at(&places, false, now).await.unwrap()).contains(TOKEN));
    creds::clear(System::Platform, None, None).unwrap();
}

#[tokio::test]
async fn a_failed_refresh_says_why_and_keeps_showing_the_last_good_me() {
    let _store = STORE.lock().await;
    let places = At::new();
    let answers = Arc::new(AtomicUsize::new(0));
    let (good, off) = (me_ending(Utc::now() + Duration::days(30)), fixture("errors", "503-api_tokens_disabled.json"));
    let count = Arc::clone(&answers);
    let server = mock::serve(move |_| {
        let f = if count.fetch_add(1, Ordering::SeqCst) == 0 { &good } else { &off };
        Resp { status: f.status, headers: f.headers.clone(), body: f.body.clone(), hold: None }
    })
    .await;
    places.connect(&server.url);
    let now = Utc::now();
    state_at(&places, true, now).await.unwrap();
    let failed = state_at(&places, true, now + Duration::minutes(11)).await.unwrap();
    assert_eq!(failed.error.map(|e| e.code), Some("PLATFORM_OFF".into()));
    assert_eq!(failed.checked_at, Some(now.timestamp_millis()));
    assert!(failed.me.is_some());
    // The address moved and the token was not saved for it: said, and no call made.
    crate::sites::set_platform_url(&places.conn(), Some("https://platform.example.net")).unwrap();
    let moved = state_at(&places, true, now + Duration::minutes(30)).await.unwrap();
    assert_eq!((moved.error.map(|e| e.code), moved.me), (Some("CREDENTIAL_ADDRESS_CHANGED".into()), None));
    assert_eq!(server.requests().len(), 2);
    creds::clear(System::Platform, None, None).unwrap();
}

/// A platform whose next answer the test sets.
async fn answering(first: Fixture) -> (mock::Mock, Arc<std::sync::Mutex<Fixture>>) {
    let next = Arc::new(std::sync::Mutex::new(first));
    let answer = Arc::clone(&next);
    let server = mock::serve(move |_| {
        let f = answer.lock().unwrap().clone();
        Resp { status: f.status, headers: f.headers, body: f.body, hold: None }
    })
    .await;
    (server, next)
}

#[tokio::test]
async fn why_a_read_failed_stays_on_the_card_until_a_read_succeeds_or_the_token_changes() {
    let _store = STORE.lock().await;
    let places = At::new();
    let good = me_ending(Utc::now() + Duration::days(30));
    let (server, next) = answering(good.clone()).await;
    places.connect(&server.url);
    let now = Utc::now();
    assert_eq!(state_at(&places, true, now).await.unwrap().error, None);
    // Revoked on the platform before its end: the card opened later says so, and keeps saying it on every cheap read.
    *next.lock().unwrap() = fixture("errors", "401-invalid_token.json");
    let refused = state_at(&places, true, now + Duration::minutes(11)).await.unwrap();
    assert_eq!(refused.error.as_ref().map(|e| e.code.as_str()), Some("PLATFORM_TOKEN_REJECTED"));
    // In the panel's own word, timed when it failed: 凭据被拒 (not a blanket 检查出错).
    let rejected = Some(crate::sites::EndpointStatus { status: "credentials_rejected".into(), checked_at: (now + Duration::minutes(11)).timestamp_millis() });
    assert_eq!(refused.status, rejected);
    for later in [12, 13] {
        let again = state_at(&places, false, now + Duration::minutes(later)).await.unwrap();
        assert_eq!((&again.error, &again.status), (&refused.error, &rejected), "read {later}: the reason is kept");
        assert_eq!(again.checked_at, Some(now.timestamp_millis()), "and the last good /me with it");
        assert!(again.me.is_some());
    }
    assert_eq!(server.requests().len(), 2);
    // 测试连接 that passes clears it; one that fails says why, and that is kept too.
    *next.lock().unwrap() = good;
    assert_eq!(crate::ops::commands::check_at(&places, System::Platform, None, None).await.status, "ok");
    let passed = state_at(&places, false, Utc::now()).await.unwrap();
    assert_eq!((passed.error, passed.status.map(|s| s.status)), (None, Some("ok".into())));
    *next.lock().unwrap() = fixture("errors", "503-api_tokens_disabled.json");
    assert_eq!(crate::ops::commands::check_at(&places, System::Platform, None, None).await.error.map(|e| e.code), Some("PLATFORM_OFF".into()));
    assert_eq!(state_at(&places, false, Utc::now()).await.unwrap().error.map(|e| e.code), Some("PLATFORM_OFF".into()));
    // A new token: nothing said about the old one is shown for it.
    creds::set(System::Platform, None, None, None, "pa_test_0003".into(), SecretKind::Token, Some(&server.url)).unwrap();
    let fresh = state_at(&places, false, Utc::now()).await.unwrap();
    assert_eq!((fresh.error, fresh.me, fresh.status), (None, None, None));
    // The token was entered for another address: nothing goes out, and that is said on every read too.
    crate::sites::set_platform_url(&places.conn(), Some("https://platform.example.net")).unwrap();
    state_at(&places, true, Utc::now()).await.unwrap();
    let moved = state_at(&places, false, Utc::now()).await.unwrap();
    assert_eq!(moved.error.map(|e| e.code), Some("CREDENTIAL_ADDRESS_CHANGED".into()));
    assert_eq!(moved.status.map(|s| s.status), Some("error".into()));
    creds::clear(System::Platform, None, None).unwrap();
}

#[tokio::test]
async fn a_refresh_that_waited_for_another_does_not_read_me_again() {
    let _store = STORE.lock().await;
    let places = At::new();
    let hold = mock::Hold::default();
    let (good, held) = (me_ending(Utc::now() + Duration::days(30)), hold.clone());
    let server = mock::serve(move |_| Resp { status: good.status, headers: good.headers.clone(), body: good.body.clone(), hold: Some(held.clone()) }).await;
    places.connect(&server.url);
    let now = Utc::now();
    // Two windows open the card at once: the second waits for the first's read, then finds it fresh.
    let (first, second, ()) = tokio::join!(state_at(&places, true, now), state_at(&places, true, now), async {
        while server.requests().is_empty() {
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        hold.release();
    });
    let (first, second) = (first.unwrap(), second.unwrap());
    assert_eq!(server.requests().len(), 1);
    assert_eq!((first.checked_at, second.checked_at), (Some(now.timestamp_millis()), Some(now.timestamp_millis())));
    assert!(first.error.is_none() && second.error.is_none() && second.me.is_some());
    creds::clear(System::Platform, None, None).unwrap();
}

#[tokio::test]
async fn a_late_answer_for_a_replaced_token_never_overwrites_what_the_new_one_read() {
    let _store = STORE.lock().await;
    let places = At::new();
    let hold = mock::Hold::default();
    let (good, held) = (me_ending(Utc::now() + Duration::days(30)), hold.clone());
    let server = mock::serve(move |req| {
        let slow = req.header("authorization") == Some(&format!("Bearer {TOKEN}"));
        Resp { status: good.status, headers: good.headers.clone(), body: good.body.clone(), hold: slow.then(|| held.clone()) }
    })
    .await;
    places.connect(&server.url);
    // 测试连接 with the old token is slow; meanwhile the owner saves a new one and tests it.
    let (old, ()) = tokio::join!(crate::ops::commands::check_at(&places, System::Platform, None, None), async {
        while server.requests().is_empty() {
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        creds::set(System::Platform, None, None, None, "pa_test_0002".into(), SecretKind::Token, Some(&server.url)).unwrap();
        assert_eq!(crate::ops::commands::check_at(&places, System::Platform, None, None).await.status, "ok");
        hold.release();
    });
    assert_eq!(old.status, "ok");
    assert!(remembered(&places.conn(), &server.url, "pa_test_0002").is_some(), "the new token's /me is still the one kept");
    assert_eq!(server.requests().len(), 2);
    creds::clear(System::Platform, None, None).unwrap();
}

#[tokio::test]
async fn saving_or_clearing_the_token_or_the_address_through_their_commands_drops_the_kept_me_and_every_remembered_approval() {
    use crate::ai_bridge::confirm;
    let _store = STORE.lock().await;
    // The commands use the app's own database (in tests, the process's temporary home).
    let conn = crate::db::open_product_db_shared().unwrap();
    let address = "https://platform.example.net";
    crate::sites::set_platform_url(&conn, Some(address)).unwrap();
    creds::set(System::Platform, None, None, None, TOKEN.into(), SecretKind::Token, Some(address)).unwrap();
    // An approval remembered for an hour was given under the old token, which may have done less.
    let cap = &crate::ops::tools::ARGO_RESTART;
    let target = "CP × QAT · 经过平台 · alpha / alpha-shop / qat · Argo CD · alpha-shop-api · Deployment shop-api";
    let remembered = || confirm::remembered(cap, Some("CP"), Some("QAT"), target);
    keep_for_tests(&conn, address, TOKEN, 1_000, &me_of("me-view-token.json"));
    confirm::remember(cap, Some("CP"), Some("QAT"), target);
    // (In tests `ops::current_address` reads no database: the form saw no address.)
    crate::ops::commands::ops_credential_set(System::Platform, None, None, None, "pa_test_0004".into(), None, None).unwrap();
    assert_eq!(crate::sites::kv_text(&conn, ME_KEY), None, "saved: what the old token read is gone");
    assert!(!remembered(), "saved: what was approved under the old token is asked again");
    keep_for_tests(&conn, address, "pa_test_0004", 2_000, &me_of("me-view-token.json"));
    confirm::remember(cap, Some("CP"), Some("QAT"), target);
    crate::sites::commands::platform_url_set(Some("https://platform-2.example.net".into())).await.unwrap();
    assert_eq!(crate::sites::kv_text(&conn, ME_KEY), None, "another address: gone too");
    assert!(!remembered(), "another address: asked again");
    keep_for_tests(&conn, address, "pa_test_0004", 3_000, &me_of("me-view-token.json"));
    confirm::remember(cap, Some("CP"), Some("QAT"), target);
    crate::ops::commands::ops_credential_clear(System::Platform, None, None).unwrap();
    assert_eq!(crate::sites::kv_text(&conn, ME_KEY), None, "cleared: gone too");
    assert!(!remembered(), "cleared: asked again");
    crate::sites::set_platform_url(&conn, None).unwrap();
}

#[tokio::test]
async fn the_ai_reads_the_host_and_the_kept_me_never_the_address_or_the_token() {
    let _store = STORE.lock().await;
    let places = At::new();
    creds::clear(System::Platform, None, None).unwrap();
    let now = Utc::now();
    let says = error::token_said(TokenState::None, None);
    assert_eq!(status_for_ai(&places.conn(), now).unwrap(), json!({ "addressSet": false, "host": null, "tokenSaved": false, "token": "none", "says": says, "checkedAt": null, "me": null }));
    let server = fake::serve(vec![("/api/v1/me", me_ending(now + Duration::days(30)))]).await;
    places.connect(&server.url);
    let before = status_for_ai(&places.conn(), now).unwrap();
    assert_eq!((before["addressSet"].clone(), before["host"].clone(), before["tokenSaved"].clone(), before["me"].clone()), (json!(true), json!("127.0.0.1"), json!(true), Value::Null));
    state_at(&places, true, now).await.unwrap();
    let answer = status_for_ai(&places.conn(), now).unwrap();
    let keys: Vec<&String> = answer.as_object().unwrap().keys().collect();
    assert_eq!(keys, ["addressSet", "checkedAt", "host", "me", "says", "token", "tokenSaved"]);
    assert_eq!(answer["token"], "valid");
    assert_eq!(answer["me"]["tokenName"], "demo-token");
    assert_eq!(answer["checkedAt"], now.timestamp_millis());
    let text = answer.to_string();
    assert!(!text.contains(TOKEN) && !text.contains(&server.url), "{text}");
    assert_eq!(server.requests().len(), 1, "the AI's read made no call");
    creds::clear(System::Platform, None, None).unwrap();
}

#[tokio::test]
async fn the_owners_platform_commands_refuse_inside_an_ai_call() {
    use crate::ai_bridge::{CallContext, CALL};
    let ctx = Arc::new(CallContext { client: "c".into(), tool: "x", reason: None, authorized: Default::default(), audit_id: Default::default(), granted: Default::default(), dialogs: Default::default(), committing: Default::default(), import_held: Default::default() });
    let refused = CALL
        .scope(ctx, async {
            let owner = "Only the owner can do this, in Settings".to_string();
            assert_eq!(crate::sites::commands::platform_url_get().await.unwrap_err(), owner);
            assert_eq!(crate::sites::commands::platform_url_set(Some("https://platform.example.net".into())).await.unwrap_err(), owner);
            assert_eq!(crate::ops::commands::ops_credential_status(System::Platform, None, None).unwrap_err(), owner);
            assert_eq!(crate::ops::commands::ops_credential_clear(System::Platform, None, None).unwrap_err(), owner);
            [
                platform_state(Some(true)).await.unwrap_err().code,
                crate::ops::commands::ops_credential_set(System::Platform, None, None, None, TOKEN.into(), None, None).unwrap_err().code,
            ]
        })
        .await;
    assert_eq!(refused, ["OWNER_ONLY", "OWNER_ONLY"]);
}

#[tokio::test]
async fn the_platform_token_is_one_for_all_under_its_own_account() {
    let _store = STORE.lock().await;
    // A site and environment sent with it are not part of where it is kept: never under a place's Argo CD account.
    creds::set(System::Platform, Some("alpha"), Some("qat"), None, TOKEN.into(), SecretKind::Password, Some("https://platform.example.net")).unwrap();
    let status = creds::status(System::Platform, None, None).unwrap();
    assert_eq!((status.set, status.username, status.kind, status.secret.as_deref()), (true, None, Some(SecretKind::Token), Some(TOKEN)));
    assert!(creds::get(System::Argocd, Some("alpha"), Some("qat")).unwrap().is_none());
    assert!(!System::Platform.per_place());
    assert_eq!(serde_json::to_value(System::Platform).unwrap(), json!("platform"));
    creds::clear(System::Platform, None, None).unwrap();
    assert!(!creds::status(System::Platform, None, None).unwrap().set);
}

#[tokio::test]
async fn behind_a_closed_app_gate_a_call_that_got_no_answer_says_the_gate_not_the_network() {
    let gone = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", gone.local_addr().unwrap());
    drop(gone);
    assert_eq!(client::me(&target(&url, None)).await.unwrap_err().code, "UNREACHABLE");
    crate::terms::force_for_tests(Some(false));
    let (closed, gate) = (client::me(&target(&url, None)).await.unwrap_err(), BridgeError::gate_blocked());
    crate::terms::force_for_tests(Some(true));
    assert_eq!(closed.code, "TERMS_REQUIRED");
    assert_eq!(closed, gate);
}

#[tokio::test]
async fn the_card_opened_behind_a_closed_app_gate_reads_nothing() {
    let _store = STORE.lock().await;
    let places = At::new();
    let server = fake::serve(vec![("/api/v1/me", me_ending(Utc::now() + Duration::days(30)))]).await;
    places.connect(&server.url);
    let now = Utc::now();
    crate::terms::force_for_tests(Some(false));
    let closed = state_opened(&places, true, now).await;
    crate::terms::force_for_tests(Some(true));
    let closed = closed.unwrap();
    assert_eq!((closed.token_saved, closed.me.is_none()), (true, true), "what is kept, nothing read");
    assert!(server.requests().is_empty());
    assert!(state_opened(&places, true, now).await.unwrap().me.is_some(), "open: read");
    assert_eq!(server.requests().len(), 1);
    creds::clear(System::Platform, None, None).unwrap();
}

#[tokio::test]
async fn opening_a_page_reads_me_again_once_a_kept_failure_is_a_minute_old() {
    let _store = STORE.lock().await;
    let places = At::new();
    let good = me_ending(Utc::now() + Duration::days(30));
    let (server, next) = answering(good.clone()).await;
    places.connect(&server.url);
    let now = Utc::now();
    state_at(&places, true, now).await.unwrap();
    *next.lock().unwrap() = fixture("errors", "503-api_tokens_disabled.json");
    refresh(&places, now + Duration::minutes(1)).await.unwrap_err();
    assert_eq!(server.requests().len(), 2);
    // A failure under a minute old stands (the /me is fresh as well).
    let young = state_at(&places, true, now + Duration::seconds(119)).await.unwrap();
    assert_eq!((young.error.map(|e| e.code), server.requests().len()), (Some("PLATFORM_OFF".into()), 2));
    // A minute old: read again, though the /me is only two minutes old; it still fails, and that is the new failure.
    let again = state_at(&places, true, now + Duration::minutes(2)).await.unwrap();
    assert_eq!(server.requests().len(), 3);
    assert_eq!(again.status.map(|s| s.checked_at), Some((now + Duration::minutes(2)).timestamp_millis()));
    *next.lock().unwrap() = good;
    state_at(&places, true, now + Duration::seconds(150)).await.unwrap();
    assert_eq!(server.requests().len(), 3, "that one is 30 s old");
    let passed = state_at(&places, true, now + Duration::minutes(3)).await.unwrap();
    assert_eq!((passed.error, passed.checked_at, server.requests().len()), (None, Some((now + Duration::minutes(3)).timestamp_millis()), 4));
    state_at(&places, true, now + Duration::minutes(4)).await.unwrap();
    assert_eq!(server.requests().len(), 4, "no failure kept, a fresh /me: nothing to read");
    creds::clear(System::Platform, None, None).unwrap();
}

#[tokio::test]
async fn what_the_token_may_do_is_the_kept_me_unless_the_platform_refused_the_token() {
    let _store = STORE.lock().await;
    let places = At::new();
    creds::clear(System::Platform, None, None).unwrap();
    // Before `me-write-token.json`'s end.
    let now = at("2026-12-22T06:05:52Z");
    let standing = |places: &At| standing(places, now);
    assert_eq!(standing(&places).unwrap_err().code, "NOT_CONFIGURED");
    let address = "https://platform.example.net";
    places.connect(address);
    let unread = standing(&places).unwrap_err();
    assert_eq!((unread.code.as_str(), unread.retryable), ("PLATFORM_UNREAD", true));
    assert!(unread.message_zh.contains("测试连接") && unread.message_en.contains("Test connection"), "{unread:?}");
    let conn = places.conn();
    let me = me_of("me-write-token.json");
    keep_for_tests(&conn, address, TOKEN, 1_000, &me);
    assert_eq!(standing(&places).unwrap(), me);
    // The network or the platform failed: the last good /me stands.
    let unreachable = BridgeError::new("UNREACHABLE", "连不上平台", "Cannot reach the platform", true);
    remember(&conn, key_of(address, TOKEN), 2_000, Err(&unreachable)).unwrap();
    assert_eq!(standing(&places).unwrap(), me);
    // Its end came: 已过期, from its second on, whatever /me said, in the words that point to 换令牌.
    let ended = super::standing(&places, at("2026-12-22T07:05:42Z")).unwrap_err();
    assert_eq!((ended.code.as_str(), ended.retryable), ("PLATFORM_TOKEN_EXPIRED", false));
    assert_eq!(super::standing(&places, at("2026-12-22T07:05:41Z")).unwrap(), me);
    // The platform refused the token: that, whatever /me said, and whatever failed after it (the network, every token
    // switched off, Penguin's own clock saying its end had come) until a /me reads well again.
    remember(&conn, key_of(address, TOKEN), 3_000, Err(&error::token_rejected())).unwrap();
    let off = BridgeError::new("PLATFORM_OFF", "平台关掉了令牌", "Tokens are off", false);
    for later in [unreachable.clone(), off, error::token_expired()] {
        remember(&conn, key_of(address, TOKEN), 3_500, Err(&later)).unwrap();
        assert_eq!(standing(&places).unwrap_err().code, "PLATFORM_TOKEN_REJECTED", "{later:?}");
    }
    keep_for_tests(&conn, address, TOKEN, 3_600, &me);
    assert_eq!(standing(&places).unwrap(), me);
    // Penguin's own refusal of an ended token, kept, and its clock set back since: the clock now decides.
    remember(&conn, key_of(address, TOKEN), 3_700, Err(&error::token_expired())).unwrap();
    assert_eq!(standing(&places).unwrap(), me);
    // A token never read, whose read failed: why.
    creds::set(System::Platform, None, None, None, "pa_test_0005".into(), SecretKind::Token, Some(address)).unwrap();
    remember(&conn, key_of(address, "pa_test_0005"), 4_000, Err(&unreachable)).unwrap();
    assert_eq!(standing(&places).unwrap_err(), unreachable);
    creds::clear(System::Platform, None, None).unwrap();
}

#[tokio::test]
async fn a_place_links_only_to_a_listed_platform_environment_and_goes_through_it_only_when_linked() {
    let _store = STORE.lock().await;
    let places = At::new();
    creds::clear(System::Platform, None, None).unwrap();
    cp_qat(&places);
    let conn = places.conn();
    let set = |link: Option<&Link>, vault: Way, argo: Way| set_route(&conn, "cp", " qat ", link, vault, argo);
    let e = set_route(&conn, "CP", "UAT", None, Way::Direct, Way::Direct).unwrap_err();
    assert!(e.code == "NOT_FOUND" && e.message_zh.contains("CP × UAT") && e.message_en.contains("CP × UAT"), "{e:?}");
    let e = set(None, Way::Platform, Way::Direct).unwrap_err();
    assert!(e.code == "PLATFORM_LINK_NEEDED" && e.message_zh.contains("平台环境") && e.message_en.contains("platform environment"), "{e:?}");
    assert_eq!(set(None, Way::Direct, Way::Platform).unwrap_err().code, "PLATFORM_LINK_NEEDED");
    // No platform yet; then its token without a /me read.
    assert_eq!(set(Some(&shop("qat")), Way::Direct, Way::Direct).unwrap_err().code, "NOT_CONFIGURED");
    let address = "https://platform.example.net";
    places.connect(address);
    assert_eq!(set(Some(&shop("qat")), Way::Direct, Way::Direct).unwrap_err().code, "PLATFORM_UNREAD");
    keep_for_tests(&conn, address, TOKEN, 1_000, &me_of("me-write-token.json"));
    let e = set(Some(&Link { project: "gamma-shop".into(), ..shop("qat") }), Way::Platform, Way::Direct).unwrap_err();
    assert_eq!(e.code, "PLATFORM_ENV_UNLISTED");
    assert!(e.message_zh.contains("gamma-shop") && e.message_zh.contains("alpha / alpha-shop / qat"), "{e:?}");
    assert!(e.message_en.contains("it lists: ") && e.message_en.contains("beta / beta-shop / ext"), "{e:?}");
    // Listed: kept as given, and the owner's earlier yes for an hour is asked again.
    let cap = crate::ai_bridge::Capability { module: "platform_route_test", op: "x", default: crate::ai_bridge::Perm::Ask, needs_site: true };
    crate::ai_bridge::confirm::remember(&cap, Some("CP"), Some("QAT"), "platform route test");
    set(Some(&shop("qat")), Way::Platform, Way::Direct).unwrap();
    assert!(!crate::ai_bridge::confirm::remembered(&cap, Some("CP"), Some("QAT"), "platform route test"));
    let here = crate::sites::list_sites(&conn)[0].environments[0].clone();
    assert_eq!((here.platform, here.vault_route, here.argo_route), (Some(shop("qat")), Way::Platform, Way::Direct));
    assert_eq!(places.route("CP", "QAT", Endpoint::Vault).unwrap(), Route::Platform(shop("qat")));
    assert_eq!(places.route("CP", "QAT", Endpoint::ArgoCd).unwrap(), Route::Direct);
    // A link stored past the check (an import) is asked when a system newly goes through it.
    let gamma = Link { project: "gamma-shop".into(), ..shop("qat") };
    crate::sites::set_platform_route(&conn, "CP", "QAT", Some(&gamma), Way::Direct, Way::Direct).unwrap();
    assert_eq!(set(Some(&gamma), Way::Platform, Way::Direct).unwrap_err().code, "PLATFORM_ENV_UNLISTED");
    set(Some(&gamma), Way::Direct, Way::Direct).unwrap();
    set(Some(&shop("qat")), Way::Platform, Way::Direct).unwrap();
    // A new token not read yet: what stays as it is, or goes back to 直连, is not asked again; a new link or a system
    // newly sent through the platform is.
    creds::set(System::Platform, None, None, None, "pa_test_0006".into(), SecretKind::Token, Some(address)).unwrap();
    set(Some(&shop("qat")), Way::Platform, Way::Direct).unwrap();
    assert_eq!(set(Some(&shop("qat")), Way::Platform, Way::Platform).unwrap_err().code, "PLATFORM_UNREAD");
    assert_eq!(set(Some(&shop("uat")), Way::Direct, Way::Direct).unwrap_err().code, "PLATFORM_UNREAD");
    set(Some(&shop("qat")), Way::Direct, Way::Direct).unwrap();
    set(None, Way::Direct, Way::Direct).unwrap();
    let here = crate::sites::list_sites(&conn)[0].environments[0].clone();
    assert_eq!((here.platform, here.vault_route, here.argo_route), (None, Way::Direct, Way::Direct));
    creds::clear(System::Platform, None, None).unwrap();
}

#[tokio::test]
async fn the_ai_tool_always_names_a_listed_platform_environment_and_never_unlinks() {
    let _store = STORE.lock().await;
    let places = At::new();
    cp_qat(&places);
    let address = "https://platform.example.net";
    places.connect(address);
    let mut conn = places.conn();
    keep_for_tests(&conn, address, TOKEN, 1_000, &me_of("me-write-token.json"));
    let call = |conn: &mut Connection, args: Value| crate::sites::tools::call(conn, "platform_route_set", args);
    let args = json!({ "site": "CP", "env": "QAT", "platform_site": "alpha", "platform_project": "alpha-shop", "platform_env": "qat", "vault_route": "platform", "argo_route": "direct" });
    let listed = call(&mut conn, args.clone()).unwrap();
    assert_eq!(listed[0]["environments"][0]["platform"], json!({ "site": "alpha", "project": "alpha-shop", "env": "qat" }));
    assert_eq!((listed[0]["environments"][0]["vaultRoute"].clone(), listed[0]["environments"][0]["argoRoute"].clone()), (json!("platform"), json!("direct")));
    for (key, value) in [("platform_env", Value::Null), ("vault_route", json!("both")), ("extra", json!(1))] {
        let mut bad = args.clone();
        bad[key] = value;
        assert!(call(&mut conn, bad).unwrap_err().contains("Invalid arguments"), "{key}");
    }
    let mut without = args.clone();
    without.as_object_mut().unwrap().remove("platform_site");
    assert!(call(&mut conn, without).unwrap_err().contains("Invalid arguments"));
    let mut unlisted = args.clone();
    unlisted["platform_env"] = json!("prd");
    assert!(call(&mut conn, unlisted).unwrap_err().contains("does not list the platform environment alpha / alpha-shop / prd"));
    creds::clear(System::Platform, None, None).unwrap();
}

#[tokio::test]
async fn clearing_the_platform_token_takes_every_place_back_to_direct() {
    let _store = STORE.lock().await;
    // The command uses the app's own database (in tests, the process's temporary home).
    let mut conn = crate::db::open_product_db_shared().unwrap();
    crate::sites::upsert_site(&mut conn, "PCLEAR", None).unwrap();
    for env in ["QAT", "UAT"] {
        crate::sites::upsert_site_env(&mut conn, &crate::sites::SiteEnvInput { site: "PCLEAR".into(), env: env.into(), ..Default::default() }).unwrap();
        crate::sites::set_platform_route(&conn, "PCLEAR", env, Some(&shop("qat")), Way::Platform, Way::Platform).unwrap();
    }
    creds::set(System::Platform, None, None, None, TOKEN.into(), SecretKind::Token, Some("https://platform.example.net")).unwrap();
    crate::ops::commands::ops_credential_clear(System::Platform, None, None).unwrap();
    let site = crate::sites::list_sites(&conn).into_iter().find(|s| s.key == "PCLEAR").unwrap();
    for env in &site.environments {
        assert_eq!((&env.platform, env.vault_route, env.argo_route), (&None, Way::Direct, Way::Direct), "{}", env.env);
    }
    assert!(creds::get(System::Platform, None, None).unwrap().is_none());
    crate::sites::delete_site(&mut conn, "PCLEAR").unwrap();
}

#[tokio::test]
async fn ops_capabilities_says_the_way_of_every_operation_at_a_place() {
    let _store = STORE.lock().await;
    let places = At::new();
    cp_qat(&places);
    let now = Utc::now();
    let fresh = me_ending(now + Duration::days(30));
    let server = fake::serve(vec![("/api/v1/me", fresh.clone())]).await;
    places.connect(&server.url);
    let conn = places.conn();
    let me = me::parse(serde_json::from_str(&fresh.body).unwrap()).unwrap();
    let ways = |answer: &Value, system: &str| -> Vec<(String, String, Option<String>)> {
        answer[system]["rows"].as_array().unwrap().iter().map(|r| (r["op"].as_str().unwrap().to_owned(), r["via"].as_str().unwrap().to_owned(), r["why"]["code"].as_str().map(str::to_owned))).collect()
    };
    // Both 直连: every operation direct, and /me is not read.
    let direct = capability::capabilities_at(&places, "cp", "qat", now).await.unwrap();
    assert!(ways(&direct, "vault").iter().chain(&ways(&direct, "argocd")).all(|(_, via, _)| via == "direct"), "{direct}");
    assert_eq!((direct["vault"]["route"].clone(), direct["argocd"]["route"].clone()), (json!("direct"), json!("direct")));
    assert_eq!(direct["reason"], json!({ "min": 5, "max": 500 }));
    assert_eq!(direct["restartKinds"], json!({ "direct": crate::ops::argocd::RESTARTABLE, "platform": ["Deployment"] }));
    assert_eq!(ways(&direct, "vault").len() + ways(&direct, "argocd").len(), capability::TABLE.len());
    assert!(server.requests().is_empty());
    // Vault 经过平台 at alpha / alpha-shop / qat (it gives vault_read and vault_edit), with no direct connection saved.
    keep_for_tests(&conn, &server.url, TOKEN, now.timestamp_millis(), &me);
    set_route(&conn, "CP", "QAT", Some(&shop("qat")), Way::Platform, Way::Direct).unwrap();
    let routed = capability::capabilities_at(&places, "CP", "QAT", now).await.unwrap();
    assert_eq!(routed["vault"]["route"], "platform");
    let vault = ways(&routed, "vault");
    let way = |op: &str| vault.iter().filter(|(o, _, _)| o == op).map(|(_, v, why)| (v.as_str(), why.as_deref())).collect::<Vec<_>>();
    assert_eq!(way("vault_read"), [("platform", None)]);
    assert_eq!(way("vault_write"), [("platform", None), ("none", Some("NO_DIRECT"))], "a new secret goes through the platform (with its reason, PLAN D11); a whole overwrite needs 直连");
    assert_eq!(way("vault_patch"), [("none", Some("NO_DIRECT"))]);
    let rows = routed["vault"]["rows"].as_array().unwrap();
    let patch = rows.iter().find(|r| r["op"] == "vault_patch").unwrap();
    assert!(patch["why"]["message_zh"].as_str().unwrap().contains("未添加直连"), "{patch}");
    assert_eq!(rows.iter().find(|r| r["op"] == "vault_write" && r["of"] == "existing").unwrap()["platform"], false);
    assert!(ways(&routed, "argocd").iter().all(|(_, via, _)| via == "direct"));
    assert!(server.requests().is_empty(), "the kept /me is fresh");
    // A /me 10 minutes old is read again first.
    keep_for_tests(&conn, &server.url, TOKEN, (now - Duration::minutes(10)).timestamp_millis(), &me);
    capability::capabilities_at(&places, "CP", "QAT", now).await.unwrap();
    assert_eq!(server.requests().len(), 1);
    // A place not linked, or linked to a 平台环境 the kept /me lists: nothing to say.
    assert!(direct.get("linkRefused").is_none(), "{direct}");
    assert!(routed.get("linkRefused").is_none(), "{routed}");
    // The kept /me no longer lists the linked 平台环境: a system newly sent 经过平台 is refused there, and the page is
    // told so in set_route's own words before anything is pressed (RECHECK-2 R1).
    let mut other: Value = serde_json::from_str(&fresh.body).unwrap();
    other["scopes"].as_array_mut().unwrap().retain(|s| !(s["project"] == "alpha-shop" && s["env"] == "qat"));
    keep_for_tests(&conn, &server.url, TOKEN, now.timestamp_millis(), &me::parse(other).unwrap());
    let unlisted = capability::capabilities_at(&places, "cp", "qat", now).await.unwrap();
    let refused = set_route(&conn, "CP", "QAT", Some(&shop("qat")), Way::Platform, Way::Platform).unwrap_err();
    assert_eq!(refused.code, "PLATFORM_ENV_UNLISTED");
    assert!(refused.message_zh.contains("可选的有：") && refused.message_en.contains("it lists: "), "{refused:?}");
    // The page says it beside every switch it hides: short, pointing to the place's picker, no list (set_route keeps
    // the whole list for the AI).
    assert_eq!(
        unlisted["linkRefused"],
        json!({ "code": "PLATFORM_ENV_UNLISTED", "message_zh": "这个平台令牌没有列出 alpha / alpha-shop / qat：点这个环境右上角的平台环境，换一个",
            "message_en": "This platform token does not list alpha / alpha-shop / qat: pick another platform environment at the top right of this environment", "retryable": false })
    );
    // Any other reason set_route would give is said as it is: no /me read yet.
    forget(&conn).unwrap();
    assert_eq!(link_refused(&places, "cp", "qat").map(|e| (e.code, e.message_zh)), Some(("PLATFORM_UNREAD".to_owned(), unread().message_zh)));
    // A place that is not there, or a bad name.
    assert_eq!(capability::capabilities_at(&places, "CP", "a b", now).await.unwrap_err().code, "INVALID_ARGS");
    creds::clear(System::Platform, None, None).unwrap();
}
