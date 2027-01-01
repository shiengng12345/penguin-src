//! The sign-in against a fake Lark on 127.0.0.1 (ops/http/mock.rs): no real network, a sentinel app (never the real
//! one), the test home and the in-memory secret store. Names follow design §6.12 / §6.13.
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use base64::Engine;
use serde_json::{json, Value};

use super::*;
use crate::ops::http::mock::{serve, Mock, Req, Resp};

const ACCESS: &str = "u-access-sentinel-9f8e7d6c5b4a";
const REFRESH: &str = "ur-refresh-sentinel-1a2b3c4d5e6f";
const REFRESH_2: &str = "ur-refresh-sentinel-second-7g8h9i";
const DEVICE: &str = "device-code-sentinel-0p9o8i7u6y";
const USER_CODE: &str = "KQ7M-3XPA";
const OPEN_ID: &str = "ou_me_0001";
const TENANT_KEY: &str = "tenant-c1651";
const NAME: &str = "张三";
const EMAIL: &str = "zhang.san@example.invalid";
const MOBILE: &str = "+86 139 0000 1234";
const EMPLOYEE_NO: &str = "100231";

fn all_scopes() -> String {
    format!("{} {}", lark::REQUESTED_SCOPES.join(" "), lark::ADDED_BY_LARK)
}

/// What the fake Lark answers; tests change it between steps.
#[derive(Clone)]
struct Script {
    scope: Option<String>,
    tenant: String,
    open_id: String,
    /// The poll answers before the tokens (`authorization_pending`, `slow_down`, …).
    polls: Vec<Value>,
    refresh: Option<(u16, Value)>,
    user_info: Option<(u16, Value)>,
    users_me: Option<(u16, Value)>,
    manager: Option<(u16, Value)>,
    link_host: Option<String>,
    /// Lark refuses a refresh token already used (20073), as it does (P0-5).
    reject_spent: bool,
    /// The sign-in answer carries no refresh token (renewal off).
    no_refresh: bool,
    spent: Vec<String>,
    rotations: usize,
}

impl Default for Script {
    fn default() -> Self {
        Script { scope: Some(all_scopes()), tenant: TENANT_KEY.into(), open_id: OPEN_ID.into(), polls: vec![json!({"error": "authorization_pending"})], refresh: None, user_info: None, users_me: None, manager: None, link_host: None,
            reject_spent: false, no_refresh: false, spent: Vec::new(), rotations: 0 }
    }
}

fn tokens(scope: Option<&str>, refresh: &str) -> Value {
    let mut body = json!({"access_token": ACCESS, "refresh_token": refresh, "expires_in": 7200, "refresh_token_expires_in": 604800});
    if let Some(scope) = scope {
        body["scope"] = json!(scope);
    }
    body
}

fn answer(script: &Arc<Mutex<Script>>, req: &Req) -> Resp {
    let mut s = script.lock().unwrap();
    let host = req.header("host").unwrap_or("127.0.0.1").to_owned();
    let path = req.path.split('?').next().unwrap_or("");
    if req.method == "POST" && req.path.starts_with("/oauth/v3/token") && !req.body.contains("device_code") && s.refresh.is_none() {
        let sent = req.json()["refresh_token"].as_str().unwrap_or("").to_owned();
        if s.reject_spent && s.spent.contains(&sent) {
            return Resp::json(400, json!({"code": 20073, "error": "invalid_grant"}));
        }
        s.spent.push(sent);
        s.rotations += 1;
        let next = if s.rotations == 1 { REFRESH_2.to_owned() } else { format!("{REFRESH_2}-{}", s.rotations) };
        return Resp::json(200, tokens(s.scope.as_deref(), &next));
    }
    let with = |override_: &Option<(u16, Value)>, default: Value| override_.clone().map_or_else(|| Resp::json(200, default.clone()), |(status, body)| Resp::json(status, body));
    match (req.method.as_str(), path) {
        ("POST", "/oauth/v1/device_authorization") => {
            let link_host = s.link_host.clone().unwrap_or(host);
            Resp::json(200, json!({"device_code": DEVICE, "user_code": USER_CODE, "verification_uri": format!("http://{link_host}/oauth/v1/device/verify"),
                "verification_uri_complete": format!("http://{link_host}/oauth/v1/device/verify?flow_id=f1&user_code={USER_CODE}"), "expires_in": 600, "interval": 1}))
        }
        ("POST", "/oauth/v3/token") if req.body.contains("device_code") => {
            if !s.polls.is_empty() {
                return Resp::json(400, s.polls.remove(0));
            }
            let mut body = tokens(s.scope.as_deref(), REFRESH);
            if s.no_refresh {
                body.as_object_mut().unwrap().remove("refresh_token");
            }
            Resp::json(200, body)
        }
        ("POST", "/oauth/v3/token") => with(&s.refresh, tokens(s.scope.as_deref(), REFRESH_2)),
        ("GET", "/open-apis/authen/v1/user_info") => with(&s.user_info, json!({"code": 0, "data": {"open_id": s.open_id, "union_id": "on_1", "tenant_key": s.tenant, "name": NAME, "en_name": "Zhang San",
            "avatar_thumb": "https://evil.feishucdn.com/a.png", "email": EMAIL, "enterprise_email": "zs@corp.example.invalid", "employee_no": EMPLOYEE_NO, "mobile": MOBILE,
            "city": "Shenzhen", "work_station": "A-1", "join_time": 1}})),
        ("GET", p) if p == format!("/open-apis/contact/v3/users/{OPEN_ID}") => with(&s.users_me, json!({"code": 0, "data": {"user": {"department_ids": ["od-1"], "job_title": "后端工程师", "leader_user_id": "ou_boss",
            "city": "Shenzhen", "employee_type": 1, "department_path": [{"department_id": "od-1", "department_name": {"name": "后端组"}, "department_path": {"department_ids": ["od-0", "od-1"], "department_path_name": {"name": "支付平台部 / 后端组"}}}]}}})),
        ("GET", "/open-apis/contact/v3/users/ou_boss") => with(&s.manager, json!({"code": 0, "data": {"user": {"name": "李四"}}})),
        ("POST", "/oauth/v1/revoke") => Resp::json(200, json!({})),
        _ => Resp::json(404, json!({"code": 404})),
    }
}

