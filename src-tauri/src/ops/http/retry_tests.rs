//! A connection the network dropped (the VPN reconnected, a sleep, SASE cutting a handshake) must not reach the owner as
//! 「连不上」 when asking once more would have worked, and a write is never sent twice. Loopback servers only.
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

use reqwest::Method;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use zeroize::Zeroizing;

use super::*;

/// What a test server saw: the connections it accepted, and each request's method and path, in order.
#[derive(Default)]
struct Seen {
    connections: AtomicUsize,
    requests: Mutex<Vec<String>>,
}

impl Seen {
    fn connections(&self) -> usize {
        self.connections.load(Ordering::SeqCst)
    }
    fn requests(&self) -> Vec<String> {
        self.requests.lock().unwrap().clone()
    }
}

/// One whole request off `socket`: its method and path (without the query). None once the peer closed.
async fn read_request(socket: &mut TcpStream) -> Option<(String, String)> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    let end = loop {
        let n = socket.read(&mut chunk).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&chunk[..n]);
        if let Some(at) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break at;
        }
    };
    let head = String::from_utf8_lossy(&buf[..end]).into_owned();
    let length: usize = head
        .lines()
        .filter_map(|line| line.split_once(':'))
        .find(|(name, _)| name.trim().eq_ignore_ascii_case("content-length"))
        .and_then(|(_, value)| value.trim().parse().ok())
        .unwrap_or(0);
    let mut body = buf.len() - (end + 4);
    while body < length {
        let n = socket.read(&mut chunk).await.ok()?;
        if n == 0 {
            break;
        }
        body += n;
    }
    let mut first = head.lines().next().unwrap_or("").split(' ');
    let method = first.next().unwrap_or("").to_owned();
    let path = first.next().unwrap_or("").split('?').next().unwrap_or("").to_owned();
    Some((method, path))
}

/// A JSON answer each system's read takes (SLS ListProject, Argo CD's session and apps, Lark's bot, Grafana's health;
/// Vault's and Jenkins' checks take any JSON).
fn answer(method: &str, path: &str) -> &'static str {
    match (method, path) {
        ("POST", "/api/v1/session") => r#"{"token":"session-token"}"#,
        (_, "/") => r#"{"total":0,"count":0,"projects":[]}"#,
        (_, "/api/v1/applications") => r#"{"items":[]}"#,
        (_, "/open-apis/bot/v3/info") => r#"{"code":0,"bot":{"app_name":"bot"}}"#,
        (_, "/api/health") => r#"{"version":"11.0.0","database":"ok"}"#,
        _ => r#"{"ok":true}"#,
    }
}

/// A keep-alive HTTP/1.1 server. Its first `dying` connections each answer one request and then die the way a kept
/// connection does once the path under it went away while it sat in the pool: the next request on it is met with a
/// reset (a gateway that forgot the connection), no answer. Every other connection answers everything.
async fn server(dying: usize) -> (String, Arc<Seen>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let seen = Arc::new(Seen::default());
    let log = Arc::clone(&seen);
    tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else { return };
            let index = log.connections.fetch_add(1, Ordering::SeqCst);
            let log = Arc::clone(&log);
            tokio::spawn(async move {
                let mut answered = 0;
                while let Some((method, path)) = read_request(&mut socket).await {
                    log.requests.lock().unwrap().push(format!("{method} {path}"));
                    if index < dying && answered == 1 {
                        let _ = socket.set_zero_linger();
                        return; // dropped with linger 0: a reset
                    }
                    let body = answer(&method, &path);
                    let out = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}", body.len());
                    if socket.write_all(out.as_bytes()).await.is_err() {
                        return;
                    }
                    answered += 1;
                }
            });
        }
    });
    (url, seen)
}

