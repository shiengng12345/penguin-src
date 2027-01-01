//! The IDaaS sign-in, refresh, roles and STS against a fake IDaaS and a fake SLS on 127.0.0.1 (ops/http/mock.rs): no
//! real network, the in-memory credential store, sentinel tokens only.
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use serde_json::{json, Value};

use super::*;
use crate::ops::http::mock::{serve, Mock, Req, Resp};
use crate::ops::sls;

const RT_1: &str = "rt-sentinel-first-1a2b3c";
const ACCESS: &str = "at-sentinel-9f8e7d";
const DEVICE: &str = "device-sentinel-0p9o8i";
const USER_CODE: &str = "WXYZ-1234";
const ROLE_A: &str = "acs:ram::111:role/monitoring";
const ROLE_B: &str = "acs:ram::222:role/platform-test";
const ROLE_C: &str = "acs:ram::333:role/platform-prod";

struct Script {
    base: String,
    polls: Vec<Value>,
    link_host: Option<String>,
    reject_refresh: bool,
    current_rt: String,
    rotations: usize,
    obtains: usize,
    /// Seconds an STS lives.
    sts_life: i64,
    /// Each security token ends with its role's name (`sts-token-3-platform-prod`): a fake SLS tells the roles apart.
    tag_role: bool,
    /// Roles `extra-0`… listed after the three (account 333), for an owner with more roles than one check asks.
    more_roles: usize,
    /// When set, every obtain (`obtain`), role list (`list`) or refresh (`refresh`) answers this instead.
    obtain: Option<(u16, Value)>,
    /// When set, every obtain's answer waits for it (a slow IDaaS).
    obtain_hold: Option<crate::ops::http::mock::Hold>,
    list: Option<(u16, Value)>,
    refresh: Option<(u16, Value)>,
}

impl Default for Script {
    fn default() -> Self {
        Script { base: String::new(), polls: vec![json!({"error": "authorization_pending"})], link_host: None, reject_refresh: false, current_rt: RT_1.into(), rotations: 0, obtains: 0, sts_life: 3600, tag_role: false, more_roles: 0, obtain: None, obtain_hold: None, list: None, refresh: None }
    }
}

fn id_token() -> String {
    let claims = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(json!({"name": "张三", "email": "zhang.san@example.invalid"}).to_string());
    format!("e30.{claims}.sig")
}

fn form(req: &Req) -> std::collections::HashMap<String, String> {
    url::form_urlencoded::parse(req.body.as_bytes()).into_owned().collect()
}

fn answer(script: &Arc<Mutex<Script>>, req: &Req) -> Resp {
    let mut s = script.lock().unwrap();
    let (path, query) = req.path.split_once('?').unwrap_or((&req.path, ""));
    let bearer_ok = req.header("authorization").is_some_and(|a| a.starts_with("Bearer at-sentinel"));
    match (req.method.as_str(), path) {
        ("GET", "/.well-known/cloud-idaas-configuration") => Resp::json(200, json!({"instance_id": "idaas_test01", "developer_api_endpoint": {"internet": s.base, "vpc": "ignored"}})),
        ("POST", "/api/v2/iauths_system/oauth2/device/code") => {
            let f = form(req);
            assert_eq!(f["client_id"], "iap_cloud_idaas_cli");
            assert_eq!(f["scope"], SCOPE);
            let host = s.link_host.clone().unwrap_or_else(|| s.base.clone());
            Resp::json(200, json!({"device_code": DEVICE, "user_code": USER_CODE, "verification_uri": format!("{host}/device"), "verification_uri_complete": format!("{host}/device?user_code={USER_CODE}"), "expires_in": 600, "interval": 1}))
        }
        ("POST", "/api/v2/iauths_system/oauth2/token") => {
            let f = form(req);
            if f["grant_type"] == DEVICE_GRANT {
                assert_eq!(f["device_code"], DEVICE);
                if !s.polls.is_empty() {
                    let next = s.polls.remove(0);
                    return Resp::json(400, next);
                }
                return Resp::json(200, json!({"access_token": ACCESS, "refresh_token": RT_1, "id_token": id_token(), "expires_in": 86400, "token_type": "Bearer"}));
            }
            assert_eq!(f["grant_type"], "refresh_token");
            if let Some((status, body)) = s.refresh.clone() {
                return Resp::json(status, body);
            }
            if s.reject_refresh || f["refresh_token"] != s.current_rt {
                return Resp::json(400, json!({"error": "invalid_grant"}));
            }
            s.rotations += 1;
            s.current_rt = format!("rt-sentinel-rotated-{}", s.rotations);
            Resp::json(200, json!({"access_token": format!("{ACCESS}-{}", s.rotations), "refresh_token": s.current_rt, "expires_in": 86400}))
        }
        ("GET", "/v2/idaas_test01/cloudAccountRoles/_/actions/listAssumableCloudAccountRoles") if bearer_ok && s.list.is_some() => {
            let (status, body) = s.list.clone().unwrap();
            Resp::json(status, body)
        }
        ("GET", "/v2/idaas_test01/cloudAccountRoles/_/actions/obtainAccessCredential") if bearer_ok && s.obtain.is_some() => {
            s.obtains += 1;
            let (status, body) = s.obtain.clone().unwrap();
            hold_obtain(&s, Resp::json(status, body))
        }
        ("GET", "/v2/idaas_test01/cloudAccountRoles/_/actions/listAssumableCloudAccountRoles") if bearer_ok => {
            let role = |arn: &str, account: &str, template: &str| json!({"cloudAccountRoleExternalId": arn, "cloudAccountName": account, "cloudAccountId": "1", "cloudPermissionTemplateName": template, "cloudAccountRoleName": template, "cloudAccountVendorType": "aliyun"});
            if query.contains("nextToken=p2") {
                let more = (0..s.more_roles).map(|i| role(&format!("acs:ram::333:role/extra-{i}"), &format!("extra-{i}"), "Flink-Reader"));
                Resp::json(200, json!({"entities": std::iter::once(role(ROLE_C, "platform-prod", "Flink-Reader")).chain(more).collect::<Vec<_>>()}))
            } else {
                Resp::json(200, json!({"entities": [role(ROLE_A, "Monitoring", "SNSoft-Dev"), role(ROLE_B, "platform-test", "Flink-Admin")], "nextToken": "p2"}))
            }
        }
        ("GET", "/v2/idaas_test01/cloudAccountRoles/_/actions/obtainAccessCredential") if bearer_ok => {
            s.obtains += 1;
            let n = s.obtains;
            let expires = now_ms() / 1000 + s.sts_life;
            let tag = if s.tag_role { format!("-{}", query.rsplit("%2F").next().unwrap_or("")) } else { String::new() };
            hold_obtain(&s, Resp::json(200, json!({"cloudAccountRoleAccessCredential": {"cloudAccountVendorType": "aliyun", "alibabaCloudStsToken": {"accessKeyId": format!("STS.id-{n}"), "accessKeySecret": format!("sts-secret-{n}"), "securityToken": format!("sts-token-{n}{tag}"), "expiration": "2026-11-30T12:00:00Z"}, "accessCredentialExpiresAt": expires}})))
        }
        (_, p) if p.starts_with("/v2/") => Resp::json(401, json!({"error": "unauthorized"})),
        _ => Resp::json(404, json!({})),
    }
}

