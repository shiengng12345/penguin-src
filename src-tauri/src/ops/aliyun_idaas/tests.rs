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
}

impl Default for Script {
    fn default() -> Self {
        Script { base: String::new(), polls: vec![json!({"error": "authorization_pending"})], link_host: None, reject_refresh: false, current_rt: RT_1.into(), rotations: 0, obtains: 0, sts_life: 3600 }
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
            if s.reject_refresh || f["refresh_token"] != s.current_rt {
                return Resp::json(400, json!({"error": "invalid_grant"}));
            }
            s.rotations += 1;
            s.current_rt = format!("rt-sentinel-rotated-{}", s.rotations);
            Resp::json(200, json!({"access_token": format!("{ACCESS}-{}", s.rotations), "refresh_token": s.current_rt, "expires_in": 86400}))
        }
        ("GET", "/v2/idaas_test01/cloudAccountRoles/_/actions/listAssumableCloudAccountRoles") if bearer_ok => {
            let role = |arn: &str, account: &str, template: &str| json!({"cloudAccountRoleExternalId": arn, "cloudAccountName": account, "cloudAccountId": "1", "cloudPermissionTemplateName": template, "cloudAccountRoleName": template, "cloudAccountVendorType": "aliyun"});
            if query.contains("nextToken=p2") {
                Resp::json(200, json!({"entities": [role(ROLE_C, "platform-prod", "Flink-Reader")]}))
            } else {
                Resp::json(200, json!({"entities": [role(ROLE_A, "Monitoring", "SNSoft-Dev"), role(ROLE_B, "platform-test", "Flink-Admin")], "nextToken": "p2"}))
            }
        }
        ("GET", "/v2/idaas_test01/cloudAccountRoles/_/actions/obtainAccessCredential") if bearer_ok => {
            s.obtains += 1;
            let n = s.obtains;
            let expires = now_ms() / 1000 + s.sts_life;
            Resp::json(200, json!({"cloudAccountRoleAccessCredential": {"cloudAccountVendorType": "aliyun", "alibabaCloudStsToken": {"accessKeyId": format!("STS.id-{n}"), "accessKeySecret": format!("sts-secret-{n}"), "securityToken": format!("sts-token-{n}"), "expiration": "2026-11-30T12:00:00Z"}, "accessCredentialExpiresAt": expires}}))
        }
        (_, p) if p.starts_with("/v2/") => Resp::json(401, json!({"error": "unauthorized"})),
        _ => Resp::json(404, json!({})),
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
    // The role picked is kept with its names; one not offered is refused.
    let st = select_role(ROLE_B).await.unwrap();
    assert_eq!(st.selected_role.unwrap().template_name, "Flink-Admin");
    assert_eq!(select_role("acs:ram::9:role/other").await.unwrap_err().code, "INVALID_ARGS");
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
    assert_eq!(sls::projects(&t, None, None, None).await.unwrap_err().code, "CREDENTIALS_REJECTED");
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
    assert_eq!(open_login_link().unwrap_err().code, "INVALID_ARGS", "nothing is waiting");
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
    assert_eq!(open_login_link().unwrap_err().code, "INVALID_ARGS");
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
