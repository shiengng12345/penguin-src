//! Vault tokens, Argo CD user names and passwords, the Jenkins API token or password: in Penguin's credential
//! store (`crate::secret_store`, service `penguin-ops`), read by Rust right before a call. The WebView sets,
//! clears and shows them (the owner's decision of 2026-11-24: stored values are shown in full). No AI tool
//! returns one. Tests use an in-memory store.
//!
//! A credential is bound to the address (origin) it was entered for: when the address changes other than by
//! the owner in Settings (an AI tool, a merged shared config), the credential is not sent to the new address
//! until the owner enters it again or saves that address in Settings.
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

use crate::ai_bridge::BridgeError;

#[cfg_attr(test, allow(dead_code))]
const SERVICE: &str = "penguin-ops";
const MAX_SECRET: usize = 8 * 1024;
const MAX_USERNAME: usize = 256;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum System {
    Vault,
    Argocd,
    Jenkins,
    /// A service-account token (bearer, no user name) or a user name and password (basic), one for every site.
    Grafana,
    /// Alibaba Cloud Log Service: the AccessKey ID (as the user name), its secret, and an optional STS token. One for all.
    Sls,
    /// The platform (平台): one bearer token (平台令牌, `pa_…`) for its one address, no user name. One for all.
    Platform,
}

impl System {
    pub fn label(self) -> &'static str {
        match self {
            System::Vault => "Vault",
            System::Argocd => "Argo CD",
            System::Jenkins => "Jenkins",
            System::Grafana => "Grafana",
            System::Sls => "SLS",
            System::Platform => "Platform",
        }
    }

    /// Vault and Argo CD hold one credential per site × environment; Jenkins, Grafana, SLS and the platform one for all.
    pub fn per_place(self) -> bool {
        matches!(self, System::Vault | System::Argocd)
    }

    /// A token alone (Vault, the platform) or a user name with it (Argo CD, Jenkins); Grafana takes either.
    fn needs_username(self) -> bool {
        matches!(self, System::Argocd | System::Jenkins | System::Sls)
    }
}

/// Jenkins takes an API token or a password (a password needs a CSRF crumb on writes).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum SecretKind {
    #[default]
    Token,
    Password,
}

#[derive(Serialize, Deserialize)]
struct Stored {
    #[serde(default)]
    username: Option<String>,
    secret: String,
    #[serde(default)]
    kind: SecretKind,
    /// `scheme://host:port` of the address it may go to; none: not bound yet, never sent.
    #[serde(default)]
    origin: Option<String>,
    /// SLS only: an STS security token sent with the AccessKey (`x-acs-security-token`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    token: Option<String>,
}

impl Drop for Stored {
    fn drop(&mut self) {
        use zeroize::Zeroize;
        self.secret.zeroize();
        if let Some(token) = self.token.as_mut() {
            token.zeroize();
        }
    }
}

pub struct Credential {
    pub username: Option<String>,
    pub secret: Zeroizing<String>,
    pub kind: SecretKind,
    pub token: Option<Zeroizing<String>>,
}

/// A credential as the Settings page shows it, the secret included. Never part of an AI tool's answer.
#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CredentialStatus {
    pub set: bool,
    pub username: Option<String>,
    pub kind: Option<SecretKind>,
    pub secret: Option<String>,
    /// SLS only, when one is stored.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub security_token: Option<String>,
}

fn account(system: System, site: Option<&str>, env: Option<&str>) -> Result<String, String> {
    match system {
        System::Jenkins => Ok("jenkins".into()),
        System::Grafana => Ok("grafana".into()),
        System::Sls => Ok("sls".into()),
        System::Platform => Ok("platform".into()),
        System::Vault | System::Argocd => {
            let site = crate::sites::validate_code("site", site.unwrap_or(""))?;
            let env = crate::sites::validate_code("env", env.unwrap_or(""))?;
            let prefix = if system == System::Vault { "vault" } else { "argocd" };
            Ok(format!("{prefix}/{}/{}", site.to_ascii_lowercase(), env.to_ascii_lowercase()))
        }
    }
}

trait Store: Send + Sync {
    fn save(&self, account: &str, value: &str) -> Result<(), String>;
    fn get(&self, account: &str) -> Result<Option<String>, String>;
    fn delete(&self, account: &str) -> Result<(), String>;
}

#[cfg(not(test))]
struct Keychain;

