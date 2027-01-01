//! Reading Argo CD gently (PLAN D16, D16b) against a fake Argo CD: at most READS_AT_ONCE reads in flight per Argo CD and
//! user, each until its whole answer is in, at most READS_A_SECOND sent in any READ_WINDOW, writes never behind them,
//! one login for the calls that need one at once (driven on its own task), a side read's time limit counted from its
//! permit, and the permit back however a call ends.
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use zeroize::Zeroizing;

use super::*;
use crate::ops::http::mock::{serve_slow, Hold, Mock, Req, Resp};

const PASSWORD: &str = "pw-test-0000";

/// A small Argo CD for users `admin` and `other` (PASSWORD). Apps named `held-*` answer only once `hold` is released,
/// `missing-*` do not exist, `…failed-*` failed their last sync, `rolling` is rolling out one Deployment with a fresh
/// warning. Only the sessions in `valid` are accepted (empty it: every session has expired); a `late-*` app's answer
/// to an expired one waits for `hold` too.
#[derive(Default)]
struct Argo {
    apps: Vec<&'static str>,
    hold: Hold,
    /// Logins answer only once this is released, when set.
    login_hold: Option<Hold>,
    logins: AtomicUsize,
    valid: Mutex<Vec<String>>,
    on: Mutex<Option<Hook>>,
    /// When each read (GET) came in, on the test's clock.
    came: Mutex<Vec<tokio::time::Instant>>,
}

