//! A tiny HTTP/1.1 server on 127.0.0.1 for the tests: each request goes to a handler that answers it,
//! and every request is kept so a test can check what was sent (headers, body, order), when it came and how many
//! were being answered at once.
use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

#[derive(Clone, Debug)]
pub struct Req {
    pub method: String,
    /// The path with its query.
    pub path: String,
    /// Lower-case names.
    pub headers: HashMap<String, String>,
    pub body: String,
}

impl Req {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.get(name).map(String::as_str)
    }
    pub fn json(&self) -> serde_json::Value {
        serde_json::from_str(&self.body).unwrap_or(serde_json::Value::Null)
    }
}

/// Status 0: the server closes the connection without answering (a request whose answer was lost).
pub struct Resp {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: String,
    /// Sent only once this is released (`held`).
    pub hold: Option<Hold>,
}

impl Resp {
    pub fn json(status: u16, body: serde_json::Value) -> Resp {
        Resp { status, headers: vec![("Content-Type".into(), "application/json".into())], body: body.to_string(), hold: None }
    }
    pub fn text(status: u16, body: &str) -> Resp {
        Resp { status, headers: vec![("Content-Type".into(), "text/plain".into())], body: body.into(), hold: None }
    }
    pub fn with(mut self, name: &str, value: &str) -> Resp {
        self.headers.push((name.into(), value.into()));
        self
    }
    /// This answer waits until the test releases `hold`: a slow request without timing.
    pub fn held(mut self, hold: &Hold) -> Resp {
        self.hold = Some(hold.clone());
        self
    }
}

/// Answers kept back until `release`.
#[derive(Clone)]
pub struct Hold(Arc<tokio::sync::Semaphore>);

impl Default for Hold {
    fn default() -> Hold {
        Hold(Arc::new(tokio::sync::Semaphore::new(0)))
    }
}

impl Hold {
    /// Sends every answer held, and every one held later.
    pub fn release(&self) {
        // A closed semaphore lets every waiter through.
        self.0.close();
    }
}

pub struct Mock {
    pub url: String,
    pub log: Arc<Mutex<Vec<Req>>>,
    load: Arc<Load>,
}

/// When each request of `log` came in (the same order), and how many were being answered: now and at most.
#[derive(Default)]
struct Load {
    came: Mutex<Vec<tokio::time::Instant>>,
    now: AtomicUsize,
    most: AtomicUsize,
}

/// One request being answered, from the moment it is read until all of its answer but the last byte has gone out (so
/// the client never has the whole answer before the count is down) or the connection is dropped.
struct Answering(Arc<Load>);

impl Answering {
    fn new(load: &Arc<Load>) -> Answering {
        let now = load.now.fetch_add(1, Ordering::SeqCst) + 1;
        load.most.fetch_max(now, Ordering::SeqCst);
        Answering(Arc::clone(load))
    }
}

impl Drop for Answering {
    fn drop(&mut self) {
        self.0.now.fetch_sub(1, Ordering::SeqCst);
    }
}

impl Mock {
    pub fn requests(&self) -> Vec<Req> {
        self.log.lock().unwrap().clone()
    }
    /// The most requests the server was answering at one time.
    pub fn most_at_once(&self) -> usize {
        self.load.most.load(Ordering::SeqCst)
    }
    /// The most requests `which` picks that came within any one second.
    pub fn most_in_a_second(&self, which: impl Fn(&Req) -> bool) -> usize {
        let log = self.log.lock().unwrap();
        let came = self.load.came.lock().unwrap();
        let picked: Vec<tokio::time::Instant> = log.iter().zip(came.iter()).filter(|(req, _)| which(req)).map(|(_, at)| *at).collect();
        // Both ends inside one second: [first, first + 1 s).
        (0..picked.len()).map(|i| picked[i..].iter().take_while(|at| at.duration_since(picked[i]) < std::time::Duration::from_secs(1)).count()).max().unwrap_or(0)
    }
}

pub async fn serve<F>(handler: F) -> Mock
where
    F: Fn(&Req) -> Resp + Send + Sync + 'static,
{
    serve_slow(std::time::Duration::ZERO, handler).await
}