/// Takes each request and never answers it.
async fn silent_server() -> (String, Arc<Seen>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let seen = Arc::new(Seen::default());
    let log = Arc::clone(&seen);
    tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else { return };
            log.connections.fetch_add(1, Ordering::SeqCst);
            let log = Arc::clone(&log);
            tokio::spawn(async move {
                while let Some((method, path)) = read_request(&mut socket).await {
                    log.requests.lock().unwrap().push(format!("{method} {path}"));
                }
            });
        }
    });
    (url, seen)
}

/// Answers each request with bytes that are not HTTP (another service on that port), then hangs up.
async fn garbling_server() -> (String, Arc<Seen>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let seen = Arc::new(Seen::default());
    let log = Arc::clone(&seen);
    tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else { return };
            log.connections.fetch_add(1, Ordering::SeqCst);
            let log = Arc::clone(&log);
            tokio::spawn(async move {
                if let Some((method, path)) = read_request(&mut socket).await {
                    log.requests.lock().unwrap().push(format!("{method} {path}"));
                    let _ = socket.write_all(b"SSH-2.0-OpenSSH_9.6\r\n").await;
                }
            });
        }
    });
    (url, seen)
}

/// What the kernel log showed for Penguin at 07:38:32 on 11-28: its TLS hello went out and the far side closed the
/// connection without sending a byte back.
async fn handshake_cut_server() -> (String, Arc<Seen>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("https://{}", listener.local_addr().unwrap());
    let seen = Arc::new(Seen::default());
    let log = Arc::clone(&seen);
    tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else { return };
            log.connections.fetch_add(1, Ordering::SeqCst);
            tokio::spawn(async move {
                let mut hello = [0u8; 2048];
                let _ = socket.read(&mut hello).await;
                let _ = socket.shutdown().await;
            });
        }
    });
    (url, seen)
}

/// The answer read to its end (its connection goes back to the pool), then a moment for the pool to take it.
async fn settle(response: Result<reqwest::Response, reqwest::Error>) {
    let _ = response.expect("answered").bytes().await;
    pause().await;
}

async fn pause() {
    tokio::time::sleep(Duration::from_millis(50)).await;
}

/// The root cause, reproduced: the pool hands the dead connection to the next request, which fails at once. It is
/// neither a timeout nor a failed connect (the case `sls::send_error` words as 「连不上 SLS…」), and nothing asks again.
#[tokio::test]
async fn a_dead_kept_alive_connection_is_reused_and_fails() {
    let (url, seen) = server(1).await;
    settle(client().get(format!("{url}/one")).send().await).await;
    let error = client().get(format!("{url}/two")).send().await.unwrap_err();
    eprintln!("the second GET, on the kept connection: {error:?}");
    assert!(error.is_request() && !error.is_timeout() && !error.is_connect(), "{error:?}");
    assert_eq!(seen.connections(), 1, "the pool reused the first connection");
    assert_eq!(seen.requests(), ["GET /one", "GET /two"]);
}

#[tokio::test]
async fn a_get_on_a_dead_connection_is_sent_again_once_on_a_new_one() {
    let (url, seen) = server(1).await;
    settle(send(client().get(format!("{url}/one"))).await).await;
    let second = send(client().get(format!("{url}/two"))).await.expect("asked again on a new connection");
    assert_eq!(second.status(), 200);
    assert_eq!(seen.connections(), 2);
    assert_eq!(seen.requests(), ["GET /one", "GET /two", "GET /two"]);
}

#[tokio::test]
async fn a_head_is_sent_again_too() {
    let (url, seen) = server(1).await;
    settle(send(client().get(format!("{url}/one"))).await).await;
    assert_eq!(send(client().head(format!("{url}/two"))).await.expect("asked again").status(), 200);
    assert_eq!(seen.requests(), ["GET /one", "HEAD /two", "HEAD /two"]);
}