/// Run once, when a request whose path ends with the text comes in (before its answer goes out).
type Hook = (&'static str, Box<dyn FnOnce() + Send>);

fn ago(minutes: i64) -> String {
    (chrono::Utc::now() - chrono::Duration::minutes(minutes)).format("%Y-%m-%dT%H:%M:%SZ").to_string()
}

fn full(name: &str) -> Value {
    let (health, operation, resources) = match name {
        n if n.contains("failed-") => ("Healthy", json!({ "phase": "Failed", "message": format!("{n}: one or more objects failed to apply") }), json!([])),
        "rolling" => ("Progressing", json!({ "phase": "Succeeded" }), json!([{ "group": "apps", "kind": "Deployment", "name": "web", "namespace": "demo", "status": "Synced", "health": { "status": "Progressing" } }])),
        _ => ("Healthy", json!({ "phase": "Succeeded" }), json!([])),
    };
    json!({ "metadata": { "name": name }, "spec": { "project": "demo", "destination": { "namespace": "demo" } },
        "status": { "health": { "status": health }, "sync": { "status": "Synced", "revision": "0e24814aaaabbbb" }, "operationState": operation, "resources": resources } })
}

/// The list as an older Argo CD gives it: no revision, no last sync's message.
fn listed(name: &str) -> Value {
    let mut app = full(name);
    let status = app["status"].as_object_mut().unwrap();
    status["sync"].as_object_mut().unwrap().remove("revision");
    status["operationState"].as_object_mut().unwrap().remove("message");
    app
}

fn handle(argo: &Argo, req: &Req) -> Resp {
    let path = req.path.split('?').next().unwrap_or("");
    if path == "/api/v1/session" {
        let body = req.json();
        let answer = if body["password"] == PASSWORD {
            let token = format!("{}-session-{}", body["username"].as_str().unwrap_or(""), argo.logins.fetch_add(1, Ordering::SeqCst) + 1);
            argo.valid.lock().unwrap().push(token.clone());
            Resp::json(200, json!({ "token": token }))
        } else {
            argo.logins.fetch_add(1, Ordering::SeqCst);
            Resp::json(401, json!({ "message": "Invalid username or password" }))
        };
        return match &argo.login_hold {
            Some(hold) => answer.held(hold),
            None => answer,
        };
    }
    if req.method == "GET" {
        argo.came.lock().unwrap().push(tokio::time::Instant::now());
    }
    let mut on = argo.on.lock().unwrap();
    if on.as_ref().is_some_and(|(end, _)| path.ends_with(end)) {
        (on.take().unwrap().1)();
    }
    drop(on);
    let token = req.header("authorization").unwrap_or("").trim_start_matches("Bearer ");
    if !argo.valid.lock().unwrap().iter().any(|v| v == token) {
        let expired = Resp::json(401, json!({ "message": "invalid session: token has expired" }));
        return if path.contains("/late-") { expired.held(&argo.hold) } else { expired };
    }
    let parts: Vec<&str> = path.trim_start_matches("/api/v1/applications").split('/').filter(|s| !s.is_empty()).collect();
    match (req.method.as_str(), parts.as_slice()) {
        ("GET", []) => Resp::json(200, json!({ "items": argo.apps.iter().map(|a| listed(a)).collect::<Vec<_>>() })),
        ("GET", [name]) if name.starts_with("held-") => Resp::json(200, full(name)).held(&argo.hold),
        ("GET", [name]) if name.starts_with("missing-") => Resp::json(404, json!({ "message": "applications.argoproj.io not found" })),
        ("GET", [name]) => Resp::json(200, full(name)),
        ("GET", [_, "resource-tree"]) => Resp::json(200, json!({ "nodes": [
            { "uid": "0d01", "group": "apps", "kind": "Deployment", "name": "web", "namespace": "demo", "health": { "status": "Progressing" } },
            { "uid": "0b01", "kind": "Pod", "name": "web-5d9f-abcde", "namespace": "demo", "health": { "status": "Progressing" } } ] })),
        ("GET", [_, "events"]) if req.path.contains("resourceUID=") => Resp::json(200, json!({ "items": [
            { "type": "Warning", "reason": "FailedCreate", "message": "quota exceeded", "count": 3, "lastTimestamp": ago(2) } ] })),
        ("GET", [_, "events"]) => Resp::json(400, json!({ "message": "resourceUID is required" })),
        ("POST", [name, "sync" | "rollback"]) => Resp::json(200, full(name)),
        ("POST", [_, "resource", "actions", "v2"]) | ("DELETE", [_, "resource"]) => Resp::json(200, json!({})),
        _ => Resp::json(404, json!({ "message": "no route" })),
    }
}

async fn argo_at(delay: Duration, argo: Argo) -> (Mock, Arc<Argo>) {
    let argo = Arc::new(argo);
    let state = Arc::clone(&argo);
    (serve_slow(delay, move |req| handle(&state, req)).await, argo)
}

fn user(mock: &Mock, name: &str, password: &str) -> Target {
    Target::new(&mock.url, name.into(), Zeroizing::new(password.into())).unwrap()
}

fn gets(mock: &Mock, of: &str) -> usize {
    mock.requests().iter().filter(|r| r.method == "GET" && r.path.contains(of)).count()
}

/// `write`'s answer, which must not wait behind the reads in flight.
async fn quick<T>(write: impl Future<Output = T>) -> T {
    tokio::time::timeout(Duration::from_secs(5), write).await.expect("a write never waits behind the reads")
}

/// Keeps tokio's paused clock from running on by itself while a test waits for real loopback IO (as
/// `platform::limit_tests`): a blocking task held open stops its auto-advance until the sender is dropped.
fn hold_clock() -> std::sync::mpsc::Sender<()> {
    let (tx, rx) = std::sync::mpsc::channel::<()>();
    tokio::task::spawn_blocking(move || {
        let _ = rx.recv();
    });
    tx
}

/// On the paused clock: every task runs until `done` (at most 10 s of real time); the clock stands still.
async fn spin(what: &str, done: impl Fn() -> bool) {
    let started = std::time::Instant::now();
    while !done() {
        assert!(started.elapsed() < Duration::from_secs(10), "waited too long for {what}");
        tokio::task::yield_now().await;
    }
}

/// On the paused clock: every task runs for a moment of real time (nothing more should happen).
async fn settle() {
    let started = std::time::Instant::now();
    while started.elapsed() < Duration::from_millis(150) {
        tokio::task::yield_now().await;
    }
}

/// Until `ready` (every 10 ms, at most 5 s).
async fn until(ready: impl Fn() -> bool) {
    tokio::time::timeout(Duration::from_secs(5), async {
        while !ready() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("in time");
}

#[tokio::test]
async fn at_most_four_reads_are_in_flight_per_argo_cd_and_user_and_each_has_its_own() {
    let ((one, one_argo), (two, two_argo)) = tokio::join!(argo_at(Duration::ZERO, Argo::default()), argo_at(Duration::ZERO, Argo::default()));
    let targets = [user(&one, "admin", PASSWORD), user(&one, "other", PASSWORD), user(&two, "admin", PASSWORD)];
    // Ten at once for each, none answered: the fourth goes on the pace's second turn, then no more.
    let reads = tokio::spawn(async move { futures::future::join_all(targets.iter().flat_map(|t| (0..10).map(move |_| history(t, "held-web")))).await });
    until(|| gets(&one, "/held-web") == 8 && gets(&two, "/held-web") == 4).await;
    tokio::time::sleep(READ_WINDOW * 2).await;
    assert_eq!((gets(&one, "/held-web"), gets(&two, "/held-web")), (8, 4));
    one_argo.hold.release();
    two_argo.hold.release();
    assert!(reads.await.unwrap().into_iter().all(|r| r.is_ok()));
    assert_eq!(gets(&one, "/held-web") + gets(&two, "/held-web"), 30);
    // Each user of an Argo CD had four in flight at most, and one user's reads never waited for another's.
    assert_eq!(two.most_at_once(), 4);
    assert_eq!(one.most_at_once(), 8);
}

#[tokio::test(start_paused = true)]
async fn reads_go_at_most_three_in_any_window_and_a_write_never_waits_for_a_turn() {
    let _clock = hold_clock();
    let (mock, _argo) = argo_at(Duration::ZERO, Argo::default()).await;
    let t = user(&mock, "admin", PASSWORD);
    let reads: Vec<_> = (0..7).map(|_| tokio::spawn({
        let t = t.clone();
        async move { history(&t, "web").await }
    })).collect();
    spin("the first turns", || gets(&mock, "/web") == 3).await;
    settle().await;
    assert_eq!(gets(&mock, "/web"), 3, "three, then the next turn");
    // A write goes out now, while four reads wait for their turns.
    let write = tokio::spawn({
        let t = t.clone();
        async move { sync(&t, "web", None).await }
    });
    spin("the write", || write.is_finished()).await;
    write.await.unwrap().unwrap();
    for sent in [6, 7] {
        tokio::time::advance(READ_WINDOW).await;
        spin("the next turns", || gets(&mock, "/web") == sent).await;
        settle().await;
        assert_eq!(gets(&mock, "/web"), sent);
    }
    for read in reads {
        read.await.unwrap().unwrap();
    }
    assert_eq!(mock.most_in_a_second(|r| r.method == "GET"), READS_A_SECOND);
}

#[tokio::test]
async fn a_read_the_pace_held_back_says_so_to_the_ai_call_it_belongs_to() {
    let (mock, _argo) = argo_at(Duration::ZERO, Argo::default()).await;
    let t = user(&mock, "admin", PASSWORD);
    history(&t, "web").await.unwrap();
    let (calm, held_back) = (Arc::new(crate::ai_bridge::Trace::default()), Arc::new(crate::ai_bridge::Trace::default()));
    let (a, b, c) = tokio::join!(
        crate::ai_bridge::TRACE.scope(Arc::clone(&calm), history(&t, "web")),
        history(&t, "web"),
        crate::ai_bridge::TRACE.scope(Arc::clone(&held_back), async {
            tokio::time::sleep(Duration::from_millis(200)).await;
            history(&t, "web").await
        }),
    );
    assert!(a.is_ok() && b.is_ok() && c.is_ok());
    assert_eq!(*calm.paced.lock().unwrap(), None, "its turn was free");
    assert_eq!(*held_back.paced.lock().unwrap(), Some(PACED), "the fourth read in the window waited for its turn");
}

/// A fake Argo CD whose log answers send their headers at once and their lines `late`: how many are open (being
/// answered) at once, at most.
async fn streaming_logs(late: Duration) -> (String, Arc<AtomicUsize>) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let (open, most) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
    let seen = Arc::clone(&most);
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let (open, most) = (Arc::clone(&open), Arc::clone(&most));
            tokio::spawn(async move {
                let mut head = Vec::new();
                let mut byte = [0u8; 1];
                while !head.ends_with(b"\r\n\r\n") && socket.read(&mut byte).await.is_ok_and(|n| n == 1) {
                    head.push(byte[0]);
                }
                let head = String::from_utf8_lossy(&head).into_owned();
                if head.starts_with("POST /api/v1/session") {
                    let body = json!({ "token": "session-test-0000" }).to_string();
                    let _ = socket.write_all(format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes()).await;
                    return;
                }
                let body = format!("{}\n", json!({ "result": { "content": "line", "timeStamp": "2026-12-27T00:00:00Z" } }));
                let now = open.fetch_add(1, Ordering::SeqCst) + 1;
                most.fetch_max(now, Ordering::SeqCst);
                let _ = socket.write_all(format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len()).as_bytes()).await;
                tokio::time::sleep(late).await;
                open.fetch_sub(1, Ordering::SeqCst);
                let _ = socket.write_all(body.as_bytes()).await;
            });
        }
    });
    (url, seen)
}

