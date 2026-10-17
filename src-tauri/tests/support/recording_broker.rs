//! Loopback HTTP broker for Invariant 9 tests (spec §11): records every
//! request line as "METHOD target" and either answers from canned routes or
//! forwards to a real Admin URL (proxy mode, used by the Plan 1b live tests;
//! scoped to one scratch namespace).
//! Test-only; never linked into the app.
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

#[derive(Clone, Debug)]
pub struct Reply {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
    /// Held this long before the reply is written (elapsed-time tests).
    pub delay: Duration,
    /// Close the connection after reading the request, writing nothing: a
    /// request that reached the broker whose answer never arrived.
    pub hang_up: bool,
}

impl Reply {
    pub fn json(status: u16, body: impl Into<String>) -> Self {
        Self {
            status,
            headers: vec![("Content-Type".into(), "application/json".into())],
            body: body.into().into_bytes(),
            delay: Duration::ZERO,
            hang_up: false,
        }
    }
    pub fn empty(status: u16) -> Self {
        Self {
            status,
            headers: Vec::new(),
            body: Vec::new(),
            delay: Duration::ZERO,
            hang_up: false,
        }
    }
    pub fn redirect(location: &str) -> Self {
        Self {
            status: 307,
            headers: vec![("Location".into(), location.to_string())],
            body: Vec::new(),
            delay: Duration::ZERO,
            hang_up: false,
        }
    }
    pub fn delayed(mut self, delay: Duration) -> Self {
        self.delay = delay;
        self
    }
    pub fn hang_up() -> Self {
        Self {
            hang_up: true,
            ..Self::empty(200)
        }
    }
}

pub type Route = Arc<dyn Fn(&str, &str, &[u8]) -> Reply + Send + Sync>;

enum Mode {
    Canned(Route),
    /// Forwards to `upstream`; only for the scratch namespace `scratch_ns`.
    Proxy {
        upstream: String,
        client: reqwest::Client,
        scratch_ns: String,
    },
}

pub struct RecordingBroker {
    pub url: String,
    log: Arc<Mutex<Vec<String>>>,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for RecordingBroker {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl RecordingBroker {
    pub async fn canned(route: Route) -> Self {
        Self::start(Mode::Canned(route)).await
    }

    /// A forwarding proxy for the live suites. Reads pass through; a write
    /// outside the scratch namespace `scratch_ns` is never forwarded (review
    /// m6): it is logged and answered 403 locally.
    pub async fn scratch_proxy(upstream: &str, scratch_ns: &str) -> Self {
        assert!(
            super::scratch::is_scratch_namespace(scratch_ns),
            "{scratch_ns} is not a scratch namespace"
        );
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(30))
            .build()
            .expect("proxy client");
        Self::start(Mode::Proxy {
            upstream: upstream.trim_end_matches('/').to_string(),
            client,
            scratch_ns: scratch_ns.to_string(),
        })
        .await
    }

    async fn start(mode: Mode) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("recording broker binds");
        let url = format!("http://{}", listener.local_addr().expect("address"));
        let log = Arc::new(Mutex::new(Vec::new()));
        let mode = Arc::new(mode);
        let task = {
            let log = log.clone();
            tokio::spawn(async move {
                while let Ok((stream, _)) = listener.accept().await {
                    let (log, mode) = (log.clone(), mode.clone());
                    tokio::spawn(async move { handle(stream, &log, &mode).await });
                }
            })
        };
        Self { url, log, task }
    }

    pub fn requests(&self) -> Vec<String> {
        self.log.lock().expect("log").clone()
    }

    pub fn clear(&self) {
        self.log.lock().expect("log").clear();
    }
}

async fn read_request(stream: &mut TcpStream) -> Option<(String, String, Vec<u8>)> {
    let mut buffer = Vec::new();
    let mut chunk = [0_u8; 4096];
    let head_end = loop {
        if let Some(position) = buffer.windows(4).position(|w| w == b"\r\n\r\n") {
            break position + 4;
        }
        let read = stream.read(&mut chunk).await.ok()?;
        if read == 0 || buffer.len() > 1 << 20 {
            return None;
        }
        buffer.extend_from_slice(&chunk[..read]);
    };
    let head = String::from_utf8_lossy(&buffer[..head_end]).to_string();
    let mut lines = head.lines();
    let mut first = lines.next()?.split_whitespace();
    let (method, target) = (first.next()?.to_string(), first.next()?.to_string());
    let length = lines
        .filter_map(|line| line.split_once(':'))
        .find(|(key, _)| key.trim().eq_ignore_ascii_case("content-length"))
        .and_then(|(_, value)| value.trim().parse::<usize>().ok())
        .unwrap_or(0);
    let mut body = buffer[head_end..].to_vec();
    while body.len() < length {
        let read = stream.read(&mut chunk).await.ok()?;
        if read == 0 {
            break;
        }
        body.extend_from_slice(&chunk[..read]);
    }
    Some((method, target, body))
}

async fn handle(mut stream: TcpStream, log: &Mutex<Vec<String>>, mode: &Mode) {
    let Some((method, target, body)) = read_request(&mut stream).await else {
        return;
    };
    log.lock().expect("log").push(format!("{method} {target}"));
    let reply = match mode {
        Mode::Canned(route) => route(&method, &target, &body),
        Mode::Proxy { scratch_ns, .. }
            if !super::scratch::request_stays_in(scratch_ns, &method, &target) =>
        {
            Reply::json(
                403,
                r#"{"reason":"recording proxy: write outside the scratch namespace refused"}"#,
            )
        }
        Mode::Proxy {
            upstream, client, ..
        } => forward(client, upstream, &method, &target, body).await,
    };
    if !reply.delay.is_zero() {
        tokio::time::sleep(reply.delay).await;
    }
    if reply.hang_up {
        let _ = stream.shutdown().await;
        return;
    }
    let mut head = format!("HTTP/1.1 {} Recorded\r\n", reply.status);
    for (key, value) in &reply.headers {
        head.push_str(&format!("{key}: {value}\r\n"));
    }
    head.push_str(&format!(
        "Content-Length: {}\r\nConnection: close\r\n\r\n",
        reply.body.len()
    ));
    let _ = stream.write_all(head.as_bytes()).await;
    let _ = stream.write_all(&reply.body).await;
    let _ = stream.shutdown().await;
}

async fn forward(
    client: &reqwest::Client,
    upstream: &str,
    method: &str,
    target: &str,
    body: Vec<u8>,
) -> Reply {
    let method = reqwest::Method::from_bytes(method.as_bytes()).unwrap_or(reqwest::Method::GET);
    let mut request = client.request(method, format!("{upstream}{target}"));
    if !body.is_empty() {
        request = request
            .header("Content-Type", "application/json")
            .body(body);
    }
    match request.send().await {
        Ok(response) => {
            let status = response.status().as_u16();
            let mut headers = vec![("Content-Type".to_string(), "application/json".to_string())];
            if let Some(location) = response
                .headers()
                .get("location")
                .and_then(|v| v.to_str().ok())
            {
                headers.push(("Location".to_string(), location.to_string()));
            }
            let body = response
                .bytes()
                .await
                .map(|bytes| bytes.to_vec())
                .unwrap_or_default();
            Reply {
                status,
                headers,
                body,
                delay: Duration::ZERO,
                hang_up: false,
            }
        }
        Err(error) => Reply::json(502, format!(r#"{{"reason":"recording proxy: {error}"}}"#)),
    }
}
