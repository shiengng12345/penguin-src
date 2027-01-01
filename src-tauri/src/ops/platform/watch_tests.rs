//! The token's state (PLAN D4) on an injected clock, against the stand-in platform: its edges (7 days exactly, the
//! end, a second past it, no end known), what a 401 or a 503 makes of it, and what the windows are told: once each
//! time it changes, by the clock on tokio's paused one, never once per call.
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Arc;
use std::time::Duration as Std;

use chrono::Duration;
use serde_json::Value;

use super::*;
use crate::ai_bridge::BridgeError;
use crate::ops::http::creds::{self, SecretKind, System};
use crate::ops::http::mock::{self, Resp};
use crate::ops::platform::fake::{self, fixture, Fixture, TOKEN};
use crate::ops::platform::tests::{cp_qat, me_ending, shop, At, STORE};
use crate::ops::platform::{error, forget, keep_for_tests, keep_if_saved, key_of, me, remember, set_route, state_at, status_for_ai, token_state, Way};

const URL: &str = "https://platform.example.net";

/// Now to the whole second, as `/me` sends its times: an end made from it is the end kept, to the millisecond.
fn whole_now() -> DateTime<Utc> {
    DateTime::from_timestamp(Utc::now().timestamp(), 0).unwrap()
}

/// The kept `/me` of a token ending `end`.
fn ending(end: DateTime<Utc>) -> me::Me {
    me::parse(serde_json::from_str(&me_ending(end).body).unwrap()).unwrap()
}

/// A stand-in platform whose next answer the test sets.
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
async fn the_tokens_state_is_its_kept_end_against_the_clock_and_what_the_platform_said_of_it() {
    let _store = STORE.lock().await;
    let places = At::new();
    let conn = places.conn();
    creds::clear(System::Platform, None, None).unwrap();
    let end = whole_now() + Duration::days(30);
    let state = |now: DateTime<Utc>| token_state(&conn, now).unwrap();
    assert_eq!(state(end), TokenState::None, "nothing saved");
    crate::sites::set_platform_url(&conn, Some(URL)).unwrap();
    assert_eq!(state(end), TokenState::None, "an address, no token");
    places.connect(URL);
    assert_eq!(state(end), TokenState::Unread, "a token never read");
    keep_for_tests(&conn, URL, TOKEN, 1_000, &ending(end));
    let second = Duration::seconds(1);
    for (now, expected) in [
        (end - Duration::days(30), TokenState::Valid),
        (end - Duration::days(7) - second, TokenState::Valid),
        // 7 days exactly: 快过期了.
        (end - Duration::days(7), TokenState::Expiring),
        (end - second, TokenState::Expiring),
        // Its end, and a second past it: 已过期.
        (end, TokenState::Expired),
        (end + second, TokenState::Expired),
    ] {
        assert_eq!(state(now), expected, "{now}");
        // Every caller reads the same: the card, its ring, the AI.
        let card = state_at(&places, false, now).await.unwrap();
        assert_eq!((card.token, card.me.unwrap().state), (expected, expected), "{now}");
        assert_eq!(status_for_ai(&conn, now).unwrap()["token"], serde_json::to_value(expected).unwrap(), "{now}");
    }
    // The platform refused it: 被拒 before its end, 已过期 from its end on, whatever it said before.
    remember(&conn, key_of(URL, TOKEN), 2_000, Err(&error::token_rejected())).unwrap();
    assert_eq!((state(end - second), state(end)), (TokenState::Rejected, TokenState::Expired));
    let card = state_at(&places, false, end - second).await.unwrap();
    assert_eq!((card.token, card.me.unwrap().state), (TokenState::Rejected, TokenState::Expiring), "the ring keeps its clock; the card's state says the refusal");
    // Any other failure (the platform switched every token off, the network) is not the token's state.
    keep_for_tests(&conn, URL, TOKEN, 3_000, &ending(end));
    let off = BridgeError::new("PLATFORM_OFF", "平台关掉了令牌", "Tokens are off", false);
    remember(&conn, key_of(URL, TOKEN), 4_000, Err(&off)).unwrap();
    assert_eq!(state(end - Duration::days(8)), TokenState::Valid);
    // The AI hears each state in plain words: what to tell the user.
    let says = |now| status_for_ai(&conn, now).unwrap()["says"].as_str().unwrap().to_owned();
    assert!(says(end - Duration::days(8)).starts_with("The platform token works"), "{}", says(end - Duration::days(8)));
    assert!(says(end - Duration::days(2)).contains("expires within 7 days") && says(end - Duration::days(2)).contains("换令牌"));
    assert!(says(end).contains("has expired: tell the user to replace it in Penguin"));
    // A token whose /me gave no end yet (none read, or one without `expires_at`): never read, so nothing to judge.
    creds::set(System::Platform, None, None, None, "pa_test_0007".into(), SecretKind::Token, Some(URL)).unwrap();
    remember(&conn, key_of(URL, "pa_test_0007"), 5_000, Err(&error::bad_response("token.expires_at", "token.expires_at"))).unwrap();
    assert_eq!(state(end), TokenState::Unread);
    assert!(says(end).contains("Test connection"));
    creds::clear(System::Platform, None, None).unwrap();
    assert!(status_for_ai(&conn, end).unwrap()["says"].as_str().unwrap().starts_with("No platform token is saved"));
}

