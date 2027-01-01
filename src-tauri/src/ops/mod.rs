//! The Vault module's intranet systems: HashiCorp Vault, Argo CD, Jenkins, Grafana (read only) and Alibaba Cloud SLS (read only),
//! and the platform (平台) that gives a person one token for several of them.
//!
//! - `vault`, `argocd`, `jenkins`, `grafana`, `platform`: the HTTP clients (one function per operation).
//! - `http`: the shared client, address and path checks, error words, and `creds` (keychain only).
//! - `tools`: every operation as one named call with typed arguments. The UI's Tauri commands
//!   (`commands`) and the AI tools (registered on `ai_bridge`) run the SAME `tools::run`; a tool first
//!   passes `ai_bridge::authorize` (sign-in and terms gates, the network check, permission table, confirm, audit).
//!
//! Addresses come from Settings › Sites (`crate::sites::endpoint`, `crate::sites::jenkins_url`);
//! credentials from the keychain. Nothing secret reaches the WebView except Vault values the person opens.
pub mod argo_notice;
pub mod argocd;
pub mod commands;
pub mod composite;
pub mod grafana;
pub mod http;
pub mod investigate;
pub mod jenkins;
pub mod pod_logs;
pub mod platform;
pub mod pod_origin;
pub mod sls;
pub(crate) mod aliyun_idaas;
pub mod tools;
pub mod vault;

#[cfg(test)]
mod pod_origin_tests;
#[cfg(test)]
mod pod_logs_tests;
#[cfg(test)]
mod tests;

use crate::ai_bridge::BridgeError;
use crate::sites::Endpoint;
use http::creds::{self, System};

/// Where each system is for a site × environment, with its credential. The app reads Settings and the
/// keychain; tests stand in mock servers.
pub trait Places: Send + Sync {
    fn vault(&self, site: &str, env: &str) -> Result<vault::Target, BridgeError>;
    fn argocd(&self, site: &str, env: &str) -> Result<argocd::Target, BridgeError>;
    fn jenkins(&self) -> Result<jenkins::Target, BridgeError>;
    fn grafana(&self) -> Result<grafana::Target, BridgeError>;
    fn sls(&self) -> Result<sls::Target, BridgeError>;
    /// The platform's address with its token (and the expiry its last /me gave). Places that stand in no platform: not set.
    fn platform(&self) -> Result<platform::Target, BridgeError> {
        Err(http::not_configured("平台地址", "The platform address"))
    }
    /// Where a site × environment's `kind` calls go (Settings › 站点与环境's 直连 / 经过平台). Places that stand in no
    /// platform: 直连.
    fn route(&self, _site: &str, _env: &str, _kind: Endpoint) -> Result<platform::Route, BridgeError> {
        Ok(platform::Route::Direct)
    }
    /// The platform token's state changed (PLAN D4, `platform::watch`): the app tells its windows. Places that stand in
    /// no app: nobody to tell.
    fn token_told(&self, _state: platform::TokenState) {}
    /// The address of a site × environment's system now (read before a call, so its result is kept for it only).
    fn address(&self, site: &str, env: &str, kind: Endpoint) -> Option<String>;
    /// What the last call to `url`, a site × environment's address, found (Settings shows it).
    fn record(&self, site: &str, env: &str, kind: Endpoint, url: &str, status: &'static str);
    /// The Jenkins address alone (for links), without reading its credential.
    fn jenkins_address(&self) -> Option<String> {
        None
    }
    /// The app's database (`jenkins_trigger`'s idempotency ledger). Tests never open the product database.
    fn db(&self) -> Result<rusqlite::Connection, BridgeError> {
        conn()
    }
    /// Settings › 站点与环境's SLS 日志 of a site × environment, in the owner's order (none set: empty), with the place as
    /// stored; an unknown place is NOT_FOUND, listing what exists.
    fn sls_place(&self, site: &str, env: &str) -> Result<crate::sites::SlsPlace, BridgeError> {
        crate::sites::sls_place(&self.db()?, site, env)
    }
}

pub fn check_place(site: &str, env: &str) -> Result<(String, String), BridgeError> {
    Ok((
        crate::sites::validate_code("site", site).map_err(BridgeError::invalid)?,
        crate::sites::validate_code("env", env).map_err(BridgeError::invalid)?,
    ))
}

/// The running app: Settings › Sites for addresses, the keychain for credentials.
pub struct AppPlaces;

/// What the registered AI tools use: the app's places, or (tests) the mock servers a test stood in.
pub(crate) fn app_places() -> std::sync::Arc<dyn Places> {
    #[cfg(test)]
    if let Some(places) = TEST_PLACES.lock().unwrap_or_else(|e| e.into_inner()).clone() {
        return places;
    }
    std::sync::Arc::new(AppPlaces)
}

#[cfg(test)]
static TEST_PLACES: std::sync::Mutex<Option<std::sync::Arc<dyn Places>>> = std::sync::Mutex::new(None);

/// Tests: the places the registered tools reach through the real bridge dispatch (`None`: the app's again).
#[cfg(test)]
pub(crate) fn set_places_for_tests(places: Option<std::sync::Arc<dyn Places>>) {
    *TEST_PLACES.lock().unwrap_or_else(|e| e.into_inner()) = places;
}

#[cfg(not(test))]
fn conn() -> Result<rusqlite::Connection, BridgeError> {
    crate::db::open_product_db_shared().map_err(|e| BridgeError::internal(format!("settings database: {e}")))
}

/// Tests never open the product database: every address is "not set".
#[cfg(test)]
fn conn() -> Result<rusqlite::Connection, BridgeError> {
    Err(http::not_configured("test address", "test address"))
}

fn address(site: &str, env: &str, kind: Endpoint) -> Result<String, BridgeError> {
    let (site, env) = check_place(site, env)?;
    let system = match kind {
        Endpoint::Vault => "Vault",
        Endpoint::ArgoCd => "Argo CD",
    };
    crate::sites::endpoint(&conn()?, &site, &env, kind)
        .ok_or_else(|| http::not_configured(&format!(" {site} {env} 的 {system} 地址"), &format!("The {system} address of {site} {env}")))
}

impl Places for AppPlaces {
    fn vault(&self, site: &str, env: &str) -> Result<vault::Target, BridgeError> {
        let url = address(site, env, Endpoint::Vault)?;
        let credential = creds::require(System::Vault, Some(site), Some(env), &url)?;
        vault::Target::new(&url, credential.secret)
    }