#[tokio::test]
async fn a_read_holds_its_permit_until_its_whole_answer_is_in() {
    // Lines that stream after the headers: eight log reads at once, three a turn, each answer open for longer than two
    // turns. Released at the headers, all eight would be open at Argo CD together.
    let (url, most) = streaming_logs(READ_WINDOW * 2 + Duration::from_millis(400)).await;
    let t = Target::new(&url, "admin".into(), Zeroizing::new(PASSWORD.into())).unwrap();
    let all = futures::future::join_all((0..8).map(|_| logs(&t, "web", "web-5d9f-abcde", Some("demo"), None, 10)));
    for read in tokio::time::timeout(Duration::from_secs(30), all).await.expect("every log read") {
        assert_eq!(read.unwrap().len(), 1);
    }
    assert_eq!(most.load(Ordering::SeqCst), READS_AT_ONCE);
}

#[tokio::test]
async fn a_write_goes_out_while_the_reads_wait_for_their_answers() {
    let (mock, argo) = argo_at(Duration::ZERO, Argo::default()).await;
    let t = user(&mock, "admin", PASSWORD);
    // Six reads: four in flight and held, two waiting for a permit.
    let reads: Vec<_> = (0..6).map(|_| tokio::spawn({
        let t = t.clone();
        async move { history(&t, "held-web").await }
    })).collect();
    until(|| gets(&mock, "/held-web") == 4).await;
    quick(sync(&t, "web", None)).await.unwrap();
    quick(rollback(&t, "web", 3)).await.unwrap();
    quick(restart(&t, "web", "apps", "Deployment", "v1", "web", "demo")).await.unwrap();
    quick(restart_pod(&t, "web", "web-5d9f-abcde", "demo")).await.unwrap();
    assert_eq!(gets(&mock, "/held-web"), 4, "the waiting reads are still waiting");
    argo.hold.release();
    for read in reads {
        read.await.unwrap().unwrap();
    }
}

