//! One probe round: resolve each target with the system resolver
//! (getaddrinfo, IPv4 and IPv6), TCP-connect to every address. A connection
//! counts as "connected" only when the address is inside a SASE range the
//! owner saved. Configured Vault / Argo CD / Jenkins / extra targets may be any
//! host (127.0.0.1, a public name), so outside the ranges they never open the
//! gate. HTTP status does not matter.
use std::net::{IpAddr, SocketAddr};
use std::time::Duration;

use serde::Serialize;

pub(crate) const CONNECT_TIMEOUT: Duration = Duration::from_millis(2500);
pub(crate) const RESOLVE_TIMEOUT: Duration = Duration::from_millis(2500);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Cidr {
    pub net: IpAddr,
    pub prefix: u8,
}

impl Cidr {
    pub(crate) fn parse(text: &str) -> Result<Cidr, String> {
        let (addr, prefix) = text.trim().split_once('/').ok_or_else(|| format!("{text:?} is not a CIDR range (a.b.c.d/n)"))?;
        let net: IpAddr = addr.parse().map_err(|_| format!("{addr:?} is not an IP address"))?;
        let prefix: u8 = prefix.parse().map_err(|_| format!("{prefix:?} is not a prefix length"))?;
        let max = if net.is_ipv4() { 32 } else { 128 };
        if prefix > max || prefix == 0 {
            return Err(format!("prefix must be 1-{max}"));
        }
        Ok(Cidr { net, prefix })
    }

    pub(crate) fn contains(&self, ip: IpAddr) -> bool {
        let ip = match ip {
            IpAddr::V6(v6) => v6.to_ipv4_mapped().map(IpAddr::V4).unwrap_or(IpAddr::V6(v6)),
            other => other,
        };
        match (self.net, ip) {
            (IpAddr::V4(net), IpAddr::V4(ip)) => {
                let mask = u32::MAX.checked_shl(32 - self.prefix as u32).unwrap_or(0);
                (u32::from(net) & mask) == (u32::from(ip) & mask)
            }
            (IpAddr::V6(net), IpAddr::V6(ip)) => {
                let mask = u128::MAX.checked_shl(128 - self.prefix as u32).unwrap_or(0);
                (u128::from(net) & mask) == (u128::from(ip) & mask)
            }
            _ => false,
        }
    }
}

impl std::fmt::Display for Cidr {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}/{}", self.net, self.prefix)
    }
}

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
    /// Diagnostics only: is the address inside a configured SASE range?
    pub in_range: bool,
    /// "connected", "refused", "timeout", or an error.
    pub tcp: String,
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TargetResult {
    pub target: String,
    pub dns: Result<Vec<String>, String>,
    pub addrs: Vec<AddrResult>,
    pub ok: bool,
}


async fn probe_target(host: &str, port: u16, ranges: &[Cidr]) -> TargetResult {
    let target = format!("{host}:{port}");
    let resolved = match tokio::time::timeout(RESOLVE_TIMEOUT, tokio::net::lookup_host((host, port))).await {
        Ok(Ok(addrs)) => Ok(addrs.collect::<Vec<SocketAddr>>()),
        Ok(Err(e)) => Err(format!("DNS failed: {e}")),
        Err(_) => Err("DNS timed out".to_string()),
    };
    let addrs = match resolved {
        Ok(addrs) => addrs,
        Err(e) => return TargetResult { target, dns: Err(e), addrs: Vec::new(), ok: false },
    };
    let attempts = addrs.iter().map(|addr| async move {
        let in_range = ranges.iter().any(|r| r.contains(addr.ip()));
        let tcp = match tokio::time::timeout(CONNECT_TIMEOUT, tokio::net::TcpStream::connect(addr)).await {
            Ok(Ok(_)) => "connected".to_string(),
            Ok(Err(e)) if e.kind() == std::io::ErrorKind::ConnectionRefused => "refused".to_string(),
            Ok(Err(e)) => e.to_string(),
            Err(_) => "timeout".to_string(),
        };
        AddrResult { addr: addr.to_string(), in_range, tcp }
    });
    let results = futures::future::join_all(attempts).await;
    let ok = results.iter().any(|r| r.tcp == "connected" && r.in_range);
    TargetResult { target, dns: Ok(addrs.iter().map(|a| a.ip().to_string()).collect()), addrs: results, ok }
}

/// All targets at once; the round succeeds if any target connected.
pub(crate) async fn round(targets: &[(String, u16)], ranges: &[Cidr]) -> Vec<TargetResult> {
    futures::future::join_all(targets.iter().map(|(h, p)| probe_target(h, *p, ranges))).await
}
