use super::*;
use prost::Message as _;
use pulsar::proto::{self, base_command::Type, command_lookup_topic_response::LookupType, BaseCommand};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

fn jwt(claims: serde_json::Value) -> String {
    let enc = |v: &serde_json::Value| base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(v.to_string());
    format!("{}.{}.c2ln", enc(&serde_json::json!({ "alg": "RS256" })), enc(&claims))
}

fn input(service: &str, admin: &str, token: Option<&str>) -> DraftCheckInput {
    DraftCheckInput {
        service_url: service.into(), admin_url: admin.into(), admin_fallbacks: Vec::new(), token: token.map(str::to_string), read_token: None, timeout_ms: Some(1_000), tls_verify: None,
    }
}

/// What gates 1-3 leave for the admin gates: a Pulsar that took the login.
fn logged_in() -> DraftCheck {
    DraftCheck {
        stages: vec![stage("host", "ok", "reached", None), stage("tls", "ok", "secured", None), stage("login", "ok", "accepted", None)],
        outcome: "invalid", host: "127.0.0.1".into(), port: 6651, subject: None, tenants: Vec::new(), admin_url: String::new(), admin_answered: false,
        broker_version: None, can_send: None, can_read: None, timeout_ms: 2_000, broker_reach: skipped("notChecked", None),
    }
}

/// A Pulsar with no permission checks and one tenant, as its admin API answers it.
async fn open_admin_api() -> String {
    admin_api(|path, _| match path {
        "/admin/v2/brokers/version" => (200, "4.2.4".into()),
        "/admin/v2/brokers/configuration/runtime" => (200, r#"{"authorizationEnabled":false}"#.into()),
        "/admin/v2/tenants" => (200, r#"["public"]"#.into()),
        "/admin/v2/namespaces/public" => (200, r#"["public/default"]"#.into()),
        _ => (404, String::new()),
    })
    .await
}

/// A stand-in admin API on loopback: `answer(path, the bearer token's role)` -> (status, body), for every request.
async fn admin_api(answer: fn(&str, Option<&str>) -> (u16, String)) -> String {
    admin_api_logged(answer).await.0
}

/// `admin_api`, also noting each request's method and path, in order.
async fn admin_api_logged(answer: fn(&str, Option<&str>) -> (u16, String)) -> (String, Arc<Mutex<Vec<String>>>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let asked = Arc::<Mutex<Vec<String>>>::default();
    let log = Arc::clone(&asked);
    tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let log = Arc::clone(&log);
            tokio::spawn(async move {
                let mut request = Vec::new();
                let mut buffer = [0_u8; 4096];
                while !request.windows(4).any(|w| w == b"\r\n\r\n") {
                    match stream.read(&mut buffer).await {
                        Ok(0) | Err(_) => return,
                        Ok(read) => request.extend_from_slice(&buffer[..read]),
                    }
                }
                let text = String::from_utf8_lossy(&request).to_string();
                log.lock().unwrap().push(text.lines().next().unwrap_or_default().split(' ').take(2).collect::<Vec<_>>().join(" "));
                let path = text.lines().next().unwrap_or_default().split(' ').nth(1).unwrap_or_default().to_string();
                let token = text.lines().find_map(|line| line.split_once("Bearer ").map(|(_, token)| token.trim().to_string()));
                let role = token.as_deref().and_then(jwt_claims).and_then(|(sub, _)| sub);
                let (status, body) = answer(&path, role.as_deref());
                let reply = format!("HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                let _ = stream.write_all(reply.as_bytes()).await;
            });
        }
    });
    (url, asked)
}

fn codes(check: &DraftCheck) -> Vec<(&'static str, &'static str, &'static str)> {
    check.stages.iter().map(|s| (s.key, s.state, s.code)).collect()
}

#[test]
fn service_address_reads_scheme_host_and_port() {
    assert_eq!(service_address("pulsar://localhost:6650"), Some((false, "localhost".into(), 6650)));
    assert_eq!(service_address(" pulsar+ssl://b.example "), Some((true, "b.example".into(), 6651)));
    assert_eq!(service_address("pulsar://[::1]:7000/"), Some((false, "::1".into(), 7000)));
    // One host only, as the client takes it; a port is 1-65535.
    assert_eq!(service_address("pulsar://a:6650,b:6650"), None);
    assert_eq!(service_address("pulsar://a:66500"), None);
    assert_eq!(service_address("pulsar://a:0"), None);
    assert_eq!(service_address("http://a:8080"), None);
    assert_eq!(service_address("pulsar://a:notaport"), None);
    assert_eq!(service_address("pulsar://"), None);
}

#[test]
fn jwt_claims_read_subject_and_expiry_without_trusting_them() {
    assert_eq!(jwt_claims(&jwt(serde_json::json!({ "sub": "app", "exp": 10 }))), Some((Some("app".into()), Some(10))));
    assert_eq!(jwt_claims(&jwt(serde_json::json!({ "role": "r" }))), Some((Some("r".into()), None)));
    assert_eq!(jwt_claims("not-a-jwt"), None);
    assert!(expired(&jwt(serde_json::json!({ "exp": 1 }))));
    assert!(!expired(&jwt(serde_json::json!({ "exp": 4_102_444_800i64 }))));
}

#[test]
fn grants_say_send_and_read_only_for_the_role_or_everyone() {
    let map = |role: &str, actions: &[&str]| HashMap::from([(role.to_string(), actions.iter().map(|a| a.to_string()).collect::<Vec<_>>())]);
    assert_eq!(grants_for("app", &[map("app", &["consume"])]), (Some(false), Some(true)));
    assert_eq!(grants_for("app", &[map("app", &["consume"]), map("*", &["produce"])]), (Some(true), Some(true)));
    assert_eq!(grants_for("app", &[map("other", &["produce", "consume"])]), (None, None));
    assert_eq!(grants_for("app", &[]), (None, None));
}

#[test]
fn only_a_version_answer_is_a_pulsar_version() {
    assert!(is_pulsar_version("4.2.4"));
    assert!(is_pulsar_version("3.0.0-SNAPSHOT\n"));
    assert!(!is_pulsar_version("<html><body>Not Found</body></html>"));
    assert!(!is_pulsar_version("{\"status\":\"ok\"}"));
    assert!(!is_pulsar_version("ok"));
}

#[tokio::test]
async fn a_bad_address_stops_at_the_first_gate() {
    let check = check_draft(input("http://nope", "http://127.0.0.1:9", None)).await;
    assert_eq!(check.stages, vec![stage("host", "bad", "badUrl", None)]);
    assert_eq!(check.outcome, "invalid");
    // The page's timeout is kept within 1-120 s and said back.
    assert_eq!(check_draft(DraftCheckInput { timeout_ms: Some(999_999), ..input("x", "x", None) }).await.timeout_ms, 120_000);
}

#[tokio::test]
async fn nothing_listening_is_refused_at_the_host() {
    // Port 9 (discard) on loopback: nothing listens there on a developer machine or CI.
    let check = check_draft(input("pulsar://127.0.0.1:9", "http://127.0.0.1:9", None)).await;
    assert_eq!(codes(&check), vec![("host", "bad", "refused")]);
    assert_eq!(check.outcome, "unreachable");
}

/// `localhost` resolves to ::1 and 127.0.0.1 on most machines, often ::1 first: with only the IPv4 one listening,
/// the first address alone would be refused. Every address is tried.
#[tokio::test]
async fn the_host_gate_tries_every_address_the_name_has() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let reached = reach("localhost", port, 1_000).await;
    assert_eq!((reached.state, reached.code), ("ok", "reached"));
}