#[tokio::test]
async fn calls_that_need_a_session_at_once_share_one_login_and_a_failed_one_is_not_kept() {
    let login_hold = Hold::default();
    let (mock, argo) = argo_at(Duration::ZERO, Argo { login_hold: Some(login_hold.clone()), ..Argo::default() }).await;
    let logins = || mock.requests().iter().filter(|r| r.path == "/api/v1/session").count();
    // A wrong password: three reads and a write wait for one login and all hear its answer.
    let wrong = user(&mock, "admin", "pw-wrong-0000");
    let calls = tokio::spawn({
        let t = wrong.clone();
        async move { tokio::join!(history(&t, "web"), history(&t, "api"), app(&t, "web"), sync(&t, "web", None)) }
    });
    until(|| logins() == 1).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(logins(), 1, "the others wait for the login in progress");
    login_hold.release();
    let (a, b, c, d) = calls.await.unwrap();
    let codes = [a.unwrap_err().code, b.unwrap_err().code, c.unwrap_err().code, d.unwrap_err().code];
    assert!(codes.iter().all(|code| code == "CREDENTIALS_REJECTED"), "{codes:?}");
    assert_eq!(logins(), 1);
    // The failed login is not kept: the next call tries again.
    assert_eq!(history(&wrong, "web").await.unwrap_err().code, "CREDENTIALS_REJECTED");
    assert_eq!(logins(), 2);
    // The right password: eight calls, one login; then every session expires and four calls log in again once.
    let t = user(&mock, "admin", PASSWORD);
    for read in futures::future::join_all((0..8).map(|_| history(&t, "web"))).await {
        read.unwrap();
    }
    assert_eq!(logins(), 3);
    argo.valid.lock().unwrap().clear();
    for read in futures::future::join_all((0..4).map(|_| history(&t, "web"))).await {
        read.unwrap();
    }
    assert_eq!(logins(), 4, "one new login for the four expired calls");
    assert_eq!(argo.logins.load(Ordering::SeqCst), 4);
}

/// When a request whose path ends with `end` comes in, every permit of `t` is taken (the ones in use as they come
/// back: this waiter is first in line) and kept `held` long.
fn take_all_at(argo: &Argo, end: &'static str, t: &Target, held: Duration) {
    let permits = read_permits(t);
    *argo.on.lock().unwrap() = Some((end, Box::new(move || {
        tokio::spawn(async move {
            let _all = permits.acquire_many_owned(READS_AT_ONCE as u32).await.unwrap();
            tokio::time::sleep(held).await;
        });
    })));
}