fn hold_obtain(s: &Script, resp: Resp) -> Resp {
    match &s.obtain_hold {
        Some(hold) => resp.held(hold),
        None => resp,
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
    #[allow(clippy::await_holding_lock)]
    async fn new() -> Env {
        static SERIAL: Mutex<()> = Mutex::new(());
        let guard = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        reset();
        let script = Arc::new(Mutex::new(Script::default()));
        let seen = Arc::clone(&script);
        let mock = serve(move |req| answer(&seen, req)).await;
        script.lock().unwrap().base = mock.url.clone();
        *TEST_BASE.lock().unwrap() = Some(mock.url.clone());
        Env { mock, script, _guard: guard }
    }
    fn set(&self, change: impl FnOnce(&mut Script)) {
        change(&mut self.script.lock().unwrap());
    }
    fn sent(&self, path: &str) -> Vec<Req> {
        self.mock.requests().into_iter().filter(|r| r.path.starts_with(path)).collect()
    }
    fn obtains(&self) -> usize {
        self.script.lock().unwrap().obtains
    }
}

impl Drop for Env {
    fn drop(&mut self) {
        reset();
        *TEST_BASE.lock().unwrap() = None;
    }
}

fn reset() {
    sls::forget_able_roles();
    if let Some(login) = lock().login.take() {
        login.cancel.cancel();
    }
    *lock() = State::default();
    let _ = store().delete(SERVICE, SESSION);
    let _ = store().delete(SERVICE, CONFIG);
    *opener().write().unwrap() = record;
    OPENED.lock().unwrap().clear();
}

async fn until(what: impl Fn() -> bool) {
    for _ in 0..800 {
        if what() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("timed out waiting");
}

fn login_state() -> &'static str {
    status().login.map_or("none", |l| l.state)
}

async fn sign_in() {
    start_login(true).await.unwrap();
    until(|| login_state() != "waiting").await;
    assert_eq!(login_state(), "done");
}

fn stored_rt() -> String {
    session().map(|s| s.refresh_token.clone()).unwrap_or_default()
}

#[tokio::test]
async fn the_browser_sign_in_waits_through_pending_and_slow_down_then_signs_in() {
    let env = Env::new().await;
    env.set(|s| s.polls = vec![json!({"error": "authorization_pending"}), json!({"error": "slow_down"}), json!({"error": "authorization_pending"})]);
    let view = start_login(true).await.unwrap();
    assert_eq!(view.state, "waiting");
    assert_eq!(view.user_code, USER_CODE);
    assert!(view.link.ends_with(&format!("/device?user_code={USER_CODE}")) && view.link.starts_with(&env.mock.url));
    assert!(view.browser_opened);
    assert_eq!(*OPENED.lock().unwrap(), vec![view.link.clone()], "the link with the code is what opens");
    until(|| login_state() != "waiting").await;
    assert_eq!(login_state(), "done");
    assert_eq!(env.sent("/api/v2/iauths_system/oauth2/token").len(), 4);
    let st = status();
    assert!(st.signed_in);
    assert_eq!(st.user, Some(User { name: Some("张三".into()), email: Some("zhang.san@example.invalid".into()) }));
    assert_eq!(st.domain, DEFAULT_DOMAIN);
    assert_eq!(stored_rt(), RT_1);
    // Only the refresh token is kept: no access token on disk.
    let raw = store().get(SERVICE, SESSION).unwrap().unwrap();
    assert!(!raw.contains(ACCESS) && !raw.contains(DEVICE));
}

#[tokio::test]
async fn copy_the_link_starts_the_same_flow_without_opening_the_browser() {
    let env = Env::new().await;
    env.set(|s| s.polls = vec![]);
    let view = start_login(false).await.unwrap();
    assert!(!view.browser_opened);
    assert_eq!(view.user_code, USER_CODE);
    assert!(OPENED.lock().unwrap().is_empty());
    until(|| login_state() != "waiting").await;
    assert!(status().signed_in);
}

#[tokio::test]
async fn a_link_on_a_foreign_host_is_refused_and_never_opened() {
    let env = Env::new().await;
    env.set(|s| s.link_host = Some("https://evil.example".into()));
    let error = start_login(true).await.unwrap_err();
    assert_eq!(error.code, "IDAAS_BAD_LINK");
    assert!(OPENED.lock().unwrap().is_empty());
    assert!(status().login.is_none());
    assert!(!link_ok("https://evil.example/device", DEFAULT_DOMAIN));
    assert!(!link_ok(&format!("{}/device", env.mock.url.replace("http://", "http://user:pw@")), DEFAULT_DOMAIN));
}

#[tokio::test]
async fn an_expired_or_denied_link_ends_the_sign_in_without_a_session() {
    let env = Env::new().await;
    for (error, state) in [("expired_token", "expired"), ("access_denied", "denied")] {
        env.set(|s| s.polls = vec![json!({"error": "authorization_pending"}), json!({"error": error})]);
        start_login(false).await.unwrap();
        until(|| login_state() != "waiting").await;
        assert_eq!(login_state(), state);
        assert!(!status().signed_in);
        assert!(session().is_none());
    }
}

#[tokio::test]
async fn cancel_stops_the_polling() {
    let env = Env::new().await;
    env.set(|s| s.polls = vec![json!({"error": "authorization_pending"}); 1000]);
    start_login(false).await.unwrap();
    until(|| !env.sent("/api/v2/iauths_system/oauth2/token").is_empty()).await;
    cancel_login();
    assert_eq!(login_state(), "cancelled");
    let polls = env.sent("/api/v2/iauths_system/oauth2/token").len();
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(env.sent("/api/v2/iauths_system/oauth2/token").len() <= polls + 1);
    assert!(!status().signed_in);
}

#[tokio::test]
async fn every_refresh_stores_the_rotated_token_at_once() {
    let env = Env::new().await;
    sign_in().await;
    for round in 1..=2 {
        lock().access = None;
        list_roles().await.unwrap();
        assert_eq!(stored_rt(), format!("rt-sentinel-rotated-{round}"), "the new refresh token replaced the spent one");
    }
    assert_eq!(env.script.lock().unwrap().rotations, 2);
}

/// A caller that stops waiting (a time limit around it) must not cut a refresh in half: IDaaS has spent the old
/// refresh token by then, so the new one is stored all the same and the session goes on.
#[tokio::test]
async fn a_refresh_whose_caller_stopped_waiting_still_stores_the_rotated_token() {
    let env = Env::new().await;
    sign_in().await;
    instance().await.unwrap();
    // An IDaaS whose answers take a while: the caller is gone before the rotated token arrives.
    let script = Arc::clone(&env.script);
    let slow = crate::ops::http::mock::serve_slow(Duration::from_millis(500), move |req| answer(&script, req)).await;
    *TEST_BASE.lock().unwrap() = Some(slow.url.clone());
    lock().access = None;
    let caller = tokio::spawn(list_roles());
    until(|| slow.requests().iter().any(|r| r.path == TOKEN_PATH)).await;
    caller.abort();
    assert_eq!(stored_rt(), RT_1, "the answer is not in yet");
    until(|| lock().access.is_some()).await;
    assert_eq!(stored_rt(), "rt-sentinel-rotated-1", "the refresh went on without its caller");
    *TEST_BASE.lock().unwrap() = Some(env.mock.url.clone());
    lock().access = None;
    assert_eq!(list_roles().await.unwrap().len(), 3, "the next refresh uses the rotated token");
    assert_eq!((env.script.lock().unwrap().rotations, status().signed_in), (2, true));
}

#[tokio::test]
async fn a_refused_refresh_asks_for_a_new_sign_in() {
    let env = Env::new().await;
    sign_in().await;
    set_sls_auth_mode(AuthMode::Idaas).unwrap();
    env.set(|s| s.reject_refresh = true);
    lock().access = None;
    assert_eq!(list_roles().await.unwrap_err().code, "IDAAS_LOGIN_REQUIRED");
    assert!(!status().signed_in);
    assert_eq!(sls_role().unwrap_err().code, "IDAAS_LOGIN_REQUIRED");
    assert_eq!(sts(ROLE_A).await.err().unwrap().code, "IDAAS_LOGIN_REQUIRED");
    let message = login_required();
    assert!(message.message_zh.contains("设置 › 连接与凭据") && message.message_en.contains("IDaaS"));
}

#[tokio::test]
async fn roles_are_listed_across_pages() {
    let env = Env::new().await;
    sign_in().await;
    let roles = list_roles().await.unwrap();
    assert_eq!(roles.iter().map(|r| r.arn.as_str()).collect::<Vec<_>>(), vec![ROLE_A, ROLE_B, ROLE_C]);
    assert_eq!(roles[0], Role { arn: ROLE_A.into(), account_name: "Monitoring".into(), account_id: "1".into(), template_name: "SNSoft-Dev".into(), role_name: "SNSoft-Dev".into() });
    let pages = env.sent("/v2/idaas_test01/cloudAccountRoles/_/actions/listAssumableCloudAccountRoles");
    assert_eq!(pages.len(), 2);
    assert!(pages[0].path.contains("includePermissionTemplateRoles=true") && pages[0].path.contains("maxResults=100"));
    assert!(pages[1].path.contains("nextToken=p2"));
    assert!(status().roles_cached);
    // The role picked is kept with its names; one not offered is refused, in each language's own words.
    let st = select_role(ROLE_B).await.unwrap();
    assert_eq!(st.selected_role.unwrap().template_name, "Flink-Admin");
    let gone = select_role("acs:ram::9:role/other").await.unwrap_err();
    assert_eq!(gone.code, "INVALID_ARGS");
    assert_eq!(gone.message_zh, "你的 IDaaS 账号已经不能用这个角色了，请重新打开角色列表，另选一个。");
    assert_eq!(gone.message_en, "This role is no longer available to your IDaaS account. Open the role list again and pick another one.");
    assert_eq!(sls_role().unwrap().as_deref(), Some(ROLE_B), "idaas mode by default");
    set_sls_auth_mode(AuthMode::AccessKey).unwrap();
    assert_eq!(sls_role().unwrap(), None, "an explicit access_key choice is kept: never switched on its own");
    assert_eq!(status().sls_auth_mode, AuthMode::AccessKey);
    set_sls_auth_mode(AuthMode::Idaas).unwrap();
    assert_eq!(sls_role().unwrap().as_deref(), Some(ROLE_B));
}

#[tokio::test]
async fn sts_fields_are_read_and_twenty_concurrent_asks_obtain_once() {
    let env = Env::new().await;
    sign_in().await;
    let asks: Vec<_> = (0..20).map(|_| tokio::spawn(async { sts(ROLE_A).await.map(|s| s.access_key_id.clone()) })).collect();
    for ask in asks {
        assert_eq!(ask.await.unwrap().unwrap(), "STS.id-1");
    }
    assert_eq!(env.obtains(), 1);
    let s = sts(ROLE_A).await.unwrap();
    assert_eq!((s.access_key_secret.as_str(), s.security_token.as_str()), ("sts-secret-1", "sts-token-1"));
    assert!((s.expires_at - now_ms() - 3_600_000).abs() < 5_000);
    let sent = &env.sent("/v2/idaas_test01/cloudAccountRoles/_/actions/obtainAccessCredential")[0];
    assert!(sent.path.contains("cloudAccountRoleExternalId=acs%3Aram%3A%3A111%3Arole%2Fmonitoring"));
    // Another role is its own credential.
    sts(ROLE_B).await.unwrap();
    assert_eq!(env.obtains(), 2);
}

#[tokio::test]
async fn an_sts_with_less_than_twenty_minutes_left_is_renewed() {
    let env = Env::new().await;
    sign_in().await;
    env.set(|s| s.sts_life = 10 * 60);
    sts(ROLE_A).await.unwrap();
    sts(ROLE_A).await.unwrap();
    assert_eq!(env.obtains(), 2);
    env.set(|s| s.sts_life = 3600);
    sts(ROLE_A).await.unwrap();
    sts(ROLE_A).await.unwrap();
    assert_eq!(env.obtains(), 3);
}

/// A fake SLS that refuses `sts-token-1` as expired and answers any other token.
async fn fake_sls() -> Mock {
    serve(|req| {
        if req.header("x-acs-security-token") == Some("sts-token-1") {
            return Resp::json(401, json!({"errorCode": "SecurityTokenExpired", "errorMessage": "Security token expired"}));
        }
        Resp::json(200, json!({"count": 1, "total": 1, "projects": [{"projectName": "platform-uat-aliyun-logs", "region": "ap-southeast-1", "status": "Normal"}]}))
    })
    .await
}

#[tokio::test]
async fn sls_drops_an_expired_sts_obtains_a_new_one_and_retries_once() {
    let env = Env::new().await;
    sign_in().await;
    let slsd = fake_sls().await;
    let t = sls::Target::at(&slsd.url, None, None).with_role(ROLE_A);
    let projects = sls::projects(&t, None, None, None).await.unwrap();
    assert_eq!(projects.projects[0].name, "platform-uat-aliyun-logs");
    assert_eq!(env.obtains(), 2);
    let sent = slsd.requests();
    assert_eq!(sent.len(), 2);
    assert_eq!(sent[1].header("x-acs-security-token"), Some("sts-token-2"));
    assert!(sent[1].header("authorization").unwrap().starts_with("LOG STS.id-2:"));
}

#[tokio::test]
async fn sls_fails_after_one_retry_when_the_new_sts_is_refused_too() {
    let env = Env::new().await;
    sign_in().await;
    let slsd = serve(|_| Resp::json(401, json!({"errorCode": "InvalidSecurityToken", "errorMessage": "bad"}))).await;
    let t = sls::Target::at(&slsd.url, None, None).with_role(ROLE_A);
    let e = sls::projects(&t, None, None, None).await.unwrap_err();
    // The role's temporary credentials, never the AccessKey; nor an expired sign-in (IDaaS gave them just now).
    assert_eq!(e.code, "IDAAS_STS_REJECTED");
    assert!(e.message_en.contains("InvalidSecurityToken") && !e.message_en.contains("Sign in to IDaaS again"), "{}", e.message_en);
    assert!(e.message_en.contains("SNSoft-Dev") || e.message_en.contains("monitoring"), "{}", e.message_en);
    assert!(!e.message_en.contains("AccessKey") && !e.message_zh.contains("AccessKey"), "{}", e.message_en);
    assert_eq!(slsd.requests().len(), 2);
    assert_eq!(env.obtains(), 2);
}

#[tokio::test]
async fn twenty_concurrent_sls_calls_with_no_sts_obtain_once() {
    let env = Env::new().await;
    sign_in().await;
    let slsd = serve(|_| Resp::json(200, json!({"count": 0, "total": 0, "projects": []}))).await;
    let t = Arc::new(sls::Target::at(&slsd.url, None, None).with_role(ROLE_A));
    let calls: Vec<_> = (0..20).map(|_| {
        let t = Arc::clone(&t);
        tokio::spawn(async move { sls::projects(&t, None, None, None).await.map(drop) })
    }).collect();
    for call in calls {
        call.await.unwrap().unwrap();
    }
    assert_eq!(env.obtains(), 1);
    assert_eq!(slsd.requests().len(), 20);
}

#[tokio::test]
async fn the_cache_identity_names_the_role_and_address_not_the_sts() {
    let _env = Env::new().await;
    let a = sls::Target::at("http://127.0.0.1:1", None, Some("p1")).with_role(ROLE_A);
    let a_again = sls::Target::at("http://127.0.0.1:1", Some("other-sts"), Some("p1")).with_role(ROLE_A);
    assert_eq!(a.cache_identity(), a_again.cache_identity());
    assert_ne!(a.cache_identity(), sls::Target::at("http://127.0.0.1:1", None, Some("p1")).with_role(ROLE_B).cache_identity());
    assert_ne!(a.cache_identity(), sls::Target::at("http://127.0.0.1:1", None, Some("p2")).with_role(ROLE_A).cache_identity());
    assert_ne!(a.cache_identity(), sls::Target::at("http://127.0.0.1:1", None, Some("p1")).cache_identity());
}

#[tokio::test]
async fn sign_out_clears_the_session_and_every_cache() {
    let env = Env::new().await;
    sign_in().await;
    list_roles().await.unwrap();
    select_role(ROLE_A).await.unwrap();
    sts(ROLE_A).await.unwrap();
    set_sls_auth_mode(AuthMode::Idaas).unwrap();
    assert!(status().sts_expires_at.is_some());
    let st = sign_out();
    assert!(!st.signed_in && st.user.is_none() && st.selected_role.is_none() && !st.roles_cached && st.sts_expires_at.is_none() && st.login.is_none());
    assert_eq!(store().get(SERVICE, SESSION).unwrap(), None);
    assert!(lock().access.is_none() && lock().sts.is_empty());
    // The domain and the SLS mode stay: SLS now asks for a sign-in instead of falling back to the AccessKey.
    assert_eq!(st.sls_auth_mode, AuthMode::Idaas);
    assert_eq!(sls_role().unwrap_err().code, "IDAAS_LOGIN_REQUIRED");
    // Signed in again, a fresh STS is obtained.
    sign_in().await;
    select_role(ROLE_A).await.unwrap();
    sts(ROLE_A).await.unwrap();
    assert_eq!(env.obtains(), 2);
}

#[tokio::test]
async fn the_domain_is_the_company_default_editable_and_a_change_signs_out() {
    let _env = Env::new().await;
    assert_eq!(status().domain, "0pqrdesg.cloud-idaas.com");
    sign_in().await;
    assert_eq!(set_domain("ftp://x.example").unwrap_err().code, "INVALID_ARGS");
    assert_eq!(set_domain("no_dots").unwrap_err().code, "INVALID_ARGS");
    assert!(status().signed_in, "a refused domain changes nothing");
    let st = set_domain("https://other.cloud-idaas.com/").unwrap();
    assert_eq!(st.domain, "other.cloud-idaas.com");
    assert!(!st.signed_in);
    assert_eq!(check_domain(" 0PQRDESG.cloud-idaas.com ").unwrap(), "0pqrdesg.cloud-idaas.com");
}

#[tokio::test]
async fn the_developer_api_must_be_an_aliyun_https_host() {
    let _env = Env::new().await;
    assert!(api_ok("https://eiam-developerapi.ap-southeast-1.aliyuncs.com"));
    assert!(!api_ok("http://eiam-developerapi.ap-southeast-1.aliyuncs.com"));
    assert!(!api_ok("https://aliyuncs.com.evil.example"));
    assert!(!api_ok("https://user@eiam-developerapi.ap-southeast-1.aliyuncs.com"));
}

#[test]
fn an_ai_call_is_refused_by_every_owner_only_command_and_none_is_a_tool() {
    use crate::ai_bridge::{CallContext, CALL};
    let rt = tokio::runtime::Runtime::new().unwrap();
    let ctx = || Arc::new(CallContext { client: "c".into(), tool: "x", reason: None, authorized: Default::default(), audit_id: Default::default(), granted: Default::default(), dialogs: Default::default(), committing: Default::default(), import_held: Default::default() });
    let codes: Vec<String> = rt.block_on(CALL.scope(ctx(), async {
        vec![
            commands::aliyun_idaas_status().unwrap_err().code,
            commands::aliyun_idaas_start_login(true).await.unwrap_err().code,
            commands::aliyun_idaas_open_login_link().unwrap_err().code,
            commands::aliyun_idaas_cancel_login().unwrap_err().code,
            commands::aliyun_idaas_list_roles().await.unwrap_err().code,
            commands::aliyun_idaas_select_role(ROLE_A.into()).await.unwrap_err().code,
            commands::aliyun_idaas_set_domain("x.example.com".into()).unwrap_err().code,
            commands::aliyun_idaas_sign_out().unwrap_err().code,
            commands::sls_set_auth_mode(AuthMode::Idaas).unwrap_err().code,
        ]
    }));
    assert_eq!(codes.len(), commands::COMMANDS.len());
    assert!(codes.iter().all(|c| c == "OWNER_ONLY"), "{codes:?}");
    let manifest = crate::ai_bridge::registry::manifest();
    let forbidden = manifest["aiForbiddenCommands"].as_array().unwrap();
    for command in commands::COMMANDS {
        assert!(forbidden.iter().any(|f| f == command), "{command} must be UI only");
        assert!(!manifest["tools"].as_array().unwrap().iter().any(|t| t["uiCommand"] == command), "{command} is no tool");
    }
}

#[tokio::test]
async fn twenty_concurrent_sls_calls_on_an_sts_about_to_expire_renew_it_once() {
    let env = Env::new().await;
    sign_in().await;
    env.set(|s| s.sts_life = 5 * 60);
    sts(ROLE_A).await.unwrap();
    env.set(|s| s.sts_life = 3600);
    let slsd = fake_sls().await;
    let t = Arc::new(sls::Target::at(&slsd.url, None, None).with_role(ROLE_A));
    let calls: Vec<_> = (0..20)
        .map(|_| {
            let t = Arc::clone(&t);
            tokio::spawn(async move { sls::projects(&t, None, None, None).await.map(drop) })
        })
        .collect();
    for call in calls {
        call.await.unwrap().unwrap();
    }
    assert_eq!(env.obtains(), 2, "one renewal for all twenty");
    assert!(slsd.requests().iter().all(|r| r.header("x-acs-security-token") == Some("sts-token-2")));
}

#[tokio::test]
async fn open_the_link_again_reopens_the_waiting_link_after_the_host_check() {
    let env = Env::new().await;
    env.set(|s| s.polls = vec![json!({"error": "authorization_pending"}); 1000]);
    // Nothing waiting: said in each language's own words (never 「参数不对：」 with English after it).
    let none = open_login_link().unwrap_err();
    assert_eq!((none.code.as_str(), none.retryable), ("INVALID_ARGS", false), "nothing is waiting");
    assert_eq!(none.message_zh, "现在没有在等的 IDaaS 登录，请重新登录。");
    assert_eq!(none.message_en, "No IDaaS sign-in is waiting. Start the sign-in again.");
    let view = start_login(false).await.unwrap();
    assert!(!view.browser_opened);
    let again = open_login_link().unwrap();
    assert!(again.browser_opened);
    assert_eq!(*OPENED.lock().unwrap(), vec![view.link.clone()]);
    // A link no longer on the configured domain (the domain changed under it) is never opened.
    lock().login.as_mut().unwrap().view.link = "https://evil.example/device?user_code=X".into();
    assert_eq!(open_login_link().unwrap_err().code, "IDAAS_BAD_LINK");
    assert_eq!(OPENED.lock().unwrap().len(), 1);
    cancel_login();
    assert_eq!(open_login_link().unwrap_err(), none, "a sign-in cancelled is no longer waiting");
}

#[tokio::test]
async fn sls_uses_idaas_unless_access_key_was_chosen() {
    let _env = Env::new().await;
    assert_eq!(sls_auth_mode(), AuthMode::Idaas, "nothing stored: IDaaS");
    // A config kept before the mode existed (no field) reads as IDaaS too.
    store().save(SERVICE, CONFIG, r#"{"domain":"idaas.example.com"}"#).unwrap();
    assert_eq!(sls_auth_mode(), AuthMode::Idaas);
    set_sls_auth_mode(AuthMode::AccessKey).unwrap();
    assert_eq!(sls_auth_mode(), AuthMode::AccessKey, "the owner's choice is kept");
    assert_eq!(sls_role().unwrap(), None);
}

// --- a role SLS refuses (owner report 2026-12-06: "Role: Monitoring" got the AccessKey message) ------------------

const DENIED: &str = "denied by sts or ram, action: log:GetLogStoreHistogram, resource: acs:log:ap-southeast-1:333:project/p1/logstore/s1";

/// A fake SLS that lets the roles whose token ends with one of `able` read everything and refuses the rest as
/// SLS does (`Unauthorized`); `logs_only`: those roles may read logs but not the histogram.
async fn role_sls(able: &'static [&'static str], logs_only: &'static [&'static str], message: &'static str) -> Mock {
    serve(move |req| {
        let token = req.header("x-acs-security-token").unwrap_or("");
        let histogram = req.path.contains("type=histogram");
        let may = able.iter().any(|r| token.ends_with(r)) || (!histogram && logs_only.iter().any(|r| token.ends_with(r)));
        if !may {
            return Resp::json(401, json!({"errorCode": "Unauthorized", "errorMessage": message}));
        }
        if histogram {
            return Resp::json(200, json!([{"from": 1, "to": 2, "count": 3, "progress": "Complete"}])).with("x-log-progress", "Complete");
        }
        Resp::json(200, json!([{"n": "474"}])).with("x-log-progress", "Complete")
    })
    .await
}

