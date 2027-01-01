//! The platform's limits (`limit`, PLAN D9) through `client`'s one send, against a stand-in platform on 127.0.0.1, on
//! tokio's paused clock: time moves only when a test says so (`tokio::time::advance`).
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::Value;
use tokio::task::JoinHandle;
use tokio::time::{advance, Instant};
use zeroize::Zeroizing;

use super::get_in;
use crate::ai_bridge::BridgeError;
use crate::ops::http::mock::{self, Hold, Resp};
use crate::ops::platform::fake::{fixture, Fixture, TOKEN};
use crate::ops::platform::limit::Limits;
use crate::ops::platform::{Link, Target};

type Answer = Result<Value, BridgeError>;

/// A stand-in platform answering every request with the answer the test sets, noting when each came (ms after it
/// started, on the paused clock) and to which path.
struct Platform {
    mock: mock::Mock,
    answer: Arc<Mutex<Fixture>>,
    hold: Arc<Mutex<Option<Hold>>>,
    seen: Arc<Mutex<Vec<(u128, String)>>>,
}

impl Platform {
    async fn new() -> Platform {
        let start = Instant::now();
        let answer = Arc::new(Mutex::new(fixture("argocd", "apps.ok.200.json")));
        let hold: Arc<Mutex<Option<Hold>>> = Arc::default();
        let seen: Arc<Mutex<Vec<(u128, String)>>> = Arc::default();
        let (a, h, s) = (Arc::clone(&answer), Arc::clone(&hold), Arc::clone(&seen));
        let mock = mock::serve(move |req| {
            s.lock().unwrap().push((start.elapsed().as_millis(), req.path.split('?').next().unwrap_or_default().to_owned()));
            let f = a.lock().unwrap().clone();
            Resp { status: f.status, headers: f.headers, body: f.body, hold: h.lock().unwrap().clone() }
        })
        .await;
        Platform { mock, answer, hold, seen }
    }

    fn answer(&self, folder: &str, file: &str) {
        *self.answer.lock().unwrap() = fixture(folder, file);
    }

    /// Answers from now on with `status`, `body` and `headers` (beside its JSON type).
    fn answer_with(&self, status: u16, body: &str, headers: &[(&str, &str)]) {
        let mut all = vec![("Content-Type".to_owned(), "application/json".to_owned())];
        all.extend(headers.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())));
        *self.answer.lock().unwrap() = Fixture { status, headers: all, body: body.to_owned() };
    }

    /// Answers from now on wait until the returned hold is released.
    fn held(&self) -> Hold {
        let hold = Hold::default();
        *self.hold.lock().unwrap() = Some(hold.clone());
        hold
    }

    fn count(&self) -> usize {
        self.seen.lock().unwrap().len()
    }

    /// When each request came, in whole ms after the platform started.
    fn times(&self) -> Vec<u128> {
        self.seen.lock().unwrap().iter().map(|(at, _)| *at).collect()
    }
}

/// Keeps the paused clock from running on by itself while the test waits for real loopback IO: a blocking task held
/// open stops tokio's auto-advance until the returned sender is dropped.
fn hold_clock() -> std::sync::mpsc::Sender<()> {
    let (tx, rx) = std::sync::mpsc::channel::<()>();
    tokio::task::spawn_blocking(move || {
        let _ = rx.recv();
    });
    tx
}

/// Lets every task run until `done` holds (at most 10 s of real time); the clock stands still.
async fn until(what: &str, done: impl Fn() -> bool) {
    let started = std::time::Instant::now();
    while !done() {
        assert!(started.elapsed() < std::time::Duration::from_secs(10), "waited too long for {what}");
        tokio::task::yield_now().await;
    }
}

/// Lets every task run for a moment of real time, the clock standing still (nothing more should happen).
async fn settle() {
    let started = std::time::Instant::now();
    while started.elapsed() < std::time::Duration::from_millis(150) {
        tokio::task::yield_now().await;
    }
}