    fn argocd(&self, site: &str, env: &str) -> Result<argocd::Target, BridgeError> {
        let url = address(site, env, Endpoint::ArgoCd)?;
        let credential = creds::require(System::Argocd, Some(site), Some(env), &url)?;
        argocd::Target::new(&url, credential.username.unwrap_or_default(), credential.secret)
    }

    fn jenkins(&self) -> Result<jenkins::Target, BridgeError> {
        let url = crate::sites::jenkins_url(&conn()?).ok_or_else(|| http::not_configured(" Jenkins 地址", "The Jenkins address"))?;
        let credential = creds::require(System::Jenkins, None, None, &url)?;
        jenkins::Target::new(&url, credential.username.unwrap_or_default(), credential.secret, credential.kind)
    }

    fn grafana(&self) -> Result<grafana::Target, BridgeError> {
        let conn = conn()?;
        let url = crate::sites::grafana_url(&conn).ok_or_else(|| http::not_configured(" Grafana 地址", "The Grafana address"))?;
        let credential = creds::require(System::Grafana, None, None, &url)?;
        let mut target = grafana::Target::new(&url, credential.secret, crate::sites::grafana_ca_pem(&conn).as_deref())?;
        target.username = credential.username;
        Ok(target)
    }

    fn sls(&self) -> Result<sls::Target, BridgeError> {
        let settings = crate::sites::sls_settings(&conn()?).ok_or_else(|| http::not_configured(" SLS 的 endpoint", "The SLS endpoint"))?;
        // IDaaS mode: the selected role's STS, fetched at each send (never the stored AccessKey; no automatic switch).
        if let Some(role) = aliyun_idaas::sls_role()? {
            return sls::Target::idaas(&settings, role);
        }
        let credential = creds::require(System::Sls, None, None, &settings.address())?;
        sls::Target::new(&settings, credential.username.unwrap_or_default(), credential.secret, credential.token)
    }

    fn platform(&self) -> Result<platform::Target, BridgeError> {
        platform::target_in(&conn()?)
    }

    fn route(&self, site: &str, env: &str, kind: Endpoint) -> Result<platform::Route, BridgeError> {
        let (site, env) = check_place(site, env)?;
        crate::sites::route(&conn()?, &site, &env, kind)
    }

    fn address(&self, site: &str, env: &str, kind: Endpoint) -> Option<String> {
        address(site, env, kind).ok()
    }

    fn token_told(&self, state: platform::TokenState) {
        platform::watch::tell_windows(state);
    }

    fn jenkins_address(&self) -> Option<String> {
        crate::sites::jenkins_url(&conn().ok()?)
    }

    fn record(&self, site: &str, env: &str, kind: Endpoint, url: &str, status: &'static str) {
        if let Ok(conn) = conn() {
            if let Err(e) = crate::sites::record_status(&conn, site, env, kind, url, status) {
                eprintln!("ops: could not record the {status} status: {}", crate::ai_bridge::redact::scrub_text(&e));
            }
        }
    }
}

/// The address a credential is entered for now (Settings › Sites), if one is set.
pub(crate) fn current_address(system: System, site: Option<&str>, env: Option<&str>) -> Option<String> {
    let conn = conn().ok()?;
    match system {
        System::Jenkins => crate::sites::jenkins_url(&conn),
        System::Grafana => crate::sites::grafana_url(&conn),
        System::Sls => crate::sites::sls_settings(&conn).map(|s| s.address()),
        System::Platform => crate::sites::platform_url(&conn),
        System::Vault => crate::sites::endpoint(&conn, site?, env?, Endpoint::Vault),
        System::Argocd => crate::sites::endpoint(&conn, site?, env?, Endpoint::ArgoCd),
    }
}

/// Registered on the AI bridge (`ai_bridge::registry::REGISTRARS`).
pub fn register_ai_tools() {
    tools::register();
}