#[cfg(not(test))]
impl Store for Keychain {
    fn save(&self, account: &str, value: &str) -> Result<(), String> {
        crate::rest::keychain::active_adapter().save(SERVICE, account, value)
    }
    fn get(&self, account: &str) -> Result<Option<String>, String> {
        crate::rest::keychain::active_adapter().get(SERVICE, account)
    }
    fn delete(&self, account: &str) -> Result<(), String> {
        crate::rest::keychain::active_adapter().delete(SERVICE, account)
    }
}

#[cfg(test)]
#[derive(Default)]
struct Memory(std::sync::Mutex<std::collections::HashMap<String, String>>);

#[cfg(test)]
impl Store for Memory {
    fn save(&self, account: &str, value: &str) -> Result<(), String> {
        self.0.lock().unwrap().insert(account.into(), value.into());
        Ok(())
    }
    fn get(&self, account: &str) -> Result<Option<String>, String> {
        Ok(self.0.lock().unwrap().get(account).cloned())
    }
    fn delete(&self, account: &str) -> Result<(), String> {
        self.0.lock().unwrap().remove(account);
        Ok(())
    }
}

fn store() -> &'static dyn Store {
    #[cfg(not(test))]
    {
        static KEYCHAIN: Keychain = Keychain;
        &KEYCHAIN
    }
    #[cfg(test)]
    {
        static MEMORY: std::sync::OnceLock<Memory> = std::sync::OnceLock::new();
        MEMORY.get_or_init(Memory::default)
    }
}

/// Store errors never carry the secret; they still pass the scrubber. (The code keeps its old name.)
fn keychain_error(error: String) -> BridgeError {
    BridgeError::new("KEYCHAIN", format!("凭据读写失败：{error}"), format!("Reading or saving the credential failed: {error}"), true)
}

fn load(system: System, site: Option<&str>, env: Option<&str>) -> Result<Option<Stored>, BridgeError> {
    let account = account(system, site, env).map_err(BridgeError::invalid)?;
    let Some(raw) = store().get(&account).map_err(keychain_error)? else { return Ok(None) };
    let raw = Zeroizing::new(raw);
    serde_json::from_str(&raw).map(Some).map_err(|_| keychain_error("the stored credential is unreadable".into()))
}

pub fn get(system: System, site: Option<&str>, env: Option<&str>) -> Result<Option<Credential>, BridgeError> {
    Ok(load(system, site, env)?.map(|stored| credential_of(&stored)))
}

fn credential_of(stored: &Stored) -> Credential {
    Credential { username: stored.username.clone(), secret: Zeroizing::new(stored.secret.clone()), kind: stored.kind, token: stored.token.clone().map(Zeroizing::new) }
}

/// `scheme://host:port` of an http(s) address.
pub fn origin_of(url: &str) -> Option<String> {
    let parsed = reqwest::Url::parse(url.trim()).ok()?;
    matches!(parsed.scheme(), "http" | "https").then(|| Some(format!("{}://{}:{}", parsed.scheme(), parsed.host_str()?.to_ascii_lowercase(), parsed.port_or_known_default()?))).flatten()
}

/// The credential for a call to `url`, or the sentence that says where to add (or confirm) it.
pub fn require(system: System, site: Option<&str>, env: Option<&str>, url: &str) -> Result<Credential, BridgeError> {
    let place = match (site, env) {
        (Some(s), Some(e)) => format!("{} {s} {e} ", system.label()),
        _ => format!("{} ", system.label()),
    };
    let stored = load(system, site, env)?.ok_or_else(|| super::no_credentials(place.trim_end()))?;
    if system.needs_username() && stored.username.as_deref().is_none_or(str::is_empty) {
        return Err(super::no_credentials(place.trim_end()));
    }
    let target = origin_of(url);
    if target.is_none() || stored.origin != target {
        let target = target.unwrap_or_else(|| "?".into());
        return Err(BridgeError::new(
            "CREDENTIAL_ADDRESS_CHANGED",
            format!("{}的地址是 {target}，而凭据是为 {} 填写的：凭据不会发往新地址。请到 设置 里确认这个地址并保存，或重新输入凭据", place.trim_end(), stored.origin.as_deref().unwrap_or("（未绑定地址）")),
            format!("{}'s address is {target}, but its credential was entered for {}: it is not sent to another address. Confirm the address in Settings and save it, or enter the credential again", place.trim_end(), stored.origin.as_deref().unwrap_or("(no address)")),
            false,
        ));
    }
    Ok(credential_of(&stored))
}

