//! The one namespace the live-Pulsar suites may write into, from
//! `PENGUIN_TEST_PULSAR_NAMESPACE` (`tenant/namespace`). The local broker
//! holds real business topics, so there is no default: an unset value,
//! `public/default`, or any namespace not prefixed `penguin-final-` is refused
//! before a single request is sent.
#![allow(dead_code)]

pub const ENV: &str = "PENGUIN_TEST_PULSAR_NAMESPACE";
pub const PREFIX: &str = "penguin-final-";

pub struct LiveNs {
    pub tenant: String,
    pub name: String,
}

impl LiveNs {
    /// `tenant/namespace`, the shape Pulsar returns from namespace listings.
    pub fn full(&self) -> String {
        format!("{}/{}", self.tenant, self.name)
    }
}

pub fn parse(value: Option<&str>) -> Result<LiveNs, String> {
    let value = value
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .ok_or_else(|| {
            format!("{ENV} is unset; set it to <tenant>/{PREFIX}<tag> (never public/default)")
        })?;
    let (tenant, name) = value
        .split_once('/')
        .ok_or_else(|| format!("{ENV}={value:?} must be <tenant>/<namespace>"))?;
    let safe = |s: &str| {
        !s.is_empty()
            && s.chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    };
    if !safe(tenant) || !safe(name) {
        return Err(format!("{ENV}={value:?} has an empty or unsafe segment"));
    }
    if !name.starts_with(PREFIX) || name.len() == PREFIX.len() {
        return Err(format!(
            "{ENV}={value:?} refused: only a scratch namespace named {PREFIX}<tag> may be used"
        ));
    }
    Ok(LiveNs {
        tenant: tenant.into(),
        name: name.into(),
    })
}

/// Panics with the refusal reason, so a misconfigured run never reaches the broker.
pub fn live_ns() -> LiveNs {
    parse(std::env::var(ENV).ok().as_deref()).unwrap_or_else(|e| panic!("{e}"))
}