#[test]
fn a_401_before_the_end_is_rejected_from_the_end_on_expired_and_tokens_switched_off_is_neither() {
    let end = Utc::now() + Duration::days(3);
    let second = Duration::seconds(1);
    let code = |expires_at: Option<DateTime<Utc>>, now, status, body: &str| error::status_error(expires_at, now, status, None, body).code;
    let refused = r#"{"error":"invalid_token","ok":false}"#;
    assert_eq!(code(Some(end), end - second, 401, refused), "PLATFORM_TOKEN_REJECTED");
    assert_eq!(code(Some(end), end, 401, refused), "PLATFORM_TOKEN_EXPIRED");
    assert_eq!(code(Some(end), end + second, 401, refused), "PLATFORM_TOKEN_EXPIRED");
    // No end known (never read): the platform's refusal is all there is.
    assert_eq!(code(None, end + second, 401, refused), "PLATFORM_TOKEN_REJECTED");
    // Every token switched off is its own answer, past the end or not.
    let off = r#"{"error":"api_tokens_disabled","ok":false}"#;
    for now in [end - second, end + second] {
        assert_eq!(code(Some(end), now, 503, off), "PLATFORM_OFF");
    }
    // Both refusals tell an AI to have the user replace the token in Penguin.
    for e in [error::token_expired(), error::token_rejected()] {
        let fix = e.details.as_deref().unwrap()["fix"].as_str().unwrap().to_owned();
        assert!(fix.contains("tell the user to replace it in Penguin") && fix.contains("Replace token (换令牌)"), "{fix}");
        assert!(e.message_zh.contains("换令牌") && !e.retryable, "{e:?}");
    }
}