static OPENED: Mutex<Vec<String>> = Mutex::new(Vec::new());

fn record(url: &str) -> Result<(), String> {
    OPENED.lock().unwrap().push(url.to_owned());
    Ok(())
}

struct Env {
    mock: Mock,
    script: Arc<Mutex<Script>>,
    _guard: MutexGuard<'static, ()>,
}

impl Env {
    // The serial lock is held for the whole test on purpose: the module's state, rows and secret store are process-wide.
    #[allow(clippy::await_holding_lock)]
    async fn new(script: Script) -> Env {
        static SERIAL: Mutex<()> = Mutex::new(());
        let guard = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        reset();
        let script = Arc::new(Mutex::new(script));
        let seen = Arc::clone(&script);
        let mock = serve(move |req| answer(&seen, req)).await;
        *lark::TEST_BASE.lock().unwrap() = Some(mock.url.clone());
        force_for_tests(None);
        Env { mock, script, _guard: guard }
    }
    fn set(&self, change: impl FnOnce(&mut Script)) {
        change(&mut self.script.lock().unwrap());
    }
    fn sent(&self, path: &str) -> Vec<Req> {
        self.mock.requests().into_iter().filter(|r| r.path.starts_with(path)).collect()
    }
}

impl Drop for Env {
    fn drop(&mut self) {
        reset();
        force_for_tests(Some(true));
        *lark::TEST_BASE.lock().unwrap() = None;
    }
}

fn reset() {
    if let Some(flow) = lock().flow.take() {
        flow.cancel.cancel();
    }
    *lock() = State::default();
    store::delete(store::TENANT);
    store::delete(store::IDENTITY);
    store::delete_refresh();
    *app::TEST_APP.lock().unwrap() = Some((app::SENTINEL_ID, app::SENTINEL_SECRET));
    *opener().write().unwrap() = record;
    OPENED.lock().unwrap().clear();
}