/// The owner saved `url` as this place's address in Settings: the credential follows it.
pub fn rebind(system: System, site: Option<&str>, env: Option<&str>, url: Option<&str>) -> Result<(), String> {
    let Some(mut stored) = load(system, site, env).map_err(|e| e.message_en)? else { return Ok(()) };
    let origin = url.and_then(origin_of);
    if stored.origin == origin {
        return Ok(());
    }
    stored.origin = origin;
    let json = Zeroizing::new(serde_json::to_string(&stored).map_err(|e| e.to_string())?);
    store().save(&account(system, site, env)?, &json)?;
    forget_logins(system);
    Ok(())
}

/// What `set` refuses, before anything is written: the keychain account and the trimmed user name.
fn checked(system: System, site: Option<&str>, env: Option<&str>, username: Option<String>, secret: &str) -> Result<(String, Option<String>), String> {
    let account = account(system, site, env)?;
    if secret.trim().is_empty() || secret.len() > MAX_SECRET || secret.chars().any(|c| c == '\n' || c == '\r') {
        return Err("The secret must be one line of at most 8 KiB".into());
    }
    let username = username.map(|u| u.trim().to_owned()).filter(|u| !u.is_empty());
    if system.needs_username() && username.is_none() {
        return Err("A user name is required".into());
    }
    if username.as_ref().is_some_and(|u| u.len() > MAX_USERNAME || u.chars().any(char::is_control)) {
        return Err("The user name is too long or has a control character".into());
    }
    Ok((account, username))
}

/// `address`: the place's address now (the credential is bound to it; none: bound when the owner saves one).
pub fn set(system: System, site: Option<&str>, env: Option<&str>, username: Option<String>, secret: String, kind: SecretKind, address: Option<&str>) -> Result<CredentialStatus, String> {
    let secret = Zeroizing::new(secret);
    let (account, username) = checked(system, site, env, username, &secret)?;
    let kind = match system {
        System::Jenkins => kind,
        // Grafana: a user name means a password (basic auth); none, a service-account token (bearer).
        System::Grafana if username.is_some() => SecretKind::Password,
        System::Vault | System::Grafana | System::Sls | System::Platform => SecretKind::Token,
        System::Argocd => SecretKind::Password,
    };
    let stored = Stored { username: username.clone(), secret: secret.trim().to_owned(), kind, origin: address.and_then(origin_of), token: None };
    let json = Zeroizing::new(serde_json::to_string(&stored).map_err(|e| e.to_string())?);
    store().save(&account, &json)?;
    forget_logins(system);
    Ok(CredentialStatus { set: true, username, kind: Some(kind), secret: Some(stored.secret.clone()), security_token: None })
}

/// SLS: the STS security token kept with the AccessKey just `set` (none or blank: no token). Refused without an AccessKey.
pub fn set_token(system: System, token: Option<String>) -> Result<CredentialStatus, String> {
    let token = token.map(Zeroizing::new).filter(|t| !t.trim().is_empty());
    if system != System::Sls && token.is_some() {
        return Err(format!("{} takes no security token", system.label()));
    }
    if token.as_ref().is_some_and(|t| t.len() > MAX_SECRET || t.chars().any(char::is_control)) {
        return Err("The security token must be one line of at most 8 KiB".into());
    }
    let Some(mut stored) = load(system, None, None).map_err(|e| e.message_en)? else { return Err("Save the AccessKey first".into()) };
    stored.token = token.map(|t| t.trim().to_owned());
    let json = Zeroizing::new(serde_json::to_string(&stored).map_err(|e| e.to_string())?);
    store().save(&account(system, None, None)?, &json)?;
    status(system, None, None)
}

pub fn clear(system: System, site: Option<&str>, env: Option<&str>) -> Result<(), String> {
    let account = account(system, site, env)?;
    store().delete(&account)?;
    forget_logins(system);
    Ok(())
}

/// A site or environment renamed: its credential moves with it, still bound to the address it was entered for.
pub fn move_to(system: System, from: (&str, &str), to: (&str, &str)) -> Result<(), String> {
    let (from_account, to_account) = (account(system, Some(from.0), Some(from.1))?, account(system, Some(to.0), Some(to.1))?);
    // Accounts are lowercase: a change of case alone keeps the same one.
    if from_account == to_account {
        return Ok(());
    }
    let Some(raw) = store().get(&from_account)? else { return Ok(()) };
    let raw = Zeroizing::new(raw);
    store().save(&to_account, &raw)?;
    store().delete(&from_account)?;
    forget_logins(system);
    Ok(())
}

/// A changed credential drops what was logged in with the old one, for that system only.
fn forget_logins(system: System) {
    match system {
        System::Argocd => super::super::argocd::forget_sessions(),
        System::Jenkins => super::super::jenkins::forget_crumb(),
        // The platform keeps no login (its cached /me is keyed by the token it was read with).
        System::Vault | System::Grafana | System::Sls | System::Platform => {}
    }
}