#[tokio::test]
async fn a_side_read_is_timed_from_its_permit_not_from_when_it_began_to_wait() {
    // Each waits for a permit longer than its own time limit, then is answered at once: a failed app's reason in a
    // list, the revisions a list lacks, and what blocks a rollout.
    let longer = |limit: Duration| limit + Duration::from_millis(500);
    let (lists, list_argo) = argo_at(Duration::ZERO, Argo { apps: vec!["failed-pay", "web"], ..Argo::default() }).await;
    let list_t = user(&lists, "admin", PASSWORD);
    take_all_at(&list_argo, "/applications", &list_t, longer(SIDE_READ));
    let (revs, _) = argo_at(Duration::ZERO, Argo::default()).await;
    let rev_t = user(&revs, "admin", PASSWORD);
    let (details, detail_argo) = argo_at(Duration::ZERO, Argo::default()).await;
    let detail_t = user(&details, "admin", PASSWORD);
    take_all_at(&detail_argo, "/rolling/resource-tree", &detail_t, longer(SIDE_READ));
    let mut rows: Vec<AppRow> = ["web", "api"].iter().map(|n| row_of(&listed(n))).collect();
    let all = read_permits(&rev_t).acquire_many_owned(READS_AT_ONCE as u32).await.unwrap();
    let rows_filled = async move {
        fill_revisions(&rev_t, &mut rows).await;
        rows
    };
    let freed = async move {
        tokio::time::sleep(longer(REV_READ_BUDGET)).await;
        drop(all);
    };
    let (listed_rows, rows, (), detail) = tokio::join!(list_apps(&list_t), rows_filled, freed, app(&detail_t, "rolling"));
    let failed = listed_rows.unwrap().into_iter().find(|r| r.name == "failed-pay").unwrap();
    assert!(failed.verdict.en.contains("failed-pay: one or more objects failed to apply"), "{}", failed.verdict.en);
    assert!(rows.iter().all(|r| r.revision.as_deref() == Some("0e24814")), "{:?}", rows.iter().map(|r| &r.revision).collect::<Vec<_>>());
    let detail = detail.unwrap();
    assert_eq!(detail.blocking.len(), 1, "{:?}", detail.row.verdict);
    assert_eq!(detail.blocking[0].reason, "FailedCreate");
}

#[tokio::test]
async fn a_side_read_still_ends_at_its_limit_once_it_holds_its_permit() {
    let (mock, argo) = argo_at(Duration::ZERO, Argo::default()).await;
    let t = user(&mock, "admin", PASSWORD);
    history(&t, "web").await.unwrap();
    let began = tokio::time::Instant::now();
    assert!(within(Duration::from_millis(300), history(&t, "held-web")).await.is_none());
    assert!(began.elapsed() < Duration::from_secs(2), "{:?}", began.elapsed());
    // A read that comes back in time is answered.
    assert!(within(Duration::from_secs(5), history(&t, "web")).await.unwrap().is_ok());
    assert_eq!(read_permits(&t).available_permits(), READS_AT_ONCE);
    argo.hold.release();
}

#[tokio::test]
async fn every_permit_comes_back_after_an_error_a_time_limit_or_a_caller_that_gave_up() {
    // A permit not given back leaves a later read waiting for ever: a time limit turns that into a failure.
    tokio::time::timeout(Duration::from_secs(30), async {
        let (mock, argo) = argo_at(Duration::ZERO, Argo::default()).await;
        let t = user(&mock, "admin", PASSWORD);
        let permits = read_permits(&t);
        // Errors: not found (404), and an Argo CD that is gone (the connection is refused).
        for _ in 0..6 {
            assert_eq!(history(&t, "missing-web").await.unwrap_err().code, "NOT_FOUND");
        }
        let gone = Target::new("http://127.0.0.1:9", "admin".into(), Zeroizing::new(PASSWORD.into())).unwrap();
        for _ in 0..6 {
            history(&gone, "web").await.unwrap_err();
        }
        assert_eq!(read_permits(&gone).available_permits(), READS_AT_ONCE);
        // Held reads: two given up by their caller's time limit (longer than a wait for a turn: they are sent), two by
        // a caller that went away.
        history(&t, "web").await.unwrap();
        for _ in 0..2 {
            assert!(tokio::time::timeout(READ_WINDOW + Duration::from_millis(400), history(&t, "held-web")).await.is_err());
        }
        let gave_up: Vec<_> = (0..2).map(|_| tokio::spawn({
            let t = t.clone();
            async move { history(&t, "held-web").await }
        })).collect();
        until(|| gets(&mock, "/held-web") == 4).await;
        for call in gave_up {
            call.abort();
            assert!(call.await.unwrap_err().is_cancelled());
        }
        assert_eq!(permits.available_permits(), READS_AT_ONCE);
        // Four more go out (at the pace): none is left waiting for a permit that was not given back.
        let more = tokio::spawn({
            let t = t.clone();
            async move { futures::future::join_all((0..4).map(|_| history(&t, "held-web"))).await }
        });
        until(|| gets(&mock, "/held-web") == 8).await;
        argo.hold.release();
        assert!(more.await.unwrap().into_iter().all(|r| r.is_ok()));
        assert_eq!(permits.available_permits(), READS_AT_ONCE);
    })
    .await
    .expect("every read got a permit");
}

#[tokio::test]
async fn a_call_that_needs_another_read_never_waits_for_its_own_permit() {
    // An event read without a uid first reads the app's tree: eight at once (twice the permits), each two reads, finish.
    let (mock, _argo) = argo_at(Duration::from_millis(20), Argo::default()).await;
    let t = user(&mock, "admin", PASSWORD);
    let all = futures::future::join_all((0..8).map(|_| events(&t, "rolling", "web", "demo", Some("Deployment"), None)));
    for read in tokio::time::timeout(Duration::from_secs(20), all).await.expect("no deadlock") {
        assert_eq!(read.unwrap()[0].reason, "FailedCreate");
    }
    assert_eq!(gets(&mock, "/resource-tree") + gets(&mock, "/events"), 16);
    assert!(mock.most_at_once() <= READS_AT_ONCE, "{}", mock.most_at_once());
}

