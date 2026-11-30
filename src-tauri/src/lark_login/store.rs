//! What the sign-in keeps on disk (design §6.4): the tenant pin and the identity as signed `app_kv` rows (a row whose
//! MAC fails counts as not signed in), the refresh token in Penguin's secret store, and the file lock two Penguins on
//! one `~/.penguin` take around a refresh. Settings import, undo and export never touch any of it.
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use zeroize::Zeroizing;

pub(super) const TENANT: &str = "lark-login:tenant";
pub(super) const IDENTITY: &str = "lark-login:identity";
const SERVICE: &str = "penguin-lark-login";
const ACCOUNT: &str = "refresh";

/// The company the first sign-in on this machine belonged to, and the built-in app it used.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(super) struct Pin {
    pub tenant_key: String,
    pub app_tag: String,
    pub pinned_at: i64,
}

fn mac_key(key: &str) -> String {
    format!("{key}:mac")
}

/// The row, only if Penguin signed it.
pub(super) fn read<T: DeserializeOwned>(key: &str) -> Option<T> {
    let raw = crate::db::app_value_get_internal(key.into()).ok().flatten()?;
    let mac = crate::db::app_value_get_internal(mac_key(key)).ok().flatten().unwrap_or_default();
    if !crate::ai_bridge::integrity::verify(key, &[&raw], &mac) {
        eprintln!("lark-login: the stored {key} row was not written by Penguin; it counts as signed out");
        return None;
    }
    serde_json::from_str(&raw).ok()
}

pub(super) fn write<T: Serialize>(key: &str, value: &T) -> Result<(), String> {
    let raw = serde_json::to_string(value).map_err(|e| e.to_string())?;
    let mac = crate::ai_bridge::integrity::sign(key, &[&raw])?;
    crate::db::app_value_set_internal(mac_key(key), mac)?;
    crate::db::app_value_set_internal(key.into(), raw)
}

pub(super) fn delete(key: &str) {
    let _ = crate::db::app_value_delete_internal(key.into());
    let _ = crate::db::app_value_delete_internal(mac_key(key));
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RefreshRow {
    token: String,
    expires_at: i64,
}

/// The refresh token (the only Lark login secret on disk) and when it stops working.
pub(super) struct Refresh {
    pub token: Zeroizing<String>,
    pub expires_at: i64,
}

pub(super) fn refresh() -> Option<Refresh> {
    let raw = Zeroizing::new(crate::rest::keychain::active_adapter().get(SERVICE, ACCOUNT).ok().flatten()?);
    let row: RefreshRow = serde_json::from_str(&raw).ok()?;
    Some(Refresh { token: Zeroizing::new(row.token), expires_at: row.expires_at })
}

/// Tests make the save fail (a secrets file busy for longer than its timeout).
#[cfg(test)]
pub(super) static FAIL_SAVE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

pub(super) fn set_refresh(token: &str, expires_at: i64) -> Result<(), String> {
    #[cfg(test)]
    if FAIL_SAVE.load(std::sync::atomic::Ordering::SeqCst) {
        return Err("credential store: busy".into());
    }
    let raw = Zeroizing::new(serde_json::to_string(&RefreshRow { token: token.to_owned(), expires_at }).map_err(|e| e.to_string())?);
    crate::rest::keychain::active_adapter().save(SERVICE, ACCOUNT, &raw)
}

pub(super) fn delete_refresh() {
    let _ = crate::rest::keychain::active_adapter().delete(SERVICE, ACCOUNT);
}

/// Held across one refresh, so two Penguins on one home never spend the same single-use token (lark-cli's
/// token_lock.go). Released on drop. None: the lock file cannot be made; the refresh goes on unlocked (logged).
pub(super) async fn lock() -> Option<std::fs::File> {
    let path = crate::app_paths::home_dir()?.join(".penguin").join("lark-login.lock");
    let taken = tokio::task::spawn_blocking(move || -> std::io::Result<std::fs::File> {
        use std::os::unix::fs::OpenOptionsExt;
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let file = std::fs::OpenOptions::new().create(true).truncate(false).write(true).mode(0o600).open(&path)?;
        file.lock()?;
        Ok(file)
    });
    match tokio::time::timeout(std::time::Duration::from_secs(30), taken).await {
        Ok(Ok(Ok(file))) => Some(file),
        _ => {
            eprintln!("lark-login: the refresh lock could not be taken; refreshing without it");
            None
        }
    }
}
