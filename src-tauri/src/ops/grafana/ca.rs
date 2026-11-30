//! The company root CA Grafana's certificate is signed by (macOS does not trust it): checked before it is kept,
//! described for the owner (name, SHA-256 fingerprint), and read off Grafana's own TLS handshake so the owner can
//! confirm it. The chain reader trusts nothing and sends nothing past the TLS hello: it records the certificates
//! the server presents and stops the handshake there (no HTTP request, no token).
use std::io::ErrorKind;
use std::net::TcpStream;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::CryptoProvider;
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{DigitallySignedStruct, SignatureScheme};
use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::ai_bridge::BridgeError;

const MAX_PEM: usize = 64 * 1024;
const MAX_CERTS: usize = 10;

/// One certificate as the Settings page shows it.
#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CertInfo {
    /// The subject's common name (else its organisation).
    pub subject: String,
    pub issuer: String,
    /// SHA-256 of the DER, `AB:CD:…`.
    pub sha256: String,
    /// Subject and issuer are the same: a root.
    pub self_signed: bool,
    /// This one certificate, re-encoded (nothing else the pasted text held).
    pub pem: String,
}

pub(crate) fn provider() -> Arc<CryptoProvider> {
    Arc::new(rustls::crypto::ring::default_provider())
}

/// The certificates of a PEM text, each one rustls can take as a trust anchor. Anything else in the text (a private
/// key, comments) is not kept: `CertInfo::pem` is the certificate alone.
pub fn parse(pem: &str) -> Result<Vec<CertInfo>, String> {
    if pem.len() > MAX_PEM {
        return Err("The certificate text is larger than 64 KiB".into());
    }
    let ders = ders(pem)?;
    for der in &ders {
        rustls::RootCertStore::empty().add(der.clone()).map_err(|_| "A certificate in the text cannot be read as a CA certificate".to_string())?;
    }
    Ok(ders.iter().map(|d| info(d)).collect())
}

pub(crate) fn ders(pem: &str) -> Result<Vec<CertificateDer<'static>>, String> {
    let ders: Vec<CertificateDer<'static>> = CertificateDer::pem_slice_iter(pem.as_bytes()).collect::<Result<_, _>>().map_err(|_| "The text is not a PEM certificate".to_string())?;
    if ders.is_empty() {
        return Err("No certificate (-----BEGIN CERTIFICATE-----) in the text".into());
    }
    if ders.len() > MAX_CERTS {
        return Err("At most 10 certificates".into());
    }
    Ok(ders)
}

pub fn info(der: &[u8]) -> CertInfo {
    let (issuer, subject) = names(der).unwrap_or((&[], &[]));
    let body = base64::engine::general_purpose::STANDARD.encode(der);
    let lines: Vec<&str> = body.as_bytes().chunks(64).map(|c| std::str::from_utf8(c).unwrap_or_default()).collect();
    CertInfo {
        subject: name_text(subject),
        issuer: name_text(issuer),
        sha256: Sha256::digest(der).iter().map(|b| format!("{b:02X}")).collect::<Vec<_>>().join(":"),
        self_signed: !subject.is_empty() && issuer == subject,
        pem: format!("-----BEGIN CERTIFICATE-----\n{}\n-----END CERTIFICATE-----\n", lines.join("\n")),
    }
}

/// One DER element: (tag, content, what follows).
fn tlv(bytes: &[u8]) -> Option<(u8, &[u8], &[u8])> {
    let (&tag, rest) = bytes.split_first()?;
    let (&first, mut rest) = rest.split_first()?;
    let len = if first < 0x80 {
        first as usize
    } else {
        let n = (first & 0x7f) as usize;
        if n == 0 || n > 4 || rest.len() < n {
            return None;
        }
        let len = rest[..n].iter().fold(0usize, |acc, b| acc << 8 | *b as usize);
        rest = &rest[n..];
        len
    };
    (rest.len() >= len).then(|| (tag, &rest[..len], &rest[len..]))
}

/// The issuer and subject Names of a certificate (RFC 5280 TBSCertificate).
fn names(der: &[u8]) -> Option<(&[u8], &[u8])> {
    let (_, cert, _) = tlv(der)?;
    let (_, tbs, _) = tlv(cert)?;
    let (tag, _, after_version) = tlv(tbs)?;
    let rest = if tag == 0xa0 { after_version } else { tbs };
    let (_, _, rest) = tlv(rest)?; // serialNumber
    let (_, _, rest) = tlv(rest)?; // signature
    let (_, issuer, rest) = tlv(rest)?;
    let (_, _, rest) = tlv(rest)?; // validity
    let (_, subject, _) = tlv(rest)?;
    Some((issuer, subject))
}