#[tokio::test]
async fn a_login_every_caller_gave_up_on_still_ends_and_keeps_its_session() {
    let login_hold = Hold::default();
    let (mock, argo) = argo_at(Duration::ZERO, Argo { login_hold: Some(login_hold.clone()), ..Argo::default() }).await;
    let t = user(&mock, "admin", PASSWORD);
    assert!(tokio::time::timeout(Duration::from_millis(300), history(&t, "web")).await.is_err(), "the login is held");
    login_hold.release();
    // Nobody waits for it now, and it ends all the same: the next call uses its session, no second login.
    until(|| sessions().lock().unwrap().contains_key(&t.key())).await;
    history(&t, "web").await.unwrap();
    assert_eq!(argo.logins.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn a_login_whose_runtime_stopped_is_not_joined() {
    let login_hold = Hold::default();
    let (mock, argo) = argo_at(Duration::ZERO, Argo { login_hold: Some(login_hold.clone()), ..Argo::default() }).await;
    let t = user(&mock, "admin", PASSWORD);
    // Its login starts on another runtime, which then stops (as a panic would end it): that login is gone.
    let other = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    let there = t.clone();
    tokio::task::spawn_blocking(move || {
        other.block_on(async { assert!(tokio::time::timeout(Duration::from_millis(300), history(&there, "web")).await.is_err()) });
        drop(other);
    })
    .await
    .unwrap();
    login_hold.release();
    history(&t, "web").await.unwrap();
    assert_eq!(argo.logins.load(Ordering::SeqCst), 2, "a login of its own");
}

#[tokio::test]
async fn after_the_credentials_change_a_login_on_its_way_is_neither_joined_nor_kept() {
    let login_hold = Hold::default();
    let (mock, argo) = argo_at(Duration::ZERO, Argo { login_hold: Some(login_hold.clone()), ..Argo::default() }).await;
    let logins = || mock.requests().iter().filter(|r| r.path == "/api/v1/session").count();
    // The old password, wrong now, and its login on its way.
    let old = tokio::spawn({
        let t = user(&mock, "admin", "pw-wrong-0000");
        async move { history(&t, "web").await }
    });
    until(|| logins() == 1).await;
    let t = user(&mock, "admin", PASSWORD);
    forget(|key| key == t.key());
    let new = tokio::spawn({
        let t = t.clone();
        async move { history(&t, "web").await }
    });
    until(|| logins() == 2).await;
    login_hold.release();
    assert_eq!(old.await.unwrap().unwrap_err().code, "CREDENTIALS_REJECTED");
    new.await.unwrap().expect("its own login, with the new password");
    // A right password's login from before the change is not kept either: the call after it logs in again.
    let login_hold = Hold::default();
    let (mock, argo_two) = argo_at(Duration::ZERO, Argo { login_hold: Some(login_hold.clone()), ..Argo::default() }).await;
    let t = user(&mock, "admin", PASSWORD);
    let before = tokio::spawn({
        let t = t.clone();
        async move { history(&t, "web").await }
    });
    until(|| argo_two.logins.load(Ordering::SeqCst) == 1).await;
    forget(|key| key == t.key());
    login_hold.release();
    before.await.unwrap().unwrap();
    assert!(!sessions().lock().unwrap().contains_key(&t.key()));
    history(&t, "web").await.unwrap();
    assert_eq!(argo_two.logins.load(Ordering::SeqCst), 2);
    assert_eq!(argo.logins.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn a_late_expired_answer_keeps_the_session_another_call_just_made() {
    let (mock, argo) = argo_at(Duration::ZERO, Argo::default()).await;
    let t = user(&mock, "admin", PASSWORD);
    history(&t, "web").await.unwrap();
    argo.valid.lock().unwrap().clear();
    // Sent with the expired session, its 401 comes only after another call has logged in again.
    let late = tokio::spawn({
        let t = t.clone();
        async move { history(&t, "late-web").await }
    });
    until(|| gets(&mock, "/late-web") == 1).await;
    history(&t, "web").await.unwrap();
    argo.hold.release();
    late.await.unwrap().unwrap();
    assert_eq!(argo.logins.load(Ordering::SeqCst), 2, "the late 401 uses the new session, not a third login");
}

#[tokio::test]
async fn a_lists_failed_app_reads_share_one_side_read_and_keep_the_answers_back_in_time() {
    // Eight failed apps whose reads never answer (an Argo CD in trouble), one that answers: four at a time, the eight
    // would take two side reads (16 s) each on its own clock.
    const HELD: [&str; 8] = ["held-failed-1", "held-failed-2", "held-failed-3", "held-failed-4", "held-failed-5", "held-failed-6", "held-failed-7", "held-failed-8"];
    let apps = [&["failed-pay"][..], &HELD, &["web"]].concat();
    let (mock, argo) = argo_at(Duration::ZERO, Argo { apps, ..Argo::default() }).await;
    let t = user(&mock, "admin", PASSWORD);
    // Their revisions are known: only the failed-app reads are timed here.
    for name in HELD {
        revisions().lock().unwrap().insert(format!("{}\u{0}{name}", t.key()), (std::time::Instant::now(), "0e24814".into()));
    }
    let began = tokio::time::Instant::now();
    let rows = list_apps(&t).await.unwrap();
    let took = began.elapsed();
    assert!(took >= SIDE_READ && took < SIDE_READ + Duration::from_secs(3), "{took:?}");
    let verdict = |name: &str| rows.iter().find(|r| r.name == name).unwrap().verdict.en.clone();
    assert!(verdict("failed-pay").contains("failed-pay: one or more objects failed to apply"), "{}", verdict("failed-pay"));
    assert!(!verdict("held-failed-1").contains("failed to apply"), "the list's own row: {}", verdict("held-failed-1"));
    assert_eq!(rows.len(), 10);
    argo.hold.release();
}

#[tokio::test(start_paused = true)]
async fn a_write_waits_for_a_stuck_login_no_longer_than_the_login_limit() {
    let _clock = hold_clock();
    let login_hold = Hold::default();
    let (mock, _argo) = argo_at(Duration::ZERO, Argo { login_hold: Some(login_hold.clone()), ..Argo::default() }).await;
    let t = user(&mock, "admin", PASSWORD);
    let read = tokio::spawn({
        let t = t.clone();
        async move { history(&t, "web").await }
    });
    spin("the read's login", || mock.requests().iter().any(|r| r.path == "/api/v1/session")).await;
    let write = tokio::spawn({
        let t = t.clone();
        async move { sync(&t, "web", None).await }
    });
    settle().await;
    tokio::time::advance(LOGIN_LIMIT - Duration::from_secs(1)).await;
    settle().await;
    assert!(!write.is_finished(), "it waits for the login on its way");
    tokio::time::advance(Duration::from_secs(1)).await;
    spin("the write's answer", || write.is_finished()).await;
    assert_eq!(write.await.unwrap().unwrap_err().code, "UNREACHABLE");
    assert_eq!(read.await.unwrap().unwrap_err().code, "UNREACHABLE");
    login_hold.release();
}

/// A fake Argo CD that meets its first read with a reset once the read's request is in (what an overloaded Argo CD
/// does): when each read came in, by tokio's clock.
async fn first_read_reset() -> (String, Arc<Mutex<Vec<tokio::time::Instant>>>) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let (came, reads) = (Arc::new(Mutex::new(Vec::new())), Arc::new(AtomicUsize::new(0)));
    let seen = Arc::clone(&came);
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let (came, reads) = (Arc::clone(&came), Arc::clone(&reads));
            tokio::spawn(async move {
                loop {
                    let mut head = Vec::new();
                    let mut byte = [0u8; 1];
                    while !head.ends_with(b"\r\n\r\n") {
                        if !socket.read(&mut byte).await.is_ok_and(|n| n == 1) {
                            return;
                        }
                        head.push(byte[0]);
                    }
                    let head = String::from_utf8_lossy(&head).into_owned();
                    let length: usize = head
                        .lines()
                        .filter_map(|line| line.split_once(':'))
                        .find(|(name, _)| name.trim().eq_ignore_ascii_case("content-length"))
                        .and_then(|(_, value)| value.trim().parse().ok())
                        .unwrap_or(0);
                    let mut body = vec![0u8; length];
                    if socket.read_exact(&mut body).await.is_err() {
                        return;
                    }
                    let answer = if head.starts_with("POST /api/v1/session") {
                        json!({ "token": "session-test-0000" }).to_string()
                    } else {
                        came.lock().unwrap().push(tokio::time::Instant::now());
                        if reads.fetch_add(1, Ordering::SeqCst) == 0 {
                            let _ = socket.set_zero_linger();
                            return; // dropped with linger 0: a reset, no answer
                        }
                        full("web").to_string()
                    };
                    let out = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{answer}", answer.len());
                    if socket.write_all(out.as_bytes()).await.is_err() {
                        return;
                    }
                }
            });
        }
    });
    (url, seen)
}