#[tokio::test]
async fn a_token_refused_or_ended_is_never_read_again_by_itself_and_one_without_an_end_is_never_read() {
    let _store = STORE.lock().await;
    let places = At::new();
    cp_qat(&places);
    // `/me` without `expires_at`.
    let mut endless = fixture("me", "me-write-token.json");
    let mut body: Value = serde_json::from_str(&endless.body).unwrap();
    body["token"].as_object_mut().unwrap().remove("expires_at");
    endless.body = body.to_string();
    let (server, next) = answering(endless).await;
    places.connect(&server.url);
    let now = Utc::now();
    let card = state_at(&places, true, now).await.unwrap();
    assert_eq!((card.token, card.error.map(|e| e.code)), (TokenState::Unread, Some("BAD_RESPONSE".to_owned())));
    // A good /me: 有效.
    *next.lock().unwrap() = me_ending(now + Duration::days(30));
    assert_eq!(crate::ops::commands::check_at(&places, System::Platform, None, None).await.status, "ok");
    assert_eq!(token_state(&places.conn(), now).unwrap(), TokenState::Valid);
    set_route(&places.conn(), "CP", "QAT", Some(&shop("qat")), Way::Platform, Way::Platform).unwrap();
    // Every token switched off on the platform: not this token's state.
    *next.lock().unwrap() = fixture("errors", "503-api_tokens_disabled.json");
    let off = crate::ops::commands::check_at(&places, System::Platform, None, None).await;
    assert_eq!((off.error.map(|e| e.code), token_state(&places.conn(), now).unwrap()), (Some("PLATFORM_OFF".to_owned()), TokenState::Valid));
    // Refused (before its end): 被拒, and an open page a while later reads nothing more.
    *next.lock().unwrap() = fixture("errors", "401-invalid_token.json");
    let refused = crate::ops::commands::check_at(&places, System::Platform, None, None).await;
    assert_eq!((refused.error.map(|e| e.code), token_state(&places.conn(), now).unwrap()), (Some("PLATFORM_TOKEN_REJECTED".to_owned()), TokenState::Rejected));
    let sent = server.requests().len();
    for later in [2, 11, 60] {
        assert_eq!(state_at(&places, true, now + Duration::minutes(later)).await.unwrap().token, TokenState::Rejected);
    }
    assert_eq!(server.requests().len(), sent, "an open page does not send a refused token again");
    // What fails after the refusal says nothing of the token: 测试连接 while every token is switched off, a read while
    // the platform cannot be reached. It stays 被拒 until a /me reads well: the windows hear nothing new, the kept /me
    // does not stand in for it, and nothing is sent by itself or by a page.
    let told = places.told.lock().unwrap().clone();
    *next.lock().unwrap() = fixture("errors", "503-api_tokens_disabled.json");
    let off = crate::ops::commands::check_at(&places, System::Platform, None, None).await;
    assert_eq!(off.error.map(|e| e.code), Some("PLATFORM_OFF".to_owned()));
    let unreachable = BridgeError::new("UNREACHABLE", "连不上平台", "Cannot reach the platform", true);
    keep_if_saved(&places, Some(&key_of(&server.url, TOKEN)), now, Err(&unreachable));
    assert_eq!(token_state(&places.conn(), now).unwrap(), TokenState::Rejected);
    assert_eq!(*places.told.lock().unwrap(), told, "nothing new is told");
    let sent = server.requests().len();
    for later in [2, 11, 60] {
        assert_eq!(state_at(&places, true, now + Duration::minutes(later)).await.unwrap().token, TokenState::Rejected);
    }
    assert_eq!(crate::ops::platform::standing(&places, now).unwrap_err().code, "PLATFORM_TOKEN_REJECTED");
    for name in ["argocd_list_apps", "vault_mounts"] {
        let e = crate::ops::tools::run(name, serde_json::json!({ "site": "CP", "env": "QAT" }), &places).await.unwrap_err();
        assert_eq!(e.code, "PLATFORM_TOKEN_REJECTED", "{name}");
    }
    assert_eq!(server.requests().len(), sent, "the refused token is not sent again");
    // 测试连接 is the owner's own: it is sent (the platform may take it again).
    *next.lock().unwrap() = me_ending(now + Duration::days(30));
    assert_eq!(crate::ops::commands::check_at(&places, System::Platform, None, None).await.status, "ok");
    assert_eq!((server.requests().len(), token_state(&places.conn(), now).unwrap()), (sent + 1, TokenState::Valid));
    // Ended by the clock: an open page reads nothing, and 测试连接 sends nothing either.
    keep_for_tests(&places.conn(), &server.url, TOKEN, now.timestamp_millis(), &ending(now - Duration::seconds(1)));
    assert_eq!(state_at(&places, true, now + Duration::minutes(11)).await.unwrap().token, TokenState::Expired);
    let ended = crate::ops::commands::check_at(&places, System::Platform, None, None).await;
    assert_eq!(ended.error.map(|e| e.code), Some("PLATFORM_TOKEN_EXPIRED".to_owned()));
    assert_eq!(server.requests().len(), sent + 1);
    // That refusal was Penguin's own clock at that moment: a clock set back since (it was ahead) is believed, with no
    // 测试连接: 快过期了 again, and its platform calls go out.
    let back = now - Duration::seconds(3);
    assert_eq!(token_state(&places.conn(), back).unwrap(), TokenState::Expiring);
    assert_eq!(crate::ops::platform::standing(&places, back).unwrap().token.expires_at, ending(now - Duration::seconds(1)).token.expires_at);
    // A new token: read at once.
    creds::set(System::Platform, None, None, None, "pa_test_0008".into(), SecretKind::Token, Some(&server.url)).unwrap();
    assert_eq!(token_state(&places.conn(), now).unwrap(), TokenState::Unread);
    state_at(&places, true, now).await.unwrap();
    assert_eq!(server.requests().len(), sent + 2);
    creds::clear(System::Platform, None, None).unwrap();
}