/// Several kept connections died at once (reads in parallel before the network changed): the one retry must not take
/// another of them from the pool.
#[tokio::test]
async fn the_retry_never_takes_another_dead_kept_connection() {
    let (url, seen) = server(2).await;
    let (a, b) = tokio::join!(send(client().get(format!("{url}/a"))), send(client().get(format!("{url}/b"))));
    let _ = tokio::join!(a.unwrap().bytes(), b.unwrap().bytes());
    pause().await;
    assert_eq!(seen.connections(), 2, "two kept connections, both dead now");
    assert_eq!(send(client().get(format!("{url}/c"))).await.expect("asked again on a new connection").status(), 200);
    assert_eq!(seen.connections(), 3);
}

/// Jenkins' trigger, Argo CD's sync and restart, a Vault write: the server may have done it before the connection
/// broke, so the failure goes to the owner and the request is never sent a second time.
#[tokio::test]
async fn a_write_is_never_sent_twice() {
    for method in [Method::POST, Method::PUT, Method::PATCH, Method::DELETE] {
        let (url, seen) = server(1).await;
        settle(send(client().get(format!("{url}/one"))).await).await;
        let error = send(client().request(method.clone(), format!("{url}/write")).body("{}")).await.unwrap_err();
        assert!(!error.is_timeout(), "{method}: {error:?}");
        assert_eq!(seen.connections(), 1, "{method}: no second connection");
        assert_eq!(seen.requests(), ["GET /one".to_owned(), format!("{method} /write")], "{method}");
    }
}

/// The 11-28 07:38 failure: no connection could be made. One more try on a new connection, then the owner is told.
#[tokio::test]
async fn a_connection_that_cannot_be_made_is_tried_once_more_then_said() {
    let (url, seen) = handshake_cut_server().await;
    let error = send(client().get(format!("{url}/"))).await.unwrap_err();
    eprintln!("a handshake cut by the far side: {error:?}");
    assert!(error.is_connect() && !error.is_timeout(), "{error:?}");
    assert_eq!(seen.connections(), 2, "the first try and one more, no third");

    let refused = {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.local_addr().unwrap()
    };
    let error = send(client().get(format!("http://{refused}/"))).await.unwrap_err();
    assert!(error.is_connect() && !error.is_timeout(), "{error:?}");
    let said = crate::ops::sls::check(&crate::ops::sls::Target::at(&format!("http://{refused}"), None, None)).await.unwrap_err();
    // UNREACHABLE (连不上 SLS) while the gate is open; the gate's own words before it has decided (tests run without it).
    assert!(matches!(said.code.as_str(), "UNREACHABLE" | "SASE_REQUIRED" | "SASE_CHECKING"), "{}", said.code);
}

/// A connection not made in time is the network (SASE letting nothing through yet): UNREACHABLE, which the page reads
/// again by itself once the network is back. Only an answer not given in time is SLS still on a query too large
/// (TIMEOUT): that waits for the owner's 重试, with a shorter time range.
#[tokio::test]
async fn a_connection_not_made_in_time_is_unreachable_and_an_answer_not_given_in_time_is_a_timeout() {
    // Never answers: a TLS hello is taken and nothing comes back (the handshake waits), a plain request waits for its answer.
    let (url, _) = silent_server().await;
    let plain = Url::parse(&format!("{url}/")).unwrap();
    let tls = Url::parse(&plain.as_str().replacen("http://", "https://", 1)).unwrap();
    let quick = |builder: reqwest::ClientBuilder| builder.no_proxy().build().unwrap();
    let not_made = quick(reqwest::Client::builder().connect_timeout(Duration::from_millis(200))).get(tls.clone()).send().await.unwrap_err();
    assert!(not_made.is_connect() && not_made.is_timeout(), "{not_made:?}");
    let not_answered = quick(reqwest::Client::builder().timeout(Duration::from_millis(200))).get(plain.clone()).send().await.unwrap_err();
    assert!(!not_answered.is_connect() && not_answered.is_timeout(), "{not_answered:?}");

    assert_eq!(crate::ops::sls::send_error(true, &tls, &not_made).code, "UNREACHABLE");
    let slow = crate::ops::sls::send_error(true, &plain, &not_answered);
    assert_eq!(slow.code, "TIMEOUT");
    assert!(slow.message_en.contains("the time range may be too large"), "{}", slow.message_en);
    assert_eq!(crate::ops::sls::send_error(false, &tls, &not_made).code, BridgeError::gate_blocked().code);
    // Grafana tells them apart the same way.
    assert_ne!(crate::ops::grafana::send_error(true, &tls, &not_made).code, "TIMEOUT");
    assert_eq!(crate::ops::grafana::send_error(true, &plain, &not_answered).code, "TIMEOUT");
}