fn search() -> sls::Search<'static> {
    sls::Search { project: "p1", logstore: "s1", from: 1, to: 2, query: Some("_container_name_:apisix AND grpcStatusHdr:12"), topic: None }
}

fn sent_by(slsd: &Mock, role_tail: &str) -> usize {
    slsd.requests().iter().filter(|r| r.header("x-acs-security-token").is_some_and(|t| t.ends_with(role_tail))).count()
}

fn query_of(req: &Req) -> std::collections::HashMap<String, String> {
    url::form_urlencoded::parse(req.path.split_once('?').map_or("", |(_, q)| q).as_bytes()).into_owned().collect()
}

#[tokio::test]
async fn a_refused_role_is_named_and_the_owners_roles_that_can_read_are_offered_once_checked() {
    let env = Env::new().await;
    env.set(|s| s.tag_role = true);
    sign_in().await;
    select_role(ROLE_A).await.unwrap();
    let slsd = role_sls(&["platform-prod"], &[], DENIED).await;
    let t = sls::Target::at(&slsd.url, None, None).with_role(ROLE_A);
    let e = sls::histogram(&t, &search()).await.unwrap_err();
    assert_eq!(e.code, "ROLE_DENIED");
    assert!(e.message_en.contains("The current role Monitoring · SNSoft-Dev is not allowed") && e.message_en.contains("log:GetLogStoreHistogram"), "{}", e.message_en);
    assert!(e.message_en.contains("These roles of yours can read it: platform-prod · Flink-Reader"), "{}", e.message_en);
    assert!(e.message_zh.contains("当前角色 Monitoring · SNSoft-Dev 没有权限") && e.message_zh.contains("platform-prod · Flink-Reader"), "{}", e.message_zh);
    for text in [&e.message_en, &e.message_zh] {
        assert!(!text.contains("AccessKey") && !text.contains("Connections and credentials") && !text.contains("连接与凭据"), "{text}");
    }
    let details = e.details.as_deref().unwrap();
    assert_eq!(details["candidates"].as_array().unwrap().iter().map(|c| c["arn"].as_str().unwrap()).collect::<Vec<_>>(), vec![ROLE_C]);
    assert_eq!(details["role"], "Monitoring · SNSoft-Dev");
    assert_eq!(details["action"], "log:GetLogStoreHistogram");
    let fix = details["fix"].as_str().unwrap();
    assert!(fix.contains("Switch role dialog") && fix.contains("An AI cannot switch roles"));
    assert_eq!(details["unchecked"], 0);
    // Only roles in the refused resource's account (333) are tried: platform-test (222) is not.
    assert_eq!((sent_by(&slsd, "platform-prod"), sent_by(&slsd, "platform-test")), (2, 0));
    // The other role is asked the least that tells: the chart and one log, `*` over the range's end, never the owner's query.
    let asked: Vec<_> = slsd.requests().iter().filter(|r| r.header("x-acs-security-token").is_some_and(|t| t.ends_with("platform-prod"))).map(query_of).collect();
    assert_eq!(asked.iter().map(|q| (q["type"].as_str(), q["query"].as_str(), q["from"].as_str(), q["to"].as_str())).collect::<Vec<_>>(), vec![("histogram", "*", "1", "2"), ("log", "*", "1", "2")]);
    assert_eq!(asked[1]["line"], "1");
    // Names only: no credential of either role is in what the UI and the AI are given.
    let given = serde_json::to_string(&e).unwrap();
    for secret in ["sts-token", "sts-secret", "STS.id", RT_1, ACCESS] {
        assert!(!given.contains(secret), "{given}");
    }
    // Asked again: the check is remembered, nothing is sent for the other roles; the role in use stays (no switch).
    let again = sls::histogram(&t, &search()).await.unwrap_err();
    assert_eq!(again.details.as_deref().unwrap()["candidates"].as_array().unwrap().len(), 1);
    assert_eq!(sent_by(&slsd, "platform-prod"), 2);
    assert_eq!(sls_role().unwrap().as_deref(), Some(ROLE_A));
}

