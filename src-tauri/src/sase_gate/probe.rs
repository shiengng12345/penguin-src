//! One probe round: resolve each target with the system resolver
//! (getaddrinfo, IPv4 and IPv6), TCP-connect to every address. A target is
//! reachable when any of its addresses connects, by any route (SASE, WireGuard,
//! the office network). HTTP status does not matter.
use std::net::SocketAddr;
use std::time::{Duration, Instant};

use serde::Serialize;

pub(crate) const CONNECT_TIMEOUT: Duration = Duration::from_millis(2500);
pub(crate) const RESOLVE_TIMEOUT: Duration = Duration::from_millis(2500);

/// `host:port`, from a plain host (port 80) or an http(s) URL.
pub(crate) fn parse_target(text: &str) -> Result<(String, u16), String> {
    let text = text.trim();
    if text.is_empty() || text.len() > 255 {
        return Err("target must be a host name, host:port or URL".into());
    }
    let with_scheme = if text.contains("://") { text.to_string() } else { format!("http://{text}") };
    let url = url::Url::parse(&with_scheme).map_err(|_| format!("{text:?} is not a host or URL"))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err(format!("{text:?}: only http and https"));
    }
    let host = url.host_str().ok_or_else(|| format!("{text:?} has no host"))?.trim_matches(['[', ']']).to_string();
    let port = url.port_or_known_default().unwrap_or(80);
    Ok((host, port))
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AddrResult {
    pub addr: String,
    /// "connected", "refused", "timeout", or an error.
    pub tcp: String,
    /// This attempt's elapsed time.
    pub ms: u64,
}

/// Why a target did not answer.
#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub(crate) enum Reason {
    Dns { detail: String },
    Timeout { seconds: f32 },
    Refused,
    Error { detail: String },
}

/// One decimal, a trailing ".0" dropped (2.5 -> "2.5", 3.0 -> "3").
fn seconds_text(s: f32) -> String {
    let text = format!("{s:.1}");
    text.strip_suffix(".0").map(str::to_owned).unwrap_or(text)
}

impl Reason {
    pub(crate) fn zh(&self) -> String {
        match self {
            Reason::Dns { .. } => "找不到这个地址（DNS 没有结果）".into(),
            Reason::Timeout { seconds } => format!("等了 {} 秒没有回应", seconds_text(*seconds)),
            Reason::Refused => "对方拒绝了连接".into(),
            Reason::Error { detail } => format!("连接出错：{detail}"),
        }
    }

    pub(crate) fn en(&self) -> String {
        match self {
            Reason::Dns { .. } => "the name did not resolve (DNS)".into(),
            Reason::Timeout { seconds } => format!("no answer within {} s", seconds_text(*seconds)),
            Reason::Refused => "the connection was refused".into(),
            Reason::Error { detail } => format!("connection error: {detail}"),
        }
    }
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TargetResult {
    /// "host:port"
    pub target: String,
    pub dns: Result<Vec<String>, String>,
    pub addrs: Vec<AddrResult>,
    /// Any address connected.
    pub ok: bool,
    /// The fastest connected address.
    pub latency_ms: Option<u64>,
    /// None when ok.
    pub reason: Option<Reason>,
}

/// Why a round of one target failed (None: it connected).
pub(crate) fn reason_of(dns: &Result<Vec<String>, String>, addrs: &[AddrResult]) -> Option<Reason> {
    if let Err(detail) = dns {
        return Some(Reason::Dns { detail: detail.clone() });
    }
    if addrs.iter().any(|a| a.tcp == "connected") {
        return None;
    }
    let Some(first) = addrs.first() else {
        return Some(Reason::Dns { detail: "no address".into() });
    };
    if addrs.iter().all(|a| a.tcp == "timeout") {
        return Some(Reason::Timeout { seconds: CONNECT_TIMEOUT.as_secs_f32() });
    }
    if addrs.iter().any(|a| a.tcp == "refused") {
        return Some(Reason::Refused);
    }
    let detail = addrs.iter().find(|a| a.tcp != "timeout").unwrap_or(first).tcp.clone();
    Some(Reason::Error { detail })
}

async fn probe_target(host: &str, port: u16) -> TargetResult {
    let target = format!("{host}:{port}");
    let resolved = match tokio::time::timeout(RESOLVE_TIMEOUT, tokio::net::lookup_host((host, port))).await {
        Ok(Ok(addrs)) => Ok(addrs.collect::<Vec<SocketAddr>>()),
        Ok(Err(e)) => Err(format!("DNS failed: {e}")),
        Err(_) => Err("DNS timed out".to_string()),
    };
    let addrs = match resolved {
        Ok(addrs) => addrs,
        Err(e) => {
            let dns = Err(e);
            let reason = reason_of(&dns, &[]);
            return TargetResult { target, dns, addrs: Vec::new(), ok: false, latency_ms: None, reason };
        }
    };
    let attempts = addrs.iter().map(|addr| async move {
        let started = Instant::now();
        let tcp = match tokio::time::timeout(CONNECT_TIMEOUT, tokio::net::TcpStream::connect(addr)).await {
            Ok(Ok(_)) => "connected".to_string(),
            Ok(Err(e)) if e.kind() == std::io::ErrorKind::ConnectionRefused => "refused".to_string(),
            Ok(Err(e)) => e.to_string(),
            Err(_) => "timeout".to_string(),
        };
        AddrResult { addr: addr.to_string(), tcp, ms: started.elapsed().as_millis() as u64 }
    });
    let results = futures::future::join_all(attempts).await;
    let dns = Ok(addrs.iter().map(|a| a.ip().to_string()).collect());
    let latency_ms = results.iter().filter(|r| r.tcp == "connected").map(|r| r.ms).min();
    let reason = reason_of(&dns, &results);
    TargetResult { target, dns, ok: latency_ms.is_some(), latency_ms, reason, addrs: results }
}

/// All targets at once.
pub(crate) async fn round(targets: &[(String, u16)]) -> Vec<TargetResult> {
    futures::future::join_all(targets.iter().map(|(h, p)| probe_target(h, *p))).await
}