async fn until(what: impl Fn() -> bool) {
    for _ in 0..600 {
        if what() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("timed out waiting");
}

/// 用浏览器登录 → 授权 → the end of that sign-in (signed in, or a reason).
async fn sign_in() -> Status {
    begin().await.unwrap();
    until(|| lock().flow.is_none()).await;
    status()
}

fn stored_everything_absent() -> bool {
    store::refresh().is_none() && store::read::<Identity>(store::IDENTITY).is_none() && store::read::<store::Pin>(store::TENANT).is_none()
}

// --- the requests ------------------------------------------------------------------------------

#[tokio::test]
async fn device_authorization_uses_basic_auth_only() {
    let env = Env::new(Script::default()).await;
    assert_eq!(sign_in().await.phase, "signed_in");
    let sent = env.sent("/oauth/v1/device_authorization");
    assert_eq!(sent.len(), 1);
    let basic = base64::engine::general_purpose::STANDARD.encode(format!("{}:{}", app::SENTINEL_ID, app::SENTINEL_SECRET));
    assert_eq!(sent[0].header("authorization"), Some(format!("Basic {basic}").as_str()));
    assert!(!sent[0].body.contains(app::SENTINEL_SECRET), "the secret is never in the body");
    let pairs: Vec<(String, String)> = url::form_urlencoded::parse(sent[0].body.as_bytes()).into_owned().collect();
    assert_eq!(pairs, vec![("client_id".into(), app::SENTINEL_ID.into()), ("scope".into(), lark::REQUESTED_SCOPES.join(" "))], "exactly the requested scopes, no Base scope");
}

#[tokio::test]
async fn token_calls_send_the_secret_in_the_body_only() {
    let env = Env::new(Script::default()).await;
    sign_in().await;
    check(now_ms() + RECHECK + 1).await;
    let token_calls = env.sent("/oauth/v3/token");
    assert!(token_calls.len() >= 3, "polls and a refresh");
    for call in token_calls {
        assert_eq!(call.header("authorization"), None);
        assert!(call.body.contains(app::SENTINEL_SECRET));
    }
    let refresh = env.sent("/oauth/v3/token").into_iter().find(|r| r.body.contains("refresh_token")).unwrap();
    assert_eq!(refresh.json()["refresh_token"], REFRESH);
}

// --- signing in ----------------------------------------------------------------------------------

#[tokio::test]
async fn a_sign_in_stores_the_pin_the_identity_and_the_token() {
    let _env = Env::new(Script::default()).await;
    assert!(!lets_in(), "closed before signing in");
    let status = sign_in().await;
    assert_eq!(status.phase, "signed_in");
    assert!(lets_in());
    assert_eq!(OPENED.lock().unwrap().len(), 1, "the browser opens once, after the host check");
    let identity = store::read::<Identity>(store::IDENTITY).unwrap();
    assert_eq!(identity.open_id, OPEN_ID);
    assert_eq!(identity.profile.email, Field::Value(EMAIL.into()));
    assert_eq!(identity.profile.department, Field::Value("支付平台部 / 后端组".into()));
    assert_eq!(identity.profile.manager, Field::Value("李四".into()));
    assert!(identity.missing_scopes.is_empty());
    assert_eq!(store::read::<store::Pin>(store::TENANT).unwrap().tenant_key, TENANT_KEY);
    assert_eq!(store::refresh().unwrap().token.as_str(), REFRESH);
    assert_eq!(identity.avatar, None, "an avatar off Lark's image hosts is never fetched");
    assert_eq!(status.tenant_tail.as_deref(), Some("c1651"));
}

#[tokio::test]
async fn unread_fields_are_never_stored() {
    let _env = Env::new(Script::default()).await;
    sign_in().await;
    let raw = crate::db::app_value_get_internal(store::IDENTITY.into()).unwrap().unwrap();
    for word in ["Shenzhen", "A-1", "work_station", "employee_type", "city", "join_time"] {
        assert!(!raw.contains(word), "{word} was stored");
    }
}

#[tokio::test]
async fn another_tenant_never_signs_in_and_stores_nothing() {
    let env = Env::new(Script::default()).await;
    sign_in().await;
    sign_out().await;
    env.set(|s| s.tenant = "tenant-other".into());
    let status = sign_in().await;
    assert_eq!(status.phase, "signed_out");
    assert_eq!(status.reason.unwrap().code, "other_tenant");
    assert!(store::refresh().is_none() && store::read::<Identity>(store::IDENTITY).is_none());
}

#[tokio::test]
async fn an_extra_scope_never_signs_in_and_stores_nothing() {
    for extra in ["base:record:update", "bitable:app:readonly", "base:record:create", "contact:contact:readonly", "im:message:readonly"] {
        let env = Env::new(Script { scope: Some(format!("{} {extra}", all_scopes())), ..Script::default() }).await;
        let status = sign_in().await;
        let reason = status.reason.unwrap();
        assert_eq!((reason.code.as_str(), reason.scopes), ("extra_scope", vec![extra.to_owned()]), "{extra}");
        assert!(stored_everything_absent(), "{extra}");
        assert_eq!(env.sent("/oauth/v1/revoke").len(), 1, "the tokens are revoked");
        assert!(env.sent("/open-apis/authen/v1/user_info").is_empty(), "nothing read with them");
    }
}

#[tokio::test]
async fn an_answer_without_scope_is_refused() {
    let _env = Env::new(Script { scope: None, ..Script::default() }).await;
    assert_eq!(sign_in().await.reason.unwrap().code, "no_scope");
    assert!(stored_everything_absent());
}

#[tokio::test]
async fn lark_adds_the_user_id_scope_and_it_is_allowed() {
    let _env = Env::new(Script::default()).await;
    assert!(all_scopes().contains(lark::ADDED_BY_LARK));
    assert_eq!(sign_in().await.phase, "signed_in");
}

#[tokio::test]
async fn a_missing_scope_skips_its_call() {
    let scope = lark::REQUESTED_SCOPES.iter().filter(|s| **s != "contact:contact.base:readonly" && **s != "contact:user.phone:readonly").copied().collect::<Vec<_>>().join(" ");
    let env = Env::new(Script { scope: Some(scope), ..Script::default() }).await;
    assert_eq!(sign_in().await.phase, "signed_in", "a missing scope never blocks the sign-in");
    assert!(env.sent("/open-apis/contact/v3/users").is_empty(), "no users/me, no manager request");
    let identity = store::read::<Identity>(store::IDENTITY).unwrap();
    assert_eq!(identity.missing_scopes, vec!["contact:contact.base:readonly".to_owned(), "contact:user.phone:readonly".to_owned()]);
    assert_eq!(identity.profile.mobile, Field::ScopeMissing);
    assert_eq!(identity.profile.department, Field::ScopeMissing);
}

#[tokio::test]
async fn departments_are_asked_by_department_id() {
    let env = Env::new(Script::default()).await;
    sign_in().await;
    for req in env.sent("/open-apis/contact/v3/users") {
        assert!(req.path.contains("department_id_type=department_id") && req.path.contains("user_id_type=open_id"), "{}", req.path);
    }
}

#[tokio::test]
async fn a_path_without_names_shows_the_id() {
    let env = Env::new(Script::default()).await;
    env.set(|s| s.users_me = Some((200, json!({"code": 0, "data": {"user": {"department_ids": ["od-1"], "department_path": [{"department_id": "od-1"}]}}}))));
    sign_in().await;
    let p = store::read::<Identity>(store::IDENTITY).unwrap().profile;
    assert_eq!((p.department, p.department_ids), (Field::Empty, vec!["od-1".to_owned()]));
    assert!(env.sent("/open-apis/contact/v3/departments").is_empty());
}

#[tokio::test]
async fn a_hidden_manager_is_no_error() {
    let env = Env::new(Script::default()).await;
    env.set(|s| s.manager = Some((400, json!({"code": 41050, "msg": "no permission"}))));
    assert_eq!(sign_in().await.phase, "signed_in");
    assert_eq!(store::read::<Identity>(store::IDENTITY).unwrap().profile.manager, Field::Hidden);
}

#[tokio::test]
async fn only_the_brands_accounts_host_is_opened() {
    let _env = Env::new(Script { link_host: Some("evil.example.invalid".into()), ..Script::default() }).await;
    let status = begin().await.unwrap();
    assert_eq!(status.reason.unwrap().code, "bad_link");
    assert!(status.flow.is_none() && OPENED.lock().unwrap().is_empty());
}

#[tokio::test]
async fn a_denial_ends_the_flow() {
    let env = Env::new(Script::default()).await;
    env.set(|s| s.polls = vec![json!({"error": "authorization_pending"}), json!({"error": "access_denied"})]);
    let status = sign_in().await;
    assert_eq!(status.reason.unwrap().code, "denied");
    let polls = env.sent("/oauth/v3/token").len();
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(env.sent("/oauth/v3/token").len(), polls, "no poll after a denial");
}

#[tokio::test]
async fn an_expired_link_ends_the_flow() {
    let env = Env::new(Script::default()).await;
    env.set(|s| s.polls = vec![json!({"error": "expired_token"})]);
    assert_eq!(sign_in().await.reason.unwrap().code, "link_expired");
}

#[tokio::test]
async fn cancel_ends_the_flow_and_a_new_begin_replaces_it() {
    let env = Env::new(Script::default()).await;
    env.set(|s| s.polls = vec![json!({"error": "authorization_pending"}); 1000]);
    begin().await.unwrap();
    let first = lock().flow.as_ref().map(|f| f.cancel.clone()).unwrap();
    begin().await.unwrap();
    assert!(first.is_cancelled(), "a new link cancels the old flow");
    assert_eq!(cancel().phase, "signed_out");
    assert!(lock().flow.is_none());
}

#[test]
fn slow_down_adds_five_seconds_up_to_sixty() {
    assert_eq!(lark::next_interval(5, true, false), 10);
    assert_eq!(lark::next_interval(58, true, false), 60);
    assert_eq!(lark::next_interval(5, false, true), 6);
    assert_eq!(lark::next_interval(5, false, false), 5);
}

// --- the check --------------------------------------------------------------------------------

#[tokio::test]
async fn a_refresh_saves_the_new_token_before_anything_else() {
    let env = Env::new(Script::default()).await;
    sign_in().await;
    env.set(|s| s.user_info = Some((503, json!({}))));
    check(now_ms() + RECHECK + 1).await;
    assert_eq!(store::refresh().unwrap().token.as_str(), REFRESH_2, "the rotated token is stored though user_info failed");
    assert_eq!(status().phase, "grace");
    assert!(lets_in(), "a transient failure keeps the session within the grace");
}

#[tokio::test]
async fn a_reused_token_at_the_scheduled_check_says_copied() {
    let env = Env::new(Script::default()).await;
    sign_in().await;
    env.set(|s| s.refresh = Some((400, json!({"code": 20073, "error": "invalid_grant"}))));
    check(now_ms() + RECHECK + 5 * 60_000).await;
    let status = status();
    assert_eq!((status.phase, status.reason.unwrap().code.as_str()), ("signed_out", "token_reused"));
    assert!(!lets_in() && store::refresh().is_none());
}

#[tokio::test]
async fn a_rejected_token_past_its_expiry_is_an_expired_session() {
    let env = Env::new(Script::default()).await;
    sign_in().await;
    env.set(|s| s.refresh = Some((400, json!({"code": 20064, "error": "invalid_grant"}))));
    check(now_ms() + 8 * 24 * HOUR).await;
    assert_eq!(status().reason.unwrap().code, "session_expired");
}

#[tokio::test]
async fn a_revoked_session_signs_out_at_once() {
    let env = Env::new(Script::default()).await;
    sign_in().await;
    env.set(|s| s.refresh = Some((400, json!({"code": 20037}))));
    check(now_ms() + RECHECK + 1).await;
    let status = status();
    assert_eq!(status.reason.as_ref().unwrap().code, "session_expired");
    assert_eq!(status.reason_last_name(), Some(NAME), "the page says who signed in last");
}

#[tokio::test]
async fn an_extra_scope_on_refresh_signs_out() {
    let env = Env::new(Script::default()).await;
    sign_in().await;
    env.set(|s| s.scope = Some(format!("{} base:record:update", all_scopes())));
    check(now_ms() + RECHECK + 1).await;
    assert_eq!(status().reason.unwrap().code, "extra_scope");
    assert!(store::refresh().is_none() && store::read::<Identity>(store::IDENTITY).is_none());
}

#[tokio::test]
async fn an_empty_refresh_scope_keeps_the_stored_one() {
    let env = Env::new(Script::default()).await;
    sign_in().await;
    env.set(|s| s.refresh = Some((200, tokens(None, REFRESH_2))));
    check(now_ms() + RECHECK + 1).await;
    assert_eq!(status().phase, "signed_in");
}

#[tokio::test]
async fn a_different_person_on_refresh_signs_out() {
    let env = Env::new(Script::default()).await;
    sign_in().await;
    env.set(|s| s.open_id = "ou_someone_else".into());
    check(now_ms() + RECHECK + 1).await;
    assert_eq!(status().reason.unwrap().code, "other_person");
}

#[tokio::test]
async fn a_profile_error_never_locks() {
    let env = Env::new(Script::default()).await;
    sign_in().await;
    let before = lock().identity.as_ref().unwrap().verified_at;
    for answer in [(500, json!({})), (400, json!({"code": 12345}))] {
        env.set(|s| s.users_me = Some(answer.clone()));
        tokio::time::sleep(Duration::from_millis(2)).await;
        check(now_ms()).await;
        let identity = lock().identity.clone().unwrap();
        assert!(identity.verified_at > before, "{answer:?} held verifiedAt back");
        assert_eq!(identity.profile.department, Field::Value("支付平台部 / 后端组".into()), "{answer:?}: the stored contact part is kept");
        assert_eq!(identity.profile.contact_code, answer.1["code"].as_i64().or(None));
    }
}

#[tokio::test]
async fn a_missing_scope_never_locks_at_24h() {
    let env = Env::new(Script::default()).await;
    sign_in().await;
    // A permission code on users/me: the scope counts as missing, never as transient.
    env.set(|s| s.users_me = Some((400, json!({"code": 99991679}))));
    let at = now_ms() + 25 * HOUR;
    check(at).await;
    let s = lock();
    let identity = s.identity.clone().unwrap();
    assert_eq!(identity.verified_at, at);
    assert!(identity.missing_scopes.iter().any(|m| m == "contact:contact.base:readonly"));
    assert!(s.transient.is_none() && open_at(&s, at + 1), "still open 25 h after the sign-in");
}

#[tokio::test]
async fn the_second_process_adopts_the_other_ones_check() {
    let env = Env::new(Script::default()).await;
    sign_in().await;
    // Another Penguin on this home refreshed: a new token, and an identity checked later than this one's.
    let mut theirs = lock().identity.clone().unwrap();
    theirs.verified_at += 60_000;
    store::write(store::IDENTITY, &theirs).unwrap();
    store::set_refresh("ur-from-the-other-penguin", now_ms() + 7 * 24 * HOUR).unwrap();
    let refreshes = env.sent("/oauth/v3/token").len();
    check(now_ms() + RECHECK + 1).await;
    assert_eq!(env.sent("/oauth/v3/token").len(), refreshes, "no refresh: the other process's result is taken");
    assert_eq!(lock().identity.as_ref().unwrap().verified_at, theirs.verified_at);
    assert_eq!(lock().known_refresh.as_deref().map(|t| t.as_str()), Some("ur-from-the-other-penguin"));
}

#[tokio::test]
async fn two_checks_send_one_refresh() {
    let env = Env::new(Script::default()).await;
    sign_in().await;
    let before = env.sent("/oauth/v3/token").len();
    let at = now_ms() + RECHECK + 1;
    tokio::join!(check(at), check(at));
    // The second waits for the first, then refreshes the rotated token: the spent one is sent once only.
    let refreshes: Vec<Value> = env.sent("/oauth/v3/token")[before..].iter().map(Req::json).collect();
    assert_eq!(refreshes.iter().filter(|r| r["refresh_token"] == REFRESH).count(), 1);
    assert_eq!(status().phase, "signed_in");
}

// --- the gate ---------------------------------------------------------------------------------

fn session(verified_at: i64, refresh_expires_at: i64) -> State {
    let identity = Identity {
        open_id: OPEN_ID.into(), union_id: None, tenant_key: TENANT_KEY.into(), name: None, en_name: None, avatar: None, avatar_source: None, scope: String::new(), missing_scopes: vec![],
        status_message: None, signed_in_at: verified_at, verified_at,
        profile: Profile { email: Field::Empty, enterprise_email: Field::Empty, employee_no: Field::Empty, mobile: Field::Empty, department: Field::Empty, department_ids: vec![], job_title: Field::Empty, manager: Field::Empty, manager_id: None, fetched_at: None, contact_code: None },
    };
    State { identity: Some(identity), refresh_expires_at, ..State::default() }
}

#[test]
fn the_grace_counts_from_the_last_success() {
    let friday = 1_000_000_000_000;
    let s = session(friday, friday + 7 * 24 * HOUR);
    assert!(open_at(&s, friday + GRACE - 1));
    assert!(!open_at(&s, friday + GRACE + 1), "24 h + 1 ms after the last success the gate closes");
    assert!(!open_at(&s, friday + 40 * HOUR), "opened offline on Monday: closed at once");
}

#[tokio::test]
async fn past_the_grace_the_page_says_offline_and_a_later_success_reopens() {
    let env = Env::new(Script::default()).await;
    sign_in().await;
    lock().identity.as_mut().unwrap().verified_at -= GRACE + 1;
    assert_eq!((status().phase, lets_in()), ("offline", false));
    env.set(|s| s.user_info = None);
    check(now_ms()).await;
    assert_eq!((status().phase, lets_in()), ("signed_in", true), "no new sign-in once Lark answers");
}

#[test]
fn valid_until_never_passes_the_refresh_expiry() {
    let now = 1_000_000_000_000;
    let s = session(now, now + HOUR);
    assert!(!open_at(&s, now + HOUR + 1));
    assert_eq!(valid_until(s.identity.as_ref().unwrap(), s.refresh_expires_at), now + HOUR);
}

#[tokio::test]
async fn deleting_rows_never_opens_the_gate() {
    let _env = Env::new(Script::default()).await;
    sign_in().await;
    store::delete(store::IDENTITY);
    store::delete(store::TENANT);
    *lock() = State::default();
    load(now_ms());
    assert!(!lets_in());
}

#[tokio::test]
async fn a_row_whose_mac_fails_counts_as_signed_out() {
    let _env = Env::new(Script::default()).await;
    sign_in().await;
    let raw = crate::db::app_value_get_internal(store::IDENTITY.into()).unwrap().unwrap();
    crate::db::app_value_set_internal(store::IDENTITY.into(), raw.replace("\"verifiedAt\":", "\"verifiedAt\":9")).unwrap();
    *lock() = State::default();
    load(now_ms());
    assert!(!lets_in());
}

#[tokio::test]
async fn a_changed_app_drops_the_old_session_without_a_request() {
    let env = Env::new(Script::default()).await;
    sign_in().await;
    let before = env.mock.requests().len();
    *app::TEST_APP.lock().unwrap() = Some(("cli_anotherapp0002", app::SENTINEL_SECRET));
    *lock() = State::default();
    assert!(!load(now_ms()));
    assert_eq!(status().reason.unwrap().code, "app_changed");
    assert!(store::refresh().is_none() && store::read::<Identity>(store::IDENTITY).is_none());
    assert_eq!(env.mock.requests().len(), before, "nothing was sent to Lark");
}

#[tokio::test]
async fn a_damaged_app_keeps_the_gate_closed() {
    let env = Env::new(Script::default()).await;
    *app::TEST_APP.lock().unwrap() = None;
    assert!(!load(now_ms()));
    assert_eq!(status().phase, "app_unavailable");
    assert!(!lets_in());
    assert_eq!(begin().await.unwrap().reason.unwrap().code, "app_unavailable");
    assert!(env.mock.requests().is_empty());
}

#[tokio::test]
async fn sign_out_revokes_deletes_and_locks() {
    let env = Env::new(Script::default()).await;
    sign_in().await;
    let status = sign_out().await;
    assert_eq!((status.phase, status.reason.is_none()), ("signed_out", true));
    assert!(!lets_in());
    assert!(store::refresh().is_none() && store::read::<Identity>(store::IDENTITY).is_none());
    let revoke = env.sent("/oauth/v1/revoke");
    assert_eq!(revoke.len(), 1);
    assert!(revoke[0].body.contains(REFRESH));
    assert!(store::read::<store::Pin>(store::TENANT).is_some(), "the company stays pinned");
}

// --- secrecy -----------------------------------------------------------------------------------

#[tokio::test]
async fn no_command_or_event_carries_the_secret() {
    let env = Env::new(Script::default()).await;
    env.set(|s| s.polls = vec![json!({"error": "authorization_pending"}); 3]);
    begin().await.unwrap();
    let waiting = serde_json::to_string(&status()).unwrap();
    assert!(waiting.contains(USER_CODE), "the window shows the code");
    let path = crate::app_paths::home_dir().unwrap().join(".penguin/login-state.json");
    // The flow clears itself before its last publish writes the file: wait for that write, not just the flow's end.
    until(|| std::fs::read_to_string(&path).is_ok_and(|f| f.contains(r#""signedIn":true"#))).await;
    let signed_in = serde_json::to_string(&status()).unwrap();
    let file = std::fs::read_to_string(&path).unwrap();
    for text in [&waiting, &signed_in, &file] {
        for secret in [app::SENTINEL_SECRET, app::SENTINEL_ID, ACCESS, REFRESH, DEVICE] {
            assert!(!text.contains(secret), "{secret} leaked");
        }
        assert!(!text.contains(TENANT_KEY), "the tenant id stays in Rust");
    }
    // The MCP's file names nobody and carries no link (M18, M53, M72).
    for word in [NAME, OPEN_ID, EMAIL, MOBILE, EMPLOYEE_NO, USER_CODE, "verify", "李四"] {
        assert!(!file.contains(word), "login-state.json carries {word}");
    }
    let state: Value = serde_json::from_str(&file).unwrap();
    let keys: Vec<&str> = state.as_object().unwrap().keys().map(String::as_str).collect();
    assert_eq!(keys, vec!["checking", "pid", "setUp", "signedIn", "termsAccepted", "updatedAt", "validUntil", "version"]);
    assert_eq!(state["signedIn"], true);
}

#[test]
fn profile_values_are_scrubbed_from_lark_text() {
    let text = format!("bad request for {EMAIL} {MOBILE} {EMPLOYEE_NO} {NAME} with {} and {REFRESH}", app::SENTINEL_SECRET);
    let cleaned = lark::scrub(&text, &[EMAIL, MOBILE, EMPLOYEE_NO, NAME, REFRESH]);
    for value in [EMAIL, MOBILE, EMPLOYEE_NO, NAME, REFRESH, app::SENTINEL_SECRET] {
        assert!(!cleaned.contains(value), "{value} survived");
    }
    assert!(lark::scrub(&"x".repeat(500), &[]).chars().count() <= 200);
}

#[test]
fn log_lines_carry_only_step_status_code_and_logid() {
    assert_eq!(lark::log_line("refresh", 400, Some(20073), "2026112901?user_code=KQ7M"), "lark-login refresh HTTP 400 code=20073 logid=2026112901usercodeKQ7M");
}

#[test]
fn an_avatar_off_the_lark_hosts_is_never_fetched() {
    assert!(lark::avatar_host_ok("https://s16-imfile-sg.feishucdn.com/static-resource/v1/a.png"));
    for bad in ["https://evil.feishucdn.com/a.png", "https://s16-imfile-sg.feishucdn.com.evil.com/a.png", "http://s16-imfile-sg.feishucdn.com/a.png", "https://s16-imfile-sg.feishucdn.com:8443/a.png", "https://feishucdn.com/a.png"] {
        assert!(!lark::avatar_host_ok(bad), "{bad}");
    }
}

#[test]
fn the_scope_guard_names_extra_and_missing_scopes() {
    assert_eq!(lark::scope_check(&all_scopes()), Ok(vec![]));
    assert_eq!(lark::scope_check("offline_access"), Ok(lark::REQUESTED_SCOPES[1..].iter().map(|s| (*s).to_owned()).collect()));
    assert_eq!(lark::scope_check("offline_access contact:user.base:readonly:x"), Err(vec!["contact:user.base:readonly:x".to_owned()]));
}

#[test]
fn a_reauth_during_an_open_session_is_shown_beside_it() {
    let now = 1_000_000_000_000;
    let mut s = session(now, now + 7 * 24 * HOUR);
    s.flow = Some(Flow { id: 1, user_code: USER_CODE.into(), url: "https://accounts.example.invalid/verify".into(), expires_at: now + 600_000, interval: 5, cancel: CancellationToken::new() });
    s.reason = Some(Reason { code: "access_denied".into(), lark_code: Some(20027), ..Default::default() });
    let status = status_of(&s, now);
    assert_eq!(status.phase, "signed_in");
    assert!(status.flow.is_none() && status.reason.is_none(), "the gate reads as before");
    assert_eq!(status.reauth_flow.as_ref().map(|f| f.user_code.as_str()), Some(USER_CODE));
    assert_eq!(status.reauth_reason.as_ref().map(|r| (r.code.as_str(), r.lark_code)), Some(("access_denied", Some(20027))));
    // Closed: the flow is the sign-in itself, nothing under reauth.
    let closed = status_of(&s, now + 8 * 24 * HOUR);
    assert!(closed.flow.is_some() && closed.reauth_flow.is_none() && closed.reauth_reason.is_none());
}

// --- the commands and the filter ----------------------------------------------------------------

#[test]
fn every_login_command_refuses_inside_an_ai_call() {
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    let ctx = Arc::new(crate::ai_bridge::CallContext { client: "c".into(), tool: "x", reason: None, authorized: Default::default(), audit_id: Default::default(), granted: Default::default(), dialogs: Default::default(), committing: Default::default(), import_held: Default::default() });
    rt.block_on(crate::ai_bridge::CALL.scope(ctx, async {
        assert!(commands::lark_login_status().is_err());
        assert!(commands::lark_login_begin().await.is_err());
        assert!(commands::lark_login_open_browser().is_err());
        assert!(commands::lark_login_cancel().is_err());
        assert!(commands::lark_login_recheck().await.is_err());
        assert!(commands::lark_login_sign_out().await.is_err());
    }));
}

/// The registered command names, read from lib.rs as the capability check reads them.
fn registered_commands() -> Vec<String> {
    let lib = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/src/lib.rs")).unwrap();
    let list = lib.split("generate_handler![").nth(1).unwrap().split("])").next().unwrap();
    list.split(',').map(|item| item.lines().filter(|l| !l.trim_start().starts_with("//")).collect::<String>()).filter_map(|item| item.trim().rsplit("::").next().map(str::to_owned)).filter(|n| !n.is_empty()).collect()
}

#[test]
fn every_command_is_refused_while_locked_or_listed() {
    let registered = registered_commands();
    for command in commands::COMMANDS {
        assert!(registered.iter().any(|r| r == command), "{command} is not registered");
    }
    for (command, why) in ALLOWED_WHILE_LOCKED {
        assert!(registered.iter().any(|r| r == command), "{command} is allowed while locked but not registered");
        assert!(!why.is_empty());
    }
    // The list itself, reviewed: a new entry must be added here on purpose.
    let names: Vec<&str> = ALLOWED_WHILE_LOCKED.iter().map(|(n, _)| *n).collect();
    assert_eq!(names, ["lark_login_status", "lark_login_begin", "lark_login_open_browser", "lark_login_cancel", "lark_login_recheck", "lark_login_sign_out", "db_list_app_values", "db_get_app_value", "db_set_app_value",
        "db_delete_app_value", "db_record_error_log", "rest_store_load", "refresh_app_icon_cache",
        // 强制更新: the update gate sits outside the sign-in (local state and running work only).
        "app_update_state", "app_update_record_check", "app_update_set_phase", "app_update_busy", "app_update_stop_busy", "broker_live_close", "broker_live_ack", "broker_close_topic", "http_proxy_abort", "node_sidecar_cancel"]);
    let refused = registered.iter().filter(|c| !allowed_while_locked(c)).count();
    assert!(refused > 200, "every other command is refused while locked ({refused})");
    for company in ["jenkins_abort", "broker_live_open", "vault_read", "sls_logs", "http_proxy", "sase_gate_recheck"] {
        assert!(!allowed_while_locked(company), "{company}");
    }
}

impl Status {
    fn reason_last_name(&self) -> Option<&str> {
        self.reason.as_ref().and_then(|r| r.last_name.as_deref())
    }
}

// --- the security review of 2026-11-29 -------------------------------------------------------------

/// M1: a sign-out while a check is between its refresh and its save is not undone by that check.
#[tokio::test]
async fn a_sign_out_during_a_check_stays_signed_out() {
    let env = Env::new(Script::default()).await;
    sign_in().await;
    let hook = Arc::new((tokio::sync::Notify::new(), tokio::sync::Notify::new()));
    *AFTER_REFRESH.lock().unwrap() = Some(Arc::clone(&hook));
    let checking = tokio::spawn(check(now_ms() + RECHECK + 1));
    hook.0.notified().await;
    *AFTER_REFRESH.lock().unwrap() = None;
    let out = tokio::spawn(sign_out());
    tokio::time::sleep(Duration::from_millis(50)).await;
    hook.1.notify_one();
    checking.await.unwrap();
    out.await.unwrap();
    assert!(!lets_in(), "the check re-signed in the person who signed out");
    assert!(store::refresh().is_none() && store::read::<Identity>(store::IDENTITY).is_none(), "a token or identity survived the sign-out");
    assert_eq!(status().phase, "signed_out");
    assert!(env.sent("/oauth/v1/revoke").iter().any(|r| r.body.contains(REFRESH_2)), "the live (rotated) token is the one revoked");
}

/// M2: a command refused while locked wakes the ticker, so the page hears the closed state at once (after a sleep).
#[tokio::test]
async fn a_refused_command_wakes_the_ticker() {
    let _env = Env::new(Script::default()).await;
    let woken = wakeup().notified();
    tokio::pin!(woken);
    woken.as_mut().enable();
    assert!(refused_while_locked("vault_read"));
    assert!(tokio::time::timeout(Duration::from_millis(200), woken).await.is_ok(), "the ticker was not woken");
}

/// m1: a rotated token that could not be saved is saved again at the next check and used; never "copied elsewhere".
#[tokio::test]
async fn an_unsaved_rotation_is_saved_again_and_never_called_copied() {
    let env = Env::new(Script { reject_spent: true, ..Script::default() }).await;
    sign_in().await;
    store::FAIL_SAVE.store(true, std::sync::atomic::Ordering::SeqCst);
    check(now_ms() + RECHECK + 1).await;
    store::FAIL_SAVE.store(false, std::sync::atomic::Ordering::SeqCst);
    assert_eq!(store::refresh().unwrap().token.as_str(), REFRESH, "the save failed");
    check(now_ms() + 2 * RECHECK + 2).await;
    assert_eq!(status().phase, "signed_in", "{:?}", status().reason);
    assert!(store::refresh().unwrap().token.starts_with(REFRESH_2), "the rotation is on disk now");
    let refreshes: Vec<String> = env.sent("/oauth/v3/token").iter().map(|r| r.json()["refresh_token"].as_str().unwrap_or("").to_owned()).filter(|t| !t.is_empty()).collect();
    assert_eq!(refreshes.iter().filter(|t| t.as_str() == REFRESH).count(), 1, "the spent token was sent again");
}

/// m2: a check runs at start, however recent the last one (design §6.4 Timers).
#[tokio::test]
async fn a_check_runs_at_start_whatever_the_last_check() {
    let _env = Env::new(Script::default()).await;
    sign_in().await;
    *lock() = State::default();
    let now = now_ms();
    assert!(load(now));
    assert!(lock().next_check_at <= now);
}

/// m3: with no refresh token the next check falls on the session's own end, never later.
#[tokio::test]
async fn without_a_refresh_token_the_next_check_is_at_the_session_end() {
    let _env = Env::new(Script { no_refresh: true, ..Script::default() }).await;
    assert_eq!(sign_in().await.phase, "signed_in");
    let s = lock();
    assert!(s.next_check_at <= s.refresh_expires_at, "next check {} after the session end {}", s.next_check_at, s.refresh_expires_at);
}

/// m4: every copy scrub makes of the secret, the tokens and the card is wiped (Zeroizing), not only some.
#[test]
fn the_scrub_buffers_are_zeroizing() {
    let source = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/src/lark_login/lark.rs")).unwrap();
    let body = source.split("pub(super) fn scrub(").nth(1).unwrap().split("\n}\n").next().unwrap();
    assert!(body.contains("let mut values = Zeroizing::new(") && body.contains("let mut secrets = Zeroizing::new("), "scrub keeps plain copies");
}

/// m5: plugin permissions bypass the command filter: each one the app grants is listed, with why it is harmless.
#[test]
fn plugin_permissions_open_while_locked_are_reviewed() {
    let file = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/capabilities/default.json")).unwrap();
    let json: Value = serde_json::from_str(&file).unwrap();
    let granted: Vec<String> = json["permissions"].as_array().unwrap().iter()
        .map(|p| p.as_str().map(str::to_owned).unwrap_or_else(|| p["identifier"].as_str().unwrap_or("").to_owned())).collect();
    let listed: Vec<&str> = PLUGIN_PERMISSIONS_WHILE_LOCKED.iter().map(|(n, _)| *n).collect();
    assert_eq!(granted, listed);
}