/// An answer that is not HTTP is still an answer: the server got the GET, so it is not sent a second time.
#[tokio::test]
async fn a_garbled_answer_is_not_sent_again() {
    let (url, seen) = garbling_server().await;
    let error = send(client().get(format!("{url}/"))).await.unwrap_err();
    eprintln!("an answer that is not HTTP: {error:?}");
    assert!(error.is_request() && !error.is_connect() && !error.is_timeout(), "{error:?}");
    pause().await;
    assert_eq!(seen.requests(), ["GET /"]);
    assert_eq!(seen.connections(), 1);
}

/// The limit `send` says: hung up on after the GET with no answer at all looks like a kept connection the server had
/// already closed, so the GET goes once more (the server may see it twice; a write never).
#[tokio::test]
async fn a_get_hung_up_on_with_no_answer_is_sent_once_more() {
    let (url, seen) = handshake_cut_server().await;
    let error = send(client().get(format!("{}/", url.replacen("https://", "http://", 1)))).await.unwrap_err();
    eprintln!("hung up on with no answer: {error:?}");
    assert!(error.is_request() && !error.is_connect() && !error.is_timeout(), "{error:?}");
    assert_eq!(seen.connections(), 2);
}

/// A request that got no answer in time may still be running on the server: never sent again.
#[tokio::test]
async fn a_timeout_is_not_sent_again() {
    let (url, seen) = silent_server().await;
    let error = send(client().get(format!("{url}/slow")).timeout(Duration::from_millis(300))).await.unwrap_err();
    assert!(error.is_timeout(), "{error:?}");
    pause().await;
    assert_eq!(seen.requests(), ["GET /slow"]);
    assert_eq!(seen.connections(), 1);
}

/// The kept client is built again once it was not used for `IDLE` by the wall clock, which (unlike `Instant`) runs on
/// while the Mac sleeps; another key (Grafana's address or CA) is another client.
#[test]
fn a_kept_client_is_built_again_after_idle_or_for_a_new_key() {
    let slot = Mutex::new(None);
    let built = AtomicUsize::new(0);
    let get = |key: &str, now: SystemTime| kept(&slot, key.to_owned(), now, || Ok::<_, ()>(built.fetch_add(1, Ordering::SeqCst))).unwrap();
    let t0 = SystemTime::UNIX_EPOCH + Duration::from_secs(1_800_000_000);
    let second = Duration::from_secs(1);
    assert_eq!(get("a", t0), 0);
    assert_eq!(get("a", t0 + IDLE - second), 0, "used again within IDLE");
    assert_eq!(get("a", t0 + IDLE - second + IDLE), 1, "IDLE since its last use");
    // Parallel calls read the clock before the lock: one a moment behind the last use is no gap.
    assert_eq!(get("a", t0 + IDLE - second + IDLE - Duration::from_millis(1)), 1, "a step back is no gap");
    assert_eq!(get("b", t0), 2, "another key");
}

/// The same through real connections: a client kept across a gap of `IDLE` would reuse a connection the gap killed.
#[tokio::test]
async fn kept_connections_do_not_outlive_a_wall_clock_gap() {
    let (url, seen) = server(0).await;
    let slot = Mutex::new(None);
    let t0 = SystemTime::now();
    for (now, connections) in [(t0, 1), (t0 + Duration::from_secs(10), 1), (t0 + Duration::from_secs(10) + IDLE, 2)] {
        let client = kept(&slot, (), now, || builder().build()).unwrap();
        settle(client.get(format!("{url}/")).send().await).await;
        assert_eq!(seen.connections(), connections);
    }
}