/// 导出全部设置: a whole credential as stored, secret and bound address included (the owner's own file).
#[derive(Serialize, Deserialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Transfer {
    pub system: System,
    #[serde(default)]
    pub site: Option<String>,
    #[serde(default)]
    pub env: Option<String>,
    #[serde(default)]
    pub username: Option<String>,
    pub secret: String,
    #[serde(default)]
    pub kind: SecretKind,
    #[serde(default)]
    pub origin: Option<String>,
    /// SLS only: the STS security token, when one is stored.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub security_token: Option<String>,
}

pub fn export(system: System, site: Option<&str>, env: Option<&str>) -> Result<Option<Transfer>, String> {
    Ok(load(system, site, env).map_err(|e| e.message_en)?.map(|stored| Transfer {
        system,
        site: site.map(str::to_owned),
        env: env.map(str::to_owned),
        username: stored.username.clone(),
        secret: stored.secret.clone(),
        kind: stored.kind,
        origin: stored.origin.clone(),
        security_token: stored.token.clone(),
    }))
}

/// 导入全部设置: written through `set`, so it is checked and bound to the address it was exported with.
pub fn import(item: &Transfer) -> Result<(), String> {
    set(item.system, item.site.as_deref(), item.env.as_deref(), item.username.clone(), item.secret.clone(), item.kind, item.origin.as_deref())?;
    if item.security_token.is_some() {
        set_token(item.system, item.security_token.clone())?;
    }
    Ok(())
}

/// What `import` would refuse, checked before an import writes anything.
pub fn check(item: &Transfer) -> Result<(), String> {
    if item.security_token.is_some() && item.system != System::Sls {
        return Err(format!("{} takes no security token", item.system.label()));
    }
    checked(item.system, item.site.as_deref(), item.env.as_deref(), item.username.clone(), &item.secret).map(|_| ())
}