/// RECHECK N1: the one retry of a read whose connection broke is a send too, so it waits for a turn of its own. Sent at
/// once, three reads and a retry would reach Argo CD within one READ_WINDOW.
#[tokio::test(start_paused = true)]
async fn the_retry_of_a_read_whose_connection_broke_waits_for_a_turn_of_its_own() {
    let _clock = hold_clock();
    let (url, came) = first_read_reset().await;
    let t = Target::new(&url, "admin".into(), Zeroizing::new(PASSWORD.into())).unwrap();
    let reads: Vec<_> = (0..3).map(|_| tokio::spawn({
        let t = t.clone();
        async move { history(&t, "web").await }
    })).collect();
    spin("the first turns", || came.lock().unwrap().len() >= 3).await;
    settle().await;
    tokio::time::advance(READ_WINDOW).await;
    spin("every read", || reads.iter().all(|r| r.is_finished())).await;
    for read in reads {
        read.await.unwrap().expect("answered, the broken one on its retry");
    }
    let mut came = came.lock().unwrap().clone();
    came.sort();
    assert_eq!(came.len(), 4, "three reads and one retry");
    let most = (0..came.len()).map(|i| came[i..].iter().take_while(|at| at.duration_since(came[i]) < READ_WINDOW).count()).max().unwrap();
    assert!(most <= READS_A_SECOND, "{most} reads arrived within one READ_WINDOW: {came:?}");
}