/// The value of one attribute (`oid`, its encoded bytes) of a Name.
fn attribute(name: &[u8], oid: &[u8]) -> Option<String> {
    let mut sets = name;
    while !sets.is_empty() {
        let (_, set, rest) = tlv(sets)?;
        sets = rest;
        let mut items = set;
        while !items.is_empty() {
            let (_, item, rest) = tlv(items)?;
            items = rest;
            let (_, id, value) = tlv(item)?;
            if id == oid {
                let (_, text, _) = tlv(value)?;
                return Some(String::from_utf8_lossy(text).into_owned());
            }
        }
    }
    None
}

fn name_text(name: &[u8]) -> String {
    attribute(name, &[0x55, 0x04, 0x03]).or_else(|| attribute(name, &[0x55, 0x04, 0x0a])).unwrap_or_default()
}

/// Records the presented chain and stops the handshake: nothing is trusted and nothing more is sent.
#[derive(Debug)]
struct Recorder {
    seen: Mutex<Vec<CertificateDer<'static>>>,
    provider: Arc<CryptoProvider>,
}

impl ServerCertVerifier for Recorder {
    fn verify_server_cert(&self, end_entity: &CertificateDer<'_>, intermediates: &[CertificateDer<'_>], _name: &ServerName<'_>, _ocsp: &[u8], _now: UnixTime) -> Result<ServerCertVerified, rustls::Error> {
        let mut seen = self.seen.lock().unwrap_or_else(|e| e.into_inner());
        seen.push(end_entity.clone().into_owned());
        seen.extend(intermediates.iter().map(|c| c.clone().into_owned()));
        Err(rustls::Error::General("certificate chain read; handshake stopped".into()))
    }
    fn verify_tls12_signature(&self, message: &[u8], cert: &CertificateDer<'_>, dss: &DigitallySignedStruct) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls12_signature(message, cert, dss, &self.provider.signature_verification_algorithms)
    }
    fn verify_tls13_signature(&self, message: &[u8], cert: &CertificateDer<'_>, dss: &DigitallySignedStruct) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(message, cert, dss, &self.provider.signature_verification_algorithms)
    }
    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider.signature_verification_algorithms.supported_schemes()
    }
}

fn unreachable(host: &str) -> BridgeError {
    BridgeError::new(
        "UNREACHABLE",
        format!("连不上 Grafana（{host}）。SASE 已打开但可能还没连上，请在 SASE 里点连接后重试"),
        format!("Cannot reach Grafana ({host}). SASE is open but may not be connected yet; connect it in SASE and retry"),
        true,
    )
}

/// The chain the https address `url` presents, leaf first (blocking: run it off the async threads).
pub fn read_chain(url: &str) -> Result<Vec<CertInfo>, BridgeError> {
    let base = super::super::http::base_url("Grafana 地址 / Grafana address", url)?;
    if base.scheme() != "https" {
        return Err(BridgeError::invalid("The Grafana address is http://: there is no certificate to read"));
    }
    let host = base.host_str().unwrap_or("?").to_owned();
    let server_name = match base.host() {
        Some(url::Host::Domain(d)) => ServerName::try_from(d.to_owned()).map_err(|_| BridgeError::invalid("The Grafana address has an invalid host"))?,
        Some(url::Host::Ipv4(ip)) => ServerName::IpAddress(std::net::IpAddr::V4(ip).into()),
        Some(url::Host::Ipv6(ip)) => ServerName::IpAddress(std::net::IpAddr::V6(ip).into()),
        None => return Err(BridgeError::invalid("The Grafana address needs a host")),
    };
    let addrs = base.socket_addrs(|| None).map_err(|_| unreachable(&host))?;
    let mut socket = addrs.iter().find_map(|a| TcpStream::connect_timeout(a, Duration::from_secs(6)).ok()).ok_or_else(|| unreachable(&host))?;
    socket.set_read_timeout(Some(Duration::from_secs(10))).ok();
    socket.set_write_timeout(Some(Duration::from_secs(10))).ok();
    let recorder = Arc::new(Recorder { seen: Mutex::default(), provider: provider() });
    let config = rustls::ClientConfig::builder_with_provider(provider())
        .with_safe_default_protocol_versions()
        .map_err(|e| BridgeError::internal(e.to_string()))?
        .dangerous()
        .with_custom_certificate_verifier(recorder.clone())
        .with_no_client_auth();
    let mut tls = rustls::ClientConnection::new(Arc::new(config), server_name).map_err(|e| BridgeError::internal(e.to_string()))?;
    let outcome = loop {
        match tls.complete_io(&mut socket) {
            Ok(_) if tls.is_handshaking() => continue,
            Ok(_) => break Ok(()),
            Err(e) => break Err(e),
        }
    };
    let seen = std::mem::take(&mut *recorder.seen.lock().unwrap_or_else(|e| e.into_inner()));
    if seen.is_empty() {
        return Err(match outcome {
            Err(e) if matches!(e.kind(), ErrorKind::TimedOut | ErrorKind::WouldBlock) => unreachable(&host),
            _ => super::super::http::bad_response("Grafana", "no certificate was presented"),
        });
    }
    Ok(seen.iter().map(|d| info(d)).collect())
}