#[tokio::test(start_paused = true)]
async fn the_windows_hear_each_state_once_when_the_clock_moves_it_and_within_a_minute_when_the_clock_is_set() {
    let _store = STORE.lock().await;
    let places = Arc::new(At::new());
    places.connect(URL);
    let start = whole_now();
    // 7 days and 30 seconds left: 快过期了 in 30 s.
    let end = start + Duration::days(7) + Duration::seconds(30);
    keep_for_tests(&places.conn(), URL, TOKEN, start.timestamp_millis(), &ending(end));
    // The wall clock: tokio's paused one, plus what the owner sets it ahead (or a Mac that slept: tokio's stood still).
    let ahead = Arc::new(AtomicI64::new(0));
    let began = tokio::time::Instant::now();
    let clock = {
        let ahead = Arc::clone(&ahead);
        move || start + Duration::from_std(began.elapsed()).unwrap() + Duration::milliseconds(ahead.load(Ordering::SeqCst))
    };
    let watching = tokio::spawn(watch(Arc::clone(&places) as Arc<dyn Places>, clock));
    let told = || places.told.lock().unwrap().clone();
    let at = |secs: f64| tokio::time::sleep_until(began + Std::from_secs_f64(secs));
    at(0.5).await;
    assert_eq!(told(), [TokenState::Valid]);
    at(29.5).await;
    assert_eq!(told(), [TokenState::Valid]);
    // 7 days exactly before the end.
    at(30.5).await;
    assert_eq!(told(), [TokenState::Valid, TokenState::Expiring]);
    // The clock is set 7 days ahead (the end is now past): the watch sees it at its next look, within a minute.
    ahead.store(Duration::days(7).num_milliseconds(), Ordering::SeqCst);
    at(89.5).await;
    assert_eq!(told(), [TokenState::Valid, TokenState::Expiring]);
    at(90.5).await;
    assert_eq!(told(), [TokenState::Valid, TokenState::Expiring, TokenState::Expired]);
    // Nothing changes after that: nothing more is told, however long it runs.
    at(3600.0).await;
    assert_eq!(told().len(), 3);
    println!("PERF events told for valid → expiring → expired over an hour of looks: {}", told().len());
    watching.abort();
    creds::clear(System::Platform, None, None).unwrap();
}

#[tokio::test]
async fn a_refusal_a_new_token_and_an_end_are_each_told_once_however_many_calls_meet_them() {
    let _store = STORE.lock().await;
    let places = At::new();
    cp_qat(&places);
    let refused = fixture("errors", "401-invalid_token.json");
    let server = fake::serve(vec![("/api/v1/vault/mounts", refused.clone()), ("/api/v1/argocd/apps", refused)]).await;
    places.connect(&server.url);
    let now = Utc::now();
    keep_for_tests(&places.conn(), &server.url, TOKEN, now.timestamp_millis(), &ending(now + Duration::days(30)));
    set_route(&places.conn(), "CP", "QAT", Some(&shop("qat")), Way::Platform, Way::Platform).unwrap();
    announce(&places, now);
    assert_eq!(places.told.lock().unwrap().clone(), [TokenState::Valid]);
    // The first read is refused: 被拒, told once; the other reads are refused before they are sent, and tell nothing.
    let args = serde_json::json!({ "site": "CP", "env": "QAT" });
    let calls = 5;
    for name in ["vault_mounts", "argocd_list_apps"].iter().cycle().take(calls) {
        let e = crate::ops::tools::run(name, args.clone(), &places).await.unwrap_err();
        assert_eq!(e.code, "PLATFORM_TOKEN_REJECTED", "{name}");
        announce(&places, now);
    }
    assert_eq!((server.requests().len(), places.told.lock().unwrap().clone()), (1, vec![TokenState::Valid, TokenState::Rejected]));
    println!("PERF events told when a token is refused, over {calls} calls: 1");
    // A new token saved: what was kept goes, its state is told (unread), then its /me's end ending a second ago.
    creds::set(System::Platform, None, None, None, "pa_test_0010".into(), SecretKind::Token, Some(&server.url)).unwrap();
    forget(&places.conn()).unwrap();
    announce(&places, now);
    keep_for_tests(&places.conn(), &server.url, "pa_test_0010", now.timestamp_millis(), &ending(now - Duration::seconds(1)));
    for _ in 0..calls {
        announce(&places, now);
    }
    assert_eq!(places.told.lock().unwrap().clone(), [TokenState::Valid, TokenState::Rejected, TokenState::Unread, TokenState::Expired]);
    // Told already: an app started again tells nothing new (the state last told is kept with the settings).
    announce(&places, now + Duration::hours(1));
    assert_eq!(places.told.lock().unwrap().len(), 4);
    // Nothing goes through the platform any more: told again, the same state (the strip then says nothing stopped).
    assert!(state_at(&places, false, now).await.unwrap().routed);
    set_route(&places.conn(), "CP", "QAT", None, Way::Direct, Way::Direct).unwrap();
    assert!(!state_at(&places, false, now).await.unwrap().routed);
    announce(&places, now);
    announce(&places, now);
    assert_eq!(places.told.lock().unwrap().clone(), [TokenState::Valid, TokenState::Rejected, TokenState::Unread, TokenState::Expired, TokenState::Expired]);
    creds::clear(System::Platform, None, None).unwrap();
}

