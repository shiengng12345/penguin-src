//! The built-in Lark app (企鹅APP) as the sign-in sees it: `crate::lark_app` opens it per request, and tests use a
//! sentinel app instead, so no login test ever opens the real one (design §6.4).

/// Runs `f` with the app id and secret, wiped when it returns. Err: the embedded app does not open (fail closed).
pub(super) fn with_app<R>(f: impl FnOnce(&str, &str) -> R) -> Result<R, ()> {
    #[cfg(test)]
    {
        let app = *TEST_APP.lock().unwrap_or_else(|e| e.into_inner());
        app.map(|(id, secret)| f(id, secret)).ok_or(())
    }
    #[cfg(not(test))]
    crate::lark_app::with_app(f).map_err(|_| ())
}

pub(super) fn configured() -> bool {
    #[cfg(test)]
    {
        with_app(|_, _| ()).is_ok()
    }
    #[cfg(not(test))]
    crate::lark_app::configured()
}

/// Which app this build carries, without naming it: the first 8 bytes of SHA-256(app id), hex. A different tag at
/// start means the owner sealed another app, and the old session is dropped without a request (design §2.1).
pub(super) fn tag() -> Option<String> {
    use sha2::{Digest, Sha256};
    with_app(|id, _| Sha256::digest(id.as_bytes())[..8].iter().map(|b| format!("{b:02x}")).collect()).ok()
}

/// The app login tests use. None: the embedded app is damaged.
#[cfg(test)]
pub(super) static TEST_APP: std::sync::Mutex<Option<(&str, &str)>> = std::sync::Mutex::new(Some((SENTINEL_ID, SENTINEL_SECRET)));
#[cfg(test)]
pub(super) const SENTINEL_ID: &str = "cli_sentinelapp0001";
#[cfg(test)]
pub(super) const SENTINEL_SECRET: &str = "SentinelSecretXq7Zr4Kp9Lm2Wn5";