/// C6: reads waiting for their turns while the Mac sleeps (or the clock jumps past their turns) never go out together:
/// on waking each looks at the window again, so at most READS_A_SECOND go in any READ_WINDOW.
#[tokio::test(start_paused = true)]
async fn reads_that_waited_through_a_sleep_never_go_out_together() {
    let _clock = hold_clock();
    let (mock, argo) = argo_at(Duration::ZERO, Argo::default()).await;
    let t = user(&mock, "admin", PASSWORD);
    let reads: Vec<_> = (0..7).map(|_| tokio::spawn({
        let t = t.clone();
        async move { history(&t, "web").await }
    })).collect();
    spin("the first turns", || gets(&mock, "/web") == 3).await;
    settle().await;
    // The Mac sleeps through three windows: every read still waiting wakes at once.
    tokio::time::advance(READ_WINDOW * 3).await;
    spin("the turns after the sleep", || gets(&mock, "/web") == 6).await;
    settle().await;
    assert_eq!(gets(&mock, "/web"), 6, "three after the sleep, the fourth a window later");
    tokio::time::advance(READ_WINDOW).await;
    spin("every read", || reads.iter().all(|r| r.is_finished())).await;
    for read in reads {
        read.await.unwrap().unwrap();
    }
    let came = argo.came.lock().unwrap().clone();
    assert_eq!(came.len(), 7);
    let most = (0..came.len()).map(|i| came[i..].iter().take_while(|at| at.duration_since(came[i]) < READ_WINDOW).count()).max().unwrap();
    assert!(most <= READS_A_SECOND, "{most} reads within one READ_WINDOW: {came:?}");
}

/// C7: Settings' check beside a first read logs in once (it joins the login on its way), and a check whose credentials
/// changed while it logged in keeps no session (the next read logs in again).
#[tokio::test]
async fn the_settings_check_shares_the_login_and_never_keeps_a_stale_one() {
    let hold = Hold::default();
    let (mock, argo) = argo_at(Duration::ZERO, Argo { login_hold: Some(hold.clone()), ..Argo::default() }).await;
    let t = user(&mock, "admin", PASSWORD);
    let read = tokio::spawn({
        let t = t.clone();
        async move { history(&t, "web").await }
    });
    until(|| argo.logins.load(Ordering::SeqCst) == 1).await;
    let checked = tokio::spawn({
        let t = t.clone();
        async move { check(&t).await }
    });
    tokio::time::sleep(Duration::from_millis(100)).await;
    hold.release();
    checked.await.unwrap().unwrap();
    read.await.unwrap().unwrap();
    assert_eq!(argo.logins.load(Ordering::SeqCst), 1, "one login for the read and the check");

    // A check under way when the credentials change: its login ends, its session is not kept.
    let held = Hold::default();
    let (mock, argo) = argo_at(Duration::ZERO, Argo { login_hold: Some(held.clone()), ..Argo::default() }).await;
    let t = user(&mock, "admin", PASSWORD);
    let checked = tokio::spawn({
        let t = t.clone();
        async move { check(&t).await }
    });
    until(|| argo.logins.load(Ordering::SeqCst) == 1).await;
    let key = t.key();
    forget(|k| k == key);
    held.release();
    checked.await.unwrap().unwrap();
    assert!(!lock(sessions()).contains_key(&t.key()), "a session made with the old credentials is not kept");
}