#[tokio::test]
async fn a_token_over_a_plain_address_is_never_sent() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let check = check_draft(input(&format!("pulsar://127.0.0.1:{port}"), "http://pulsar.example:8080", Some("secret-token"))).await;
    assert_eq!(codes(&check), vec![("host", "ok", "reached"), ("tls", "bad", "tokenNeedsTls")]);
    assert!(!serde_json::to_string(&check).unwrap().contains("secret-token"), "a token never comes back");
}

/// A port that takes the connection but does not speak Pulsar (here: hangs up at once) is not "unreachable".
#[tokio::test]
async fn a_broker_that_hangs_up_on_the_login_is_not_a_network_fault() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((socket, _)) = listener.accept().await {
            drop(socket);
        }
    });
    // Room for the client's own reconnect attempts before it gives up.
    let check = check_draft(DraftCheckInput { timeout_ms: Some(5_000), ..input(&format!("pulsar://127.0.0.1:{port}"), "http://127.0.0.1:9", None) }).await;
    assert_eq!(codes(&check), vec![("host", "ok", "reached"), ("tls", "skip", "plain"), ("login", "bad", "hungUp")]);
    assert_eq!(check.outcome, "rejected");
}

/// An app token without admin rights: Pulsar answers 401 to the tenant list (superuser only), not to its version.
#[tokio::test]
async fn a_valid_token_refused_only_the_tenant_list_goes_on_to_the_last_gate() {
    let url = admin_api(|path, role| match (path, role) {
        ("/admin/v2/brokers/version", Some("app")) => (200, "4.2.4".into()),
        _ => (401, r#"{"reason":"This operation requires super-user access"}"#.into()),
    })
    .await;
    let mut check = logged_in();
    admin_gates(&mut check, &url, &[], &Some(jwt(serde_json::json!({ "sub": "app" }))), &None, 2_000, true).await;
    assert_eq!(codes(&check)[3..], [("tenants", "warn", "notAllowed"), ("access", "warn", "rights")]);
    assert_eq!((check.outcome, check.can_send, check.can_read), ("unverified", None, None), "nothing guessed");
    assert!(check.admin_answered, "a Pulsar admin API answered");
    assert_eq!(check.broker_version.as_deref(), Some("4.2.4"));
    assert!(check.stages[3].detail.as_deref().unwrap_or_default().contains("super-user"), "the broker's reason is kept for the page's tooltip");
    // The same token as the read token alone: read-only by the owner's rule, its reading not shown. Never "limited":
    // nothing refused it.
    let mut check = logged_in();
    admin_gates(&mut check, &url, &[], &None, &Some(jwt(serde_json::json!({ "sub": "app" }))), 2_000, true).await;
    assert_eq!(codes(&check)[3..], [("tenants", "warn", "notAllowed"), ("access", "warn", "noSendToken")]);
    assert_eq!((check.outcome, check.can_send, check.can_read), ("readOnlyUnverified", Some(false), None));
}

#[tokio::test]
async fn a_token_the_admin_api_refuses_everywhere_is_not_this_pulsars() {
    let url = admin_api(|_, _| (401, String::new())).await;
    let mut check = logged_in();
    admin_gates(&mut check, &url, &[], &Some(jwt(serde_json::json!({ "sub": "app" }))), &None, 2_000, true).await;
    assert_eq!(codes(&check)[3..], [("tenants", "bad", "adminRejected")]);
    assert_eq!(check.outcome, "rejected");
    // With no token at all, the admin API wants one.
    let mut check = logged_in();
    admin_gates(&mut check, &url, &[], &None, &None, 2_000, true).await;
    assert_eq!(codes(&check)[3..], [("tenants", "bad", "adminNeedsToken")]);
}

/// Two tokens: each side is judged with its own. The read token is an admin's; the send token's role may only consume.
#[tokio::test]
async fn the_send_token_decides_sending_and_the_read_token_reading() {
    let url = admin_api(|path, role| match (path, role) {
        (_, None) => (401, String::new()),
        ("/admin/v2/brokers/version", _) => (200, "4.2.4".into()),
        ("/admin/v2/brokers/configuration/runtime", Some("ops-admin")) => (200, r#"{"authorizationEnabled":"true"}"#.into()),
        ("/admin/v2/brokers/configuration/runtime", _) => (401, String::new()),
        ("/admin/v2/tenants", Some("ops-admin")) => (200, r#"["fixture-payments"]"#.into()),
        ("/admin/v2/namespaces/fixture-payments", Some("ops-admin")) => (200, r#"["fixture-payments/orders"]"#.into()),
        ("/admin/v2/namespaces/fixture-payments/orders/permissions", Some("ops-admin")) => (200, r#"{"fixture-app":["consume"]}"#.into()),
        _ => (403, String::new()),
    })
    .await;
    let (send, read) = (jwt(serde_json::json!({ "sub": "fixture-app" })), jwt(serde_json::json!({ "sub": "ops-admin" })));
    let mut check = logged_in();
    admin_gates(&mut check, &url, &[], &Some(send.clone()), &Some(read.clone()), 2_000, true).await;
    assert_eq!(codes(&check)[3..], [("tenants", "ok", "listed"), ("access", "warn", "rights")]);
    assert_eq!((check.outcome, check.can_send, check.can_read), ("readOnly", Some(false), Some(true)));
    // The admin's token alone: a superuser, both sides.
    let mut check = logged_in();
    admin_gates(&mut check, &url, &[], &Some(read.clone()), &None, 2_000, true).await;
    assert_eq!((check.outcome, check.stages[4].code), ("ok", "superuser"));
    // The read token alone never sends, whatever it may do.
    let mut check = logged_in();
    admin_gates(&mut check, &url, &[], &None, &Some(read), 2_000, true).await;
    assert_eq!((check.outcome, check.stages[4].code, check.can_send, check.can_read), ("readOnly", "noSendToken", Some(false), Some(true)));
}

/// Gate 5 says "can read" only when reading was shown, and never turns a denied side into an unverified one.
#[tokio::test]
async fn each_permission_mix_says_what_is_known() {
    async fn judged(grants: &'static str) -> DraftCheck {
        // Lists tenants for anyone (no superuser check on this stand-in), never shows its runtime configuration.
        static GRANTS: std::sync::Mutex<&str> = std::sync::Mutex::new("{}");
        *GRANTS.lock().unwrap() = grants;
        let url = admin_api(|path, _| match path {
            "/admin/v2/brokers/version" => (200, "4.2.4".into()),
            "/admin/v2/brokers/configuration/runtime" => (401, String::new()),
            "/admin/v2/tenants" => (200, r#"["t"]"#.into()),
            "/admin/v2/namespaces/t" => (200, r#"["t/ns"]"#.into()),
            "/admin/v2/namespaces/t/ns/permissions" => (200, GRANTS.lock().unwrap().to_string()),
            _ => (404, String::new()),
        })
        .await;
        let mut check = logged_in();
        admin_gates(&mut check, &url, &[], &Some(jwt(serde_json::json!({ "sub": "app" }))), &None, 2_000, true).await;
        check
    }
    let produce_only = judged(r#"{"app":["produce"]}"#).await;
    assert_eq!((produce_only.outcome, produce_only.can_send, produce_only.can_read), ("limited", Some(true), Some(false)));
    let other_actions = judged(r#"{"app":["functions"]}"#).await;
    assert_eq!((other_actions.outcome, other_actions.can_send, other_actions.can_read), ("limited", Some(false), Some(false)));
    let both = judged(r#"{"app":["produce","consume"]}"#).await;
    assert_eq!((both.outcome, both.stages[4].code), ("ok", "bothGranted"));
    // Not in the grants: sending unknown, reading shown by the tenant list it could read.
    let absent = judged(r#"{"other":["produce"]}"#).await;
    assert_eq!((absent.outcome, absent.can_send, absent.can_read), ("unverified", None, Some(true)));
}

/// Some other web app on the guessed address: it answered, but it is not a Pulsar's admin API.
#[tokio::test]
async fn a_web_page_on_the_admin_address_does_not_confirm_a_guess() {
    let url = admin_api(|_, _| (200, "<html><body>hello</body></html>".into())).await;
    let mut check = logged_in();
    admin_gates(&mut check, &url, &[], &None, &None, 2_000, true).await;
    assert_eq!(codes(&check)[3..], [("tenants", "bad", "adminFailed")]);
    assert_eq!((check.outcome, check.admin_answered, check.broker_version.clone()), ("admin", false, None));
}

#[tokio::test]
async fn a_pulsar_without_permission_checks_and_without_a_token_sends_and_reads() {
    let url = admin_api(|path, _| match path {
        "/admin/v2/brokers/version" => (200, "4.2.4".into()),
        "/admin/v2/brokers/configuration/runtime" => (200, r#"{"authorizationEnabled":false}"#.into()),
        "/admin/v2/tenants" => (200, r#"["public"]"#.into()),
        "/admin/v2/namespaces/public" => (200, r#"["public/default"]"#.into()),
        _ => (404, String::new()),
    })
    .await;
    let mut check = logged_in();
    admin_gates(&mut check, &url, &[], &None, &None, 2_000, true).await;
    assert_eq!(codes(&check)[3..], [("tenants", "ok", "listed"), ("access", "ok", "noTokenBoth")]);
    assert_eq!((check.outcome, check.can_send, check.can_read, check.admin_answered), ("ok", Some(true), Some(true), true));
    assert_eq!(check.tenants, vec![DraftTenant { name: "public".into(), namespaces: Some(1) }]);
}

/// Hosted Pulsars serve the admin API on https://<host>, others on https://<host>:8443: a guess that does not answer
/// as a Pulsar admin API (nothing listening, no answer in time, a failed handshake, some other web page) gives way to
/// the next guess, and the page is told which one answered so it can fill that one in.
#[tokio::test]
async fn a_guess_that_does_not_answer_gives_way_to_the_next() {
    let admin = open_admin_api().await;
    let web_page = admin_api(|_, _| (200, "<html><body>hello</body></html>".into())).await;
    let silent = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let silent_url = format!("http://{}", silent.local_addr().unwrap());
    tokio::spawn(async move {
        let mut held = Vec::new();
        while let Ok((socket, _)) = silent.accept().await {
            held.push(socket);
        }
    });
    // Answers plain text to a TLS hello: the handshake fails.
    let plain = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let no_tls = format!("https://{}", plain.local_addr().unwrap());
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = plain.accept().await {
            let _ = socket.write_all(b"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await;
        }
    });
    for first in ["http://127.0.0.1:9".to_string(), silent_url, no_tls, web_page] {
        let mut check = logged_in();
        admin_gates(&mut check, &first, std::slice::from_ref(&admin), &None, &None, 1_000, true).await;
        assert_eq!(codes(&check)[3..], [("tenants", "ok", "listed"), ("access", "ok", "noTokenBoth")], "after {first}");
        assert_eq!((check.admin_url.as_str(), check.admin_answered), (admin.as_str(), true), "after {first}");
    }
}

/// A refusal is the admin API's own answer: that guess is kept and the token decides; no later guess is asked.
/// None answering: the first guess, the one the page shows, and its own failure.
#[tokio::test]
async fn a_refusing_guess_is_kept_and_none_answering_keeps_the_first() {
    let refusing = admin_api(|_, _| (401, String::new())).await;
    let admin = open_admin_api().await;
    let mut check = logged_in();
    admin_gates(&mut check, &refusing, std::slice::from_ref(&admin), &None, &None, 2_000, true).await;
    assert_eq!(codes(&check)[3..], [("tenants", "bad", "adminNeedsToken")]);
    assert_eq!((check.admin_url.as_str(), check.admin_answered), (refusing.as_str(), true));
    let web_page = admin_api(|_, _| (200, "<html><body>hello</body></html>".into())).await;
    let mut check = logged_in();
    admin_gates(&mut check, "http://127.0.0.1:9", &["not an address".into(), web_page], &None, &None, 1_000, true).await;
    assert_eq!(codes(&check)[3..], [("tenants", "bad", "adminUnreachable")]);
    assert_eq!((check.admin_url.as_str(), check.admin_answered), ("http://127.0.0.1:9", false));
}

/// Both tokens are judged at the guess that answered (here a self-hosted Pulsar's :8443 after nothing or a web page on
/// :443, both tokens superusers), and the send token never goes to a guess that did not answer.
#[tokio::test]
async fn the_send_token_is_judged_at_the_guess_that_answered() {
    static ASKED_AS: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(Vec::new());
    let web_page = admin_api(|_, role| {
        ASKED_AS.lock().unwrap().extend(role.map(str::to_string));
        (200, "<html><body>hello</body></html>".into())
    })
    .await;
    let admin = admin_api(|path, _| match path {
        "/admin/v2/brokers/version" => (200, "4.2.4".into()),
        "/admin/v2/brokers/configuration/runtime" => (200, r#"{"authorizationEnabled":true}"#.into()),
        "/admin/v2/tenants" => (200, r#"["t"]"#.into()),
        "/admin/v2/namespaces/t" => (200, r#"["t/ns"]"#.into()),
        _ => (200, "{}".into()),
    })
    .await;
    let (send, read) = (jwt(serde_json::json!({ "sub": "app" })), jwt(serde_json::json!({ "sub": "ops" })));
    for first in ["http://127.0.0.1:9".to_string(), web_page] {
        let mut check = logged_in();
        admin_gates(&mut check, &first, std::slice::from_ref(&admin), &Some(send.clone()), &Some(read.clone()), 1_000, true).await;
        assert_eq!(check.admin_url, admin, "after {first}");
        assert_eq!((check.outcome, check.stages[4].code, check.can_send), ("ok", "superuser", Some(true)), "after {first}");
    }
    assert_eq!(*ASKED_AS.lock().unwrap(), ["ops"], "only the reading token asked the web page whether it is a Pulsar");
}

/// A token is never sent in the clear: a plain guess after an encrypted one stops the check before anything is sent.
#[tokio::test]
async fn a_token_never_goes_to_a_plain_guess() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let guessed = DraftCheckInput {
        admin_fallbacks: vec!["http://pulsar.example.invalid:8080".into()],
        ..input(&format!("pulsar+ssl://127.0.0.1:{port}"), "https://pulsar.example.invalid", Some("secret-token"))
    };
    let check = check_draft(guessed).await;
    assert_eq!(codes(&check), vec![("host", "ok", "reached"), ("tls", "bad", "tokenNeedsTls")]);
}

// --- the broker that serves a topic --------------------------------------------------------------

/// The TLS test leaf of `ops/grafana/testdata`, shared rather than copied (as `connection_path_tests` uses it).
const TEST_LEAF: &str = include_str!("../../ops/grafana/testdata/test-leaf.pem");
const TEST_LEAF_KEY: &str = include_str!("../../ops/grafana/testdata/test-leaf.key");
/// A broker's name this machine cannot resolve (`.invalid` never does), as a cloud broker's private name.
const PRIVATE_BROKER: &str = "pb1.penguin.invalid";
/// The topic a producer is using on the admin address's broker (`LOADED`): the one looked up.
const TOPIC: &str = "persistent://public/default/orders-partition-0";
/// The admin address's broker's `broker-stats/topics`: before `TOPIC`, a system topic the broker itself reads and an
/// idle topic (loaded, with a subscription, but no producer or consumer).
const LOADED: &str = r#"{"public/default":{"0x00000000_0xffffffff":{"persistent":{
    "persistent://public/default/__change_events":{"publishers":[],"subscriptions":{"broker":{"consumers":[{}]}}},
    "persistent://public/default/idle":{"publishers":[],"subscriptions":{"kept":{"consumers":[]}}},
    "persistent://public/default/orders-partition-0":{"publishers":[{}],"subscriptions":{}}}}}}"#;
/// Gates 1-5 for a TLS fake with the test leaf (verification off) and no token, its admin API open.
const GATES_PASSED: [(&str, &str, &str); 5] =
    [("host", "ok", "reached"), ("tls", "ok", "securedUnchecked"), ("login", "skip", "noTokenNeeded"), ("tenants", "ok", "listed"), ("access", "ok", "noTokenBoth")];

async fn assert_private_broker_does_not_resolve() {
    assert!(tokio::net::lookup_host((PRIVATE_BROKER, 6651)).await.is_err(), "this test needs a resolver that does not answer {PRIVATE_BROKER}");
}

/// What a `FakePulsar` does.
#[derive(Clone, Default)]
struct Script {
    /// What every lookup answers: the broker that serves the topic.
    broker: Option<String>,
    /// The lookup also says to go through the service address, as a Pulsar proxy answers.
    proxy: bool,
    /// No TLS: a `pulsar://` address.
    plain: bool,
    /// A connection asking for this name is dropped before any certificate, as the path to a private broker drops it.
    cut: Option<&'static str>,
    /// The certificate and key it presents (PEM); the shared test leaf when unset.
    identity: Option<(String, String)>,
    /// When set, a CONNECT without this token is refused.
    token: Option<&'static str>,
}

fn routing(broker: &str) -> Script {
    Script { broker: Some(broker.into()), ..Script::default() }
}

/// A Pulsar on loopback, behind TLS unless the script says plain. As the service address it answers every lookup with
/// the script's broker, and as a cloud's entry it serves any broker name it is asked for (SNI) but the script's cut.
/// Notes the name each connection asked for (an IP address or a plain connection asks for none: "") with every command
/// sent on it.
#[derive(Clone)]
struct FakePulsar {
    port: u16,
    plain: bool,
    /// The loopback address it listens on, as a URL writes it.
    host: &'static str,
    seen: Arc<Mutex<Vec<(String, Type)>>>,
}

impl FakePulsar {
    fn start(script: Script) -> Self {
        Self::start_on("127.0.0.1", script)
    }

    /// `start`, listening on `host`: `[::1]` for an IPv6 literal.
    fn start_on(host: &'static str, script: Script) -> Self {
        use rustls::pki_types::{pem::PemObject, CertificateDer, PrivateKeyDer};
        let (leaf, key) = script.identity.clone().unwrap_or_else(|| (TEST_LEAF.into(), TEST_LEAF_KEY.into()));
        let leaf = vec![CertificateDer::from_pem_slice(leaf.as_bytes()).unwrap()];
        let key = PrivateKeyDer::from_pem_slice(key.as_bytes()).unwrap();
        let config = Arc::new(
            rustls::ServerConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
                .with_safe_default_protocol_versions()
                .unwrap()
                .with_no_client_auth()
                .with_single_cert(leaf, key)
                .unwrap(),
        );
        let listener = std::net::TcpListener::bind(format!("{host}:0")).unwrap_or_else(|error| panic!("this test needs {host} on loopback: {error}"));
        let fake = Self { port: listener.local_addr().unwrap().port(), plain: script.plain, host, seen: Arc::default() };
        let served = fake.clone();
        std::thread::spawn(move || {
            for socket in listener.incoming().flatten() {
                let (config, served, script) = (Arc::clone(&config), served.clone(), script.clone());
                std::thread::spawn(move || served.serve(socket, config, &script));
            }
        });
        fake
    }

    fn scheme(&self) -> &'static str {
        if self.plain { "pulsar" } else { "pulsar+ssl" }
    }

    /// As the service address, by name: a broker named by its address can then be dialled through it.
    fn service_url(&self) -> String {
        format!("{}://localhost:{}", self.scheme(), self.port)
    }

    /// As a broker a lookup names, by its address.
    fn broker_url(&self) -> String {
        format!("{}://{}:{}", self.scheme(), self.host, self.port)
    }

    fn seen(&self) -> Vec<(String, Type)> {
        self.seen.lock().unwrap().clone()
    }

    /// Until the client closes the connection, or at a cut.
    fn serve(&self, mut socket: std::net::TcpStream, config: Arc<rustls::ServerConfig>, script: &Script) -> Option<()> {
        if script.plain {
            return self.answer(socket, String::new(), script);
        }
        let mut acceptor = rustls::server::Acceptor::default();
        let accepted = loop {
            if acceptor.read_tls(&mut socket).ok()? == 0 {
                return None;
            }
            if let Some(accepted) = acceptor.accept().ok()? {
                break accepted;
            }
        };
        let name = accepted.client_hello().server_name().unwrap_or_default().to_string();
        if Some(name.as_str()) == script.cut {
            return None;
        }
        self.answer(rustls::StreamOwned::new(accepted.into_connection(config).ok()?, socket), name, script)
    }

    /// The Pulsar frames of a connection that asked for `name`, until the client closes it.
    fn answer(&self, mut stream: impl std::io::Read + std::io::Write, name: String, script: &Script) -> Option<()> {
        loop {
            let mut size = [0; 4];
            stream.read_exact(&mut size).ok()?;
            let mut buffer = vec![0; u32::from_be_bytes(size) as usize];
            stream.read_exact(&mut buffer).ok()?;
            let command_size = u32::from_be_bytes(buffer.get(..4)?.try_into().ok()?) as usize;
            let command = BaseCommand::decode(buffer.get(4..4 + command_size)?).ok()?;
            self.seen.lock().unwrap().push((name.clone(), command.r#type()));
            let reply = match (&command.connect, &command.lookup_topic, script.broker.as_deref()) {
                (Some(connect), _, _) if script.token.is_some_and(|token| connect.auth_data.as_deref() != Some(token.as_bytes())) => BaseCommand {
                    r#type: Type::Error as i32,
                    error: Some(proto::CommandError { request_id: 0, error: proto::ServerError::AuthenticationError as i32, message: "no token".into() }),
                    ..Default::default()
                },
                (Some(_), _, _) => BaseCommand {
                    r#type: Type::Connected as i32,
                    connected: Some(proto::CommandConnected { server_version: "fake".into(), protocol_version: Some(12), ..Default::default() }),
                    ..Default::default()
                },
                (_, Some(asked), Some(broker)) => BaseCommand {
                    r#type: Type::LookupResponse as i32,
                    lookup_topic_response: Some(proto::CommandLookupTopicResponse {
                        broker_service_url: Some(broker.into()),
                        broker_service_url_tls: Some(broker.into()),
                        proxy_through_service_url: Some(script.proxy),
                        response: Some(LookupType::Connect as i32),
                        request_id: asked.request_id,
                        authoritative: Some(true),
                        ..Default::default()
                    }),
                    ..Default::default()
                },
                _ => continue,
            };
            let body = reply.encode_to_vec();
            let mut frame = ((body.len() + 4) as u32).to_be_bytes().to_vec();
            frame.extend_from_slice(&(body.len() as u32).to_be_bytes());
            frame.extend_from_slice(&body);
            stream.write_all(&frame).ok()?;
            stream.flush().ok()?;
        }
    }
}

/// A path that takes the socket and never answers, as a VPN with no route behind it: its broker URL.
fn black_hole() -> String {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    std::thread::spawn(move || {
        let mut held = Vec::new();
        for socket in listener.incoming().flatten() {
            held.push(socket);
        }
    });
    format!("pulsar+ssl://127.0.0.1:{port}")
}

/// An open admin API (no permission checks) with one tenant and one namespace: its answer to `path`.
fn open_admin(path: &str) -> (u16, String) {
    match path {
        "/admin/v2/brokers/version" => (200, "4.2.4".into()),
        "/admin/v2/brokers/configuration/runtime" => (200, r#"{"authorizationEnabled":false}"#.into()),
        "/admin/v2/tenants" => (200, r#"["public"]"#.into()),
        "/admin/v2/namespaces/public" => (200, r#"["public/default"]"#.into()),
        _ => (404, String::new()),
    }
}

/// `open_admin`, its broker having `LOADED`.
async fn admin_with_a_topic() -> (String, Arc<Mutex<Vec<String>>>) {
    admin_api_logged(|path, _| match path {
        "/admin/v2/broker-stats/topics" => (200, LOADED.into()),
        path => open_admin(path),
    })
    .await
}

/// The check of the fake `service` (the test leaf: verification off, so no token) with the admin API `admin`.
fn fake_input(service: &FakePulsar, admin: &str) -> DraftCheckInput {
    DraftCheckInput { tls_verify: Some(false), timeout_ms: Some(10_000), ..input(&service.service_url(), admin, None) }
}

fn reach_ok(broker: &str, via: &'static str) -> BrokerReach {
    BrokerReach { state: "ok", code: "reached", topic: Some(TOPIC.into()), broker: Some(broker.into()), via: Some(via), detail: None }
}

fn reach_bad(code: &'static str, broker: &str) -> BrokerReach {
    BrokerReach { state: "bad", code, topic: Some(TOPIC.into()), broker: Some(broker.into()), via: None, detail: None }
}

/// Nothing was sent, subscribed, made or loaded: only handshakes, lookups and the connection's keep-alive reached any
/// fake Pulsar (no PRODUCER, SUBSCRIBE, SEND or partition lookup), and the admin API was only read, and never about one
/// topic (a topic is made with PUT, and every read that loads a topic is about one topic).
fn assert_only_looked_up(fakes: &[&FakePulsar], admin: &Mutex<Vec<String>>) {
    let commands: Vec<(String, Type)> = fakes.iter().flat_map(|fake| fake.seen()).collect();
    assert!(commands.iter().any(|(_, kind)| *kind == Type::Lookup), "a topic was looked up: {commands:?}");
    assert!(commands.iter().all(|(_, kind)| matches!(kind, Type::Connect | Type::Lookup | Type::Ping | Type::Pong)), "{commands:?}");
    let requests = admin.lock().unwrap().clone();
    let read_only = |request: &String| request.starts_with("GET ") && !request.contains("/persistent/") && !request.contains("/non-persistent/");
    assert!(requests.iter().all(read_only), "{requests:?}");
}

/// The usual case: the broker a lookup names answers directly. It is reached, named, and said to be reached directly.
/// The topic looked up is the one a producer is using, by the broker's own list of the topics it has loaded: never the
/// idle topic or the system topic before it.
#[tokio::test]
async fn the_broker_that_serves_a_topic_is_reached_directly() {
    let broker = FakePulsar::start(Script::default());
    let service = FakePulsar::start(routing(&broker.broker_url()));
    let (admin, asked) = admin_with_a_topic().await;
    let check = check_draft(fake_input(&service, &admin)).await;
    assert_eq!((codes(&check), check.outcome), (GATES_PASSED.to_vec(), "ok"));
    assert_eq!(check.broker_reach, reach_ok(&format!("127.0.0.1:{}", broker.port), "direct"));
    // The reach's CONNECT; the handshake that showed the broker answers directly sent no command.
    assert_eq!(broker.seen(), [(String::new(), Type::Connect)], "the broker took the connection, at its address");
    assert!(asked.lock().unwrap().iter().any(|request| request == "GET /admin/v2/broker-stats/topics"), "{asked:?}");
    assert_only_looked_up(&[&service, &broker], &asked);
}

/// Today's case: the lookup names a broker by a name only its own network knows, and the service address does not
/// route that name. Every send and live view would fail: the check says so, and which broker, failing no gate.
#[tokio::test]
async fn a_broker_out_of_reach_with_no_route_is_bad_and_named() {
    assert_private_broker_does_not_resolve().await;
    let service = FakePulsar::start(Script { cut: Some(PRIVATE_BROKER), ..routing(&format!("pulsar+ssl://{PRIVATE_BROKER}:6651")) });
    let (admin, asked) = admin_with_a_topic().await;
    let check = check_draft(fake_input(&service, &admin)).await;
    assert_eq!((codes(&check), check.outcome), (GATES_PASSED.to_vec(), "ok"), "a bad reach fails no gate");
    assert_eq!(check.broker_reach, reach_bad("dns", &format!("{PRIVATE_BROKER}:6651")));
    assert_only_looked_up(&[&service], &asked);
    // Refused at its address (port 9: nothing listens), and not routed either: the direct attempt's reason.
    let service = FakePulsar::start(Script { cut: Some(""), ..routing("pulsar+ssl://127.0.0.1:9") });
    let check = check_draft(fake_input(&service, &admin)).await;
    assert_eq!(check.broker_reach, reach_bad("refused", "127.0.0.1:9"));
}

/// The broker's own name is out of reach, but the service address routes it by that name (SNI), as every send and
/// live view now reaches it: ok, and said to be reached through the service address.
#[tokio::test]
async fn a_broker_reachable_only_through_the_service_address_is_ok() {
    assert_private_broker_does_not_resolve().await;
    let service = FakePulsar::start(routing(&format!("pulsar+ssl://{PRIVATE_BROKER}:6651")));
    let (admin, asked) = admin_with_a_topic().await;
    let check = check_draft(fake_input(&service, &admin)).await;
    assert_eq!((codes(&check), check.outcome), (GATES_PASSED.to_vec(), "ok"));
    assert_eq!(check.broker_reach, reach_ok(&format!("{PRIVATE_BROKER}:6651"), "serviceAddress"));
    assert!(service.seen().contains(&(PRIVATE_BROKER.to_string(), Type::Connect)), "through the service address, by the broker's name");
    assert_only_looked_up(&[&service], &asked);
}

/// The broker's own path takes the socket and never answers (a VPN with no route behind it) and the service address
/// routes it: reached through the service address after the route's head start (a quarter of the 4 s timeout), and the
/// handshake that tells how it was reached is given up after one head start too.
#[tokio::test]
async fn a_broker_whose_own_path_never_answers_is_reached_through_the_service_address() {
    let silent = black_hole();
    let service = FakePulsar::start(routing(&silent));
    let (admin, asked) = admin_with_a_topic().await;
    let started = std::time::Instant::now();
    let check = check_draft(DraftCheckInput { timeout_ms: Some(4_000), ..fake_input(&service, &admin) }).await;
    assert_eq!(check.broker_reach, reach_ok(silent.trim_start_matches("pulsar+ssl://"), "serviceAddress"));
    assert!(started.elapsed() < Duration::from_millis(3_500), "{:?}", started.elapsed());
    assert_only_looked_up(&[&service], &asked);
}

/// A plain address has no route through the service address: a broker reached there is reached directly.
#[tokio::test]
async fn on_a_plain_address_the_broker_is_reached_directly() {
    let broker = FakePulsar::start(Script { plain: true, ..Script::default() });
    let service = FakePulsar::start(Script { plain: true, ..routing(&broker.broker_url()) });
    let (admin, asked) = admin_with_a_topic().await;
    let check = check_draft(fake_input(&service, &admin)).await;
    assert_eq!((codes(&check)[1], check.outcome), (("tls", "skip", "plain"), "ok"));
    assert_eq!(check.broker_reach, reach_ok(&format!("127.0.0.1:{}", broker.port), "direct"));
    assert_eq!(broker.seen(), [(String::new(), Type::Connect)]);
    assert_only_looked_up(&[&service, &broker], &asked);
}

/// Behind a Pulsar proxy (the lookup says to go through the service address), every connection to a broker goes
/// through the service address by design: reached through the proxy, and never asked for by the broker's own name.
#[tokio::test]
async fn behind_a_pulsar_proxy_the_broker_is_reached_through_it() {
    let service = FakePulsar::start(Script { proxy: true, ..routing(&format!("pulsar+ssl://{PRIVATE_BROKER}:6651")) });
    let (admin, asked) = admin_with_a_topic().await;
    let check = check_draft(fake_input(&service, &admin)).await;
    assert_eq!((codes(&check), check.outcome), (GATES_PASSED.to_vec(), "ok"));
    assert_eq!(check.broker_reach, reach_ok(&format!("{PRIVATE_BROKER}:6651"), "proxy"));
    assert!(service.seen().iter().all(|(name, _)| name == "localhost"), "{:?}", service.seen());
    assert_only_looked_up(&[&service], &asked);
}

/// A test CA and a leaf it signs for `names`, valid from yesterday for 30 days (macOS refuses a longer-lived leaf):
/// (CA, leaf, leaf key) as PEM. The recipe of `connection_path_tests::short_lived_leaf`, which is private there.
fn short_lived_leaf(names: &[&str]) -> (String, String, String) {
    use chrono::{Datelike, Days, Utc};
    let today = Utc::now().date_naive();
    let window = |params: &mut rcgen::CertificateParams| {
        let at = |date: chrono::NaiveDate| rcgen::date_time_ymd(date.year(), date.month() as u8, date.day() as u8);
        params.not_before = at(today - Days::new(1));
        params.not_after = at(today + Days::new(30));
    };
    let mut ca_params = rcgen::CertificateParams::new(Vec::<String>::new()).unwrap();
    ca_params.is_ca = rcgen::IsCa::Ca(rcgen::BasicConstraints::Unconstrained);
    ca_params.key_usages = vec![rcgen::KeyUsagePurpose::KeyCertSign, rcgen::KeyUsagePurpose::CrlSign];
    ca_params.distinguished_name.push(rcgen::DnType::CommonName, "Penguin test CA");
    window(&mut ca_params);
    let ca = rcgen::CertifiedIssuer::self_signed(ca_params, rcgen::KeyPair::generate().unwrap()).unwrap();
    let mut leaf_params = rcgen::CertificateParams::new(names.iter().map(|name| name.to_string()).collect::<Vec<_>>()).unwrap();
    leaf_params.extended_key_usages = vec![rcgen::ExtendedKeyUsagePurpose::ServerAuth];
    leaf_params.distinguished_name.push(rcgen::DnType::CommonName, names[0]);
    window(&mut leaf_params);
    let leaf_key = rcgen::KeyPair::generate().unwrap();
    let leaf = leaf_params.signed_by(&leaf_key, &ca).unwrap();
    (ca.pem(), leaf.pem(), leaf_key.serialize_pem())
}

/// With a token, as the owner's cloud Pulsar has one: the certificate checked (a test CA, a leaf for the service
/// address and the broker's name), the token in every CONNECT (the fake refuses one without it), and the broker out
/// of reach by its name reached through the service address.
#[tokio::test]
async fn with_a_token_the_broker_is_reached_over_checked_tls() {
    assert_private_broker_does_not_resolve().await;
    let (ca, leaf, key) = short_lived_leaf(&["localhost", PRIVATE_BROKER]);
    let service = FakePulsar::start(Script { identity: Some((leaf, key)), token: Some("fixture-token"), ..routing(&format!("pulsar+ssl://{PRIVATE_BROKER}:6651")) });
    let ca_path = std::env::temp_dir().join(format!("penguin-draft-check-ca-{}-{}.pem", std::process::id(), service.port));
    std::fs::write(&ca_path, ca).unwrap();
    let config = BinaryClientConfig { tls_ca_path: Some(ca_path.to_string_lossy().into_owned()), ..binary_config(&service.service_url(), Some("fixture-token"), 10_000, true) };
    let reached = binary::reach_topic_broker(&config, TOPIC).await;
    let refused = binary::reach_topic_broker(&BinaryClientConfig { token: Some("another-token".into()), ..config.clone() }, TOPIC).await;
    let _ = std::fs::remove_file(&ca_path);
    assert_eq!(reached, Ok((format!("{PRIVATE_BROKER}:6651"), "serviceAddress")));
    assert!(service.seen().contains(&(PRIVATE_BROKER.to_string(), Type::Connect)), "through the service address, by the broker's name");
    assert_only_looked_up(&[&service], &Mutex::default());
    // A token the service address refuses: no broker named, so none to report.
    assert_eq!(refused, Err((None, "lookup")));
}

/// A broker path that takes the socket and never answers, with no route: given up within the check's timeout.
#[tokio::test]
async fn a_broker_that_never_answers_is_given_up_within_the_timeout() {
    let silent = black_hole();
    let service = FakePulsar::start(Script { cut: Some(""), ..routing(&silent) });
    let (admin, _) = admin_with_a_topic().await;
    let started = std::time::Instant::now();
    let check = check_draft(DraftCheckInput { timeout_ms: Some(1_000), ..fake_input(&service, &admin) }).await;
    assert_eq!(check.broker_reach, reach_bad("timeout", silent.trim_start_matches("pulsar+ssl://")));
    assert!(started.elapsed() < Duration::from_millis(2_500), "{:?}", started.elapsed());
}

/// A URL writes an IPv6 literal in brackets, which neither the resolver nor TLS takes. As the service address
/// (`pulsar+ssl://[::1]:…`) it passes the TLS gate, as the client connects to it; its broker, on the same host, has no
/// route to take and is reached directly.
#[tokio::test]
async fn an_ipv6_service_address_passes_the_tls_gate() {
    let broker = FakePulsar::start_on("[::1]", Script::default());
    let service = FakePulsar::start_on("[::1]", routing(&broker.broker_url()));
    let (admin, asked) = admin_with_a_topic().await;
    let check = check_draft(DraftCheckInput { tls_verify: Some(false), timeout_ms: Some(10_000), ..input(&service.broker_url(), &admin, None) }).await;
    assert_eq!((codes(&check), check.outcome), (GATES_PASSED.to_vec(), "ok"));
    // Gate 1 names the address as a URL writes it.
    assert_eq!(check.stages[0].detail, Some(format!("[::1]:{}", service.port)));
    assert_eq!(check.broker_reach, reach_ok(&format!("[::1]:{}", broker.port), "direct"));
    assert_only_looked_up(&[&service, &broker], &asked);
}

/// A broker the lookup names by an IPv6 literal, answering there: reached directly. The handshake that tells how it was
/// reached dials the literal without its brackets, as the client does, and sends no command.
#[tokio::test]
async fn a_broker_named_by_an_ipv6_literal_is_reached_directly() {
    let broker = FakePulsar::start_on("[::1]", Script::default());
    let service = FakePulsar::start(routing(&broker.broker_url()));
    let (admin, asked) = admin_with_a_topic().await;
    let check = check_draft(fake_input(&service, &admin)).await;
    assert_eq!((codes(&check), check.outcome), (GATES_PASSED.to_vec(), "ok"));
    assert_eq!(check.stages[0].detail, Some(format!("localhost:{}", service.port)), "a name, as written");
    assert_eq!(check.broker_reach, reach_ok(&format!("[::1]:{}", broker.port), "direct"));
    assert_eq!(broker.seen(), [(String::new(), Type::Connect)], "the reach's CONNECT only");
    assert_only_looked_up(&[&service, &broker], &asked);
}

/// The TLS handshake alone, certificate checked, dials and names the host as the client does (`pulsar::tls_server_name`):
/// an IPv6 literal without its brackets, an IPv4 literal and a name, each against a leaf for exactly that host. The name
/// is really checked: a leaf for another host is refused.
#[tokio::test]
async fn the_tls_handshake_dials_and_names_the_host_as_the_client_does() {
    let shake = |listen: &'static str, url_host: &'static str, leaf_for: &'static str| async move {
        let (ca, leaf, key) = short_lived_leaf(&[leaf_for]);
        let fake = FakePulsar::start_on(listen, Script { identity: Some((leaf, key)), ..Script::default() });
        let url = format!("pulsar+ssl://{url_host}:{}", fake.port);
        (binary::tls_preflight(&binary_config(&url, None, 5_000, true), Some(ca.as_bytes())).await, url)
    };
    for (listen, url_host, leaf_for) in [("[::1]", "[::1]", "::1"), ("127.0.0.1", "127.0.0.1", "127.0.0.1"), ("127.0.0.1", "localhost", "localhost")] {
        let (shaken, url) = shake(listen, url_host, leaf_for).await;
        assert!(shaken.is_ok(), "{url}: {shaken:?}");
    }
    let (refused, url) = shake("[::1]", "[::1]", "127.0.0.1").await;
    assert!(matches!(refused, Err(BinaryError::Tls(_))), "{url}: {refused:?}");
}

/// No topic in use, or none can be read: skipped, saying why, and the service address is never dialled (nothing listens
/// there, so a lookup would come back bad). A topic no producer or consumer uses is never looked up (Invariant 9): no
/// client may be keeping its bundle owned, and a lookup in a bundle no broker owns makes a broker take the bundle and
/// load every topic in it.
#[tokio::test]
async fn without_a_topic_in_use_the_reach_is_skipped_and_says_why() {
    async fn reach_with(answer: fn(&str, Option<&str>) -> (u16, String)) -> BrokerReach {
        let url = admin_api(answer).await;
        let mut check = logged_in();
        admin_gates(&mut check, &url, &[], &None, &None, 2_000, true).await;
        broker_reach(&check, "pulsar://127.0.0.1:9", None, 2_000, true).await
    }
    // Loaded, but nothing in use: the system topic, the idle one, and `TOPIC` without its producer.
    let idle = reach_with(|path, _| match path {
        "/admin/v2/broker-stats/topics" => (200, LOADED.replace(r#""publishers":[{}]"#, r#""publishers":[]"#)),
        path => open_admin(path),
    })
    .await;
    assert_eq!(idle, skipped("noTopicInUse", None));
    // Nothing loaded at all.
    let empty = reach_with(|path, _| match path {
        "/admin/v2/broker-stats/topics" => (200, "{}".into()),
        path => open_admin(path),
    })
    .await;
    assert_eq!(empty, skipped("noTopicInUse", None));
    // The list of the topics the broker has loaded refused: the broker's words are kept for the page's tooltip.
    let refused = reach_with(|path, _| match path {
        "/admin/v2/broker-stats/topics" => (403, r#"{"reason":"Don't have permission to read broker stats"}"#.into()),
        path => open_admin(path),
    })
    .await;
    assert_eq!((refused.state, refused.code), ("skip", "statsHidden"));
    assert!(refused.detail.unwrap_or_default().contains("permission"));
    // The tenant list refused (gate 4 warns): not a superuser, and that list needs one too.
    let hidden = reach_with(|path, _| match path {
        "/admin/v2/brokers/version" => (200, "4.2.4".into()),
        _ => (401, String::new()),
    })
    .await;
    assert_eq!(hidden, skipped("tenantsHidden", None));
    // An earlier gate stopped the check.
    assert_eq!(check_draft(input("pulsar://127.0.0.1:9", "http://127.0.0.1:9", None)).await.broker_reach, skipped("notChecked", None));
}

/// Tests never look at this computer's real Pulsar: the look goes where a test points it, or to a dead port.
#[tokio::test]
async fn the_look_on_this_computer_says_where_it_looked() {
    let found = broker_find_local().await.unwrap();
    assert_eq!((found.service_url, found.admin_url), (None, None));
    assert_eq!(found.tried.len(), 2);
    assert!(!found.tried.iter().any(|at| at.ends_with(":6650") || at.ends_with(":8080")), "{:?}", found.tried);
}

/// The local Pulsar (Colima, `payment-cp-pulsar`, no auth): `cargo test --lib draft_check -- --ignored`.
#[tokio::test]
#[ignore = "needs the local Pulsar on 127.0.0.1:6650/8080; connects and reads its admin API, then looks up one topic a producer or consumer uses there (any namespace, business ones included) and connects to its broker; sends, subscribes and writes nothing"]
async fn the_local_pulsar_passes_all_five_gates_and_is_found() {
    let check = check_draft(DraftCheckInput { timeout_ms: Some(10_000), ..input("pulsar://127.0.0.1:6650", "http://127.0.0.1:8080", None) }).await;
    let codes = codes(&check);
    assert_eq!(codes, vec![("host", "ok", "reached"), ("tls", "skip", "plain"), ("login", "skip", "noTokenNeeded"), ("tenants", "ok", "listed"), ("access", "ok", "noTokenBoth")]);
    assert_eq!(check.outcome, "ok");
    assert!(check.admin_answered);
    assert!(check.tenants.iter().any(|t| t.name == "public" && t.namespaces.unwrap_or(0) > 0), "{:?}", check.tenants);
    let local = find_local("pulsar://127.0.0.1:6650", "http://127.0.0.1:8080", 2_000).await;
    assert_eq!(local.service_url.as_deref(), Some("pulsar://127.0.0.1:6650"));
    assert_eq!(local.admin_url.as_deref(), Some("http://127.0.0.1:8080"));
    assert!(local.broker_version.is_some());
}

/// Invariant 9 on the local Pulsar (no auth), in a one-bundle scratch namespace the caller made and removes, holding
/// `reach-a`, `reach-b` and `reach-c`, the last two unloaded. With a producer on `reach-a` (its bundle owned), its broker
/// is reached as the check reaches it; then, for three of the broker's 60 s inactive-topic passes and one stats refresh
/// more, the idle two are never loaded (not in `broker-stats/topics`, no topic metric) nor deleted (still listed).
/// `PENGUIN_REACH_PROBE_NAMESPACE=public/penguin-reach-probe-<6 hex> cargo test --lib the_reach_loads_no_idle_topic -- --ignored --nocapture`
#[tokio::test]
#[ignore = "needs the local Pulsar on 127.0.0.1:6650/8080 and a scratch namespace made for it"]
async fn the_reach_loads_no_idle_topic_on_the_local_pulsar() {
    /// The namespace's loaded topics with their producers, by the broker's 60 s snapshot; its loaded topics now, by the
    /// topic metrics; and its topic list.
    async fn look(admin: &PulsarAdminRest, namespace: &str, started: std::time::Instant) -> (std::collections::BTreeMap<String, u64>, Vec<String>, Vec<String>) {
        let short = &namespace["public/".len()..];
        let stats = admin.get_broker_stats_topics().await.unwrap();
        let snapshot = parse_namespace_snapshot(&stats, "public", short).unwrap().topics.into_iter().map(|(name, topic)| (name, topic.publisher_count.unwrap_or(0))).collect();
        let metrics = reqwest::get("http://127.0.0.1:8080/metrics").await.unwrap().text().await.unwrap();
        let prefix = format!("topic=\"persistent://{namespace}/");
        let mut live: Vec<String> = metrics.lines().filter_map(|line| Some(format!("persistent://{namespace}/{}", line.split_once(&prefix)?.1.split('"').next()?))).collect();
        live.sort();
        live.dedup();
        let listed = admin.list_topics("public", short).await.unwrap();
        println!("{:7.1} s  snapshot {snapshot:?}  metrics {live:?}  listed {listed:?}", started.elapsed().as_secs_f64());
        (snapshot, live, listed)
    }
    // Unset: skipped, so `-- --ignored` still runs the five-gate test above on its own.
    let Ok(namespace) = std::env::var("PENGUIN_REACH_PROBE_NAMESPACE") else {
        return println!("skipped: PENGUIN_REACH_PROBE_NAMESPACE is not set");
    };
    let tag = namespace.strip_prefix("public/penguin-reach-probe-").unwrap_or_default();
    assert!(tag.len() == 6 && tag.chars().all(|c| c.is_ascii_hexdigit()), "only a scratch namespace public/penguin-reach-probe-<6 hex>, not {namespace:?}");
    let [a, b, c] = ["reach-a", "reach-b", "reach-c"].map(|name| format!("persistent://{namespace}/{name}"));
    let admin = PulsarAdminRest::new("http://127.0.0.1:8080".into(), 10_000, true, None).unwrap();
    let config = binary_config("pulsar://127.0.0.1:6650", None, 10_000, true);
    let started = std::time::Instant::now();
    println!("started at unix {:.3}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs_f64());
    let mut producer = binary::client(&config).await.unwrap().producer().with_topic(&a).with_name("penguin-reach-probe").build().await.unwrap();
    // Until a snapshot shows the producer, and not the idle two (loaded while they were made).
    loop {
        let (snapshot, live, _) = look(&admin, &namespace, started).await;
        assert!(live.contains(&a) && !live.contains(&b) && !live.contains(&c), "only reach-a may be loaded: {live:?}");
        if snapshot.get(&a).is_some_and(|producers| *producers > 0) && !snapshot.contains_key(&b) && !snapshot.contains_key(&c) {
            break;
        }
        assert!(started.elapsed() < Duration::from_secs(150), "no snapshot with the producer in time");
        tokio::time::sleep(Duration::from_secs(5)).await;
    }
    let reach_at = started.elapsed();
    let reached = binary::reach_topic_broker(&config, &a).await;
    println!("{:7.1} s  reach {reached:?}, {:?}", reach_at.as_secs_f64(), started.elapsed() - reach_at);
    // A standalone Pulsar answers the lookup with "proxy through the service URL" (seen 2026-11-28 on 4.2.4).
    assert_eq!(reached, Ok(("localhost:6650".to_string(), "proxy")));
    while started.elapsed() < reach_at + Duration::from_secs(240) {
        tokio::time::sleep(Duration::from_secs(10)).await;
        let (snapshot, live, listed) = look(&admin, &namespace, started).await;
        for idle in [&b, &c] {
            assert!(!snapshot.contains_key(idle) && !live.contains(idle), "{idle} was loaded");
            assert!(listed.contains(idle), "{idle} was deleted");
        }
    }
    producer.close().await.unwrap();
}