fn link(env: &str) -> Link {
    Link { site: "alpha".into(), project: "alpha-shop".into(), env: env.into() }
}

/// A read of `path` (under /api/v1) at the 平台环境 `env`, on its own task.
fn go(limits: &Arc<Limits>, platform: &Platform, env: &str, path: &'static [&'static str], query: &[(&'static str, &str)]) -> JoinHandle<Answer> {
    go_at(limits, platform, link(env), path, query)
}

/// `go` at the 平台环境 `at`.
fn go_at(limits: &Arc<Limits>, platform: &Platform, at: Link, path: &'static [&'static str], query: &[(&'static str, &str)]) -> JoinHandle<Answer> {
    let (limits, url) = (Arc::clone(limits), platform.mock.url.clone());
    let query: Vec<(&'static str, String)> = query.iter().map(|(k, v)| (*k, (*v).to_owned())).collect();
    tokio::spawn(async move {
        let query: Vec<(&str, &str)> = query.iter().map(|(k, v)| (*k, v.as_str())).collect();
        let t = Target::new(&url, Zeroizing::new(TOKEN.into()), None).unwrap();
        get_in(&limits, &t, Some(&at), path, &query).await
    })
}

/// One read, waited for (it must not need the clock to move).
async fn read(limits: &Arc<Limits>, platform: &Platform, env: &str, path: &'static [&'static str]) -> Answer {
    let task = go(limits, platform, env, path, &[]);
    until("the read", || task.is_finished()).await;
    task.await.unwrap()
}

const APPS: &[&str] = &["argocd", "apps"];
const TREE: &[&str] = &["argocd", "apps", "demo", "resource-tree"];
const RESOURCE: &[&str] = &["argocd", "apps", "demo", "resource"];
const EVENTS: &[&str] = &["argocd", "apps", "demo", "events"];
const LOGS: &[&str] = &["argocd", "logs"];
const WORKLOAD: &[&str] = &["argocd", "workload"];
const VAULT_READ: &[&str] = &["vault", "read"];
const VAULT_MOUNTS: &[&str] = &["vault", "mounts"];
const HISTORY: &[&str] = &["argocd", "apps", "demo", "history"];

fn pods(n: usize) -> Vec<String> {
    (0..n).map(|i| format!("pod-{i}")).collect()
}

#[tokio::test(start_paused = true)]
async fn argo_reads_go_four_at_once_then_one_a_second() {
    let _clock = hold_clock();
    let (platform, limits) = (Platform::new().await, Arc::new(Limits::default()));
    let tasks: Vec<_> = pods(6).iter().map(|p| go(&limits, &platform, "qat", LOGS, &[("pod", p)])).collect();
    until("the burst", || platform.count() == 4).await;
    settle().await;
    assert_eq!(platform.count(), 4, "a burst of 4");
    for n in [5, 6] {
        advance(Duration::from_secs(1)).await;
        until("the next second's read", || platform.count() == n).await;
        settle().await;
        assert_eq!(platform.count(), n, "one a second");
    }
    assert_eq!(platform.times(), [0, 0, 0, 0, 1000, 2000]);
    for task in tasks {
        assert!(task.await.unwrap().is_ok());
    }
}

#[tokio::test(start_paused = true)]
async fn at_most_two_reads_of_a_system_are_on_their_way_at_once() {
    let _clock = hold_clock();
    let (platform, limits) = (Platform::new().await, Arc::new(Limits::default()));
    let hold = platform.held();
    let argo: Vec<_> = pods(3).iter().map(|p| go(&limits, &platform, "qat", LOGS, &[("pod", p)])).collect();
    // Vault: 2 at a time too, of its own, and never paced.
    let vault: Vec<_> = pods(5).iter().map(|p| go(&limits, &platform, "qat", VAULT_READ, &[("path", p)])).collect();
    until("two of each", || platform.count() == 4).await;
    settle().await;
    assert_eq!(platform.count(), 4, "two Argo CD reads and two Vault reads on their way");
    hold.release();
    until("the rest", || platform.count() == 8).await;
    assert_eq!(platform.times(), [0; 8], "no read waited for the clock");
    for task in argo.into_iter().chain(vault) {
        assert!(task.await.unwrap().is_ok());
    }
}

#[tokio::test(start_paused = true)]
async fn the_pace_is_four_a_second_over_every_platform_environment() {
    let _clock = hold_clock();
    let (platform, limits) = (Platform::new().await, Arc::new(Limits::default()));
    let mut tasks = Vec::new();
    for env in ["qat", "uat", "ext"] {
        tasks.extend(pods(4).iter().map(|p| go(&limits, &platform, env, LOGS, &[("pod", p)])));
    }
    until("the first four", || platform.count() == 4).await;
    settle().await;
    assert_eq!(platform.count(), 4, "each 平台环境's burst is held to the shared 4");
    for n in 5..=12 {
        advance(Duration::from_millis(250)).await;
        until("the next quarter second's read", || platform.count() == n).await;
    }
    settle().await;
    assert_eq!(platform.times(), [0, 0, 0, 0, 250, 500, 750, 1000, 1250, 1500, 1750, 2000]);
    for task in tasks {
        assert!(task.await.unwrap().is_ok());
    }
}

#[tokio::test(start_paused = true)]
async fn the_same_read_on_its_way_is_sent_once_and_every_caller_gets_its_answer() {
    let _clock = hold_clock();
    let (platform, limits) = (Platform::new().await, Arc::new(Limits::default()));
    let hold = platform.held();
    let same: Vec<_> = (0..3).map(|_| go(&limits, &platform, "qat", LOGS, &[("pod", "pod-0")])).collect();
    until("the read", || platform.count() == 1).await;
    settle().await;
    assert_eq!(platform.count(), 1);
    hold.release();
    let mut answers = Vec::new();
    for task in same {
        answers.push(task.await.unwrap().unwrap());
    }
    assert!(answers.iter().all(|a| *a == answers[0]));
    // Once answered it is over: logs are not kept, so the same read again goes.
    let again = go(&limits, &platform, "qat", LOGS, &[("pod", "pod-0")]);
    until("the read again", || again.is_finished()).await;
    assert_eq!(again.await.unwrap().unwrap(), answers[0]);
    assert_eq!(platform.count(), 2);
}

#[tokio::test(start_paused = true)]
async fn what_is_kept_answers_for_five_seconds_and_what_is_not_goes_each_time() {
    let _clock = hold_clock();
    let (platform, limits) = (Platform::new().await, Arc::new(Limits::default()));
    let first = read(&limits, &platform, "qat", APPS).await.unwrap();
    read(&limits, &platform, "qat", WORKLOAD).await.unwrap();
    assert_eq!(platform.count(), 2);
    advance(Duration::from_millis(4999)).await;
    assert_eq!(read(&limits, &platform, "qat", APPS).await.unwrap(), first, "kept");
    // Kept per 平台环境: another one reads its own.
    read(&limits, &platform, "uat", APPS).await.unwrap();
    read(&limits, &platform, "qat", WORKLOAD).await.unwrap();
    assert_eq!(platform.count(), 4, "the app list was kept; the workload, another 平台环境's list are not");
    advance(Duration::from_millis(1)).await;
    read(&limits, &platform, "qat", APPS).await.unwrap();
    assert_eq!(platform.count(), 5, "5 s on, read again");
}

#[tokio::test(start_paused = true)]
async fn a_read_that_would_wait_over_four_seconds_takes_what_was_kept_and_one_with_nothing_kept_waits() {
    let _clock = hold_clock();
    let (platform, limits) = (Platform::new().await, Arc::new(Limits::default()));
    let first = read(&limits, &platform, "qat", APPS).await.unwrap();
    advance(Duration::from_secs(6)).await;
    // Eight reads take this second's burst and the next four seconds: a ninth would go 5 s from now.
    let logs: Vec<_> = pods(8).iter().map(|p| go(&limits, &platform, "qat", LOGS, &[("pod", p)])).collect();
    until("the burst", || platform.count() == 5).await;
    settle().await;
    let apps = go(&limits, &platform, "qat", APPS, &[]);
    let workload = go(&limits, &platform, "qat", WORKLOAD, &[]);
    until("the app list", || apps.is_finished()).await;
    assert_eq!(apps.await.unwrap().unwrap(), first, "6 s old, kept, given at once");
    settle().await;
    assert_eq!(platform.count(), 5, "nothing kept for the workload: it waits its turn");
    for n in 6..=10 {
        advance(Duration::from_secs(1)).await;
        until("the next read", || platform.count() == n).await;
    }
    assert!(workload.await.unwrap().is_ok());
    assert_eq!(platform.times(), [0, 6000, 6000, 6000, 6000, 7000, 8000, 9000, 10000, 11000]);
    for task in logs {
        assert!(task.await.unwrap().is_ok());
    }
}

fn paused_for(answer: &Answer) -> Option<u64> {
    let e = answer.as_ref().err()?;
    (e.code == "ARGOCD_UNAVAILABLE" && e.retryable).then(|| e.details.as_ref()?["retryAfterSeconds"].as_u64()).flatten()
}

#[tokio::test(start_paused = true)]
async fn argo_cd_down_stops_its_reads_for_15_then_30_then_60_s_until_it_answers_again() {
    let _clock = hold_clock();
    let (platform, limits) = (Platform::new().await, Arc::new(Limits::default()));
    platform.answer("argocd", "apps.argocd-down.502.json");
    let down = read(&limits, &platform, "qat", APPS).await;
    assert_eq!(down.as_ref().unwrap_err().code, "ARGOCD_UNAVAILABLE");
    assert_eq!(paused_for(&down), None, "the platform's own answer");
    let refused = read(&limits, &platform, "qat", LOGS).await;
    assert_eq!(paused_for(&refused), Some(15), "{refused:?}");
    let e = refused.unwrap_err();
    assert!(e.message_zh.contains("15 秒") && e.message_en.contains("15 s"), "{e:?}");
    assert_eq!(platform.count(), 1, "refused at once");
    // Vault, and another 平台环境's Argo CD, go on.
    platform.answer("argocd", "apps.ok.200.json");
    read(&limits, &platform, "qat", VAULT_READ).await.unwrap();
    read(&limits, &platform, "uat", APPS).await.unwrap();
    assert_eq!(platform.count(), 3);
    platform.answer("argocd", "resource.upstream-error.502.json");
    advance(Duration::from_secs(14)).await;
    assert_eq!(paused_for(&read(&limits, &platform, "qat", APPS).await), Some(1));
    for (wait, next) in [(1, 30), (30, 60), (60, 60)] {
        advance(Duration::from_secs(wait)).await;
        let again = read(&limits, &platform, "qat", TREE).await;
        assert_eq!((again.as_ref().unwrap_err().code.as_str(), paused_for(&again)), ("PLATFORM_UPSTREAM", None), "{again:?}");
        assert_eq!(paused_for(&read(&limits, &platform, "qat", TREE).await), Some(next), "after {wait} s");
    }
    assert_eq!(platform.count(), 6);
    // It answers again: the pauses start over.
    platform.answer("argocd", "apps.ok.200.json");
    advance(Duration::from_secs(60)).await;
    read(&limits, &platform, "qat", APPS).await.unwrap();
    platform.answer("argocd", "workload.argocd-down.502.json");
    read(&limits, &platform, "qat", WORKLOAD).await.unwrap_err();
    assert_eq!(paused_for(&read(&limits, &platform, "qat", WORKLOAD).await), Some(15));
    assert_eq!(platform.count(), 8);
}

#[tokio::test(start_paused = true)]
async fn a_403_on_a_read_that_answered_200_within_a_minute_is_argo_cd_down() {
    let _clock = hold_clock();
    let (platform, limits) = (Platform::new().await, Arc::new(Limits::default()));
    platform.answer("argocd", "resource-tree.ok.200.json");
    read(&limits, &platform, "qat", TREE).await.unwrap();
    advance(Duration::from_secs(6)).await;
    platform.answer("argocd", "resource-tree.argocd-down.403.json");
    assert_eq!(read(&limits, &platform, "qat", TREE).await.unwrap_err().code, "PLATFORM_NOT_ALLOWED");
    assert_eq!(paused_for(&read(&limits, &platform, "qat", APPS).await), Some(15));
    assert_eq!(platform.count(), 2);
}

#[tokio::test(start_paused = true)]
async fn a_403_on_the_app_list_within_a_minute_of_a_200_on_that_environment_is_argo_cd_down() {
    let _clock = hold_clock();
    let (platform, limits) = (Platform::new().await, Arc::new(Limits::default()));
    // One app's history answered; then Argo CD went down and the platform answers 403 to the app list too.
    platform.answer("argocd", "history.ok.200.json");
    read(&limits, &platform, "qat", HISTORY).await.unwrap();
    advance(Duration::from_secs(6)).await;
    platform.answer("argocd", "resource-tree.argocd-down.403.json");
    assert_eq!(read(&limits, &platform, "qat", APPS).await.unwrap_err().code, "PLATFORM_NOT_ALLOWED");
    assert_eq!(paused_for(&read(&limits, &platform, "qat", TREE).await), Some(15));
    assert_eq!(platform.count(), 2);
}

const NO_SUCH_APP: &[&str] = &["argocd", "apps", "does-not-exist"];

#[tokio::test(start_paused = true)]
async fn a_403_for_an_app_that_does_not_exist_never_pauses_its_environment() {
    let _clock = hold_clock();
    let (platform, limits) = (Platform::new().await, Arc::new(Limits::default()));
    // The app list answered; then a misspelled app, and an app's tree never read before: the platform's 403 for an
    // app that does not exist (PLAN D9, 2026-12-24: only the list or an address that answered 200 says Argo CD is down).
    read(&limits, &platform, "qat", APPS).await.unwrap();
    platform.answer("argocd", "app.no-access.403.json");
    assert_eq!(read(&limits, &platform, "qat", NO_SUCH_APP).await.unwrap_err().code, "PLATFORM_NOT_ALLOWED");
    assert_eq!(read(&limits, &platform, "qat", TREE).await.unwrap_err().code, "PLATFORM_NOT_ALLOWED");
    advance(Duration::from_secs(6)).await;
    platform.answer("argocd", "apps.ok.200.json");
    read(&limits, &platform, "qat", APPS).await.unwrap();
    assert_eq!(platform.count(), 4, "nothing was paused");
}

#[tokio::test(start_paused = true)]
async fn a_403_with_no_200_on_that_environment_within_a_minute_is_only_a_refusal() {
    let _clock = hold_clock();
    let (platform, limits) = (Platform::new().await, Arc::new(Limits::default()));
    // An app the token may not see, nothing answered yet: refused, and the next read goes.
    platform.answer("argocd", "app.no-access.403.json");
    for _ in 0..2 {
        assert_eq!(read(&limits, &platform, "qat", TREE).await.unwrap_err().code, "PLATFORM_NOT_ALLOWED");
    }
    // Another environment's 200 does not count for it.
    platform.answer("argocd", "apps.ok.200.json");
    read(&limits, &platform, "uat", WORKLOAD).await.unwrap();
    platform.answer("argocd", "app.no-access.403.json");
    assert_eq!(read(&limits, &platform, "qat", TREE).await.unwrap_err().code, "PLATFORM_NOT_ALLOWED");
    // A 200 over a minute ago (a second on first: those four were this second's burst).
    advance(Duration::from_secs(1)).await;
    platform.answer("argocd", "resource-tree.ok.200.json");
    read(&limits, &platform, "uat", TREE).await.unwrap();
    advance(Duration::from_secs(61)).await;
    platform.answer("argocd", "resource-tree.argocd-down.403.json");
    assert_eq!(read(&limits, &platform, "uat", TREE).await.unwrap_err().code, "PLATFORM_NOT_ALLOWED");
    platform.answer("argocd", "apps.ok.200.json");
    read(&limits, &platform, "uat", APPS).await.unwrap();
    read(&limits, &platform, "qat", APPS).await.unwrap();
    assert_eq!(platform.count(), 8, "nothing was paused");
}

#[tokio::test(start_paused = true)]
async fn a_gateway_that_gave_up_waiting_is_argo_cd_down_except_about_one_object() {
    let _clock = hold_clock();
    let (platform, limits) = (Platform::new().await, Arc::new(Limits::default()));
    platform.answer_with(504, "<html>gateway timeout</html>", &[]);
    // A pod's manifest: an object that may be gone, so no sign.
    assert_eq!(read(&limits, &platform, "qat", RESOURCE).await.unwrap_err().code, "PLATFORM_UPSTREAM");
    assert_eq!(read(&limits, &platform, "qat", APPS).await.unwrap_err().code, "PLATFORM_UPSTREAM");
    assert_eq!(paused_for(&read(&limits, &platform, "qat", LOGS).await), Some(15));
    assert_eq!(platform.count(), 2);
}

#[tokio::test(start_paused = true)]
async fn only_a_read_that_could_have_said_argo_cd_is_down_ends_the_pauses_in_a_row() {
    let _clock = hold_clock();
    let (platform, limits) = (Platform::new().await, Arc::new(Limits::default()));
    platform.answer("argocd", "apps.argocd-down.502.json");
    read(&limits, &platform, "qat", APPS).await.unwrap_err();
    advance(Duration::from_secs(15)).await;
    // One object answers: Argo CD may still be down for the app's reads.
    platform.answer("argocd", "resource.pod.200.json");
    read(&limits, &platform, "qat", RESOURCE).await.unwrap();
    platform.answer("argocd", "apps.argocd-down.502.json");
    read(&limits, &platform, "qat", APPS).await.unwrap_err();
    assert_eq!(paused_for(&read(&limits, &platform, "qat", LOGS).await), Some(30), "the second pause in a row");
    // The app list answers: the pauses start over.
    advance(Duration::from_secs(30)).await;
    platform.answer("argocd", "apps.ok.200.json");
    read(&limits, &platform, "qat", APPS).await.unwrap();
    platform.answer("argocd", "apps.argocd-down.502.json");
    read(&limits, &platform, "qat", TREE).await.unwrap_err();
    assert_eq!(paused_for(&read(&limits, &platform, "qat", LOGS).await), Some(15));
    assert_eq!(platform.count(), 5);
}

/// `RATE_LIMITED`'s seconds to wait, when it was answered by Penguin (the platform's own says them too).
fn rate_limited_for(answer: &Answer) -> Option<u64> {
    let e = answer.as_ref().err().filter(|e| e.code == "RATE_LIMITED" && e.retryable)?;
    e.details.as_ref()?["retryAfterSeconds"].as_u64()
}

#[tokio::test(start_paused = true)]
async fn a_429_that_says_how_long_to_wait_stops_the_tokens_reads_that_long() {
    let _clock = hold_clock();
    let (platform, limits) = (Platform::new().await, Arc::new(Limits::default()));
    platform.answer_with(429, r#"{"error":"rate_limited","ok":false}"#, &[("Retry-After", "30")]);
    assert_eq!(rate_limited_for(&read(&limits, &platform, "qat", HISTORY).await), Some(30), "the platform's own");
    platform.answer("argocd", "apps.ok.200.json");
    advance(Duration::from_secs(10)).await;
    // Every read of the token waits, on every environment and in Vault too: the limit is the token's.
    for (env, path) in [("qat", APPS), ("uat", APPS), ("qat", VAULT_READ)] {
        let refused = read(&limits, &platform, env, path).await;
        assert_eq!(rate_limited_for(&refused), Some(20), "{env} {path:?}: {refused:?}");
        let e = refused.unwrap_err();
        assert!(e.message_zh.contains("20 秒后再试") && e.message_en.contains("retry in 20 s"), "{e:?}");
    }
    assert_eq!(platform.count(), 1);
    advance(Duration::from_secs(20)).await;
    read(&limits, &platform, "qat", APPS).await.unwrap();
    assert_eq!(platform.count(), 2, "the time asked is over");
    // The Vault quota stops Vault reads only; a 429 without seconds stops nothing.
    platform.answer_with(429, r#"{"error":"vault_quota_exceeded","ok":false}"#, &[("Retry-After", "1800")]);
    read(&limits, &platform, "qat", VAULT_READ).await.unwrap_err();
    assert_eq!(rate_limited_for(&read(&limits, &platform, "uat", VAULT_READ).await), Some(1800));
    platform.answer("argocd", "apps.ok.200.json");
    read(&limits, &platform, "uat", WORKLOAD).await.unwrap();
    assert_eq!(platform.count(), 4);
    let (platform, limits) = (Platform::new().await, Arc::new(Limits::default()));
    platform.answer_with(429, r#"{"error":"rate_limited","ok":false}"#, &[]);
    for _ in 0..2 {
        assert_eq!(rate_limited_for(&read(&limits, &platform, "qat", WORKLOAD).await), None);
    }
    assert_eq!(platform.count(), 2);
}

#[tokio::test(start_paused = true)]
async fn a_shorter_reads_429_never_ends_the_vault_quotas_longer_wait() {
    let _clock = hold_clock();
    let (platform, limits) = (Platform::new().await, Arc::new(Limits::default()));
    platform.answer_with(429, r#"{"error":"vault_quota_exceeded","ok":false}"#, &[("Retry-After", "1800")]);
    read(&limits, &platform, "qat", VAULT_READ).await.unwrap_err();
    // Argo CD still reads, and gets the token's reads limit for 30 s.
    platform.answer_with(429, r#"{"error":"rate_limited","ok":false}"#, &[("Retry-After", "30")]);
    assert_eq!(rate_limited_for(&read(&limits, &platform, "qat", APPS).await), Some(30), "the platform's own");
    assert_eq!(platform.count(), 2);
    // Inside both waits a Vault read waits the longer one.
    assert_eq!(rate_limited_for(&read(&limits, &platform, "qat", VAULT_READ).await), Some(1800));
    advance(Duration::from_secs(31)).await;
    platform.answer("argocd", "apps.ok.200.json");
    let refused = read(&limits, &platform, "qat", VAULT_READ).await;
    assert_eq!(rate_limited_for(&refused), Some(1769), "{refused:?}");
    read(&limits, &platform, "qat", APPS).await.unwrap();
    assert_eq!(platform.count(), 3, "only the Argo CD read was sent");
}

#[tokio::test(start_paused = true)]
async fn every_project_of_one_site_and_env_shares_its_one_read_a_second() {
    let _clock = hold_clock();
    let (platform, limits) = (Platform::new().await, Arc::new(Limits::default()));
    let at = |project: &str| Link { site: "alpha".into(), project: project.into(), env: "qat".into() };
    // Two projects behind the same Argo CD: one burst of 4 between them, then one a second.
    let tasks: Vec<_> = pods(5).iter().enumerate().map(|(i, p)| go_at(&limits, &platform, at(if i % 2 == 0 { "alpha-shop" } else { "alpha-pay" }), LOGS, &[("pod", p)])).collect();
    until("the burst", || platform.count() == 4).await;
    // The pace over every environment would let a fifth through now: the environment's own holds it.
    advance(Duration::from_millis(250)).await;
    settle().await;
    assert_eq!(platform.count(), 4);
    advance(Duration::from_millis(750)).await;
    until("the next second's read", || platform.count() == 5).await;
    assert_eq!(platform.times(), [0, 0, 0, 0, 1000]);
    for task in tasks {
        assert!(task.await.unwrap().is_ok());
    }
}

#[tokio::test(start_paused = true)]
async fn the_vault_mounts_are_kept_five_seconds_and_a_secret_never() {
    let _clock = hold_clock();
    let (platform, limits) = (Platform::new().await, Arc::new(Limits::default()));
    platform.answer("vault", "mounts.json");
    let first = read(&limits, &platform, "qat", VAULT_MOUNTS).await.unwrap();
    assert_eq!(read(&limits, &platform, "qat", VAULT_MOUNTS).await.unwrap(), first);
    for _ in 0..2 {
        read(&limits, &platform, "qat", VAULT_READ).await.unwrap();
    }
    assert_eq!(platform.count(), 3, "the mounts once, the secret each time");
    advance(Duration::from_secs(5)).await;
    read(&limits, &platform, "qat", VAULT_MOUNTS).await.unwrap();
    assert_eq!(platform.count(), 4);
}

#[tokio::test(start_paused = true)]
async fn an_object_that_is_gone_is_not_argo_cd_down() {
    let _clock = hold_clock();
    let (platform, limits) = (Platform::new().await, Arc::new(Limits::default()));
    // A pod replaced since the tree was read: the platform's 502 for its manifest...
    platform.answer("argocd", "resource.upstream-error.502.json");
    assert_eq!(read(&limits, &platform, "qat", RESOURCE).await.unwrap_err().code, "PLATFORM_UPSTREAM");
    // ...and its 403 for the events that answered a moment ago.
    platform.answer("argocd", "events.pod.200.json");
    read(&limits, &platform, "qat", EVENTS).await.unwrap();
    advance(Duration::from_secs(6)).await;
    platform.answer("argocd", "events.no-access.403.json");
    assert_eq!(read(&limits, &platform, "qat", EVENTS).await.unwrap_err().code, "PLATFORM_NOT_ALLOWED");
    platform.answer("argocd", "apps.ok.200.json");
    read(&limits, &platform, "qat", APPS).await.unwrap();
    assert_eq!(platform.count(), 4, "nothing was paused");
    // Said in so many words, Argo CD is down wherever it is said.
    platform.answer("argocd", "apps.argocd-down.502.json");
    assert_eq!(read(&limits, &platform, "qat", RESOURCE).await.unwrap_err().code, "ARGOCD_UNAVAILABLE");
    assert_eq!(paused_for(&read(&limits, &platform, "qat", LOGS).await), Some(15));
    assert_eq!(platform.count(), 5);
}

#[tokio::test(start_paused = true)]
async fn a_forgotten_token_has_nothing_kept_and_no_pause() {
    let _clock = hold_clock();
    let (platform, limits) = (Platform::new().await, Arc::new(Limits::default()));
    let key = crate::ops::platform::key_of(&platform.mock.url, TOKEN);
    let first = read(&limits, &platform, "qat", APPS).await.unwrap();
    platform.answer("argocd", "apps.empty.200.json");
    assert_eq!(read(&limits, &platform, "qat", APPS).await.unwrap(), first, "kept");
    limits.forget(&key);
    assert_ne!(read(&limits, &platform, "qat", APPS).await.unwrap(), first, "read again");
    platform.answer("argocd", "apps.argocd-down.502.json");
    read(&limits, &platform, "qat", LOGS).await.unwrap_err();
    assert_eq!(paused_for(&read(&limits, &platform, "qat", LOGS).await), Some(15));
    limits.forget(&key);
    platform.answer("argocd", "apps.ok.200.json");
    assert_eq!(read(&limits, &platform, "qat", APPS).await.unwrap(), first, "no pause");
    assert_eq!(platform.count(), 4);
    // Another token's is left alone.
    platform.answer("argocd", "apps.empty.200.json");
    limits.forget("another token's digest");
    assert_eq!(read(&limits, &platform, "qat", APPS).await.unwrap(), first, "still kept");
    assert_eq!(platform.count(), 4);
}