#[tokio::test(start_paused = true)]
async fn while_it_runs_out_the_windows_hear_each_whole_hour_left_and_nothing_between() {
    let _store = STORE.lock().await;
    let places = Arc::new(At::new());
    places.connect(URL);
    let start = whole_now();
    // 2 hours and 30 seconds left.
    let end = start + Duration::hours(2) + Duration::seconds(30);
    keep_for_tests(&places.conn(), URL, TOKEN, start.timestamp_millis(), &ending(end));
    let began = tokio::time::Instant::now();
    let clock = move || start + Duration::from_std(began.elapsed()).unwrap();
    let watching = tokio::spawn(watch(Arc::clone(&places) as Arc<dyn Places>, clock));
    let told = || places.told.lock().unwrap().clone();
    let at = |secs: f64| tokio::time::sleep_until(began + Std::from_secs_f64(secs));
    // What the card and the strip read when told: its hours left (and days, counted up).
    let shown = || {
        let places = Arc::clone(&places);
        async move { state_at(&*places, false, clock()).await.unwrap().me.map(|me| (me.days_left, me.hours_left)) }
    };
    at(0.5).await;
    assert_eq!((told(), shown().await), (vec![TokenState::Expiring], Some((1, 2))));
    at(29.5).await;
    assert_eq!(told().len(), 1);
    at(30.5).await;
    assert_eq!((told().len(), shown().await), (2, Some((1, 1))));
    // An hour of looks, once a minute: nothing new to tell.
    at(3629.5).await;
    assert_eq!(told().len(), 2);
    at(3630.5).await;
    assert_eq!((told().len(), shown().await), (3, Some((1, 0))));
    at(7229.5).await;
    assert_eq!(told().len(), 3);
    at(7230.5).await;
    assert_eq!(told(), [TokenState::Expiring, TokenState::Expiring, TokenState::Expiring, TokenState::Expired]);
    at(10_000.0).await;
    assert_eq!(told().len(), 4);
    watching.abort();
    creds::clear(System::Platform, None, None).unwrap();
}

#[tokio::test]
async fn the_cost_of_the_tokens_state_is_measured() {
    let _store = STORE.lock().await;
    let places = At::new();
    places.connect(URL);
    let now = Utc::now();
    keep_for_tests(&places.conn(), URL, TOKEN, now.timestamp_millis(), &ending(now + Duration::days(30)));
    let conn = places.conn();
    let rounds = 1_000;
    let started = std::time::Instant::now();
    for _ in 0..rounds {
        std::hint::black_box(token_state(&conn, std::hint::black_box(now)).unwrap());
    }
    let state = started.elapsed() / rounds;
    let started = std::time::Instant::now();
    for _ in 0..rounds {
        std::hint::black_box(state_at(&places, false, now).await.unwrap());
    }
    let card = started.elapsed() / rounds;
    let started = std::time::Instant::now();
    for _ in 0..rounds {
        std::hint::black_box(crate::ops::platform::standing(&places, now).unwrap());
    }
    let standing = started.elapsed() / rounds;
    // Read by the phase notes (`--nocapture`).
    println!("PERF token state: {} µs each; the card's read (platform_state, per render) {} µs; standing (once per platform call) {} µs", state.as_micros(), card.as_micros(), standing.as_micros());
    creds::clear(System::Platform, None, None).unwrap();
}