#[tokio::test]
async fn a_refused_role_with_no_other_role_able_says_so() {
    let env = Env::new().await;
    env.set(|s| s.tag_role = true);
    sign_in().await;
    select_role(ROLE_A).await.unwrap();
    // No account in the message: every other role is tried.
    let slsd = role_sls(&[], &[], "denied by sts or ram, action: log:GetLogStoreLogs").await;
    let t = sls::Target::at(&slsd.url, None, None).with_role(ROLE_A);
    let e = sls::logs(&t, &search(), Some(10), None, true).await.unwrap_err();
    assert_eq!(e.code, "ROLE_DENIED");
    assert!(e.message_en.ends_with(" None of your other roles can read this either. Ask an administrator to grant the current role the log:GetLogStoreLogs permission."), "{}", e.message_en);
    assert!(e.message_zh.ends_with("你的其他角色也都读不了这里。请管理员给当前角色开通 log:GetLogStoreLogs 权限。"), "{}", e.message_zh);
    // The owner is on the Logs page already and the other roles were just checked: nothing sends them there to switch.
    for text in [&e.message_en, &e.message_zh] {
        assert!(!text.contains("Logs page") && !text.contains("日志页"), "{text}");
    }
    assert!(e.details.as_deref().unwrap()["candidates"].as_array().unwrap().is_empty());
    assert_eq!(e.details.as_deref().unwrap()["unchecked"], 0);
    assert_eq!((sent_by(&slsd, "platform-prod"), sent_by(&slsd, "platform-test")), (1, 1));
    // SLS did not name the action: the permission asked for is "this one".
    let unnamed = role_sls(&[], &[], "denied by sts or ram").await;
    let e = sls::logs(&sls::Target::at(&unnamed.url, None, None).with_role(ROLE_A), &search(), Some(10), None, true).await.unwrap_err();
    assert!(e.message_zh.ends_with("你的其他角色也都读不了这里。请管理员给当前角色开通这项权限。"), "{}", e.message_zh);
    assert!(e.message_en.ends_with(" None of your other roles can read this either. Ask an administrator to grant the current role this permission."), "{}", e.message_en);
}

#[tokio::test]
async fn a_role_that_can_only_read_the_histogram_is_not_offered() {
    let env = Env::new().await;
    env.set(|s| s.tag_role = true);
    sign_in().await;
    select_role(ROLE_A).await.unwrap();
    let slsd = serve(|req| {
        if req.path.contains("type=histogram") && req.header("x-acs-security-token").is_some_and(|t| t.ends_with("platform-prod")) {
            return Resp::json(200, json!([]));
        }
        Resp::json(403, json!({"errorCode":"Unauthorized", "errorMessage":DENIED}))
    }).await;
    let target = sls::Target::at(&slsd.url, None, None).with_role(ROLE_A);
    let error = sls::histogram(&target, &search()).await.unwrap_err();
    assert_eq!(error.code, "ROLE_DENIED");
    assert_eq!(error.details.as_deref().unwrap()["candidates"], json!([]));
    assert_eq!(sent_by(&slsd, "platform-prod"), 2);
}

#[tokio::test]
async fn an_idaas_signature_error_names_the_role_without_access_key_copy_or_a_sign_in() {
    let _env = Env::new().await;
    sign_in().await;
    select_role(ROLE_A).await.unwrap();
    let slsd = serve(|_| Resp::json(403, json!({"errorCode":"InvalidAccessKeyId.NotFound", "errorMessage":"fixture"}))).await;
    let target = sls::Target::at(&slsd.url, None, None).with_role(ROLE_A);
    let error = sls::histogram(&target, &search()).await.unwrap_err();
    assert_eq!(error.code, "IDAAS_STS_REJECTED");
    assert!(error.message_zh.contains("InvalidAccessKeyId.NotFound") && error.message_zh.contains("重新登录多半没用"), "{}", error.message_zh);
    assert!(error.message_en.contains("Monitoring · SNSoft-Dev"));
    // SLS's own code is quoted; no AccessKey advice.
    assert!(!error.message_en.contains("rejected the AccessKey") && !error.message_en.contains("Connections and credentials"), "{}", error.message_en);
    assert!(!error.message_zh.contains("拒绝了 AccessKey") && !error.message_zh.contains("连接与凭据"), "{}", error.message_zh);
    // 复制给管理员 names the role and SLS's words, never a token.
    let admin = error.details.as_deref().unwrap()["forAdmin"]["zh"].as_str().unwrap().to_owned();
    assert!(admin.contains("Monitoring") && admin.contains("UID 111") && admin.contains("InvalidAccessKeyId.NotFound"), "{admin}");
    token_free(&admin);
    assert_eq!(slsd.requests().len(), 1);
}

#[tokio::test]
async fn the_access_key_path_keeps_its_own_message() {
    let _env = Env::new().await;
    let slsd = role_sls(&[], &[], DENIED).await;
    let t = sls::Target::at(&slsd.url, None, None);
    let e = sls::histogram(&t, &search()).await.unwrap_err();
    assert_eq!(e.code, "CREDENTIALS_REJECTED");
    assert!(e.message_en.starts_with("SLS rejected the AccessKey") && e.message_en.contains("Connections and credentials"), "{}", e.message_en);
    assert!(e.details.is_none());
}

/// The app's places with an SLS target in IDaaS mode at a fake SLS.
struct RolePlaces(String);

impl crate::ops::Places for RolePlaces {
    fn vault(&self, _: &str, _: &str) -> Result<crate::ops::vault::Target, BridgeError> {
        Err(BridgeError::invalid("not in this test"))
    }
    fn argocd(&self, _: &str, _: &str) -> Result<crate::ops::argocd::Target, BridgeError> {
        Err(BridgeError::invalid("not in this test"))
    }
    fn jenkins(&self) -> Result<crate::ops::jenkins::Target, BridgeError> {
        Err(BridgeError::invalid("not in this test"))
    }
    fn grafana(&self) -> Result<crate::ops::grafana::Target, BridgeError> {
        Err(BridgeError::invalid("not in this test"))
    }
    fn sls(&self) -> Result<sls::Target, BridgeError> {
        Ok(sls::Target::at(&self.0, None, None).with_role(ROLE_A))
    }
    fn address(&self, _: &str, _: &str, _: crate::sites::Endpoint) -> Option<String> {
        None
    }
    fn record(&self, _: &str, _: &str, _: crate::sites::Endpoint, _: &str, _: &'static str) {}
}

#[tokio::test]
async fn a_role_that_may_read_logs_but_not_the_histogram_gets_the_count_and_the_logs() {
    let env = Env::new().await;
    env.set(|s| s.tag_role = true);
    sign_in().await;
    select_role(ROLE_A).await.unwrap();
    let slsd = role_sls(&[], &["monitoring"], DENIED).await;
    let places = RolePlaces(slsd.url.clone());
    let args = json!({ "project": "p1", "logstore": "s1", "from": 1_700_000_000, "to": 1_700_003_600, "query": "_container_name_:apisix AND grpcStatusHdr:12", "by_level": true, "hint": false });
    // The tool the UI and the AI both run: the count from the logs, the chart said to be unavailable for this role.
    let out = crate::ops::tools::run("sls_histogram", args, &places).await.unwrap();
    assert_eq!((out["total"].clone(), out["buckets"].clone(), out["complete"].clone()), (json!(474), json!([]), json!(true)), "{out}");
    assert_eq!(out["chartDenied"]["code"], "ROLE_DENIED");
    assert!(out["chartDenied"]["message_en"].as_str().unwrap().contains("Monitoring · SNSoft-Dev"), "{out}");
    let counted = slsd.requests().into_iter().find(|r| r.path.contains("type=log")).unwrap();
    let q: std::collections::HashMap<String, String> = url::form_urlencoded::parse(counted.path.split_once('?').unwrap().1.as_bytes()).into_owned().collect();
    assert_eq!(q["query"], "_container_name_:apisix AND grpcStatusHdr:12 | select count(*) as n");
    let logs = crate::ops::tools::run("sls_logs", json!({ "project": "p1", "logstore": "s1", "from": 1_700_000_000, "to": 1_700_003_600 }), &places).await.unwrap();
    assert!(logs["logs"].is_array(), "{logs}");
}

struct AllowSls;

#[async_trait::async_trait]
impl crate::ops::tools::Gate for AllowSls {
    async fn check(
        &self,
        _: &crate::ai_bridge::Capability,
        _: Option<&str>,
        _: Option<&str>,
        _: crate::ai_bridge::ConfirmSummary,
    ) -> Result<(), BridgeError> {
        Ok(())
    }

