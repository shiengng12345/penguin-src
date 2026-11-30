//! packaged-e2e only (never in a product build): the packaged end-to-end run keeps
//! secrets in a keychain file of its own, `<fixture root>/packaged-e2e.keychain-db`,
//! through the real macOS Security framework. The login keychain is never opened.
//! Service names still come from `app_paths::keychain_service` (the fixture-derived
//! `penguin-phase-e-keychain-v1-…` names), so nothing can address a real entry.
use security_framework::os::macos::keychain::{CreateOptions, KeychainSettings, SecKeychain};
use security_framework::os::macos::passwords::find_generic_password;
use std::sync::Mutex;

const ITEM_NOT_FOUND: i32 = -25300; // errSecItemNotFound

static LOCK: Mutex<()> = Mutex::new(());

fn keychain() -> Result<SecKeychain, String> {
    let root = std::env::var_os("BROKER_PHASE_E_NATIVE_FIXTURE_ROOT")
        .ok_or("packaged e2e keychain requires the fixture root")?;
    let database = crate::db::owned_fixture_db_path_from_root(root.into())?;
    let path = database
        .parent()
        .ok_or("fixture database has no parent")?
        .join("packaged-e2e.keychain-db");
    if path.exists() {
        return SecKeychain::open(&path).map_err(|e| format!("packaged e2e keychain open failed: {e}"));
    }
    // Created unlocked with a password nobody keeps; it never locks for the run's length.
    let password = uuid::Uuid::new_v4().to_string();
    let mut keychain = CreateOptions::new()
        .password(&password)
        .prompt_user(false)
        .create(&path)
        .map_err(|e| format!("packaged e2e keychain create failed: {e}"))?;
    let mut settings = KeychainSettings::new();
    settings.set_lock_on_sleep(false);
    settings.set_lock_interval(None);
    keychain
        .set_settings(&settings)
        .map_err(|e| format!("packaged e2e keychain settings failed: {e}"))?;
    Ok(keychain)
}

pub(crate) fn get(service: &str, account: &str) -> Result<Option<String>, String> {
    let _held = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    match find_generic_password(Some(&[keychain()?]), service, account) {
        Ok((password, _)) => String::from_utf8(password.to_owned())
            .map(Some)
            .map_err(|_| "secure credential is not UTF-8".to_string()),
        Err(error) if error.code() == ITEM_NOT_FOUND => Ok(None),
        Err(error) => Err(format!("secure credential read failed: {error}")),
    }
}