pub fn status(system: System, site: Option<&str>, env: Option<&str>) -> Result<CredentialStatus, String> {
    match get(system, site, env).map_err(|e| e.message_en)? {
        Some(c) => Ok(CredentialStatus { set: true, username: c.username.clone(), kind: Some(c.kind), secret: Some(c.secret.to_string()), security_token: c.token.as_ref().map(|t| t.to_string()) }),
        None => Ok(CredentialStatus { set: false, username: None, kind: None, secret: None, security_token: None }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn credentials_round_trip_per_place_and_the_page_gets_the_stored_value() {
        set(System::Vault, Some("CredT"), Some("QAT"), None, "hvs.secret-value".into(), SecretKind::Password, None).unwrap();
        let found = status(System::Vault, Some("credt"), Some("qat")).unwrap();
        assert_eq!(found, CredentialStatus { set: true, username: None, kind: Some(SecretKind::Token), secret: Some("hvs.secret-value".into()), security_token: None });
        assert_eq!(get(System::Vault, Some("CREDT"), Some("QAT")).unwrap().unwrap().secret.as_str(), "hvs.secret-value");
        assert!(get(System::Vault, Some("CredT"), Some("UAT")).unwrap().is_none());
        clear(System::Vault, Some("CredT"), Some("QAT")).unwrap();
        assert!(!status(System::Vault, Some("CredT"), Some("QAT")).unwrap().set);
    }

    #[test]
    fn argo_and_jenkins_need_a_user_name_and_secrets_are_one_line() {
        assert!(set(System::Argocd, Some("CredA"), Some("QAT"), None, "pw".into(), SecretKind::Password, None).is_err());
        assert!(set(System::Jenkins, None, None, Some("dev".into()), "a\nb".into(), SecretKind::Token, None).is_err());
        assert!(set(System::Vault, Some("bad site!"), Some("QAT"), None, "t".into(), SecretKind::Token, None).is_err());
        assert_eq!(require(System::Argocd, Some("CredA"), Some("QAT"), "http://a.example").err().unwrap().code, "NO_CREDENTIALS");
    }

    #[test]
    fn a_credential_goes_only_to_the_address_it_was_entered_for() {
        let at = |url: &str| require(System::Vault, Some("CredO"), Some("QAT"), url).map(|c| c.secret.to_string()).map_err(|e| e.code);
        set(System::Vault, Some("CredO"), Some("QAT"), None, "hvs.bound".into(), SecretKind::Token, Some("http://vault.qat.example/")).unwrap();
        assert_eq!(at("http://vault.qat.example").unwrap(), "hvs.bound");
        assert_eq!(at("http://vault.qat.example:80/ui").unwrap(), "hvs.bound");
        for elsewhere in ["http://attacker.example", "https://vault.qat.example", "http://vault.qat.example:8200", "not a url"] {
            assert_eq!(at(elsewhere).unwrap_err(), "CREDENTIAL_ADDRESS_CHANGED", "{elsewhere}");
        }
        // Entered before any address: never sent until the owner saves one in Settings.
        set(System::Vault, Some("CredO"), Some("UAT"), None, "hvs.unbound".into(), SecretKind::Token, None).unwrap();
        assert_eq!(require(System::Vault, Some("CredO"), Some("UAT"), "http://vault.uat.example").err().unwrap().code, "CREDENTIAL_ADDRESS_CHANGED");
        rebind(System::Vault, Some("CredO"), Some("UAT"), Some("http://vault.uat.example")).unwrap();
        assert_eq!(require(System::Vault, Some("CredO"), Some("UAT"), "http://vault.uat.example").unwrap().secret.as_str(), "hvs.unbound");
        assert_eq!(origin_of("HTTP://Vault.Example:80/x").as_deref(), Some("http://vault.example:80"));
    }

    #[test]
    fn a_grafana_token_needs_no_user_name_and_goes_only_to_its_address() {
        let status = set(System::Grafana, None, None, None, "glsa_token".into(), SecretKind::Password, Some("https://grafana.example/")).unwrap();
        assert_eq!(status, CredentialStatus { set: true, username: None, kind: Some(SecretKind::Token), secret: Some("glsa_token".into()), security_token: None });
        assert_eq!(require(System::Grafana, None, None, "https://grafana.example/api").unwrap().secret.as_str(), "glsa_token");
        for elsewhere in ["https://other.example", "http://grafana.example", "https://grafana.example:3000"] {
            assert_eq!(require(System::Grafana, None, None, elsewhere).err().unwrap().code, "CREDENTIAL_ADDRESS_CHANGED", "{elsewhere}");
        }
        let status = set(System::Grafana, None, None, Some(" admin ".into()), "pw".into(), SecretKind::Token, Some("https://grafana.example/")).unwrap();
        assert_eq!((status.username.as_deref(), status.kind), (Some("admin"), Some(SecretKind::Password)));
        clear(System::Grafana, None, None).unwrap();
        assert_eq!(require(System::Grafana, None, None, "https://grafana.example").err().unwrap().code, "NO_CREDENTIALS");
    }

    #[test]
    fn an_sls_access_key_needs_its_id_keeps_an_optional_sts_token_and_goes_only_to_its_endpoint() {
        let endpoint = "https://ap-southeast-1.log.aliyuncs.com";
        assert!(set(System::Sls, None, None, None, "secret".into(), SecretKind::Token, Some(endpoint)).is_err(), "the AccessKey ID is required");
        assert!(set_token(System::Sls, Some("sts".into())).is_err(), "no AccessKey yet");
        set(System::Sls, None, None, Some("LTAI-id".into()), "ak-secret".into(), SecretKind::Password, Some(endpoint)).unwrap();
        let saved = set_token(System::Sls, Some(" sts-token ".into())).unwrap();
        assert_eq!(saved, CredentialStatus { set: true, username: Some("LTAI-id".into()), kind: Some(SecretKind::Token), secret: Some("ak-secret".into()), security_token: Some("sts-token".into()) });
        let c = require(System::Sls, None, None, endpoint).unwrap();
        assert_eq!((c.username.as_deref(), c.secret.as_str(), c.token.as_deref().map(String::as_str)), (Some("LTAI-id"), "ak-secret", Some("sts-token")));
        assert_eq!(require(System::Sls, None, None, "https://cn-hangzhou.log.aliyuncs.com").err().unwrap().code, "CREDENTIAL_ADDRESS_CHANGED");
        // Exported and imported whole, token included.
        let exported = export(System::Sls, None, None).unwrap().unwrap();
        assert_eq!(exported.security_token.as_deref(), Some("sts-token"));
        clear(System::Sls, None, None).unwrap();
        import(&exported).unwrap();
        assert_eq!(status(System::Sls, None, None).unwrap().security_token.as_deref(), Some("sts-token"));
        set_token(System::Sls, None).unwrap();
        assert_eq!(status(System::Sls, None, None).unwrap().security_token, None);
        assert!(set_token(System::Grafana, Some("x".into())).is_err());
        clear(System::Sls, None, None).unwrap();
    }
}