    fn refuses(&self, _tool: &str, _: &crate::ai_bridge::Capability, _: Option<&str>, _: Option<&str>) -> bool {
        false
    }
}

#[tokio::test]
async fn mcp_and_the_ui_share_role_denials_and_keep_logs_when_the_sql_count_fails() {
    let env = Env::new().await;
    env.set(|s| s.tag_role = true);
    sign_in().await;
    select_role(ROLE_A).await.unwrap();
    let slsd = serve(|req| {
        let query = url::form_urlencoded::parse(req.path.split_once('?').unwrap().1.as_bytes())
            .into_owned().collect::<std::collections::HashMap<_, _>>();
        if req.header("x-acs-security-token").is_some_and(|token| token.ends_with("platform-prod")) {
            return Resp::json(200, json!([]));
        }
        if query["type"] == "histogram" || query["query"].starts_with("blocked") {
            return Resp::json(403, json!({"errorCode":"Unauthorized", "errorMessage":DENIED}));
        }
        if query["query"].contains("count(*)") {
            return Resp::json(400, json!({"errorCode":"SQLError", "errorMessage":"analytics unavailable"}));
        }
        Resp::json(200, json!([{"__time__":"1700000001", "message":"fixture log"}]))
            .with("x-log-progress", "Complete")
    }).await;
    let places = RolePlaces(slsd.url.clone());
    let args = json!({"project":"p1", "logstore":"s1", "from":1700000000, "to":1700003600, "hint":false});
    let ui = crate::ops::tools::run("sls_histogram", args.clone(), &places).await.unwrap();
    let mcp = crate::ops::tools::call_tool("sls_histogram", args.clone(), &AllowSls, &places).await.unwrap();
    assert_eq!(ui, mcp);
    // The count could not be read: unknown, and not said to be whole.
    assert_eq!((mcp["total"].clone(), mcp["complete"].clone()), (Value::Null, json!(false)), "{mcp}");
    assert_eq!(mcp["buckets"], json!([]));
    for secret in ["sts-token", "sts-secret", "STS.id", RT_1, ACCESS] {
        assert!(!mcp.to_string().contains(secret), "{mcp}");
    }
    assert_eq!(mcp["chartDenied"]["details"]["candidates"][0]["arn"], ROLE_C);
    let logs = crate::ops::tools::call_tool("sls_logs", args.clone(), &AllowSls, &places).await.unwrap();
    assert_eq!(logs["logs"][0]["fields"]["message"], "fixture log");
    assert_eq!(logs["count"], 1);
    let mut blocked = args;
    blocked["query"] = json!("blocked");
    let ui = crate::ops::tools::run("sls_logs", blocked.clone(), &places).await.unwrap_err();
    let mcp = crate::ops::tools::call_tool("sls_logs", blocked, &AllowSls, &places).await.unwrap_err();
    assert_eq!(ui.code, "ROLE_DENIED");
    assert_eq!(ui.message_en, mcp.message_en);
    assert!(mcp.message_en.contains("Monitoring · SNSoft-Dev"));
    assert_eq!(ui.details, mcp.details);
    assert_eq!(mcp.details.as_deref().unwrap()["candidates"][0]["arn"], ROLE_C);
}

/// A 401 or 403 with no SLS code (a page from something on the way): in IDaaS mode, on the one path the UI and the AI
/// share, the role is named and SLS is said to give no reason (retry, or another role), with no AccessKey or Settings
/// words and no other role asked; the AccessKey keeps its own words exactly.
#[tokio::test]
async fn a_refusal_with_no_sls_code_names_the_role_and_the_access_key_keeps_its_words() {
    let env = Env::new().await;
    env.set(|s| s.tag_role = true);
    sign_in().await;
    select_role(ROLE_A).await.unwrap();
    let page = "<html><head><title>Access blocked</title></head><body>blocked</body></html>";
    let slsd = serve(move |req| Resp::text(if req.path.contains("type=histogram") { 401 } else { 403 }, page)).await;
    let places = RolePlaces(slsd.url.clone());
    let args = json!({ "project": "p1", "logstore": "s1", "from": 1_700_000_000, "to": 1_700_003_600, "hint": false });
    for (tool, status) in [("sls_histogram", 401), ("sls_logs", 403)] {
        let ui = crate::ops::tools::run(tool, args.clone(), &places).await.unwrap_err();
        let mcp = crate::ops::tools::call_tool(tool, args.clone(), &AllowSls, &places).await.unwrap_err();
        let said = |e: &BridgeError| (e.code.clone(), e.message_zh.clone(), e.message_en.clone(), e.retryable, e.details.clone());
        assert_eq!(said(&ui), said(&mcp));
        assert_eq!((ui.code.as_str(), ui.retryable), ("ROLE_REFUSED", true));
        assert_eq!(ui.message_zh, format!("SLS 拒绝了当前角色 Monitoring · SNSoft-Dev 的请求（HTTP {status}），没有说明原因。可以重试，或换一个角色。"));
        assert_eq!(ui.message_en, format!("SLS refused the request from the current role Monitoring · SNSoft-Dev (HTTP {status}) without giving a reason. Retry, or switch to another role."));
        let details = ui.details.as_deref().unwrap();
        assert_eq!(details["candidates"], json!([]));
        assert!(details["fix"].as_str().unwrap().contains("An AI cannot switch roles"), "{details}");
    }
    // Only the role in use sent anything (each tool once from the UI, once from the AI): no other role was asked.
    assert_eq!((sent_by(&slsd, "monitoring"), sent_by(&slsd, "platform-prod"), sent_by(&slsd, "platform-test")), (4, 0, 0));
    // The AccessKey keeps the words it always had (the shared HTTP ones, scrubbed as ever), exactly.
    let t = sls::Target::at(&slsd.url, None, None);
    let rejected = sls::histogram(&t, &search()).await.unwrap_err();
    assert_eq!(rejected, crate::ops::http::status_error("SLS", 401, page));
    assert_eq!((rejected.code.as_str(), rejected.message_zh.as_str()), ("CREDENTIALS_REJECTED", "SLS 拒绝了凭据（过期或填错），请到 设置 › 连接与凭据 重新填写：Access blocked"));
    assert!(rejected.message_en.starts_with("SLS rejected the credentials (expired or wrong); update them in Settings › Connections and credentials"), "{}", rejected.message_en);
    let forbidden = sls::logs(&t, &search(), Some(10), None, true).await.unwrap_err();
    assert_eq!(forbidden, crate::ops::http::status_error("SLS", 403, page));
    assert_eq!((forbidden.code.as_str(), forbidden.message_zh.as_str()), ("FORBIDDEN", "SLS 拒绝了这次操作：凭据没有这个权限，或已经失效：Access blocked"));
}

/// SLS refuses only the chart, with no SLS code: no permission verdict, so it is not the chart's refusal (chartDenied
/// says the role lacks a permission): the page and the AI both get the same ROLE_REFUSED for the chart, no other role
/// is asked, and the logs still read.
#[tokio::test]
async fn a_chart_refused_with_no_sls_code_is_said_so_and_the_logs_still_read() {
    let env = Env::new().await;
    env.set(|s| s.tag_role = true);
    sign_in().await;
    select_role(ROLE_A).await.unwrap();
    let slsd = serve(|req| if req.path.contains("type=histogram") { Resp::text(403, "<html><body>blocked</body></html>") } else { Resp::json(200, json!([{"__time__": "1700000001", "message": "fixture log"}])).with("x-log-progress", "Complete") }).await;
    let places = RolePlaces(slsd.url.clone());
    let args = json!({ "project": "p1", "logstore": "s1", "from": 1_700_000_000, "to": 1_700_003_600, "hint": false });
    let ui = crate::ops::tools::run("sls_histogram", args.clone(), &places).await.unwrap_err();
    let mcp = crate::ops::tools::call_tool("sls_histogram", args.clone(), &AllowSls, &places).await.unwrap_err();
    assert_eq!(ui, mcp);
    assert_eq!((ui.code.as_str(), ui.retryable), ("ROLE_REFUSED", true));
    assert_eq!(ui.message_zh, "SLS 拒绝了当前角色 Monitoring · SNSoft-Dev 的请求（HTTP 403），没有说明原因。可以重试，或换一个角色。");
    let logs = crate::ops::tools::run("sls_logs", args, &places).await.unwrap();
    assert_eq!(logs["logs"].as_array().map(Vec::len), Some(1));
    assert_eq!((sent_by(&slsd, "platform-prod"), sent_by(&slsd, "platform-test")), (0, 0));
}

// --- independent review 2026-12-07: what a refusal is, how the other roles are asked, region lookup ------------------

/// Throttling is not a refusal, whatever its HTTP status: the role is told to wait, and no other role is asked.
#[tokio::test]
async fn a_throttled_role_is_told_to_wait_and_no_other_role_is_asked() {
    let env = Env::new().await;
    env.set(|s| s.tag_role = true);
    sign_in().await;
    select_role(ROLE_A).await.unwrap();
    let slsd = serve(|_| Resp::json(403, json!({"errorCode": "ReadQuotaExceed", "errorMessage": "Project read quota exceed"}))).await;
    let t = sls::Target::at(&slsd.url, None, None).with_role(ROLE_A);
    let e = sls::histogram(&t, &search()).await.unwrap_err();
    assert_eq!((e.code.as_str(), e.retryable, e.details.is_none()), ("TOO_FREQUENT", true, true), "{e:?}");
    assert_eq!((slsd.requests().len(), env.obtains()), (1, 1), "only the role in use asked");
}

/// Another role that is throttled when asked has not been found unable: it is said to be unchecked, never "none can".
#[tokio::test]
async fn another_role_that_was_throttled_is_unchecked_not_unable() {
    let env = Env::new().await;
    env.set(|s| s.tag_role = true);
    sign_in().await;
    select_role(ROLE_A).await.unwrap();
    let slsd = serve(|req| {
        if req.header("x-acs-security-token").is_some_and(|t| t.ends_with("platform-prod")) {
            return Resp::json(403, json!({"errorCode": "ReadQuotaExceed", "errorMessage": "Project read quota exceed"}));
        }
        Resp::json(401, json!({"errorCode": "Unauthorized", "errorMessage": DENIED}))
    })
    .await;
    let t = sls::Target::at(&slsd.url, None, None).with_role(ROLE_A);
    let e = sls::histogram(&t, &search()).await.unwrap_err();
    assert_eq!(e.code, "ROLE_DENIED");
    assert_eq!(e.details.as_deref().unwrap()["unchecked"], 1);
    assert!(e.message_en.contains("1 more of your roles could not be checked yet") && !e.message_en.contains("None of your other roles"), "{}", e.message_en);
    assert!(e.message_zh.contains("还有 1 个角色没检查完") && !e.message_zh.contains("没有查到"), "{}", e.message_zh);
}

/// Roles that never answer: the chart's and the logs' refusals come back together within one limit (not one limit per
/// role, nor one check after the other), and those roles are left alone for a while.
#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
async fn roles_that_never_answer_do_not_hold_the_refusal_and_are_not_asked_again_at_once() {
    let env = Env::new().await;
    env.set(|s| s.tag_role = true);
    sign_in().await;
    select_role(ROLE_A).await.unwrap();
    let slsd = serve(|req| {
        if !req.header("x-acs-security-token").is_some_and(|t| t.ends_with("monitoring")) {
            // Said to the runtime: a worker held here would hold the timers and tasks queued on it (the limit then
            // fires late, after these answers came).
            tokio::task::block_in_place(|| std::thread::sleep(sls::ROLE_CHECK_WAIT + Duration::from_millis(500)));
        }
        Resp::json(401, json!({"errorCode": "Unauthorized", "errorMessage": "denied by sts or ram"}))
    })
    .await;
    let t = sls::Target::at(&slsd.url, None, None).with_role(ROLE_A);
    let s = search();
    let started = std::time::Instant::now();
    let (chart, logs) = tokio::join!(sls::histogram(&t, &s), sls::logs(&t, &s, Some(10), None, true));
    assert!(started.elapsed() < sls::ROLE_CHECK_WAIT * 3 / 2, "{:?}", started.elapsed());
    for e in [chart.unwrap_err(), logs.unwrap_err()] {
        assert_eq!(e.code, "ROLE_DENIED");
        assert_eq!((e.details.as_deref().unwrap()["candidates"].clone(), e.details.as_deref().unwrap()["unchecked"].clone()), (json!([]), json!(2)));
        assert!(e.message_en.contains("2 more of your roles could not be checked yet") && !e.message_en.contains("None of your other roles"), "{}", e.message_en);
    }
    assert_eq!((sent_by(&slsd, "platform-test"), sent_by(&slsd, "platform-prod")), (2, 2), "once for the chart, once for the logs");
    let started = std::time::Instant::now();
    assert_eq!(sls::histogram(&t, &search()).await.unwrap_err().details.as_deref().unwrap()["unchecked"], 2);
    assert!(started.elapsed() < Duration::from_secs(1), "{:?}", started.elapsed());
    assert_eq!((sent_by(&slsd, "platform-test"), sent_by(&slsd, "platform-prod")), (2, 2), "not asked again so soon");
}

/// More roles than one check asks: the rest are said to be unchecked (never "none can"), and the next refusal asks them.
#[tokio::test]
async fn roles_beyond_one_checks_cap_are_said_to_be_unchecked_and_asked_on_the_next_refusal() {
    let env = Env::new().await;
    env.set(|s| (s.tag_role, s.more_roles) = (true, 10));
    sign_in().await;
    select_role(ROLE_A).await.unwrap();
    // Twelve other roles; only the last one listed can read.
    let slsd = role_sls(&["extra-9"], &[], "denied by sts or ram, action: log:GetLogStoreLogs").await;
    let t = sls::Target::at(&slsd.url, None, None).with_role(ROLE_A);
    let others = |slsd: &Mock| slsd.requests().len() - sent_by(slsd, "monitoring");
    let e = sls::logs(&t, &search(), Some(10), None, true).await.unwrap_err();
    let details = e.details.as_deref().unwrap();
    assert_eq!((details["candidates"].clone(), details["unchecked"].clone(), others(&slsd)), (json!([]), json!(4), 8));
    assert!(e.message_en.contains("4 more of your roles could not be checked yet") && !e.message_en.contains("None of your other roles"), "{}", e.message_en);
    let e = sls::logs(&t, &search(), Some(10), None, true).await.unwrap_err();
    let details = e.details.as_deref().unwrap();
    assert_eq!((details["candidates"][0]["label"].clone(), details["unchecked"].clone(), others(&slsd)), (json!("extra-9 · Flink-Reader"), json!(0), 12));
    assert!(!e.message_en.contains("could not be checked yet"), "{}", e.message_en);
    sls::logs(&t, &search(), Some(10), None, true).await.unwrap_err();
    assert_eq!(others(&slsd), 12, "every verdict is remembered");
}

/// Looking for a project's region in IDaaS mode: a region that refuses the role cannot see the project (so NOT_FOUND
/// in the role's words, not "it may be there"), and no other role is asked in any region.
#[tokio::test]
async fn a_region_that_refuses_the_role_does_not_hold_the_project_and_no_other_role_is_asked() {
    let env = Env::new().await;
    env.set(|s| s.tag_role = true);
    sign_in().await;
    select_role(ROLE_A).await.unwrap();
    let here = serve(|_| Resp::json(200, json!({"count": 0, "total": 0, "projects": []}))).await;
    let refusing = serve(|_| Resp::json(403, json!({"errorCode": "Unauthorized", "errorMessage": "denied by sts or ram, action: log:ListProject"}))).await;
    let t = sls::Target::at(&here.url, None, None).with_role(ROLE_A).with_test_regions(&[("zz-role-1", &here.url), ("zz-role-2", &refusing.url)]);
    let e = sls::region_of(&t, "seen-by-no-role-region").await.unwrap_err();
    assert_eq!(e.code, "NOT_FOUND", "{e:?}");
    assert!(e.message_en.contains("Role Monitoring · SNSoft-Dev cannot see project seen-by-no-role-region"), "{}", e.message_en);
    assert_eq!((here.requests().len(), refusing.requests().len(), env.obtains()), (1, 1, 1), "one question per region, by the role in use");
    // Every region refuses: that refusal, in the role's words, still with nobody else asked.
    let t = sls::Target::at(&refusing.url, None, None).with_role(ROLE_A).with_test_regions(&[("zz-role-3", &refusing.url)]);
    let e = sls::region_of(&t, "seen-by-no-role-region").await.unwrap_err();
    assert_eq!((e.code.as_str(), e.details.as_deref().unwrap()["candidates"].clone()), ("ROLE_DENIED", json!([])), "{e:?}");
    assert!(e.message_en.contains("log:ListProject") && !e.message_en.contains("AccessKey"), "{}", e.message_en);
    assert_eq!((refusing.requests().len(), env.obtains()), (2, 1));
}

/// What the other roles could read belongs to the sign-in it was asked in: after a new one they are asked again.
#[tokio::test]
async fn what_the_other_roles_could_read_is_asked_again_after_a_new_sign_in() {
    let env = Env::new().await;
    env.set(|s| s.tag_role = true);
    sign_in().await;
    select_role(ROLE_A).await.unwrap();
    let able = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let now = Arc::clone(&able);
    let slsd = serve(move |req| {
        if now.load(std::sync::atomic::Ordering::SeqCst) && req.header("x-acs-security-token").is_some_and(|t| t.ends_with("platform-prod")) {
            return Resp::json(200, json!([]));
        }
        Resp::json(401, json!({"errorCode": "Unauthorized", "errorMessage": DENIED}))
    })
    .await;
    let t = sls::Target::at(&slsd.url, None, None).with_role(ROLE_A);
    let e = sls::histogram(&t, &search()).await.unwrap_err();
    assert_eq!(e.details.as_deref().unwrap()["candidates"][0]["arn"], ROLE_C);
    sign_out();
    assert_eq!(sls::histogram(&t, &search()).await.unwrap_err().code, "IDAAS_LOGIN_REQUIRED");
    able.store(false, std::sync::atomic::Ordering::SeqCst);
    sign_in().await;
    select_role(ROLE_A).await.unwrap();
    let e = sls::histogram(&t, &search()).await.unwrap_err();
    assert_eq!((e.code.as_str(), e.details.as_deref().unwrap()["candidates"].clone()), ("ROLE_DENIED", json!([])), "nothing from the earlier sign-in is offered");
    assert_eq!(sent_by(&slsd, "platform-prod"), 3, "asked again: the chart and a log before, the chart now");
}

/// A verdict is for one logstore and one kind of read: another logstore, or the chart, asks the role again.
#[tokio::test]
async fn a_verdict_is_kept_per_logstore_and_kind_of_read() {
    let env = Env::new().await;
    env.set(|s| s.tag_role = true);
    sign_in().await;
    select_role(ROLE_A).await.unwrap();
    let slsd = role_sls(&["platform-prod"], &[], DENIED).await;
    let t = sls::Target::at(&slsd.url, None, None).with_role(ROLE_A);
    for _ in 0..2 {
        sls::logs(&t, &search(), Some(10), None, true).await.unwrap_err();
    }
    assert_eq!(sent_by(&slsd, "platform-prod"), 1, "one log read, remembered");
    sls::logs(&t, &sls::Search { logstore: "s2", ..search() }, Some(10), None, true).await.unwrap_err();
    assert_eq!(sent_by(&slsd, "platform-prod"), 2, "another logstore");
    sls::histogram(&t, &search()).await.unwrap_err();
    assert_eq!(sent_by(&slsd, "platform-prod"), 4, "the chart: the chart and one log");
}

/// The chart and the logs both refused: the tool answers the chart's refusal after two reads by the role in use (the
/// chart, then the count), and each other role was asked once per kind of read, however many reads were refused at once.
#[tokio::test]
async fn a_role_refused_the_chart_and_the_logs_gets_the_charts_refusal_after_two_reads() {
    let env = Env::new().await;
    env.set(|s| s.tag_role = true);
    sign_in().await;
    select_role(ROLE_A).await.unwrap();
    let slsd = serve(|req| {
        let action = if req.path.contains("type=histogram") { "GetLogStoreHistogram" } else { "GetLogStoreLogs" };
        Resp::json(401, json!({"errorCode": "Unauthorized", "errorMessage": format!("denied by sts or ram, action: log:{action}, resource: acs:log:ap-southeast-1:333:project/p1/logstore/s1")}))
    })
    .await;
    let places = RolePlaces(slsd.url.clone());
    let args = json!({"project": "p1", "logstore": "s1", "from": 1_700_000_000, "to": 1_700_003_600, "hint": false});
    let e = crate::ops::tools::run("sls_histogram", args.clone(), &places).await.unwrap_err();
    assert_eq!((e.code.as_str(), e.details.as_deref().unwrap()["action"].clone()), ("ROLE_DENIED", json!("log:GetLogStoreHistogram")));
    assert_eq!(sent_by(&slsd, "monitoring"), 2, "the chart and the count: no third read");
    assert_eq!(sent_by(&slsd, "platform-prod"), 2, "once for the chart, once for the logs");
    // With the level split: five chart reads refused at once share one check.
    sls::forget_able_roles();
    let mut split = args;
    split["by_level"] = json!(true);
    crate::ops::tools::run("sls_histogram", split, &places).await.unwrap_err();
    assert_eq!((sent_by(&slsd, "monitoring"), sent_by(&slsd, "platform-prod")), (2 + 6, 2 + 2));
}

/// sls-open-in-place §2.2 step 1 (Phase 0 R1): a role refused the chart: `locate` counts with count(*) and places the
/// log; refused the context too, the log is not_found. Inside `locate` a refusal asks no other role (the count and
/// the context go out with no role offers); the page's own chart still offers them.
#[tokio::test]
async fn a_refused_chart_counts_with_count_star() {
    const TO: i64 = 1_700_003_640;
    let env = Env::new().await;
    env.set(|s| s.tag_role = true);
    sign_in().await;
    select_role(ROLE_A).await.unwrap();
    // 300 logs, one a second, P-<i> at TO - 1 - i. Every role is refused the chart and the context.
    let slsd = serve(|req| {
        let q = query_of(req);
        let num = |key: &str| q.get(key).and_then(|v| v.parse::<i64>().ok()).unwrap_or(0);
        if matches!(q["type"].as_str(), "histogram" | "context_log") {
            return Resp::json(401, json!({"errorCode": "Unauthorized", "errorMessage": DENIED}));
        }
        let ids: Vec<i64> = (0..300).filter(|i| (num("from")..num("to")).contains(&(TO - 1 - i))).collect();
        if q["query"].ends_with("| select count(*) as n") {
            return Resp::json(200, json!([{"n": ids.len().to_string()}])).with("x-log-progress", "Complete");
        }
        let rows: Vec<Value> = ids
            .iter()
            .skip(num("offset") as usize)
            .take(num("line") as usize)
            .map(|i| json!({"__time__": (TO - 1 - i).to_string(), "__tag__:__pack_id__": format!("P-{i}"), "__pack_meta__": format!("0|M|{i}|0")}))
            .collect();
        Resp::json(200, json!(rows)).with("x-log-progress", "Complete")
    })
    .await;
    let t = sls::Target::at(&slsd.url, None, None).with_role(ROLE_A);
    let s = sls::Search { project: "p1", logstore: "s1", from: TO - 3600, to: TO, query: Some("level: ERROR"), topic: None };
    let (page, located) = sls::insight::locate(&t, &s, (TO - 141, "P-140", "0|M|140|0"), Some(20), true).await.unwrap();
    assert_eq!(located, json!({"found": true, "offset": 140, "page": 8, "row": 0}));
    assert_eq!(page.logs.first().and_then(|l| l.pack_id.as_deref()), Some("P-140"));
    let kinds: Vec<String> = slsd.requests().iter().map(query_of).map(|q| if q["query"].contains("count(*)") { "count(*)".to_owned() } else { q["type"].clone() }).collect();
    assert_eq!(kinds, ["histogram", "count(*)", "log"]);
    assert_eq!(sent_by(&slsd, "monitoring"), 3, "no other role is asked");
    let (page, located) = sls::insight::locate(&t, &s, (TO - 141, "P-999", "0|M|999|0"), Some(20), true).await.unwrap();
    assert_eq!((located, page.logs.len()), (json!({"found": false, "why": "not_found"}), 20));
    assert_eq!((sent_by(&slsd, "monitoring"), slsd.requests().len()), (3 + 5, 3 + 5), "count, count(*), read, context, page 1: no other role");
    // Outside locate, the chart's refusal still checks the owner's other roles.
    assert_eq!(sls::histogram(&t, &s).await.unwrap_err().code, "ROLE_DENIED");
    assert!(sent_by(&slsd, "platform-prod") > 0);
}

// --- a refusal is said as it is, never as an expired sign-in (owner report 2026-12-09) --------------------------

const OBTAIN_PATH: &str = "/v2/idaas_test01/cloudAccountRoles/_/actions/obtainAccessCredential";
const LIST_PATH: &str = "/v2/idaas_test01/cloudAccountRoles/_/actions/listAssumableCloudAccountRoles";

fn both(e: &BridgeError) -> String {
    format!("{} | {}", e.message_zh, e.message_en)
}

/// The owner's case: roles list fine, the obtain is refused with 401 even after a refresh. Not a sign-in problem.
#[tokio::test]
async fn an_obtain_refused_with_401_while_the_roles_list_is_its_own_error_and_keeps_the_session() {
    let env = Env::new().await;
    sign_in().await;
    list_roles().await.unwrap();
    env.set(|s| s.obtain = Some((401, json!({"error": "invalid_token", "error_description": "The access token is invalid."}))));
    let e = sts(ROLE_A).await.err().unwrap();
    assert_eq!(e.code, "IDAAS_EXCHANGE_REFUSED", "{}", both(&e));
    let text = both(&e);
    for part in ["换临时钥匙", "obtain credential", "HTTP 401", "invalid_token", "The access token is invalid.", "Monitoring · SNSoft-Dev"] {
        assert!(text.contains(part), "{part} missing: {text}");
    }
    assert!(text.contains("重新登录多半没用") && text.contains("unlikely to help"), "{text}");
    assert!(!text.contains("设置 › 连接与凭据 里重新登录"), "{text}");
    assert!(e.retryable);
    // One refresh between the two tries; the session and its refresh token stay.
    assert_eq!(env.obtains(), 2);
    assert_eq!(env.script.lock().unwrap().rotations, 1);
    assert!(status().signed_in);
    assert_eq!(stored_rt(), "rt-sentinel-rotated-1");
    let details = e.details.as_deref().unwrap();
    assert_eq!((details["step"].as_str(), details["status"].as_u64(), details["idaasCode"].as_str()), (Some("obtain credential"), Some(401), Some("invalid_token")));
}

/// SLS (the UI and MCP share it) carries the same code and words as the obtain itself.
#[tokio::test]
async fn sls_carries_the_exchange_refusal_with_the_same_code_and_message() {
    let env = Env::new().await;
    sign_in().await;
    select_role(ROLE_A).await.unwrap();
    lock().sts.clear();
    env.set(|s| s.obtain = Some((401, json!({"error": "invalid_token"}))));
    let slsd = serve(|_| Resp::json(200, json!({"count": 0, "total": 0, "projects": []}))).await;
    let t = sls::Target::at(&slsd.url, None, None).with_role(ROLE_A);
    let from_sls = sls::projects(&t, None, None, None).await.unwrap_err();
    let direct = sts(ROLE_A).await.err().unwrap();
    assert_eq!(from_sls.code, "IDAAS_EXCHANGE_REFUSED");
    assert_eq!((from_sls.message_zh.as_str(), from_sls.message_en.as_str()), (direct.message_zh.as_str(), direct.message_en.as_str()));
    assert!(slsd.requests().is_empty(), "SLS is never asked without credentials");
}

#[tokio::test]
async fn an_obtain_refused_with_401_when_the_token_lists_nothing_either_is_a_sign_in_problem() {
    let env = Env::new().await;
    sign_in().await;
    env.set(|s| {
        s.obtain = Some((401, json!({"error": "invalid_token", "error_description": "token expired"})));
        s.list = Some((401, json!({"error": "invalid_token", "error_description": "token expired"})));
    });
    assert_eq!(sts(ROLE_A).await.err().unwrap().code, "IDAAS_LOGIN_REQUIRED");
    assert_eq!(list_roles().await.unwrap_err().code, "IDAAS_LOGIN_REQUIRED");
}

#[tokio::test]
async fn a_list_refused_with_401_for_a_signature_failure_is_not_an_expired_sign_in() {
    let env = Env::new().await;
    sign_in().await;
    env.set(|s| s.list = Some((401, json!({"code": "SignatureDoesNotMatch", "message": "The request signature does not match."}))));
    let e = list_roles().await.unwrap_err();
    assert_eq!(e.code, "IDAAS_API_REFUSED", "{}", both(&e));
    assert!(both(&e).contains("列角色") && both(&e).contains("list roles") && both(&e).contains("SignatureDoesNotMatch"), "{}", both(&e));
    assert!(status().signed_in);
}

#[tokio::test]
async fn an_obtain_refused_with_403_names_the_role_authorization() {
    let env = Env::new().await;
    sign_in().await;
    env.set(|s| s.obtain = Some((403, json!({"code": "Forbidden.NoPermission", "message": "User not authorized for this role."}))));
    let e = sts(ROLE_A).await.err().unwrap();
    assert_eq!(e.code, "IDAAS_ROLE_NOT_AUTHORIZED");
    let text = both(&e);
    assert!(text.contains("HTTP 403") && text.contains("Forbidden.NoPermission") && text.contains("User not authorized for this role."), "{text}");
    assert!(text.contains("管理员") && text.contains("admin") && text.contains("another role"), "{text}");
    assert_eq!(env.obtains(), 1, "a 403 is not tried again");
    assert!(status().signed_in);
}

#[tokio::test]
async fn an_obtain_refused_for_the_federation_audience_says_only_the_admin_can_fix_it() {
    let env = Env::new().await;
    sign_in().await;
    for code in ["invalid_audience", "invalid_client_credential"] {
        lock().sts.clear();
        env.set(|s| s.obtain = Some((400, json!({"error": code, "error_description": "audience mismatch"}))));
        let e = sts(ROLE_A).await.err().unwrap();
        assert_eq!(e.code, "IDAAS_SERVER_MISCONFIGURED", "{code}");
        assert!(both(&e).contains(code) && both(&e).contains("HTTP 400") && both(&e).contains("IDaaS 管理员") && both(&e).contains("contact the IDaaS admin"), "{}", both(&e));
        assert!(!e.retryable);
    }
    assert!(status().signed_in);
}

#[tokio::test]
async fn an_answer_200_that_carries_an_error_code_is_that_error_not_a_bad_answer() {
    let env = Env::new().await;
    sign_in().await;
    env.set(|s| s.obtain = Some((200, json!({"code": 401, "message": "Signature verification failed"}))));
    let e = sts(ROLE_A).await.err().unwrap();
    assert_eq!(e.code, "IDAAS_EXCHANGE_REFUSED", "{}", both(&e));
    assert!(both(&e).contains("HTTP 200") && both(&e).contains("401") && both(&e).contains("Signature verification failed"), "{}", both(&e));
    assert_eq!(env.obtains(), 1, "an answer is not a 401 status: no refresh, no second try");
    env.set(|s| s.list = Some((200, json!({"code": "401", "message": "signature failure"}))));
    let e = list_roles().await.unwrap_err();
    assert_eq!(e.code, "IDAAS_API_REFUSED", "{}", both(&e));
    assert!(status().signed_in);
}

#[tokio::test]
async fn a_missing_pam_scope_asks_the_admin_for_it() {
    let env = Env::new().await;
    sign_in().await;
    env.set(|s| s.obtain = Some((403, json!({"error": "insufficient_scope", "error_description": "The token does not have any of the required scopes: cloud_account_role:obtain_access_credential"}))));
    let e = sts(ROLE_A).await.err().unwrap();
    assert_eq!(e.code, "IDAAS_SCOPE_MISSING");
    assert!(both(&e).contains("cloud_account_role:obtain_access_credential") && both(&e).contains("管理员") && both(&e).contains("admin"), "{}", both(&e));
    assert!(status().signed_in);
}

#[tokio::test]
async fn a_refused_refresh_is_still_a_new_sign_in_and_so_is_no_session() {
    let env = Env::new().await;
    // No session at all.
    assert_eq!(sts(ROLE_A).await.err().unwrap().code, "IDAAS_LOGIN_REQUIRED");
    assert_eq!(list_roles().await.unwrap_err().code, "IDAAS_LOGIN_REQUIRED");
    assert_eq!(select_role(ROLE_A).await.unwrap_err().code, "IDAAS_LOGIN_REQUIRED");
    // IDaaS refuses the refresh token.
    sign_in().await;
    env.set(|s| s.refresh = Some((400, json!({"error": "invalid_grant", "error_description": "refresh token revoked"}))));
    lock().access = None;
    assert_eq!(sts(ROLE_A).await.err().unwrap().code, "IDAAS_LOGIN_REQUIRED");
    assert!(!status().signed_in);
}

#[tokio::test]
async fn a_refresh_refused_for_the_audience_keeps_the_session_and_says_so() {
    let env = Env::new().await;
    sign_in().await;
    env.set(|s| s.refresh = Some((400, json!({"error": "invalid_audience"}))));
    lock().access = None;
    let e = list_roles().await.unwrap_err();
    assert_eq!(e.code, "IDAAS_SERVER_MISCONFIGURED");
    assert!(both(&e).contains("续期") && both(&e).contains("refresh"), "{}", both(&e));
    assert!(status().signed_in && !stored_rt().is_empty());
}

#[test]
fn what_idaas_said_is_cleaned_before_it_is_shown_or_logged() {
    let jwt = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlLXNlbnRpbmVsLTEyMzQ1Njc4OTA";
    let long = format!("token {jwt} Bearer at-live-0a1b2c3d4e5f6a7b8c9d0e1f rt=rt-live-9z8y7x6w5v4u3t2s1r0q \u{1b}[31m 无效 {}", "x".repeat(400));
    let (code, message) = idaas_said(&json!({"error": "invalid_token\n\u{0}", "error_description": long}));
    assert_eq!(code.as_deref(), Some("invalid_token"));
    let message = message.unwrap();
    assert!(message.chars().count() <= 200, "{}", message.len());
    assert!(message.chars().all(|c| c.is_ascii_graphic() || c == ' '), "{message}");
    for secret in [jwt, "at-live-0a1b2c3d4e5f6a7b8c9d0e1f", "rt-live-9z8y7x6w5v4u3t2s1r0q", "eyJ"] {
        assert!(!message.contains(secret), "{secret} leaked: {message}");
    }
    // A refusal built from it carries no token either.
    let e = refusal("obtain_sts", 401, &json!({"error_description": long}), None, false);
    assert!(!both(&e).contains("eyJ") && !both(&e).contains("at-live") && !both(&e).contains("rt-live"), "{}", both(&e));
    assert_eq!(idaas_said(&json!({"code": 401, "message": "Signature verification failed"})), (Some("401".into()), Some("Signature verification failed".into())));
    assert_eq!(idaas_said(&Value::Null), (None, None));
}

/// 用这个角色: the role is kept and its credentials are tried at once; a refusal is said in the picker and in the
/// status (Settings), until the next exchange works or the next sign-in.
#[tokio::test]
async fn picking_a_role_tries_its_credentials_and_the_status_keeps_the_last_refusal() {
    let env = Env::new().await;
    sign_in().await;
    env.set(|s| s.obtain = Some((403, json!({"code": "Forbidden", "message": "no"}))));
    let e = select_role(ROLE_A).await.unwrap_err();
    assert_eq!(e.code, "IDAAS_ROLE_NOT_AUTHORIZED");
    assert_eq!(env.obtains(), 1, "tried at once");
    let st = status();
    assert_eq!(st.selected_role.as_ref().map(|r| r.arn.as_str()), Some(ROLE_A), "the pick is kept");
    let last = st.last_exchange_error.clone().unwrap();
    assert_eq!((last.code.as_str(), last.message_en.as_str(), last.message_zh.as_str()), (e.code.as_str(), e.message_en.as_str(), e.message_zh.as_str()));
    assert!((last.at - now_ms() / 1000).abs() < 5);
    let shown = serde_json::to_value(&st).unwrap();
    assert_eq!(shown["lastExchangeError"]["code"], "IDAAS_ROLE_NOT_AUTHORIZED");
    assert!(shown["lastExchangeError"]["message_zh"].is_string() && shown["lastExchangeError"]["message_en"].is_string());
    // Only the selected role's refusal shows; another role that works clears nothing of it.
    env.set(|s| s.obtain = None);
    sts(ROLE_B).await.unwrap();
    assert!(status().last_exchange_error.is_some());
    // The selected role works now: cleared.
    select_role(ROLE_A).await.unwrap();
    assert!(status().last_exchange_error.is_none());
    // A refusal again, then a new sign-in clears it.
    lock().sts.clear();
    env.set(|s| s.obtain = Some((403, json!({"code": "Forbidden"}))));
    sts(ROLE_A).await.err().unwrap();
    assert!(status().last_exchange_error.is_some());
    sign_in().await;
    assert!(status().last_exchange_error.is_none());
    assert_eq!(env.sent(OBTAIN_PATH).len(), env.obtains());
    assert!(!env.sent(LIST_PATH).is_empty());
}

// --- 12-09 14:27 root cause: the cloud account's registered IDaaS certificate fingerprint went stale -----------------

const REQUEST_ID: &str = "6F1C2A3B-4D5E-4F60-8A9B-0C1D2E3F4A5B";
/// IDaaS's answer as it came (a long `error`, the words, the request id at the end).
fn fingerprint_body(words: &str, with_field: bool) -> Value {
    let mut body = json!({"error": "Xk9vQ2mR7tL4pW8sZ1nB5cD3fG6hJ0aE", "error_description": format!("code: 401, {words} request id: {REQUEST_ID}")});
    if with_field {
        body["request_id"] = REQUEST_ID.into();
    }
    body
}

fn token_free(text: &str) {
    for secret in [ACCESS, RT_1, "rt-sentinel", "Bearer", "sts-secret", "sts-token", "Xk9vQ2mR7tL4pW8sZ1nB5cD3fG6hJ0aE", "eyJ"] {
        assert!(!text.contains(secret), "{secret} in: {text}");
    }
    assert!(!crate::ai_bridge::redact::secret_like(text), "reads as a secret: {text}");
}

#[tokio::test]
async fn a_stale_federation_fingerprint_is_its_own_error_keeps_the_session_and_the_role_and_is_tried_once() {
    let env = Env::new().await;
    sign_in().await;
    select_role(ROLE_A).await.unwrap();
    let cases = [(400, "The https fingerprint of this discovery is invalid.", true), (401, "The HTTPS Fingerprint Of This Discovery Is Invalid.", false), (403, "THE HTTPS FINGERPRINT OF THIS DISCOVERY IS INVALID.", true)];
    for (code, words, with_field) in cases {
        lock().sts.clear();
        let before = env.obtains();
        env.set(|s| s.obtain = Some((code, fingerprint_body(words, with_field))));
        let e = sts(ROLE_A).await.err().unwrap();
        assert_eq!(e.code, "IDAAS_FEDERATION_FINGERPRINT", "{code}: {}", both(&e));
        assert_eq!(env.obtains(), before + 1, "{code}: asked once, no refresh and no second try");
        assert!(!e.retryable);
        let text = both(&e);
        for part in ["换临时钥匙", "obtain credential", &format!("HTTP {code}"), "登录仍然有效", "sign-in is still valid", "Monitoring", "UID 111", "RAM › SSO 管理 › OIDC", "RAM › SSO › OIDC", REQUEST_ID] {
            assert!(text.contains(part), "{code}: {part} missing: {text}");
        }
        assert!(text.to_ascii_lowercase().contains("fingerprint of this discovery is invalid"), "IDaaS's own words: {text}");
        assert!(!text.contains("设置 › 连接与凭据 里重新登录") && !text.contains("Sign in to IDaaS again"), "{text}");
        token_free(&text);
        let details = e.details.as_deref().unwrap();
        assert_eq!(details["requestId"], REQUEST_ID);
        assert!(details["fix"].as_str().unwrap().contains("RAM › SSO › OIDC"), "{}", details["fix"]);
        // The session, its refresh token and the role all stay; Settings names the refusal.
        assert_eq!(env.script.lock().unwrap().rotations, 0);
        assert!(status().signed_in);
        assert_eq!(stored_rt(), RT_1);
        assert_eq!(status().selected_role.map(|r| r.arn).as_deref(), Some(ROLE_A));
        assert_eq!(status().last_exchange_error.map(|x| x.code).as_deref(), Some("IDAAS_FEDERATION_FINGERPRINT"));
    }
    // Picking another role says the same in the picker, and keeps that pick.
    let e = select_role(ROLE_B).await.unwrap_err();
    assert_eq!(e.code, "IDAAS_FEDERATION_FINGERPRINT");
    assert!(both(&e).contains("UID 222"), "{}", both(&e));
    assert_eq!(status().selected_role.map(|r| r.arn).as_deref(), Some(ROLE_B));
    // 重试 once the admin fixed it: one exchange, the logs work, the refusal is gone.
    env.set(|s| s.obtain = None);
    let before = env.obtains();
    sts(ROLE_B).await.unwrap();
    assert_eq!(env.obtains(), before + 1);
    assert!(status().last_exchange_error.is_none());
}

#[tokio::test]
async fn a_refresh_refused_for_the_fingerprint_keeps_the_session() {
    let env = Env::new().await;
    sign_in().await;
    env.set(|s| s.refresh = Some((401, fingerprint_body("The https fingerprint of this discovery is invalid.", true))));
    lock().access = None;
    let e = list_roles().await.unwrap_err();
    assert_eq!(e.code, "IDAAS_FEDERATION_FINGERPRINT", "{}", both(&e));
    assert!(both(&e).contains("续期") && both(&e).contains(REQUEST_ID), "{}", both(&e));
    assert!(status().signed_in);
    assert_eq!(stored_rt(), RT_1);
}

#[tokio::test]
async fn the_text_for_the_admin_says_what_failed_where_and_when_and_never_a_token() {
    let env = Env::new().await;
    sign_in().await;
    select_role(ROLE_A).await.unwrap();
    lock().sts.clear();
    env.set(|s| s.obtain = Some((401, fingerprint_body("The https fingerprint of this discovery is invalid.", true))));
    let e = sts(ROLE_A).await.err().unwrap();
    let note = &e.details.as_deref().unwrap()["forAdmin"];
    let (zh, en) = (note["zh"].as_str().unwrap(), note["en"].as_str().unwrap());
    for part in ["换临时钥匙", "云账号：Monitoring（UID 111）", "角色：SNSoft-Dev", "HTTP 401", "The https fingerprint of this discovery is invalid", &format!("request id：{REQUEST_ID}"), "(UTC+8)", "(UTC)", "RAM › SSO 管理 › OIDC", "旧的先保留"] {
        assert!(zh.contains(part), "{part} missing: {zh}");
    }
    for part in ["obtain credential", "Cloud account: Monitoring (UID 111)", "Role: SNSoft-Dev", "HTTP 401", &format!("Request id: {REQUEST_ID}"), "(UTC+8)", "RAM › SSO › OIDC", "keep the old one"] {
        assert!(en.contains(part), "{part} missing: {en}");
    }
    // The two times are the same moment, 8 hours apart.
    let times: Vec<chrono::NaiveDateTime> = zh.lines().find(|l| l.starts_with("时间")).unwrap().split(['：', '(', '/']).filter_map(|p| chrono::NaiveDateTime::parse_from_str(p.trim(), "%Y-%m-%d %H:%M:%S").ok()).collect();
    assert_eq!(times.len(), 2, "{zh}");
    assert_eq!(times[0] - times[1], chrono::Duration::hours(8));
    token_free(zh);
    token_free(en);
    // Any refusal carries one; only the fingerprint names RAM › SSO.
    lock().sts.clear();
    env.set(|s| s.obtain = Some((403, json!({"code": "Forbidden", "message": "no", "requestId": "req-42"}))));
    let e = sts(ROLE_A).await.err().unwrap();
    let zh = e.details.as_deref().unwrap()["forAdmin"]["zh"].as_str().unwrap().to_owned();
    assert!(zh.contains("request id：req-42") && !zh.contains("RAM"), "{zh}");
    assert!(both(&e).contains("req-42"), "{}", both(&e));
    token_free(&zh);
}

#[test]
fn the_request_id_and_the_words_are_read_apart() {
    let body = fingerprint_body("The https fingerprint of this discovery is invalid.", false);
    assert_eq!(request_id(&body).as_deref(), Some(REQUEST_ID));
    assert_eq!(idaas_said(&body).1.as_deref(), Some("code: 401, The https fingerprint of this discovery is invalid."));
    assert_eq!(request_id(&json!({"request_id": "abc-1; rm -rf /"})).as_deref(), Some("abc-1rm-rf"));
    assert_eq!(request_id(&json!({"error": "x"})), None);
    // Only 400 / 401 / 403 with those words.
    assert!(!fingerprint_stale(500, &body) && !fingerprint_stale(401, &json!({"error_description": "invalid fingerprint"})));
}

// --- one action asks IDaaS once, and the picker never waits for minutes (review 12-09) ------------------------------

/// Callers queued behind one refused obtain (every region asked at once, the logs page reloading for the pick) take
/// that refusal: IDaaS is asked once, no refresh token is spent. A later call (重试) asks again.
#[tokio::test]
async fn callers_waiting_on_a_refused_obtain_take_its_refusal_instead_of_asking_again() {
    let env = Env::new().await;
    sign_in().await;
    select_role(ROLE_A).await.unwrap();
    lock().sts.clear();
    let hold = crate::ops::http::mock::Hold::default();
    env.set(|s| {
        s.obtain = Some((401, fingerprint_body("The https fingerprint of this discovery is invalid.", true)));
        s.obtain_hold = Some(hold.clone());
    });
    let before = env.obtains();
    let release = async {
        until(|| env.obtains() == before + 1).await;
        tokio::time::sleep(Duration::from_millis(50)).await;
        hold.release();
    };
    let (a, b, c, ()) = tokio::join!(sts(ROLE_A), sts(ROLE_A), sts(ROLE_A), release);
    for e in [a, b, c] {
        assert_eq!(e.err().unwrap().code, "IDAAS_FEDERATION_FINGERPRINT");
    }
    assert_eq!(env.obtains(), before + 1, "one obtain for the three callers");
    assert_eq!(env.script.lock().unwrap().rotations, 0);
    // The same with a plain 401 (each obtain would also refresh and list): one obtain, one refresh.
    env.set(|s| s.obtain = Some((401, json!({"error": "invalid_token"}))));
    let before = env.obtains();
    let (a, b, c) = tokio::join!(sts(ROLE_A), sts(ROLE_A), sts(ROLE_A));
    for e in [a, b, c] {
        assert_eq!(e.err().unwrap().code, "IDAAS_EXCHANGE_REFUSED");
    }
    assert_eq!(env.obtains(), before + 2, "one obtain and its one retry after a refresh");
    assert_eq!(env.script.lock().unwrap().rotations, 1);
    // 重试 later asks again.
    env.set(|s| s.obtain = None);
    sts(ROLE_A).await.unwrap();
    assert_eq!(env.obtains(), before + 3);
    assert!(status().last_exchange_error.is_none());
}

/// 用这个角色 on a slow IDaaS: the picker gets a retryable TIMEOUT within its limit, the pick is kept.
#[tokio::test]
async fn picking_a_role_on_a_slow_idaas_times_out_and_keeps_the_role() {
    let env = Env::new().await;
    sign_in().await;
    let hold = crate::ops::http::mock::Hold::default();
    env.set(|s| s.obtain_hold = Some(hold.clone()));
    let started = std::time::Instant::now();
    let e = select_role(ROLE_A).await.unwrap_err();
    assert_eq!(e.code, "TIMEOUT");
    assert!(e.retryable && e.message_zh.contains("角色已保存") && e.message_en.contains("role is saved"), "{}", both(&e));
    assert!(started.elapsed() < VERIFY_WAIT + Duration::from_secs(2), "{:?}", started.elapsed());
    assert_eq!(status().selected_role.map(|r| r.arn).as_deref(), Some(ROLE_A));
    assert!(status().signed_in);
    hold.release();
    // Once IDaaS answers, 重试 works.
    sts(ROLE_A).await.unwrap();
}