/// As `serve`, each answer held back `delay` (a slow server, for latency tests).
pub async fn serve_slow<F>(delay: std::time::Duration, handler: F) -> Mock
where
    F: Fn(&Req) -> Resp + Send + Sync + 'static,
{
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let log: Arc<Mutex<Vec<Req>>> = Arc::default();
    let load: Arc<Load> = Arc::default();
    let handler = Arc::new(handler);
    let (seen, counted) = (Arc::clone(&log), Arc::clone(&load));
    tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else { return };
            let handler = Arc::clone(&handler);
            let (seen, counted) = (Arc::clone(&seen), Arc::clone(&counted));
            tokio::spawn(async move {
                let mut buf: Vec<u8> = Vec::new();
                let mut chunk = [0u8; 8192];
                let head_end = loop {
                    let Ok(n) = socket.read(&mut chunk).await else { return };
                    if n == 0 {
                        return;
                    }
                    buf.extend_from_slice(&chunk[..n]);
                    if let Some(at) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        break at;
                    }
                };
                let head = String::from_utf8_lossy(&buf[..head_end]).into_owned();
                let mut lines = head.split("\r\n");
                let mut first = lines.next().unwrap_or("").split(' ');
                let method = first.next().unwrap_or("").to_owned();
                let path = first.next().unwrap_or("").to_owned();
                let headers: HashMap<String, String> = lines
                    .filter_map(|line| line.split_once(':'))
                    .map(|(k, v)| (k.trim().to_ascii_lowercase(), v.trim().to_owned()))
                    .collect();
                let length: usize = headers.get("content-length").and_then(|v| v.parse().ok()).unwrap_or(0);
                let mut body = buf[head_end + 4..].to_vec();
                while body.len() < length {
                    let Ok(n) = socket.read(&mut chunk).await else { return };
                    if n == 0 {
                        break;
                    }
                    body.extend_from_slice(&chunk[..n]);
                }
                let req = Req { method, path, headers, body: String::from_utf8_lossy(&body).into_owned() };
                let answering = Answering::new(&counted);
                {
                    let mut seen = seen.lock().unwrap();
                    seen.push(req.clone());
                    counted.came.lock().unwrap().push(tokio::time::Instant::now());
                }
                let resp = handler(&req);
                if resp.status == 0 {
                    return;
                }
                if let Some(hold) = &resp.hold {
                    let _ = hold.0.acquire().await;
                }
                tokio::time::sleep(delay).await;
                let mut out = format!("HTTP/1.1 {} X\r\nContent-Length: {}\r\nConnection: close\r\n", resp.status, resp.body.len());
                for (k, v) in &resp.headers {
                    out.push_str(&format!("{k}: {v}\r\n"));
                }
                out.push_str("\r\n");
                out.push_str(&resp.body);
                let (most, last) = out.as_bytes().split_at(out.len() - 1);
                let _ = socket.write_all(most).await;
                drop(answering);
                let _ = socket.write_all(last).await;
                let _ = socket.shutdown().await;
            });
        }
    });
    Mock { url, log, load }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn the_counters_say_how_many_were_answered_at_once_and_within_one_second() {
        let mock = serve_slow(std::time::Duration::from_millis(200), |_| Resp::text(200, "")).await;
        let get = |path: &'static str| super::super::client().get(format!("{}{path}", mock.url)).send();
        let (a, b, c) = tokio::join!(get("/a"), get("/a"), get("/b"));
        assert!(a.is_ok() && b.is_ok() && c.is_ok());
        assert_eq!(mock.most_at_once(), 3);
        tokio::time::sleep(std::time::Duration::from_millis(1100)).await;
        get("/a").await.unwrap();
        assert_eq!(mock.most_at_once(), 3, "one at a time later does not lower the most");
        assert_eq!(mock.most_in_a_second(|_| true), 3, "the last one came more than a second after the first three");
        assert_eq!(mock.most_in_a_second(|r| r.path == "/a"), 2);
        assert_eq!(mock.most_in_a_second(|r| r.path == "/c"), 0);
    }
}