// --- each Ops read, through its own module: two reads, the first connection dies after the first -------------------

#[tokio::test]
async fn sls_reads_survive_a_dead_kept_alive_connection() {
    let (url, seen) = server(1).await;
    let t = crate::ops::sls::Target::at(&url, None, None);
    crate::ops::sls::check(&t).await.unwrap();
    pause().await;
    crate::ops::sls::check(&t).await.expect("asked again on a new connection");
    assert_eq!(seen.requests(), ["GET /", "GET /", "GET /"]);
    assert_eq!(seen.connections(), 2);
}

#[tokio::test]
async fn vault_reads_survive_a_dead_kept_alive_connection() {
    let (url, seen) = server(1).await;
    let t = crate::ops::vault::Target::new(&url, Zeroizing::new("hvs.test".into())).unwrap();
    crate::ops::vault::check(&t).await.unwrap();
    pause().await;
    crate::ops::vault::check(&t).await.expect("asked again on a new connection");
    assert_eq!(seen.connections(), 2);
    assert_eq!(seen.requests().len(), 3);
}

#[tokio::test]
async fn jenkins_reads_survive_a_dead_kept_alive_connection() {
    let (url, seen) = server(1).await;
    let t = crate::ops::jenkins::Target::new(&url, "dev".into(), Zeroizing::new("token".into()), creds::SecretKind::Token).unwrap();
    crate::ops::jenkins::check(&t).await.unwrap();
    pause().await;
    crate::ops::jenkins::check(&t).await.expect("asked again on a new connection");
    assert_eq!(seen.connections(), 2);
    assert_eq!(seen.requests(), ["GET /api/json", "GET /api/json", "GET /api/json"]);
}

/// Argo CD logs in (a POST, answered) on the first connection; the list that follows on it meets the reset.
#[tokio::test]
async fn argocd_reads_survive_a_dead_kept_alive_connection() {
    let (url, seen) = server(1).await;
    let t = crate::ops::argocd::Target::new(&url, "admin".into(), Zeroizing::new("password".into())).unwrap();
    crate::ops::argocd::list_apps(&t).await.expect("asked again on a new connection");
    pause().await;
    crate::ops::argocd::list_apps(&t).await.unwrap();
    assert_eq!(seen.requests(), ["POST /api/v1/session", "GET /api/v1/applications", "GET /api/v1/applications", "GET /api/v1/applications"]);
}

/// Grafana has a client of its own (it trusts the company CA): its retry goes through that client's twin.
#[tokio::test]
async fn grafana_reads_survive_a_dead_kept_alive_connection() {
    let (url, seen) = server(1).await;
    let t = crate::ops::grafana::Target::new(&url, Zeroizing::new("glsa_test".into()), None).unwrap();
    crate::ops::grafana::health(&t).await.unwrap();
    pause().await;
    crate::ops::grafana::health(&t).await.expect("asked again on a new connection");
    assert_eq!(seen.requests(), ["GET /api/health", "GET /api/health", "GET /api/health"]);
    assert_eq!(seen.connections(), 2);
}

/// The Lark bots read through the same client (a bot's profile, its chats).
#[tokio::test]
async fn lark_reads_survive_a_dead_kept_alive_connection() {
    let (url, seen) = server(1).await;
    crate::bots::lark::bot_info(&url, "t-token").await.unwrap();
    pause().await;
    crate::bots::lark::bot_info(&url, "t-token").await.expect("asked again on a new connection");
    assert_eq!(seen.requests(), ["GET /open-apis/bot/v3/info", "GET /open-apis/bot/v3/info", "GET /open-apis/bot/v3/info"]);
}
